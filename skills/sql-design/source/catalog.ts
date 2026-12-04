import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { lexSQL, splitStatements } from './lexer';
import type { CatalogColumn, CatalogForeignKey, CatalogObject, Dialect, Issue, SchemaCatalog, SchemaMode, SourceRange, SqlStatement, SqlToken } from './types';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_SQL_FILES = 500;
const MAX_DEPTH = 20;
const IGNORED_DIRECTORIES = new Set(['.git', 'node_modules', 'dist', 'build', '.venv', '.sql-design']);
const COLUMN_BOUNDARIES = new Set(['CONSTRAINT', 'DEFAULT', 'NOT', 'NULL', 'PRIMARY', 'UNIQUE', 'REFERENCES', 'CHECK', 'GENERATED', 'COLLATE', 'IDENTITY', 'AUTO_INCREMENT', 'COMMENT', 'AS']);
const TABLE_CONSTRAINTS = new Set(['CONSTRAINT', 'PRIMARY', 'FOREIGN', 'UNIQUE', 'CHECK', 'EXCLUDE', 'KEY', 'INDEX', 'FULLTEXT', 'SPATIAL', 'LIKE']);
const OBJECT_KINDS: Record<string, CatalogObject['kind']> = { TABLE: 'table', VIEW: 'view', INDEX: 'index', SCHEMA: 'schema', SEQUENCE: 'sequence', TYPE: 'type', FUNCTION: 'routine', PROCEDURE: 'routine', PROC: 'routine', TRIGGER: 'routine' };

export type CatalogOptions = { schemaPath: string; dialect?: Dialect; mode?: SchemaMode; order?: string[] };
type NamedObject = { name: string[]; quoted: boolean[]; next: number };
type FileInput = { path: string; absolute: string; bytes: number; dev: number; ino: number };
type ScanResult = { root: string; files: FileInput[]; issues: Issue[] };
const keyword = (token?: SqlToken): string => token?.kind === 'word' ? token.value.toUpperCase() : '';
const isIdentifier = (token?: SqlToken): boolean => token?.kind === 'word' || token?.kind === 'identifier';
const posixPath = (value: string): string => value.split(sep).join('/');
const lastLine = (token: SqlToken): number => token.line + (token.text.match(/\r\n|\r|\n/g)?.length ?? 0);
const sourceRange = (file: string, tokens: SqlToken[]): SourceRange => ({ file, startLine: tokens[0].line, endLine: lastLine(tokens[tokens.length - 1]) });

function getParentPaths(path: string): string[] {
  const paths: string[] = [];
  let current = resolve(path);
  while (current !== parse(current).root) { paths.unshift(current); current = dirname(current); }
  return [current, ...paths];
}

async function getInputRoot(schemaPath: string): Promise<{ root: string; input: string; info: Stats }> {
  const input = resolve(schemaPath);
  for (const path of getParentPaths(input)) {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error(`O caminho do esquema passa por um link simbólico: ${path}. Informe o caminho real.`);
  }
  const canonical = await realpath(input);
  const info = await lstat(canonical);
  if (!info.isDirectory() && !info.isFile()) throw new Error('O esquema deve ser um diretório ou arquivo SQL comum.');
  if (info.isFile() && !canonical.toLowerCase().endsWith('.sql')) throw new Error('O arquivo do esquema deve ter a extensão .sql.');
  return { input: canonical, root: info.isDirectory() ? canonical : dirname(canonical), info };
}

async function getFiles(schemaPath: string): Promise<ScanResult> {
  const { root, input, info } = await getInputRoot(schemaPath);
  const files: FileInput[] = [];
  const issues: Issue[] = [];
  let totalBytes = 0;
  const identities = new Set<string>();

  function addFile(absolute: string, fileInfo: Stats): void {
    const path = posixPath(relative(root, absolute));
    if (!fileInfo.isFile()) throw new Error(`A entrada SQL não é um arquivo comum: ${path}.`);
    if (fileInfo.size > MAX_FILE_BYTES) throw new Error(`O arquivo SQL ${path} excede o limite de 2 MiB. Gere um esquema somente com DDL.`);
    totalBytes += fileInfo.size;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error('O conjunto de arquivos SQL excede o limite de 16 MiB. Nenhum índice parcial foi produzido.');
    if (files.length >= MAX_SQL_FILES) throw new Error('O diretório excede o limite de 500 arquivos SQL. Nenhum índice parcial foi produzido.');
    const identity = `${fileInfo.dev}:${fileInfo.ino}`;
    if (identities.has(identity)) throw new Error(`Dois caminhos SQL apontam para o mesmo arquivo: ${path}. Remova aliases/hard links do diretório de entrada.`);
    identities.add(identity);
    files.push({ path, absolute, bytes: fileInfo.size, dev: fileInfo.dev, ino: fileInfo.ino });
  }

  async function visit(directory: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) throw new Error('A árvore do esquema excede 20 níveis de diretórios. Informe um diretório mais específico.');
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const absolute = join(directory, entry.name);
      const path = posixPath(relative(root, absolute));
      const fileInfo = await lstat(absolute);
      if (fileInfo.isSymbolicLink()) {
        issues.push({ code: 'SYMLINK_SKIPPED', severity: 'warning', message: 'Link simbólico ignorado; seu conteúdo não integra o índice.', file: path });
        continue;
      }
      if (fileInfo.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name.toLowerCase())) await visit(absolute, depth + 1);
      } else if (entry.name.toLowerCase().endsWith('.sql')) addFile(absolute, fileInfo);
    }
  }

  if (info.isFile()) addFile(input, info); else await visit(input, 0);
  if (!files.length) throw new Error('Nenhum arquivo .sql foi encontrado no caminho informado.');
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { root, files, issues };
}

function getOrderedFiles(files: FileInput[], order?: string[]): FileInput[] {
  if (order === undefined) return files;
  if (!Array.isArray(order) || order.some(path => typeof path !== 'string')) throw new Error('A ordem deve ser um array JSON de caminhos relativos POSIX.');
  if (order.length !== files.length || new Set(order).size !== order.length) throw new Error('A ordem precisa listar cada arquivo SQL exatamente uma vez.');
  const lookup = new Map(files.map(file => [file.path, file]));
  return order.map(path => {
    if (!path || path.includes('\\') || isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error(`Caminho inválido na ordem: ${path}. Use o caminho relativo POSIX exato, sem aliases.`);
    const file = lookup.get(path);
    if (!file) throw new Error(`O arquivo da ordem não existe no inventário SQL: ${path}.`);
    return file;
  });
}

async function readFileSafely(file: FileInput): Promise<string> {
  for (const path of getParentPaths(file.absolute)) {
    if ((await lstat(path)).isSymbolicLink()) throw new Error(`Link simbólico detectado durante a leitura: ${file.path}.`);
  }
  const before = await lstat(file.absolute);
  if (!before.isFile() || before.isSymbolicLink() || before.dev !== file.dev || before.ino !== file.ino) throw new Error(`O arquivo SQL mudou durante a leitura: ${file.path}.`);
  const handle = await open(file.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== file.bytes) throw new Error(`O arquivo SQL mudou durante o inventário: ${file.path}. Gere o índice novamente.`);
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let used = 0;
    while (used <= MAX_FILE_BYTES) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, null);
      if (!bytesRead) break;
      used += bytesRead;
      if (used > MAX_FILE_BYTES) throw new Error(`O arquivo SQL cresceu acima de 2 MiB durante a leitura: ${file.path}.`);
    }
    const bytes = buffer.subarray(0, used);
    const after = await handle.stat();
    if (bytes.length !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) throw new Error(`O arquivo SQL foi alterado durante a leitura: ${file.path}.`);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally { await handle.close(); }
}

function readName(tokens: SqlToken[], start: number): NamedObject | null {
  if (!isIdentifier(tokens[start])) return null;
  const name: string[] = []; const quoted: boolean[] = [];
  let next = start;
  while (isIdentifier(tokens[next])) {
    const token = tokens[next++]; name.push(token.value); quoted.push(token.kind === 'identifier');
    if (tokens[next]?.value !== '.' || !isIdentifier(tokens[next + 1])) break;
    next++;
  }
  return { name, quoted, next };
}

function getListEnd(tokens: SqlToken[], openIndex: number): number {
  const opening = tokens[openIndex];
  if (opening?.kind !== 'symbol' || opening.value !== '(') return -1;
  return tokens.findIndex((token, index) => index > openIndex && token.kind === 'symbol' && token.value === ')' && token.depth === opening.depth);
}

function getNameList(tokens: SqlToken[], openIndex: number): string[] {
  const end = getListEnd(tokens, openIndex);
  if (end < 0) return [];
  const inner = tokens.slice(openIndex + 1, end);
  if (!inner.length || inner.length % 2 === 0 || inner.some((token, index) => index % 2 === 0 ? !isIdentifier(token) : token.kind !== 'symbol' || token.value !== ',')) return [];
  return inner.filter(isIdentifier).map(token => token.value);
}

function splitTableItems(tokens: SqlToken[], openIndex: number): SqlToken[][] {
  const end = getListEnd(tokens, openIndex);
  if (end < 0) return [];
  const parts: SqlToken[][] = []; let current: SqlToken[] = [];
  const depth = tokens[openIndex].depth + 1;
  for (const token of tokens.slice(openIndex + 1, end)) {
    if (token.kind === 'symbol' && token.value === ',' && token.depth === depth) { if (current.length) parts.push(current); current = []; }
    else current.push(token);
  }
  if (current.length) parts.push(current);
  return parts;
}

function getColumn(file: string, tokens: SqlToken[]): CatalogColumn | null {
  if (!isIdentifier(tokens[0]) || TABLE_CONSTRAINTS.has(keyword(tokens[0]))) return null;
  const constraintIndex = tokens.findIndex((token, index) => index > 0 && token.depth === tokens[0].depth && COLUMN_BOUNDARIES.has(keyword(token)));
  const typeTokens = tokens.slice(1, constraintIndex < 0 ? undefined : constraintIndex);
  const dataType = typeTokens.map(token => token.text).join(' ').replace(/\s*([().\[\]])\s*/g, '$1').replace(/\s*,\s*/g, ', ');
  const depth = tokens[0].depth;
  const primaryKey = tokens.some((token, index) => token.depth === depth && keyword(token) === 'PRIMARY' && keyword(tokens[index + 1]) === 'KEY');
  const expressionIndex = tokens.findIndex(token => token.depth === depth && ['DEFAULT', 'GENERATED', 'CHECK', 'AS'].includes(keyword(token)));
  const declaration = tokens.slice(0, expressionIndex < 0 ? undefined : expressionIndex);
  const notNull = declaration.some((token, index) => token.depth === depth && keyword(token) === 'NOT' && keyword(declaration[index + 1]) === 'NULL');
  const explicitNull = declaration.some((token, index) => token.depth === depth && keyword(token) === 'NULL' && keyword(declaration[index - 1]) !== 'NOT');
  return { name: tokens[0].value, quoted: tokens[0].kind === 'identifier', dataType: dataType || '(tipo/expressão a confirmar)', nullable: notNull ? false : explicitNull ? true : null, primaryKey, source: sourceRange(file, tokens) };
}

function getForeignKey(file: string, tokens: SqlToken[], column?: CatalogColumn | null): CatalogForeignKey | null {
  const referenceIndex = tokens.findIndex(token => token.depth === tokens[0].depth && keyword(token) === 'REFERENCES');
  if (referenceIndex < 0) return null;
  const target = readName(tokens, referenceIndex + 1);
  if (!target) return null;
  const foreignIndex = tokens.findIndex((token, index) => keyword(token) === 'FOREIGN' && keyword(tokens[index + 1]) === 'KEY');
  const columns = foreignIndex >= 0 ? getNameList(tokens, foreignIndex + 2) : column ? [column.name] : [];
  return { columns, target: target.name, targetColumns: getNameList(tokens, target.next), source: sourceRange(file, tokens) };
}

function getObjectHeader(tokens: SqlToken[]): { kind: CatalogObject['kind']; operation: CatalogObject['operation']; named: NamedObject } | null {
  const command = keyword(tokens[0]);
  if (!['CREATE', 'ALTER', 'DROP'].includes(command)) return null;
  let index = 1;
  if (command === 'CREATE' && keyword(tokens[index]) === 'OR' && ['REPLACE', 'ALTER'].includes(keyword(tokens[index + 1]))) index += 2;
  const modifiers = new Set(['GLOBAL', 'LOCAL', 'TEMP', 'TEMPORARY', 'UNLOGGED', 'UNIQUE', 'CLUSTERED', 'NONCLUSTERED', 'COLUMNSTORE', 'MATERIALIZED', 'EXTERNAL', 'VIRTUAL']);
  while (modifiers.has(keyword(tokens[index]))) index++;
  const kind = OBJECT_KINDS[keyword(tokens[index])];
  if (!kind) return null;
  index++;
  if (['CONCURRENTLY', 'ONLY'].includes(keyword(tokens[index]))) index++;
  if (keyword(tokens[index]) === 'IF') {
    index++; if (keyword(tokens[index]) === 'NOT') index++;
    if (keyword(tokens[index]) !== 'EXISTS') return null;
    index++;
  }
  if (keyword(tokens[index]) === 'ONLY') index++;
  if (kind === 'schema' && keyword(tokens[index]) === 'AUTHORIZATION') return null;
  const named = readName(tokens, index);
  return named ? { kind, operation: command.toLowerCase() as CatalogObject['operation'], named } : null;
}

function getObjects(file: string, statement: SqlStatement, issues: Issue[]): CatalogObject[] {
  const tokens = statement.tokens;
  const header = getObjectHeader(tokens);
  if (!header) return [];
  const source = sourceRange(file, tokens);
  const result: CatalogObject = { kind: header.kind, operation: header.operation, name: header.named.name, quoted: header.named.quoted, source, columns: [], references: [], complete: false };
  if (tokens.slice(header.named.next).some(token => token.depth === 0 && ['CREATE', 'ALTER', 'DROP'].includes(keyword(token)))) {
    issues.push({ code: 'COMPOUND_DDL_UNRESOLVED', severity: 'warning', message: 'Há DDL adicional neste bloco, rotina ou batch. Sua estrutura não foi resolvida; consulte todo o trecho SQL.', file, line: source.startLine });
  }
  if (header.operation !== 'create') {
    issues.push({ code: 'SCHEMA_MUTATION', severity: 'warning', message: `${header.operation.toUpperCase()} ${header.kind.toUpperCase()} exige reconciliar o estado final; o índice não aplica essa mudança.`, file, line: source.startLine });
    const reference = getForeignKey(file, tokens);
    if (reference) result.references.push(reference);
  }
  if (header.kind === 'table' && header.operation === 'create') {
    const items = splitTableItems(tokens, header.named.next);
    if (!items.length) issues.push({ code: 'TABLE_COLUMNS_UNRESOLVED', severity: 'warning', message: 'As colunas desta tabela não foram extraídas; revise formas AS SELECT, LIKE, USING, herança ou DDL incompleto.', file, line: source.startLine });
    const primaryNames: string[] = [];
    for (const item of items) {
      const column = getColumn(file, item);
      if (column) result.columns.push(column);
      const reference = getForeignKey(file, item, column);
      if (reference) result.references.push(reference);
      if (!column) {
        const keyIndex = item.findIndex((token, index) => keyword(token) === 'PRIMARY' && keyword(item[index + 1]) === 'KEY');
        if (keyIndex >= 0) primaryNames.push(...getNameList(item, keyIndex + 2));
      }
    }
    for (const column of result.columns) if (primaryNames.includes(column.name)) column.primaryKey = true;
  }
  if (header.kind === 'routine') issues.push({ code: 'ROUTINE_BODY_UNRESOLVED', severity: 'warning', message: 'Rotina/trigger indexado somente por nome e origem; efeitos e corpo exigem leitura manual.', file, line: source.startLine });
  if (header.kind === 'view') issues.push({ code: 'VIEW_SHAPE_UNRESOLVED', severity: 'warning', message: 'A forma e as dependências da view exigem leitura da definição SQL; não foram inferidas pelo índice.', file, line: source.startLine });
  if (header.operation === 'drop' && tokens[header.named.next]?.value === ',') {
    issues.push({ code: 'MULTI_OBJECT_DROP', severity: 'warning', message: 'DROP de múltiplos objetos: somente o primeiro nome está indexado. Leia todos os alvos no SQL.', file, line: source.startLine });
  }
  return [result];
}

function getStatementIssue(file: string, statement: SqlStatement, objects: CatalogObject[]): Issue | null {
  const tokens = statement.tokens; const command = keyword(tokens[0]);
  if (['EXEC', 'EXECUTE', 'DO', 'PREPARE', 'CALL'].includes(command)) return { code: 'DYNAMIC_SQL_UNRESOLVED', severity: 'warning', message: 'SQL dinâmico ou chamada de rotina não foi resolvido pelo índice.', file, line: statement.startLine };
  if ((command === 'SET' && tokens.some(token => ['SEARCH_PATH', 'SQL_MODE'].includes(keyword(token)))) || command === 'USE') return { code: 'NAMESPACE_CONTEXT', severity: 'warning', message: 'Configuração de namespace/modo SQL afeta a interpretação; o índice não aplica estado de sessão.', file, line: statement.startLine };
  if (['CREATE', 'ALTER', 'DROP'].includes(command) && !objects.length) return { code: 'DDL_UNRESOLVED', severity: 'warning', message: `${command} não reconhecido pelo índice parcial; leia este trecho no arquivo de origem.`, file, line: statement.startLine };
  if (!objects.length && !['BEGIN', 'COMMIT', 'ROLLBACK', 'END', 'SET', 'PRAGMA', 'DELIMITER', 'USE'].includes(command)) return { code: 'NON_SCHEMA_STATEMENT', severity: 'info', message: `Instrução ${command || 'não classificada'} não catalogada como definição. Seu conteúdo não foi copiado para o índice.`, file, line: statement.startLine };
  return null;
}

function getDuplicateIssues(objects: CatalogObject[]): Issue[] {
  const seen = new Set<string>(); const issues: Issue[] = [];
  for (const object of objects.filter(item => item.operation === 'create')) {
    const key = JSON.stringify([object.kind, object.name.map((name, index) => object.quoted[index] ? name : name.toLowerCase())]);
    if (seen.has(key)) issues.push({ code: 'DUPLICATE_DEFINITION', severity: 'warning', message: 'Definição repetida de objeto; confirme snapshot, versões e ordem de migrations antes de escrever a query.', file: object.source.file, line: object.source.startLine });
    seen.add(key);
  }
  return issues;
}

export async function getSchemaCatalog(options: CatalogOptions): Promise<SchemaCatalog> {
  if (!options.schemaPath || typeof options.schemaPath !== 'string') throw new Error('Informe o arquivo ou diretório do esquema.');
  if (options.dialect && !['postgresql', 'mysql', 'sqlite', 'sqlserver'].includes(options.dialect)) throw new Error('Dialeto inválido.');
  if (options.mode && !['snapshot', 'migrations'].includes(options.mode)) throw new Error('Modo de esquema inválido. Use snapshot ou migrations.');
  const scan = await getFiles(options.schemaPath);
  const ordered = getOrderedFiles(scan.files, options.order);
  const files: SchemaCatalog['files'] = []; const objects: CatalogObject[] = []; const issues = [...scan.issues];
  for (const file of ordered) {
    let sql: string;
    try { sql = await readFileSafely(file); } catch (error) { throw new Error(`Não foi possível ler ${file.path} como UTF-8 estável: ${error instanceof Error ? error.message : String(error)}`); }
    files.push({ path: file.path, sha256: createHash('sha256').update(sql, 'utf8').digest('hex'), bytes: file.bytes, lines: sql.split(/\r\n|\r|\n/).length });
    const lexed = lexSQL(sql, options.dialect);
    issues.push(...lexed.issues.map(issue => ({ ...issue, file: file.path })));
    const nonSchema = new Map<string, Issue & { count: number }>();
    for (const statement of splitStatements(lexed.tokens, options.dialect)) {
      const found = getObjects(file.path, statement, issues); objects.push(...found);
      const issue = getStatementIssue(file.path, statement, found);
      if (issue?.code === 'NON_SCHEMA_STATEMENT') {
        const previous = nonSchema.get(issue.message);
        if (previous) previous.count++; else nonSchema.set(issue.message, { ...issue, count: 1 });
      } else if (issue) issues.push(issue);
    }
    for (const { count, ...issue } of nonSchema.values()) issues.push({ ...issue, message: `${issue.message} Ocorrências neste arquivo: ${count}.` });
  }
  issues.push(...getDuplicateIssues(objects));
  const mode = options.mode ?? 'snapshot';
  if (mode === 'migrations') issues.push({ code: options.order ? 'MIGRATION_STATE_UNRESOLVED' : 'MIGRATION_ORDER_UNRESOLVED', severity: 'warning', message: options.order ? 'A ordem explícita foi preservada, mas migrations não foram aplicadas nem reconciliadas como schema efetivo.' : 'A ordem lexical é somente inventário; confirme a ordem do runner e o estado efetivo das migrations.' });
  if (!objects.some(object => object.kind === 'table' || object.kind === 'view')) issues.push({ code: 'NO_TABLE_DEFINITIONS', severity: 'warning', message: 'Nenhuma tabela ou view foi identificada. Revise as fontes e os trechos opacos antes de gerar consultas.' });
  if (!options.dialect) issues.push({ code: 'DIALECT_UNCONFIRMED', severity: 'warning', message: 'O dialeto não foi confirmado; quoting, tipos e sintaxe devem ser resolvidos a partir do projeto.' });
  return { version: 1, kind: 'sql-schema-index', root: scan.root, dialect: options.dialect ?? null, mode, fileOrder: options.order ? 'explicit' : 'lexical-inventory', files, objects, issues, coverage: { authoritative: false, requiresManualReview: true, reason: 'Índice lexical parcial com fontes e hashes. Não aplica DDL, não resolve migrations/views/rotinas e não substitui a leitura dos SQLs nem a validação no banco.' } };
}
