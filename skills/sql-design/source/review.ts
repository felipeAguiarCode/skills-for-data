import { createHash } from 'node:crypto';
import { lexSQL, splitStatements } from './lexer';
import type { Dialect, Issue, ParameterManifest, QueryParameter, QueryReview, SchemaCatalog, SqlStatement, SqlToken } from './types';

export type QueryReviewOptions = { sql: string; dialect: Dialect; catalog?: SchemaCatalog; parameters?: unknown; allowAllRows?: boolean };
type Scope = { start: number; end: number; depth: number; head: number };
type Binding = { raw: string; key: string; style: 'positional' | 'named'; token: SqlToken };
type Reference = { names: string[]; quoted: boolean[]; start: number; end: number; kind: string; token: SqlToken };
type AddIssue = (code: string, severity: Issue['severity'], message: string, token?: SqlToken, statement?: number) => void;

const COMMANDS = new Set(['SELECT', 'UPDATE', 'DELETE', 'INSERT', 'REPLACE', 'MERGE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'CALL', 'EXEC', 'EXECUTE', 'DO', 'COPY', 'GRANT', 'REVOKE', 'SET', 'PRAGMA', 'ATTACH', 'DETACH', 'VACUUM', 'REINDEX', 'ANALYZE', 'EXPLAIN', 'BEGIN', 'START', 'COMMIT', 'END', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'DECLARE', 'VALUES', 'SHOW', 'DESCRIBE', 'USE']);
const WRITES = new Set(['UPDATE', 'DELETE', 'INSERT', 'REPLACE', 'MERGE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'CALL', 'EXEC', 'EXECUTE', 'DO', 'COPY', 'GRANT', 'REVOKE', 'SET', 'PRAGMA', 'ATTACH', 'DETACH', 'VACUUM', 'REINDEX']);
const OPAQUE = new Set(['CALL', 'EXEC', 'EXECUTE', 'DO']);
const ALIAS_STOP = new Set([...COMMANDS, 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'NATURAL', 'ON', 'USING', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'FETCH', 'RETURNING', 'OUTPUT', 'UNION', 'INTERSECT', 'EXCEPT', 'WINDOW', 'FOR', 'WITH', 'WHEN', 'THEN', 'ELSE', 'AS', 'TABLESAMPLE', 'PARTITION']);
const LIMITATIONS = [
  'Revisão lexical offline: não executa SQL e não comprova sintaxe, plano, resultado, permissões ou compatibilidade com uma versão do servidor.',
  'A presença de WHERE não comprova seletividade, isolamento de tenant ou equivalência com uma consulta de prévia. Revise valores, joins e cardinalidade.',
  'O catálogo é um índice parcial de fontes; não resolve migrations, search_path, collation, objetos temporários, views dinâmicas ou todas as referências de coluna.',
  'SELECT pode chamar funções com efeitos; triggers, procedures e efeitos externos não são determinados por esta análise.',
  'Metadados de parâmetros documentam bindings esperados. Exemplos não são valores executados, e tipos SQL não são verificados contra um banco.',
];

const word = (token?: SqlToken): string => token?.kind === 'word' ? token.value.toUpperCase() : '';
const symbol = (token: SqlToken | undefined, value: string): boolean => token?.kind === 'symbol' && token.text === value;
const isName = (token?: SqlToken): boolean => !!token && ['word', 'identifier'].includes(token.kind);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const positivePosition = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

function getHead(tokens: SqlToken[], start: number, end: number, depth: number): number {
  const index = tokens.findIndex((token, i) => i >= start && i < end && token.depth === depth && token.kind !== 'comment');
  if (index < 0) return -1;
  if (word(tokens[index]) !== 'WITH') return COMMANDS.has(word(tokens[index])) ? index : -1;
  for (let i = index + 1; i < end; i++) if (tokens[i].depth === depth && COMMANDS.has(word(tokens[i]))) return i;
  return -1;
}

function getScopes(tokens: SqlToken[]): Scope[] {
  const scopes: Scope[] = [{ start: 0, end: tokens.length, depth: 0, head: getHead(tokens, 0, tokens.length, 0) }];
  const stack: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (symbol(tokens[i], '(')) stack.push(i);
    if (!symbol(tokens[i], ')')) continue;
    const start = stack.pop();
    if (start === undefined) continue;
    const depth = tokens[start].depth + 1;
    const head = getHead(tokens, start + 1, i, depth);
    if (head >= 0) scopes.push({ start: start + 1, end: i, depth, head });
  }
  const main = scopes[0];
  if (main.head >= 0 && word(tokens[main.head]) === 'EXPLAIN') {
    const head = tokens.findIndex((token, index) => index > main.head && token.depth === 0 && ['SELECT', 'UPDATE', 'DELETE', 'INSERT', 'MERGE', 'REPLACE'].includes(word(token)));
    if (head >= 0) scopes.push({ ...main, head });
  }
  return scopes.filter(scope => scope.head >= 0);
}

function reviewUnsegmentedWrites(tokens: SqlToken[], scopes: Scope[], ordinal: number, add: AddIssue): void {
  const added: Scope[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!['UPDATE', 'DELETE', 'SELECT'].includes(word(tokens[i])) || scopes.some(scope => scope.head === i)) continue;
    const owner = [...scopes, ...added].filter(scope => scope.depth === tokens[i].depth && scope.head < i && scope.end > i).sort((a, b) => b.head - a.head)[0];
    const ownerCommand = owner ? word(tokens[owner.head]) : '';
    if (word(tokens[i]) === 'SELECT' && !['UPDATE', 'DELETE'].includes(ownerCommand)) continue;
    if (word(tokens[i - 1]) === 'FOR' || (word(tokens[i - 1]) === 'KEY' && word(tokens[i - 2]) === 'NO' && word(tokens[i - 3]) === 'FOR')) continue;
    if (ownerCommand === 'INSERT' && (word(tokens[i - 1]) === 'DO' || (word(tokens[i - 1]) === 'KEY' && word(tokens[i - 2]) === 'DUPLICATE' && word(tokens[i - 3]) === 'ON'))) continue;
    if (['MERGE', 'CREATE', 'ALTER', 'DROP'].includes(ownerCommand)) continue;
    add('UNSEGMENTED_SQL', 'error', 'Há escrita fora de uma instrução isolada reconhecida. Separe cada comando com ponto e vírgula e revise blocos/controle de fluxo no dialeto.', tokens[i], ordinal);
    added.push({ start: i, end: tokens.length, depth: tokens[i].depth, head: i });
  }
  scopes.push(...added);
  for (const scope of scopes) {
    const following = scopes.filter(candidate => candidate.depth === scope.depth && candidate.head > scope.head && candidate.head < scope.end).sort((a, b) => a.head - b.head)[0];
    if (following && word(tokens[scope.head]) !== 'EXPLAIN') scope.end = following.head;
  }
}

function stripParens(tokens: SqlToken[]): SqlToken[] {
  let result = tokens;
  while (symbol(result[0], '(') && symbol(result.at(-1), ')')) {
    let depth = 0;
    const closesEarly = result.some((token, index) => {
      if (symbol(token, '(')) depth++;
      if (symbol(token, ')')) depth--;
      return depth === 0 && index < result.length - 1;
    });
    if (closesEarly) break;
    result = result.slice(1, -1);
  }
  return result;
}

function splitBoolean(tokens: SqlToken[], operator: string): SqlToken[][] {
  const output: SqlToken[][] = [];
  let depth = 0, start = 0;
  tokens.forEach((token, index) => {
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')')) depth--;
    if (depth === 0 && word(token) === operator) { output.push(tokens.slice(start, index)); start = index + 1; }
  });
  output.push(tokens.slice(start));
  return output;
}

function isTautology(input: SqlToken[], dialect: Dialect): boolean {
  const tokens = stripParens(input);
  const alternatives = splitBoolean(tokens, 'OR');
  if (alternatives.length > 1) return alternatives.some(part => isTautology(part, dialect));
  const terms = splitBoolean(tokens, 'AND');
  if (terms.length > 1) return terms.every(part => isTautology(part, dialect));
  if (tokens.length === 1 && word(tokens[0]) === 'TRUE') return true;
  if (tokens.length === 2 && word(tokens[0]) === 'NOT' && word(tokens[1]) === 'FALSE') return true;
  if (tokens.length === 1 && ['mysql', 'sqlite'].includes(dialect) && tokens[0].kind === 'number') return Number.isFinite(Number(tokens[0].value)) && Number(tokens[0].value) !== 0;
  return tokens.length === 3 && symbol(tokens[1], '=') && ['number', 'string'].includes(tokens[0].kind) && tokens[0].kind === tokens[2].kind && tokens[0].text === tokens[2].text;
}

function reviewWrite(tokens: SqlToken[], scope: Scope, dialect: Dialect, allowAllRows: boolean, ordinal: number, add: AddIssue): boolean {
  const operation = word(tokens[scope.head]);
  const local = tokens.slice(scope.head + 1, scope.end);
  const whereIndex = local.findIndex(token => token.depth === scope.depth && word(token) === 'WHERE');
  const where = local[whereIndex];
  if (!where) add(allowAllRows ? 'ALL_ROWS_EXPLICIT' : 'WRITE_WITHOUT_WHERE', allowAllRows ? 'warning' : 'error', allowAllRows ? `${operation} sem WHERE: --allow-all-rows registra intenção de todas as linhas, mas não autoriza execução nem limita efeitos indiretos.` : `${operation} não tem WHERE no escopo da própria escrita. Um filtro dentro de subconsulta/CTE não limita esta operação.`, tokens[scope.head], ordinal);
  else {
    const after = local.slice(whereIndex + 1);
    const ending = after.findIndex(token => token.depth === scope.depth && ['RETURNING', 'OUTPUT', 'ORDER', 'LIMIT', 'OPTION'].includes(word(token)));
    const predicate = after.slice(0, ending < 0 ? undefined : ending).filter(token => !symbol(token, ';'));
    if (!predicate.length) add('EMPTY_WHERE', 'error', 'WHERE sem predicado: complete o filtro antes de entregar a query.', where, ordinal);
    else if (isTautology(predicate, dialect)) add('TAUTOLOGICAL_WHERE', 'error', 'O filtro é trivialmente verdadeiro nas formas reconhecidas. Ele não restringe o conjunto de linhas.', where, ordinal);
  }
  const sameDepth = local.filter(token => token.depth === scope.depth);
  if (sameDepth.some(token => ['JOIN', 'USING'].includes(word(token))) || (operation === 'UPDATE' && sameDepth.some(token => word(token) === 'FROM')) || (operation === 'DELETE' && word(local[0]) !== 'FROM')) add('JOINED_WRITE_REVIEW', 'warning', 'Escrita com alias, JOIN, FROM ou USING: confira tabela-alvo, multiplicidade e correspondência exata da prévia por chave primária.', tokens[scope.head], ordinal);
  return !!where;
}

function reviewScope(tokens: SqlToken[], scope: Scope, dialect: Dialect, ordinal: number, allowAllRows: boolean, add: AddIssue): void {
  const head = tokens[scope.head], command = word(head);
  const local = tokens.slice(scope.head, scope.end);
  const top = local.filter(token => token.depth === scope.depth);
  if (['UPDATE', 'DELETE'].includes(command)) reviewWrite(tokens, scope, dialect, allowAllRows, ordinal, add);
  if (OPAQUE.has(command)) add('OPAQUE_EXECUTION', 'error', `${command} pode executar SQL ou rotinas não visíveis. Leia o corpo chamado e faça revisão específica; este auditor não certifica SQL dinâmico.`, head, ordinal);
  if (['DROP', 'TRUNCATE', 'ALTER', 'CREATE', 'GRANT', 'REVOKE'].includes(command)) add('DDL_OR_PRIVILEGE_REVIEW', 'warning', `${command} altera estrutura, privilégios ou conjuntos inteiros. Revise o escopo e a semântica transacional do dialeto.`, head, ordinal);
  if (['CREATE', 'ALTER'].includes(command) && top.slice(1, 5).some(token => ['FUNCTION', 'PROCEDURE', 'TRIGGER', 'EVENT'].includes(word(token)))) add('ROUTINE_BODY_REVIEW', 'error', 'A definição contém uma rotina, trigger ou evento. O corpo e seus efeitos precisam de análise específica e não são validados pelo auditor de queries.', head, ordinal);
  if (['MERGE', 'REPLACE'].includes(command)) add('COMPLEX_WRITE_REVIEW', 'warning', `${command} exige revisão específica de conflitos, branches, cardinalidade e efeitos de exclusão/inserção. Não foi analisado como UPDATE simples.`, head, ordinal);
  if (['COPY', 'ATTACH', 'DETACH', 'PRAGMA', 'VACUUM', 'REINDEX', 'SET', 'USE'].includes(command)) add('SESSION_OR_EXTERNAL_EFFECT', 'warning', `${command} pode mudar estado da sessão, acessar arquivos ou realizar efeitos fora de uma consulta comum.`, head, ordinal);
  if (['COMMIT', 'END'].includes(command)) add('COMMIT_PRESENT', 'warning', 'Há encerramento com possibilidade de commit. A revisão offline não é aprovação para confirmar alterações.', head, ordinal);
  if (command === 'EXPLAIN' && local.some(token => ['ANALYZE', 'ANALYSE'].includes(word(token)))) add('EXPLAIN_ANALYZE_EXECUTES', 'warning', 'Confira a opção ANALYZE: quando ativada, executa a instrução analisada, inclusive escritas. Não a trate como simples prévia.', head, ordinal);
  if (command !== 'SELECT') return;
  if (top.some(token => word(token) === 'INTO')) add('SELECT_INTO_EFFECT', 'warning', 'SELECT INTO pode criar/preencher objeto, atribuir variável ou exportar dados conforme o dialeto. Revise seu destino e efeitos.', head, ordinal);
  if (top.some(token => word(token) === 'OFFSET') && !top.some((token, i) => word(token) === 'ORDER' && word(top[i + 1]) === 'BY')) add('UNORDERED_PAGINATION', 'warning', 'Paginação com OFFSET sem ORDER BY identificado: defina ordenação estável com desempate único.', head, ordinal);
  const projection = top.slice(1, top.findIndex(token => word(token) === 'FROM') < 0 ? undefined : top.findIndex(token => word(token) === 'FROM'));
  if (projection.some((token, i) => symbol(token, '*') && (i === 0 || ['DISTINCT', 'ALL'].includes(word(projection[i - 1])) || symbol(projection[i - 1], ',') || symbol(projection[i - 1], '.')))) add('WILDCARD_PROJECTION', 'warning', 'Projeção com *: confirme se todas as colunas são necessárias e evite expor campos sensíveis ou depender de alterações de schema.', head, ordinal);
}

function getLocalVariables(tokens: SqlToken[], dialect: Dialect, add: AddIssue): Set<string> {
  const locals = new Set<string>();
  if (dialect !== 'sqlserver') return locals;
  tokens.forEach((token, index) => {
    if (word(token) !== 'DECLARE') return;
    add('LOCAL_VARIABLES_REVIEW', 'warning', 'Variáveis DECLARE foram separadas dos bindings externos; escopo entre batches e tipos precisam de revisão SQL Server.', token);
    for (let i = index + 1; i < tokens.length && !symbol(tokens[i], ';'); i++) {
      if (tokens[i].depth === token.depth && (COMMANDS.has(word(tokens[i])) || word(tokens[i]) === 'GO')) break;
      if (tokens[i].depth !== token.depth || tokens[i].kind !== 'parameter' || !/^@[A-Za-z_]/.test(tokens[i].text)) continue;
      if (i === index + 1 || symbol(tokens[i - 1], ',')) locals.add(tokens[i].text);
    }
  });
  return locals;
}

function getBindings(tokens: SqlToken[], dialect: Dialect, add: AddIssue): Binding[] {
  const locals = getLocalVariables(tokens, dialect, add);
  const bindings: Binding[] = [];
  let position = 0;
  for (const token of tokens.filter(item => item.kind === 'parameter')) {
    const raw = token.text;
    if (locals.has(raw) || raw.startsWith('@@')) continue;
    if (dialect === 'mysql' && raw.startsWith('@')) { add('MYSQL_SESSION_VARIABLE', 'warning', `${raw} é variável de sessão MySQL, não placeholder de prepared statement.`, token); continue; }
    if (dialect === 'postgresql' && /^\$\d+$/.test(raw)) bindings.push({ raw, key: String(Number(raw.slice(1))), style: 'positional', token });
    else if (dialect === 'mysql' && raw === '?') bindings.push({ raw, key: String(++position), style: 'positional', token });
    else if (dialect === 'sqlite' && /^\?\d*$/.test(raw)) { const index = raw.length === 1 ? position + 1 : Number(raw.slice(1)); position = Math.max(position, index); bindings.push({ raw, key: String(index), style: 'positional', token }); }
    else if (dialect === 'sqlite' && /^[:@$][A-Za-z_][A-Za-z0-9_]*$/.test(raw)) bindings.push({ raw, key: raw.slice(1), style: 'named', token });
    else if (dialect === 'sqlserver' && /^@[A-Za-z_][A-Za-z0-9_]*$/.test(raw)) bindings.push({ raw, key: raw.slice(1), style: 'named', token });
    else add('PARAMETER_STYLE', 'error', `Placeholder ${raw} não pertence ao formato nativo adotado para ${dialect}. Ajuste o binding ou documente um adaptador específico.`, token);
  }
  for (const binding of bindings) if (binding.style === 'positional' && !positivePosition(Number(binding.key))) add('PARAMETER_POSITION', 'error', `${binding.raw} precisa indicar uma posição inteira positiva.`, binding.token);
  const styles = new Set(bindings.map(binding => binding.style));
  if (styles.size > 1) add('MIXED_PARAMETER_STYLES', 'error', 'Não misture bindings nomeados e posicionais no mesmo arquivo. Separe as consultas ou padronize o contrato.');
  if (dialect === 'postgresql') {
    const positions = [...new Set(bindings.map(binding => Number(binding.key)))].sort((a, b) => a - b);
    if (positions.some((value, index) => value !== index + 1)) add('PARAMETER_GAP', 'error', 'Use parâmetros PostgreSQL contíguos desde $1; posições ausentes deixam o contrato de bindings incompleto.');
  }
  if (dialect === 'sqlite') {
    for (const key of new Set(bindings.filter(binding => binding.style === 'named').map(binding => binding.key))) {
      if (new Set(bindings.filter(binding => binding.key === key).map(binding => binding.raw)).size > 1) add('AMBIGUOUS_PARAMETER_PREFIX', 'error', `O nome ${key} aparece com prefixos SQLite diferentes. Padronize o placeholder para evitar slots ambíguos.`);
    }
  }
  return bindings;
}

function checkParameter(item: unknown, index: number, style: string, add: AddIssue): item is QueryParameter {
  const label = `Parâmetro ${index + 1}`;
  if (!record(item)) { add('PARAMETERS_INVALID', 'error', `${label} deve ser um objeto.`); return false; }
  let valid = true;
  const error = (message: string) => { valid = false; add('PARAMETERS_INVALID', 'error', `${label}: ${message}`); };
  if (Object.keys(item).some(key => !['name', 'position', 'sqlType', 'required', 'nullable', 'description', 'example'].includes(key))) error('propriedade desconhecida. Valores reais de execução não pertencem a este manifesto.');
  if (item.name !== undefined && (typeof item.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.name))) error('name deve ser identificador sem prefixo :/@/$, quando informado.');
  if (style === 'named' && (typeof item.name !== 'string' || item.position !== undefined)) error('style named exige name e não aceita position.');
  if (style === 'positional' && !positivePosition(item.position)) error('style positional exige position inteiro, começando em 1.');
  if (typeof item.sqlType !== 'string' || !item.sqlType.trim() || item.sqlType.length > 200) error('informe sqlType não vazio, com até 200 caracteres.');
  if (typeof item.description !== 'string' || !item.description.trim() || item.description.length > 2000) error('informe description não vazia, com até 2000 caracteres.');
  if (typeof item.required !== 'boolean' || typeof item.nullable !== 'boolean') error('required e nullable devem ser booleanos.');
  if (item.example !== undefined && item.example !== null && !['string', 'number', 'boolean'].includes(typeof item.example)) error('example deve ser literal simples ou null.');
  if (typeof item.example === 'number' && !Number.isFinite(item.example)) error('example numérico deve ser finito.');
  if (item.example === null && item.nullable === false) error('example null contradiz nullable=false.');
  return valid;
}

function getManifest(input: unknown, dialect: Dialect, add: AddIssue): ParameterManifest | null {
  if (!record(input) || input.version !== 1 || !['named', 'positional'].includes(String(input.style)) || !Array.isArray(input.parameters)) { add('PARAMETERS_INVALID', 'error', 'O manifesto exige version:1, dialect, style named/positional e parameters como lista.'); return null; }
  if (Object.keys(input).some(key => !['version', 'dialect', 'style', 'parameters'].includes(key))) add('PARAMETERS_INVALID', 'error', 'O manifesto contém propriedades desconhecidas.');
  if (input.dialect !== dialect) add('PARAMETERS_DIALECT', 'error', 'O dialeto do manifesto não corresponde ao SQL revisado.');
  if ((['postgresql', 'mysql'].includes(dialect) && input.style !== 'positional') || (dialect === 'sqlserver' && input.style !== 'named')) add('PARAMETERS_STYLE', 'error', `O formato de binding declarado não corresponde ao formato nativo de ${dialect}.`);
  const valid = input.parameters.map((item, index) => checkParameter(item, index, String(input.style), add)).every(Boolean);
  return valid ? input as ParameterManifest : null;
}

function reviewManifest(input: unknown, dialect: Dialect, bindings: Binding[], add: AddIssue): void {
  if (input === undefined) { if (bindings.length) add('PARAMETERS_UNDOCUMENTED', 'warning', 'Há placeholders sem manifesto de parâmetros. Documente ordem/nome, tipo, nulidade e significado antes da entrega.'); return; }
  const manifest = getManifest(input, dialect, add);
  if (!manifest) return;
  const declared = new Set<string>();
  for (const parameter of manifest.parameters) {
    const key = manifest.style === 'named' ? parameter.name! : String(parameter.position);
    if (declared.has(key)) add('DUPLICATE_PARAMETER', 'error', `Binding ${key} está repetido no manifesto.`);
    declared.add(key);
  }
  const used = new Set(bindings.map(binding => binding.key));
  if (bindings.some(binding => binding.style !== manifest.style)) add('PARAMETERS_STYLE', 'error', 'O estilo do manifesto não corresponde aos placeholders encontrados.');
  for (const key of used) if (!declared.has(key)) add('MISSING_PARAMETER', 'error', `Falta documentar o binding ${key} no manifesto.`);
  for (const key of declared) if (!used.has(key)) add('UNUSED_PARAMETER', 'warning', `O binding ${key} está documentado, mas não é usado neste arquivo SQL.`);
}

function getName(tokens: SqlToken[], start: number): { names: string[]; quoted: boolean[]; end: number } | null {
  if (!isName(tokens[start])) return null;
  const names = [tokens[start].value], quoted = [tokens[start].kind === 'identifier'];
  let end = start + 1;
  while (symbol(tokens[end], '.') && isName(tokens[end + 1])) { names.push(tokens[end + 1].value); quoted.push(tokens[end + 1].kind === 'identifier'); end += 2; }
  return { names, quoted, end };
}

function getCteNames(tokens: SqlToken[], dialect: Dialect): Set<string> {
  const names = new Set<string>();
  tokens.forEach((token, index) => {
    if (word(token) !== 'WITH') return;
    let cursor = index + 1;
    if (word(tokens[cursor]) === 'RECURSIVE') cursor++;
    while (isName(tokens[cursor])) {
      const name = normalizeName(tokens[cursor].value, tokens[cursor].kind === 'identifier', dialect);
      cursor++;
      if (symbol(tokens[cursor], '(')) { const depth = tokens[cursor].depth; cursor++; while (cursor < tokens.length && !(symbol(tokens[cursor], ')') && tokens[cursor].depth === depth)) cursor++; cursor++; }
      if (word(tokens[cursor]) !== 'AS') break;
      cursor++;
      if (word(tokens[cursor]) === 'NOT') cursor++;
      if (word(tokens[cursor]) === 'MATERIALIZED') cursor++;
      if (!symbol(tokens[cursor], '(')) break;
      names.add(name);
      const depth = tokens[cursor].depth; cursor++;
      while (cursor < tokens.length && !(symbol(tokens[cursor], ')') && tokens[cursor].depth === depth)) cursor++;
      cursor++;
      if (!symbol(tokens[cursor], ',')) break;
      cursor++;
    }
  });
  return names;
}

function getReferences(tokens: SqlToken[], scopes: Scope[], dialect: Dialect, add: AddIssue, ordinal: number): Reference[] {
  const output: Reference[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const kind = word(tokens[i]);
    if (!['FROM', 'JOIN', 'UPDATE', 'INTO'].includes(kind)) continue;
    const scope = scopes.find(item => item.depth === tokens[i].depth && item.head <= i && item.end > i && ['SELECT', 'UPDATE', 'DELETE', 'INSERT', 'MERGE', 'REPLACE'].includes(word(tokens[item.head])));
    if (!scope) continue;
    if (kind === 'UPDATE' && scope.head !== i) continue;
    if (kind === 'INTO' && !['INSERT', 'MERGE', 'REPLACE'].includes(word(tokens[scope.head]))) continue;
    let start = i + 1;
    while (['ONLY', 'LATERAL'].includes(word(tokens[start]))) start++;
    if (word(tokens[start]) === 'TOP') { add('REFERENCE_UNRESOLVED', 'warning', 'Alvo com TOP exige resolução manual de alias/tabela.', tokens[i], ordinal); continue; }
    if (tokens[start]?.kind === 'parameter') { add(dialect === 'sqlserver' ? 'TABLE_VARIABLE_REVIEW' : 'PARAMETER_AS_IDENTIFIER', dialect === 'sqlserver' ? 'warning' : 'error', 'Um binding de valor não substitui nome de tabela. No SQL Server, confira separadamente variável de tabela/TVP.', tokens[start], ordinal); continue; }
    if (symbol(tokens[start], '#') || tokens[start]?.value.startsWith('#')) { add('TEMPORARY_OBJECT_REVIEW', 'warning', 'Objeto temporário: sua existência e escopo não são comprovados pelo catálogo.', tokens[start], ordinal); continue; }
    const name = getName(tokens, start);
    if (!name) continue;
    if (['FROM', 'JOIN'].includes(kind) && symbol(tokens[name.end], '(')) { add('TABLE_FUNCTION_REVIEW', 'warning', 'Fonte com chamada de função: confira assinatura, retorno e efeitos no servidor.', tokens[start], ordinal); continue; }
    output.push({ ...name, start, kind, token: tokens[start] });
  }
  return output;
}

function normalizeName(value: string, quoted: boolean, dialect: Dialect): string { return dialect === 'postgresql' && quoted ? value : value.toLowerCase(); }

function reviewCatalog(catalog: SchemaCatalog | undefined, statements: SqlStatement[], dialect: Dialect, add: AddIssue): void {
  if (!catalog) return;
  if (!record(catalog) || catalog.version !== 1 || catalog.kind !== 'sql-schema-index' || !Array.isArray(catalog.objects) || !Array.isArray(catalog.files) || !Array.isArray(catalog.issues) || catalog.issues.some(issue => !record(issue) || !['error', 'warning', 'info'].includes(String(issue.severity))) || catalog.objects.some(object => !record(object) || !Array.isArray(object.name) || !object.name.length || object.name.some(name => typeof name !== 'string') || !Array.isArray(object.quoted) || object.quoted.length !== object.name.length || object.quoted.some(quoted => typeof quoted !== 'boolean'))) { add('CATALOG_INVALID', 'error', 'O catálogo não tem o formato sql-schema-index versão 1 esperado. Gere-o novamente com catalog.'); return; }
  if (catalog.dialect && catalog.dialect !== dialect) add('CATALOG_DIALECT', 'error', 'O dialeto do catálogo difere do dialeto informado para a query.');
  if (catalog.issues.some(issue => issue.severity === 'error')) add('CATALOG_HAS_ERRORS', 'error', 'O catálogo contém erros de leitura ou análise; revise suas fontes antes de usar referências dele.');
  if (catalog.mode === 'migrations' || catalog.objects.some(object => object.operation !== 'create')) add('SCHEMA_STATE_REVIEW', 'warning', 'Há migrations ou alterações DDL. O índice não representa automaticamente o estado final do banco.');
  add('CATALOG_SOURCE_UNVERIFIED', 'info', 'Referências foram comparadas com o índice fornecido. Use verify-sources para conferir os hashes; a existência real no banco não foi verificada.');
  const known = catalog.objects.filter(object => ['table', 'view'].includes(object.kind) && object.operation === 'create');
  statements.forEach((statement, index) => {
    const tokens = statement.tokens.filter(token => token.kind !== 'comment');
    const references = getReferences(tokens, getScopes(tokens), dialect, add, index + 1);
    const ctes = getCteNames(tokens, dialect);
    const aliases = new Map<string, Reference>();
    for (const reference of references.filter(item => ['FROM', 'JOIN'].includes(item.kind))) {
      let next = reference.end;
      if (word(tokens[next]) === 'AS') next++;
      if (isName(tokens[next]) && !ALIAS_STOP.has(word(tokens[next]))) aliases.set(normalizeName(tokens[next].value, tokens[next].kind === 'identifier', dialect), reference);
    }
    const checked = new Set<string>();
    for (let reference of references) {
      const firstName = normalizeName(reference.names[0], reference.quoted[0], dialect);
      if (reference.names.length === 1 && ctes.has(firstName)) continue;
      if (reference.kind === 'UPDATE' && reference.names.length === 1 && aliases.has(firstName)) reference = aliases.get(firstName)!;
      const normalized = reference.names.map((name, part) => normalizeName(name, reference.quoted[part], dialect));
      const identity = JSON.stringify(normalized);
      if (checked.has(identity)) continue;
      checked.add(identity);
      const matches = known.filter(object => {
        const names = object.name.map((name, part) => normalizeName(name, object.quoted[part], dialect));
        return normalized.length <= names.length && normalized.every((name, part) => name === names[names.length - normalized.length + part]);
      });
      if (!matches.length) add('TABLE_NOT_INDEXED', 'warning', `A referência ${reference.names.join('.')} não foi localizada no índice parcial. Confira a definição SQL, schema, CTEs e objetos temporários antes de entregar.`, reference.token, index + 1);
      const candidates = new Set(matches.map(object => JSON.stringify(object.name.map((name, part) => normalizeName(name, object.quoted[part], dialect)))));
      if (candidates.size > 1) add('AMBIGUOUS_TABLE', 'warning', `A referência ${reference.names.join('.')} corresponde a mais de um objeto. Qualifique o schema e confira search_path/default schema.`, reference.token, index + 1);
    }
  });
}

export function getQueryReview(options: QueryReviewOptions): QueryReview {
  const { sql, dialect } = options;
  const issues: Issue[] = [];
  const add: AddIssue = (code, severity, message, token, statement) => issues.push({ code, severity, message, ...(token ? { line: token.line } : {}), ...(statement ? { statement } : {}) });
  const lexical = lexSQL(sql, dialect);
  issues.push(...lexical.issues);
  for (const issue of lexical.issues) if (['EXECUTABLE_COMMENT', 'DELIMITER_DIRECTIVE'].includes(issue.code)) add('OPAQUE_SQL', 'error', 'Há SQL executável ou delimitadores fora da análise lexical suportada. A ausência de comandos visíveis não comprova ausência de efeitos.');
  const statements = splitStatements(lexical.tokens, dialect);
  if (!statements.length) add('EMPTY_SQL', 'error', 'O arquivo não contém uma instrução SQL revisável.');
  const reviewed: QueryReview['statements'] = statements.map((statement, index) => {
    const tokens = statement.tokens.filter(token => token.kind !== 'comment');
    const scopes = getScopes(tokens), main = scopes.find(scope => scope.start === 0 && scope.depth === 0);
    const kind = main ? word(tokens[main.head]) : 'UNKNOWN';
    if (!main) add('UNRECOGNIZED_STATEMENT', 'warning', 'A instrução não foi reconhecida pelo auditor lexical. Faça revisão manual de sintaxe e efeitos.', tokens[0], index + 1);
    reviewUnsegmentedWrites(tokens, scopes, index + 1, add);
    scopes.forEach(scope => reviewScope(tokens, scope, dialect, index + 1, options.allowAllRows === true, add));
    const hiddenExecution = tokens.find((token, i) => OPAQUE.has(word(token)) && !scopes.some(scope => scope.head === i) && !(word(token) === 'DO' && ['UPDATE', 'NOTHING'].includes(word(tokens[i + 1]))));
    if (hiddenExecution) add('OPAQUE_EXECUTION', 'error', 'Comando de execução em bloco ou trecho não resolvido: separe e revise o corpo executado. A análise lexical não determina seus efeitos.', hiddenExecution, index + 1);
    const hiddenCommit = tokens.find((token, i) => word(token) === 'COMMIT' && !scopes.some(scope => scope.head === i));
    if (hiddenCommit) add('COMMIT_PRESENT', 'warning', 'Há COMMIT dentro de bloco/batch; confira os limites da transação antes de qualquer execução.', hiddenCommit, index + 1);
    if (tokens.some(token => word(token) === 'AUTOCOMMIT' || token.text.toLowerCase() === '@@autocommit')) add('AUTOCOMMIT_REVIEW', 'warning', 'Há referência a autocommit. Confira o estado da conexão e a semântica transacional do driver e servidor.', tokens.find(token => word(token) === 'AUTOCOMMIT' || token.text.toLowerCase() === '@@autocommit'), index + 1);
    if (!options.catalog) getReferences(tokens, scopes, dialect, add, index + 1);
    if (tokens.some(token => ['OUTFILE', 'DUMPFILE'].includes(word(token)))) add('FILE_EXPORT_EFFECT', 'warning', 'Há destino OUTFILE/DUMPFILE: revise escrita de arquivos e permissões do servidor.', tokens.find(token => ['OUTFILE', 'DUMPFILE'].includes(word(token))), index + 1);
    const effectFunction = tokens.find((token, i) => ['NEXTVAL', 'SETVAL', 'LO_IMPORT', 'LO_EXPORT', 'DBLINK_EXEC'].includes(word(token)) && symbol(tokens[i + 1], '('));
    if (effectFunction) add('FUNCTION_EFFECT_REVIEW', 'warning', 'Foi identificada função conhecida por poder alterar estado ou acessar recursos externos. SELECT não significa ausência de efeitos.', effectFunction, index + 1);
    const writes = scopes.filter(scope => ['UPDATE', 'DELETE'].includes(word(tokens[scope.head])));
    const hasWhere = writes.length ? writes.every(scope => tokens.slice(scope.head + 1, scope.end).some(token => token.depth === scope.depth && word(token) === 'WHERE')) : undefined;
    return { ordinal: index + 1, kind, startLine: statement.startLine, endLine: statement.endLine, mutates: scopes.some(scope => WRITES.has(word(tokens[scope.head]))) || !!effectFunction || (kind === 'SELECT' && tokens.some(token => word(token) === 'INTO')), ...(hasWhere !== undefined ? { hasWhere } : {}) };
  });
  const tokens = lexical.tokens.filter(token => token.kind !== 'comment');
  const bindings = getBindings(tokens, dialect, add);
  if (bindings.length && statements.length > 1) add('MULTI_STATEMENT_PARAMETERS', 'warning', 'Há parâmetros em arquivo com múltiplas instruções. O manifesto representa um contrato lexical do arquivo; bindings por chamada do driver devem ser separados e conferidos. Prefira uma query parametrizada por arquivo.');
  reviewManifest(options.parameters, dialect, bindings, add);
  reviewCatalog(options.catalog, statements, dialect, add);
  const parameters = new Map<string, number>();
  bindings.forEach(binding => parameters.set(binding.raw, (parameters.get(binding.raw) ?? 0) + 1));
  const errors = issues.filter(issue => issue.severity === 'error').length;
  return { version: 1, kind: 'sql-query-review', dialect, sqlSha256: createHash('sha256').update(sql).digest('hex'), status: errors ? 'blocked' : 'review_required', notExecuted: true, method: 'offline-lexical', errors, warnings: issues.filter(issue => issue.severity === 'warning').length, issues, statements: reviewed, parameters: [...parameters].map(([placeholder, occurrences]) => ({ placeholder, occurrences })), limitations: [...LIMITATIONS] };
}
