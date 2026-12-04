// source/cli.ts
import { lstat as lstat3, realpath as realpath3 } from "node:fs/promises";
import { dirname as dirname3, isAbsolute as isAbsolute2, relative as relative2, resolve as resolve3, sep as sep2 } from "node:path";
import { fileURLToPath } from "node:url";

// source/catalog.ts
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";

// source/lexer.ts
var isWordStart = (value) => /[\p{L}_#]/u.test(value);
var isWordPart = (value) => /[\p{L}\p{N}_$#]/u.test(value);
function lexSQL(sql, dialect) {
  const tokens = [];
  const issues = [];
  const cursor = { offset: 0, line: 1, column: 1 };
  const openings = [];
  let depth = 0;
  function advance(end) {
    while (cursor.offset < end) {
      const char = sql[cursor.offset++];
      if (char === "\n") {
        cursor.line++;
        cursor.column = 1;
      } else if (char === "\r" && sql[cursor.offset] !== "\n") {
        cursor.line++;
        cursor.column = 1;
      } else cursor.column++;
    }
  }
  function emit(kind, end, value) {
    const text = sql.slice(cursor.offset, end);
    tokens.push({ kind, text, value: value ?? text, start: cursor.offset, end, line: cursor.line, column: cursor.column, depth });
    advance(end);
  }
  function issue(code, severity, message, line = cursor.line) {
    issues.push({ code, severity, message, line });
  }
  function scanComment() {
    const start = cursor.offset;
    const mysqlDash = dialect !== "mysql" || start + 2 === sql.length || /\s/.test(sql[start + 2]);
    if (sql.startsWith("--", start) && mysqlDash || sql[start] === "#" && dialect === "mysql") {
      let end2 = start;
      while (end2 < sql.length && !/[\r\n]/.test(sql[end2])) end2++;
      emit("comment", end2);
      return true;
    }
    if (!sql.startsWith("/*", start)) return false;
    let nesting = 1;
    let end = start + 2;
    let nested = false;
    while (end < sql.length && nesting) {
      if (sql.startsWith("/*", end)) {
        nesting++;
        nested = true;
        end += 2;
      } else if (sql.startsWith("*/", end)) {
        nesting--;
        end += 2;
      } else end++;
    }
    if (nesting) issue("UNTERMINATED_COMMENT", "error", "Coment\xE1rio de bloco n\xE3o foi fechado.");
    if (sql[start + 2] === "!" || /^\/\*[mM]!/.test(sql.slice(start, start + 4))) {
      issue("EXECUTABLE_COMMENT", "warning", "Coment\xE1rio execut\xE1vel MySQL/MariaDB detectado; seu conte\xFAdo n\xE3o foi analisado como SQL.");
    }
    if (nested && (dialect === "mysql" || dialect === "sqlite")) {
      issue("NESTED_COMMENT_DIALECT", "warning", "Coment\xE1rio aninhado exige revis\xE3o: o lexer conserva o bloco completo, sem afirmar a sem\xE2ntica do dialeto.");
    }
    emit("comment", end);
    return true;
  }
  function scanQuoted() {
    const start = cursor.offset;
    const prefix = /^(?:[eEnNbBxX]|[uU]&)'/.exec(sql.slice(start));
    const quoteAt = prefix ? start + prefix[0].length - 1 : start;
    const quote = sql[quoteAt];
    const bracket = quote === "[" && dialect !== "postgresql" && dialect !== "mysql";
    if (!prefix && quote !== "'" && quote !== '"' && quote !== "`" && !bracket) return false;
    const closer = bracket ? "]" : quote;
    const kind = quote === "'" || quote === '"' && dialect === "mysql" ? "string" : "identifier";
    const backslash = dialect === "mysql" || (prefix?.[0].toUpperCase().startsWith("E") ?? false);
    let end = quoteAt + 1;
    let value = "";
    let closed = false;
    while (end < sql.length) {
      if (sql[end] === closer) {
        if (sql[end + 1] === closer) {
          value += closer;
          end += 2;
          continue;
        }
        end++;
        closed = true;
        break;
      }
      if (backslash && sql[end] === "\\" && end + 1 < sql.length) {
        value += sql.slice(end, end + 2);
        end += 2;
        continue;
      }
      value += sql[end++];
    }
    if (!closed) issue(kind === "string" ? "UNTERMINATED_STRING" : "UNTERMINATED_IDENTIFIER", "error", kind === "string" ? "Literal de texto n\xE3o foi fechado." : "Identificador delimitado n\xE3o foi fechado.");
    if (dialect === "mysql" && quote === '"') issue("MYSQL_DOUBLE_QUOTE_MODE", "warning", "Aspas duplas foram tratadas como texto. Confirme SQL_MODE/ANSI_QUOTES antes de interpretar esse trecho.");
    emit(kind, end, value);
    return true;
  }
  function scanDollarString() {
    if (dialect && dialect !== "postgresql") return false;
    const match = /^(?:\$\$|\$[A-Za-z_][A-Za-z0-9_]*\$)/.exec(sql.slice(cursor.offset));
    if (!match) return false;
    const start = cursor.offset;
    const after = start + match[0].length;
    const closing = sql.indexOf(match[0], after);
    if (closing < 0) issue("UNTERMINATED_STRING", "error", "Literal dollar-quoted PostgreSQL n\xE3o foi fechado.");
    emit("string", closing < 0 ? sql.length : closing + match[0].length, sql.slice(after, closing < 0 ? sql.length : closing));
    return true;
  }
  function scanParameter() {
    const tail = sql.slice(cursor.offset);
    if (tail.startsWith("::") || tail.startsWith(":=")) {
      emit("symbol", cursor.offset + 2);
      return true;
    }
    if (tail.startsWith("@@")) {
      const system = /^@@[A-Za-z_][A-Za-z0-9_$]*/.exec(tail);
      if (system) {
        emit("word", cursor.offset + system[0].length);
        return true;
      }
    }
    if (dialect === "postgresql" && tail[0] === "?") {
      emit("symbol", cursor.offset + (/^[?][|&]/.test(tail) ? 2 : 1));
      return true;
    }
    const match = /^(?:\$\d+|\?\d*|:[A-Za-z_][A-Za-z0-9_]*|@[A-Za-z_][A-Za-z0-9_$]*)/.exec(tail) ?? (dialect === "sqlite" ? /^\$[A-Za-z_][A-Za-z0-9_]*/.exec(tail) : null);
    if (!match) return false;
    emit("parameter", cursor.offset + match[0].length);
    return true;
  }
  while (cursor.offset < sql.length) {
    const start = cursor.offset;
    const char = sql[start];
    if (/\s/.test(char)) {
      advance(start + 1);
      continue;
    }
    if (scanComment() || scanDollarString() || scanQuoted() || scanParameter()) continue;
    if (isWordStart(char)) {
      let end = start + 1;
      while (end < sql.length && isWordPart(sql[end])) end++;
      const word2 = sql.slice(start, end);
      if (word2.toUpperCase() === "DELIMITER" && !sql.slice(sql.lastIndexOf("\n", start - 1) + 1, start).trim()) {
        issue("DELIMITER_DIRECTIVE", "warning", "DELIMITER \xE9 uma diretiva de cliente; rotinas e seus delimitadores exigem revis\xE3o manual.");
      }
      emit("word", end);
      continue;
    }
    const number = /^(?:0[xX][\da-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(sql.slice(start));
    if (number) {
      emit("number", start + number[0].length);
      continue;
    }
    if (char === ")") {
      if (!openings.length) issue("UNBALANCED_PARENTHESES", "error", "Par\xEAntese de fechamento sem abertura correspondente.");
      else openings.pop();
      depth = Math.max(0, depth - 1);
    }
    if (char === "\0") issue("INVALID_CONTROL_CHARACTER", "error", "O SQL cont\xE9m caractere NUL.");
    const operator = /^(?:->>|#>>|->|#>|<=|>=|<>|!=|\|\||&&|@>|<@)/.exec(sql.slice(start));
    emit("symbol", start + (operator?.[0].length ?? 1));
    if (char === "(") {
      openings.push(tokens[tokens.length - 1].line);
      depth++;
    }
  }
  if (openings.length) issue("UNBALANCED_PARENTHESES", "error", `${openings.length} par\xEAntese(s) de abertura sem fechamento.`, openings[0]);
  return { tokens, issues };
}
function splitStatements(tokens, dialect) {
  const meaningful = tokens.filter((token) => token.kind !== "comment");
  const statements = [];
  let current = [];
  function finish() {
    if (!current.length) return;
    const first = current[0];
    const last = current[current.length - 1];
    statements.push({ tokens: current, start: first.start, end: last.end, startLine: first.line, endLine: last.line + (last.text.match(/\r\n|\r|\n/g)?.length ?? 0) });
    current = [];
  }
  for (let index = 0; index < meaningful.length; index++) {
    const token = meaningful[index];
    const go = dialect === "sqlserver" && token.kind === "word" && token.value.toUpperCase() === "GO" && token.depth === 0 && meaningful[index - 1]?.line !== token.line && meaningful[index + 1]?.line !== token.line;
    if (token.kind === "symbol" && token.value === ";" && token.depth === 0 || go) {
      finish();
      continue;
    }
    current.push(token);
  }
  finish();
  return statements;
}

// source/catalog.ts
var MAX_FILE_BYTES = 2 * 1024 * 1024;
var MAX_TOTAL_BYTES = 16 * 1024 * 1024;
var MAX_SQL_FILES = 500;
var MAX_DEPTH = 20;
var IGNORED_DIRECTORIES = /* @__PURE__ */ new Set([".git", "node_modules", "dist", "build", ".venv", ".sql-design"]);
var COLUMN_BOUNDARIES = /* @__PURE__ */ new Set(["CONSTRAINT", "DEFAULT", "NOT", "NULL", "PRIMARY", "UNIQUE", "REFERENCES", "CHECK", "GENERATED", "COLLATE", "IDENTITY", "AUTO_INCREMENT", "COMMENT", "AS"]);
var TABLE_CONSTRAINTS = /* @__PURE__ */ new Set(["CONSTRAINT", "PRIMARY", "FOREIGN", "UNIQUE", "CHECK", "EXCLUDE", "KEY", "INDEX", "FULLTEXT", "SPATIAL", "LIKE"]);
var OBJECT_KINDS = { TABLE: "table", VIEW: "view", INDEX: "index", SCHEMA: "schema", SEQUENCE: "sequence", TYPE: "type", FUNCTION: "routine", PROCEDURE: "routine", PROC: "routine", TRIGGER: "routine" };
var keyword = (token) => token?.kind === "word" ? token.value.toUpperCase() : "";
var isIdentifier = (token) => token?.kind === "word" || token?.kind === "identifier";
var posixPath = (value) => value.split(sep).join("/");
var lastLine = (token) => token.line + (token.text.match(/\r\n|\r|\n/g)?.length ?? 0);
var sourceRange = (file, tokens) => ({ file, startLine: tokens[0].line, endLine: lastLine(tokens[tokens.length - 1]) });
function getParentPaths(path) {
  const paths = [];
  let current = resolve(path);
  while (current !== parse(current).root) {
    paths.unshift(current);
    current = dirname(current);
  }
  return [current, ...paths];
}
async function getInputRoot(schemaPath) {
  const input = resolve(schemaPath);
  for (const path of getParentPaths(input)) {
    const info2 = await lstat(path);
    if (info2.isSymbolicLink()) throw new Error(`O caminho do esquema passa por um link simb\xF3lico: ${path}. Informe o caminho real.`);
  }
  const canonical = await realpath(input);
  const info = await lstat(canonical);
  if (!info.isDirectory() && !info.isFile()) throw new Error("O esquema deve ser um diret\xF3rio ou arquivo SQL comum.");
  if (info.isFile() && !canonical.toLowerCase().endsWith(".sql")) throw new Error("O arquivo do esquema deve ter a extens\xE3o .sql.");
  return { input: canonical, root: info.isDirectory() ? canonical : dirname(canonical), info };
}
async function getFiles(schemaPath) {
  const { root, input, info } = await getInputRoot(schemaPath);
  const files = [];
  const issues = [];
  let totalBytes = 0;
  const identities = /* @__PURE__ */ new Set();
  function addFile(absolute, fileInfo) {
    const path = posixPath(relative(root, absolute));
    if (!fileInfo.isFile()) throw new Error(`A entrada SQL n\xE3o \xE9 um arquivo comum: ${path}.`);
    if (fileInfo.size > MAX_FILE_BYTES) throw new Error(`O arquivo SQL ${path} excede o limite de 2 MiB. Gere um esquema somente com DDL.`);
    totalBytes += fileInfo.size;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error("O conjunto de arquivos SQL excede o limite de 16 MiB. Nenhum \xEDndice parcial foi produzido.");
    if (files.length >= MAX_SQL_FILES) throw new Error("O diret\xF3rio excede o limite de 500 arquivos SQL. Nenhum \xEDndice parcial foi produzido.");
    const identity = `${fileInfo.dev}:${fileInfo.ino}`;
    if (identities.has(identity)) throw new Error(`Dois caminhos SQL apontam para o mesmo arquivo: ${path}. Remova aliases/hard links do diret\xF3rio de entrada.`);
    identities.add(identity);
    files.push({ path, absolute, bytes: fileInfo.size, dev: fileInfo.dev, ino: fileInfo.ino });
  }
  async function visit(directory, depth) {
    if (depth > MAX_DEPTH) throw new Error("A \xE1rvore do esquema excede 20 n\xEDveis de diret\xF3rios. Informe um diret\xF3rio mais espec\xEDfico.");
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      const absolute = join(directory, entry.name);
      const path = posixPath(relative(root, absolute));
      const fileInfo = await lstat(absolute);
      if (fileInfo.isSymbolicLink()) {
        issues.push({ code: "SYMLINK_SKIPPED", severity: "warning", message: "Link simb\xF3lico ignorado; seu conte\xFAdo n\xE3o integra o \xEDndice.", file: path });
        continue;
      }
      if (fileInfo.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name.toLowerCase())) await visit(absolute, depth + 1);
      } else if (entry.name.toLowerCase().endsWith(".sql")) addFile(absolute, fileInfo);
    }
  }
  if (info.isFile()) addFile(input, info);
  else await visit(input, 0);
  if (!files.length) throw new Error("Nenhum arquivo .sql foi encontrado no caminho informado.");
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { root, files, issues };
}
function getOrderedFiles(files, order) {
  if (order === void 0) return files;
  if (!Array.isArray(order) || order.some((path) => typeof path !== "string")) throw new Error("A ordem deve ser um array JSON de caminhos relativos POSIX.");
  if (order.length !== files.length || new Set(order).size !== order.length) throw new Error("A ordem precisa listar cada arquivo SQL exatamente uma vez.");
  const lookup = new Map(files.map((file) => [file.path, file]));
  return order.map((path) => {
    if (!path || path.includes("\\") || isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.split("/").some((part) => !part || part === "." || part === "..")) throw new Error(`Caminho inv\xE1lido na ordem: ${path}. Use o caminho relativo POSIX exato, sem aliases.`);
    const file = lookup.get(path);
    if (!file) throw new Error(`O arquivo da ordem n\xE3o existe no invent\xE1rio SQL: ${path}.`);
    return file;
  });
}
async function readFileSafely(file) {
  for (const path of getParentPaths(file.absolute)) {
    if ((await lstat(path)).isSymbolicLink()) throw new Error(`Link simb\xF3lico detectado durante a leitura: ${file.path}.`);
  }
  const before = await lstat(file.absolute);
  if (!before.isFile() || before.isSymbolicLink() || before.dev !== file.dev || before.ino !== file.ino) throw new Error(`O arquivo SQL mudou durante a leitura: ${file.path}.`);
  const handle = await open(file.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== file.bytes) throw new Error(`O arquivo SQL mudou durante o invent\xE1rio: ${file.path}. Gere o \xEDndice novamente.`);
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
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally {
    await handle.close();
  }
}
function readName(tokens, start) {
  if (!isIdentifier(tokens[start])) return null;
  const name = [];
  const quoted = [];
  let next = start;
  while (isIdentifier(tokens[next])) {
    const token = tokens[next++];
    name.push(token.value);
    quoted.push(token.kind === "identifier");
    if (tokens[next]?.value !== "." || !isIdentifier(tokens[next + 1])) break;
    next++;
  }
  return { name, quoted, next };
}
function getListEnd(tokens, openIndex) {
  const opening = tokens[openIndex];
  if (opening?.kind !== "symbol" || opening.value !== "(") return -1;
  return tokens.findIndex((token, index) => index > openIndex && token.kind === "symbol" && token.value === ")" && token.depth === opening.depth);
}
function getNameList(tokens, openIndex) {
  const end = getListEnd(tokens, openIndex);
  if (end < 0) return [];
  const inner = tokens.slice(openIndex + 1, end);
  if (!inner.length || inner.length % 2 === 0 || inner.some((token, index) => index % 2 === 0 ? !isIdentifier(token) : token.kind !== "symbol" || token.value !== ",")) return [];
  return inner.filter(isIdentifier).map((token) => token.value);
}
function splitTableItems(tokens, openIndex) {
  const end = getListEnd(tokens, openIndex);
  if (end < 0) return [];
  const parts = [];
  let current = [];
  const depth = tokens[openIndex].depth + 1;
  for (const token of tokens.slice(openIndex + 1, end)) {
    if (token.kind === "symbol" && token.value === "," && token.depth === depth) {
      if (current.length) parts.push(current);
      current = [];
    } else current.push(token);
  }
  if (current.length) parts.push(current);
  return parts;
}
function getColumn(file, tokens) {
  if (!isIdentifier(tokens[0]) || TABLE_CONSTRAINTS.has(keyword(tokens[0]))) return null;
  const constraintIndex = tokens.findIndex((token, index) => index > 0 && token.depth === tokens[0].depth && COLUMN_BOUNDARIES.has(keyword(token)));
  const typeTokens = tokens.slice(1, constraintIndex < 0 ? void 0 : constraintIndex);
  const dataType = typeTokens.map((token) => token.text).join(" ").replace(/\s*([().\[\]])\s*/g, "$1").replace(/\s*,\s*/g, ", ");
  const depth = tokens[0].depth;
  const primaryKey = tokens.some((token, index) => token.depth === depth && keyword(token) === "PRIMARY" && keyword(tokens[index + 1]) === "KEY");
  const expressionIndex = tokens.findIndex((token) => token.depth === depth && ["DEFAULT", "GENERATED", "CHECK", "AS"].includes(keyword(token)));
  const declaration = tokens.slice(0, expressionIndex < 0 ? void 0 : expressionIndex);
  const notNull = declaration.some((token, index) => token.depth === depth && keyword(token) === "NOT" && keyword(declaration[index + 1]) === "NULL");
  const explicitNull = declaration.some((token, index) => token.depth === depth && keyword(token) === "NULL" && keyword(declaration[index - 1]) !== "NOT");
  return { name: tokens[0].value, quoted: tokens[0].kind === "identifier", dataType: dataType || "(tipo/express\xE3o a confirmar)", nullable: notNull ? false : explicitNull ? true : null, primaryKey, source: sourceRange(file, tokens) };
}
function getForeignKey(file, tokens, column) {
  const referenceIndex = tokens.findIndex((token) => token.depth === tokens[0].depth && keyword(token) === "REFERENCES");
  if (referenceIndex < 0) return null;
  const target = readName(tokens, referenceIndex + 1);
  if (!target) return null;
  const foreignIndex = tokens.findIndex((token, index) => keyword(token) === "FOREIGN" && keyword(tokens[index + 1]) === "KEY");
  const columns = foreignIndex >= 0 ? getNameList(tokens, foreignIndex + 2) : column ? [column.name] : [];
  return { columns, target: target.name, targetColumns: getNameList(tokens, target.next), source: sourceRange(file, tokens) };
}
function getObjectHeader(tokens) {
  const command = keyword(tokens[0]);
  if (!["CREATE", "ALTER", "DROP"].includes(command)) return null;
  let index = 1;
  if (command === "CREATE" && keyword(tokens[index]) === "OR" && ["REPLACE", "ALTER"].includes(keyword(tokens[index + 1]))) index += 2;
  const modifiers = /* @__PURE__ */ new Set(["GLOBAL", "LOCAL", "TEMP", "TEMPORARY", "UNLOGGED", "UNIQUE", "CLUSTERED", "NONCLUSTERED", "COLUMNSTORE", "MATERIALIZED", "EXTERNAL", "VIRTUAL"]);
  while (modifiers.has(keyword(tokens[index]))) index++;
  const kind = OBJECT_KINDS[keyword(tokens[index])];
  if (!kind) return null;
  index++;
  if (["CONCURRENTLY", "ONLY"].includes(keyword(tokens[index]))) index++;
  if (keyword(tokens[index]) === "IF") {
    index++;
    if (keyword(tokens[index]) === "NOT") index++;
    if (keyword(tokens[index]) !== "EXISTS") return null;
    index++;
  }
  if (keyword(tokens[index]) === "ONLY") index++;
  if (kind === "schema" && keyword(tokens[index]) === "AUTHORIZATION") return null;
  const named = readName(tokens, index);
  return named ? { kind, operation: command.toLowerCase(), named } : null;
}
function getObjects(file, statement, issues) {
  const tokens = statement.tokens;
  const header = getObjectHeader(tokens);
  if (!header) return [];
  const source = sourceRange(file, tokens);
  const result = { kind: header.kind, operation: header.operation, name: header.named.name, quoted: header.named.quoted, source, columns: [], references: [], complete: false };
  if (tokens.slice(header.named.next).some((token) => token.depth === 0 && ["CREATE", "ALTER", "DROP"].includes(keyword(token)))) {
    issues.push({ code: "COMPOUND_DDL_UNRESOLVED", severity: "warning", message: "H\xE1 DDL adicional neste bloco, rotina ou batch. Sua estrutura n\xE3o foi resolvida; consulte todo o trecho SQL.", file, line: source.startLine });
  }
  if (header.operation !== "create") {
    issues.push({ code: "SCHEMA_MUTATION", severity: "warning", message: `${header.operation.toUpperCase()} ${header.kind.toUpperCase()} exige reconciliar o estado final; o \xEDndice n\xE3o aplica essa mudan\xE7a.`, file, line: source.startLine });
    const reference = getForeignKey(file, tokens);
    if (reference) result.references.push(reference);
  }
  if (header.kind === "table" && header.operation === "create") {
    const items = splitTableItems(tokens, header.named.next);
    if (!items.length) issues.push({ code: "TABLE_COLUMNS_UNRESOLVED", severity: "warning", message: "As colunas desta tabela n\xE3o foram extra\xEDdas; revise formas AS SELECT, LIKE, USING, heran\xE7a ou DDL incompleto.", file, line: source.startLine });
    const primaryNames = [];
    for (const item of items) {
      const column = getColumn(file, item);
      if (column) result.columns.push(column);
      const reference = getForeignKey(file, item, column);
      if (reference) result.references.push(reference);
      if (!column) {
        const keyIndex = item.findIndex((token, index) => keyword(token) === "PRIMARY" && keyword(item[index + 1]) === "KEY");
        if (keyIndex >= 0) primaryNames.push(...getNameList(item, keyIndex + 2));
      }
    }
    for (const column of result.columns) if (primaryNames.includes(column.name)) column.primaryKey = true;
  }
  if (header.kind === "routine") issues.push({ code: "ROUTINE_BODY_UNRESOLVED", severity: "warning", message: "Rotina/trigger indexado somente por nome e origem; efeitos e corpo exigem leitura manual.", file, line: source.startLine });
  if (header.kind === "view") issues.push({ code: "VIEW_SHAPE_UNRESOLVED", severity: "warning", message: "A forma e as depend\xEAncias da view exigem leitura da defini\xE7\xE3o SQL; n\xE3o foram inferidas pelo \xEDndice.", file, line: source.startLine });
  if (header.operation === "drop" && tokens[header.named.next]?.value === ",") {
    issues.push({ code: "MULTI_OBJECT_DROP", severity: "warning", message: "DROP de m\xFAltiplos objetos: somente o primeiro nome est\xE1 indexado. Leia todos os alvos no SQL.", file, line: source.startLine });
  }
  return [result];
}
function getStatementIssue(file, statement, objects) {
  const tokens = statement.tokens;
  const command = keyword(tokens[0]);
  if (["EXEC", "EXECUTE", "DO", "PREPARE", "CALL"].includes(command)) return { code: "DYNAMIC_SQL_UNRESOLVED", severity: "warning", message: "SQL din\xE2mico ou chamada de rotina n\xE3o foi resolvido pelo \xEDndice.", file, line: statement.startLine };
  if (command === "SET" && tokens.some((token) => ["SEARCH_PATH", "SQL_MODE"].includes(keyword(token))) || command === "USE") return { code: "NAMESPACE_CONTEXT", severity: "warning", message: "Configura\xE7\xE3o de namespace/modo SQL afeta a interpreta\xE7\xE3o; o \xEDndice n\xE3o aplica estado de sess\xE3o.", file, line: statement.startLine };
  if (["CREATE", "ALTER", "DROP"].includes(command) && !objects.length) return { code: "DDL_UNRESOLVED", severity: "warning", message: `${command} n\xE3o reconhecido pelo \xEDndice parcial; leia este trecho no arquivo de origem.`, file, line: statement.startLine };
  if (!objects.length && !["BEGIN", "COMMIT", "ROLLBACK", "END", "SET", "PRAGMA", "DELIMITER", "USE"].includes(command)) return { code: "NON_SCHEMA_STATEMENT", severity: "info", message: `Instru\xE7\xE3o ${command || "n\xE3o classificada"} n\xE3o catalogada como defini\xE7\xE3o. Seu conte\xFAdo n\xE3o foi copiado para o \xEDndice.`, file, line: statement.startLine };
  return null;
}
function getDuplicateIssues(objects) {
  const seen = /* @__PURE__ */ new Set();
  const issues = [];
  for (const object of objects.filter((item) => item.operation === "create")) {
    const key = JSON.stringify([object.kind, object.name.map((name, index) => object.quoted[index] ? name : name.toLowerCase())]);
    if (seen.has(key)) issues.push({ code: "DUPLICATE_DEFINITION", severity: "warning", message: "Defini\xE7\xE3o repetida de objeto; confirme snapshot, vers\xF5es e ordem de migrations antes de escrever a query.", file: object.source.file, line: object.source.startLine });
    seen.add(key);
  }
  return issues;
}
async function getSchemaCatalog(options) {
  if (!options.schemaPath || typeof options.schemaPath !== "string") throw new Error("Informe o arquivo ou diret\xF3rio do esquema.");
  if (options.dialect && !["postgresql", "mysql", "sqlite", "sqlserver"].includes(options.dialect)) throw new Error("Dialeto inv\xE1lido.");
  if (options.mode && !["snapshot", "migrations"].includes(options.mode)) throw new Error("Modo de esquema inv\xE1lido. Use snapshot ou migrations.");
  const scan = await getFiles(options.schemaPath);
  const ordered = getOrderedFiles(scan.files, options.order);
  const files = [];
  const objects = [];
  const issues = [...scan.issues];
  for (const file of ordered) {
    let sql;
    try {
      sql = await readFileSafely(file);
    } catch (error) {
      throw new Error(`N\xE3o foi poss\xEDvel ler ${file.path} como UTF-8 est\xE1vel: ${error instanceof Error ? error.message : String(error)}`);
    }
    files.push({ path: file.path, sha256: createHash("sha256").update(sql, "utf8").digest("hex"), bytes: file.bytes, lines: sql.split(/\r\n|\r|\n/).length });
    const lexed = lexSQL(sql, options.dialect);
    issues.push(...lexed.issues.map((issue) => ({ ...issue, file: file.path })));
    const nonSchema = /* @__PURE__ */ new Map();
    for (const statement of splitStatements(lexed.tokens, options.dialect)) {
      const found = getObjects(file.path, statement, issues);
      objects.push(...found);
      const issue = getStatementIssue(file.path, statement, found);
      if (issue?.code === "NON_SCHEMA_STATEMENT") {
        const previous = nonSchema.get(issue.message);
        if (previous) previous.count++;
        else nonSchema.set(issue.message, { ...issue, count: 1 });
      } else if (issue) issues.push(issue);
    }
    for (const { count, ...issue } of nonSchema.values()) issues.push({ ...issue, message: `${issue.message} Ocorr\xEAncias neste arquivo: ${count}.` });
  }
  issues.push(...getDuplicateIssues(objects));
  const mode = options.mode ?? "snapshot";
  if (mode === "migrations") issues.push({ code: options.order ? "MIGRATION_STATE_UNRESOLVED" : "MIGRATION_ORDER_UNRESOLVED", severity: "warning", message: options.order ? "A ordem expl\xEDcita foi preservada, mas migrations n\xE3o foram aplicadas nem reconciliadas como schema efetivo." : "A ordem lexical \xE9 somente invent\xE1rio; confirme a ordem do runner e o estado efetivo das migrations." });
  if (!objects.some((object) => object.kind === "table" || object.kind === "view")) issues.push({ code: "NO_TABLE_DEFINITIONS", severity: "warning", message: "Nenhuma tabela ou view foi identificada. Revise as fontes e os trechos opacos antes de gerar consultas." });
  if (!options.dialect) issues.push({ code: "DIALECT_UNCONFIRMED", severity: "warning", message: "O dialeto n\xE3o foi confirmado; quoting, tipos e sintaxe devem ser resolvidos a partir do projeto." });
  return { version: 1, kind: "sql-schema-index", root: scan.root, dialect: options.dialect ?? null, mode, fileOrder: options.order ? "explicit" : "lexical-inventory", files, objects, issues, coverage: { authoritative: false, requiresManualReview: true, reason: "\xCDndice lexical parcial com fontes e hashes. N\xE3o aplica DDL, n\xE3o resolve migrations/views/rotinas e n\xE3o substitui a leitura dos SQLs nem a valida\xE7\xE3o no banco." } };
}

// source/review.ts
import { createHash as createHash2 } from "node:crypto";
var COMMANDS = /* @__PURE__ */ new Set(["SELECT", "UPDATE", "DELETE", "INSERT", "REPLACE", "MERGE", "CREATE", "ALTER", "DROP", "TRUNCATE", "CALL", "EXEC", "EXECUTE", "DO", "COPY", "GRANT", "REVOKE", "SET", "PRAGMA", "ATTACH", "DETACH", "VACUUM", "REINDEX", "ANALYZE", "EXPLAIN", "BEGIN", "START", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE", "DECLARE", "VALUES", "SHOW", "DESCRIBE", "USE"]);
var WRITES = /* @__PURE__ */ new Set(["UPDATE", "DELETE", "INSERT", "REPLACE", "MERGE", "CREATE", "ALTER", "DROP", "TRUNCATE", "CALL", "EXEC", "EXECUTE", "DO", "COPY", "GRANT", "REVOKE", "SET", "PRAGMA", "ATTACH", "DETACH", "VACUUM", "REINDEX"]);
var OPAQUE = /* @__PURE__ */ new Set(["CALL", "EXEC", "EXECUTE", "DO"]);
var ALIAS_STOP = /* @__PURE__ */ new Set([...COMMANDS, "WHERE", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "FULL", "CROSS", "NATURAL", "ON", "USING", "GROUP", "ORDER", "HAVING", "LIMIT", "OFFSET", "FETCH", "RETURNING", "OUTPUT", "UNION", "INTERSECT", "EXCEPT", "WINDOW", "FOR", "WITH", "WHEN", "THEN", "ELSE", "AS", "TABLESAMPLE", "PARTITION"]);
var LIMITATIONS = [
  "Revis\xE3o lexical offline: n\xE3o executa SQL e n\xE3o comprova sintaxe, plano, resultado, permiss\xF5es ou compatibilidade com uma vers\xE3o do servidor.",
  "A presen\xE7a de WHERE n\xE3o comprova seletividade, isolamento de tenant ou equival\xEAncia com uma consulta de pr\xE9via. Revise valores, joins e cardinalidade.",
  "O cat\xE1logo \xE9 um \xEDndice parcial de fontes; n\xE3o resolve migrations, search_path, collation, objetos tempor\xE1rios, views din\xE2micas ou todas as refer\xEAncias de coluna.",
  "SELECT pode chamar fun\xE7\xF5es com efeitos; triggers, procedures e efeitos externos n\xE3o s\xE3o determinados por esta an\xE1lise.",
  "Metadados de par\xE2metros documentam bindings esperados. Exemplos n\xE3o s\xE3o valores executados, e tipos SQL n\xE3o s\xE3o verificados contra um banco."
];
var word = (token) => token?.kind === "word" ? token.value.toUpperCase() : "";
var symbol = (token, value) => token?.kind === "symbol" && token.text === value;
var isName = (token) => !!token && ["word", "identifier"].includes(token.kind);
var record = (value) => !!value && typeof value === "object" && !Array.isArray(value);
var positivePosition = (value) => Number.isSafeInteger(value) && Number(value) > 0;
function getHead(tokens, start, end, depth) {
  const index = tokens.findIndex((token, i) => i >= start && i < end && token.depth === depth && token.kind !== "comment");
  if (index < 0) return -1;
  if (word(tokens[index]) !== "WITH") return COMMANDS.has(word(tokens[index])) ? index : -1;
  for (let i = index + 1; i < end; i++) if (tokens[i].depth === depth && COMMANDS.has(word(tokens[i]))) return i;
  return -1;
}
function getScopes(tokens) {
  const scopes = [{ start: 0, end: tokens.length, depth: 0, head: getHead(tokens, 0, tokens.length, 0) }];
  const stack = [];
  for (let i = 0; i < tokens.length; i++) {
    if (symbol(tokens[i], "(")) stack.push(i);
    if (!symbol(tokens[i], ")")) continue;
    const start = stack.pop();
    if (start === void 0) continue;
    const depth = tokens[start].depth + 1;
    const head = getHead(tokens, start + 1, i, depth);
    if (head >= 0) scopes.push({ start: start + 1, end: i, depth, head });
  }
  const main2 = scopes[0];
  if (main2.head >= 0 && word(tokens[main2.head]) === "EXPLAIN") {
    const head = tokens.findIndex((token, index) => index > main2.head && token.depth === 0 && ["SELECT", "UPDATE", "DELETE", "INSERT", "MERGE", "REPLACE"].includes(word(token)));
    if (head >= 0) scopes.push({ ...main2, head });
  }
  return scopes.filter((scope) => scope.head >= 0);
}
function reviewUnsegmentedWrites(tokens, scopes, ordinal, add) {
  const added = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!["UPDATE", "DELETE", "SELECT"].includes(word(tokens[i])) || scopes.some((scope) => scope.head === i)) continue;
    const owner = [...scopes, ...added].filter((scope) => scope.depth === tokens[i].depth && scope.head < i && scope.end > i).sort((a, b) => b.head - a.head)[0];
    const ownerCommand = owner ? word(tokens[owner.head]) : "";
    if (word(tokens[i]) === "SELECT" && !["UPDATE", "DELETE"].includes(ownerCommand)) continue;
    if (word(tokens[i - 1]) === "FOR" || word(tokens[i - 1]) === "KEY" && word(tokens[i - 2]) === "NO" && word(tokens[i - 3]) === "FOR") continue;
    if (ownerCommand === "INSERT" && (word(tokens[i - 1]) === "DO" || word(tokens[i - 1]) === "KEY" && word(tokens[i - 2]) === "DUPLICATE" && word(tokens[i - 3]) === "ON")) continue;
    if (["MERGE", "CREATE", "ALTER", "DROP"].includes(ownerCommand)) continue;
    add("UNSEGMENTED_SQL", "error", "H\xE1 escrita fora de uma instru\xE7\xE3o isolada reconhecida. Separe cada comando com ponto e v\xEDrgula e revise blocos/controle de fluxo no dialeto.", tokens[i], ordinal);
    added.push({ start: i, end: tokens.length, depth: tokens[i].depth, head: i });
  }
  scopes.push(...added);
  for (const scope of scopes) {
    const following = scopes.filter((candidate) => candidate.depth === scope.depth && candidate.head > scope.head && candidate.head < scope.end).sort((a, b) => a.head - b.head)[0];
    if (following && word(tokens[scope.head]) !== "EXPLAIN") scope.end = following.head;
  }
}
function stripParens(tokens) {
  let result = tokens;
  while (symbol(result[0], "(") && symbol(result.at(-1), ")")) {
    let depth = 0;
    const closesEarly = result.some((token, index) => {
      if (symbol(token, "(")) depth++;
      if (symbol(token, ")")) depth--;
      return depth === 0 && index < result.length - 1;
    });
    if (closesEarly) break;
    result = result.slice(1, -1);
  }
  return result;
}
function splitBoolean(tokens, operator) {
  const output = [];
  let depth = 0, start = 0;
  tokens.forEach((token, index) => {
    if (symbol(token, "(")) depth++;
    if (symbol(token, ")")) depth--;
    if (depth === 0 && word(token) === operator) {
      output.push(tokens.slice(start, index));
      start = index + 1;
    }
  });
  output.push(tokens.slice(start));
  return output;
}
function isTautology(input, dialect) {
  const tokens = stripParens(input);
  const alternatives = splitBoolean(tokens, "OR");
  if (alternatives.length > 1) return alternatives.some((part) => isTautology(part, dialect));
  const terms = splitBoolean(tokens, "AND");
  if (terms.length > 1) return terms.every((part) => isTautology(part, dialect));
  if (tokens.length === 1 && word(tokens[0]) === "TRUE") return true;
  if (tokens.length === 2 && word(tokens[0]) === "NOT" && word(tokens[1]) === "FALSE") return true;
  if (tokens.length === 1 && ["mysql", "sqlite"].includes(dialect) && tokens[0].kind === "number") return Number.isFinite(Number(tokens[0].value)) && Number(tokens[0].value) !== 0;
  return tokens.length === 3 && symbol(tokens[1], "=") && ["number", "string"].includes(tokens[0].kind) && tokens[0].kind === tokens[2].kind && tokens[0].text === tokens[2].text;
}
function reviewWrite(tokens, scope, dialect, allowAllRows, ordinal, add) {
  const operation = word(tokens[scope.head]);
  const local = tokens.slice(scope.head + 1, scope.end);
  const whereIndex = local.findIndex((token) => token.depth === scope.depth && word(token) === "WHERE");
  const where = local[whereIndex];
  if (!where) add(allowAllRows ? "ALL_ROWS_EXPLICIT" : "WRITE_WITHOUT_WHERE", allowAllRows ? "warning" : "error", allowAllRows ? `${operation} sem WHERE: --allow-all-rows registra inten\xE7\xE3o de todas as linhas, mas n\xE3o autoriza execu\xE7\xE3o nem limita efeitos indiretos.` : `${operation} n\xE3o tem WHERE no escopo da pr\xF3pria escrita. Um filtro dentro de subconsulta/CTE n\xE3o limita esta opera\xE7\xE3o.`, tokens[scope.head], ordinal);
  else {
    const after = local.slice(whereIndex + 1);
    const ending = after.findIndex((token) => token.depth === scope.depth && ["RETURNING", "OUTPUT", "ORDER", "LIMIT", "OPTION"].includes(word(token)));
    const predicate = after.slice(0, ending < 0 ? void 0 : ending).filter((token) => !symbol(token, ";"));
    if (!predicate.length) add("EMPTY_WHERE", "error", "WHERE sem predicado: complete o filtro antes de entregar a query.", where, ordinal);
    else if (isTautology(predicate, dialect)) add("TAUTOLOGICAL_WHERE", "error", "O filtro \xE9 trivialmente verdadeiro nas formas reconhecidas. Ele n\xE3o restringe o conjunto de linhas.", where, ordinal);
  }
  const sameDepth = local.filter((token) => token.depth === scope.depth);
  if (sameDepth.some((token) => ["JOIN", "USING"].includes(word(token))) || operation === "UPDATE" && sameDepth.some((token) => word(token) === "FROM") || operation === "DELETE" && word(local[0]) !== "FROM") add("JOINED_WRITE_REVIEW", "warning", "Escrita com alias, JOIN, FROM ou USING: confira tabela-alvo, multiplicidade e correspond\xEAncia exata da pr\xE9via por chave prim\xE1ria.", tokens[scope.head], ordinal);
  return !!where;
}
function reviewScope(tokens, scope, dialect, ordinal, allowAllRows, add) {
  const head = tokens[scope.head], command = word(head);
  const local = tokens.slice(scope.head, scope.end);
  const top = local.filter((token) => token.depth === scope.depth);
  if (["UPDATE", "DELETE"].includes(command)) reviewWrite(tokens, scope, dialect, allowAllRows, ordinal, add);
  if (OPAQUE.has(command)) add("OPAQUE_EXECUTION", "error", `${command} pode executar SQL ou rotinas n\xE3o vis\xEDveis. Leia o corpo chamado e fa\xE7a revis\xE3o espec\xEDfica; este auditor n\xE3o certifica SQL din\xE2mico.`, head, ordinal);
  if (["DROP", "TRUNCATE", "ALTER", "CREATE", "GRANT", "REVOKE"].includes(command)) add("DDL_OR_PRIVILEGE_REVIEW", "warning", `${command} altera estrutura, privil\xE9gios ou conjuntos inteiros. Revise o escopo e a sem\xE2ntica transacional do dialeto.`, head, ordinal);
  if (["CREATE", "ALTER"].includes(command) && top.slice(1, 5).some((token) => ["FUNCTION", "PROCEDURE", "TRIGGER", "EVENT"].includes(word(token)))) add("ROUTINE_BODY_REVIEW", "error", "A defini\xE7\xE3o cont\xE9m uma rotina, trigger ou evento. O corpo e seus efeitos precisam de an\xE1lise espec\xEDfica e n\xE3o s\xE3o validados pelo auditor de queries.", head, ordinal);
  if (["MERGE", "REPLACE"].includes(command)) add("COMPLEX_WRITE_REVIEW", "warning", `${command} exige revis\xE3o espec\xEDfica de conflitos, branches, cardinalidade e efeitos de exclus\xE3o/inser\xE7\xE3o. N\xE3o foi analisado como UPDATE simples.`, head, ordinal);
  if (["COPY", "ATTACH", "DETACH", "PRAGMA", "VACUUM", "REINDEX", "SET", "USE"].includes(command)) add("SESSION_OR_EXTERNAL_EFFECT", "warning", `${command} pode mudar estado da sess\xE3o, acessar arquivos ou realizar efeitos fora de uma consulta comum.`, head, ordinal);
  if (["COMMIT", "END"].includes(command)) add("COMMIT_PRESENT", "warning", "H\xE1 encerramento com possibilidade de commit. A revis\xE3o offline n\xE3o \xE9 aprova\xE7\xE3o para confirmar altera\xE7\xF5es.", head, ordinal);
  if (command === "EXPLAIN" && local.some((token) => ["ANALYZE", "ANALYSE"].includes(word(token)))) add("EXPLAIN_ANALYZE_EXECUTES", "warning", "Confira a op\xE7\xE3o ANALYZE: quando ativada, executa a instru\xE7\xE3o analisada, inclusive escritas. N\xE3o a trate como simples pr\xE9via.", head, ordinal);
  if (command !== "SELECT") return;
  if (top.some((token) => word(token) === "INTO")) add("SELECT_INTO_EFFECT", "warning", "SELECT INTO pode criar/preencher objeto, atribuir vari\xE1vel ou exportar dados conforme o dialeto. Revise seu destino e efeitos.", head, ordinal);
  if (top.some((token) => word(token) === "OFFSET") && !top.some((token, i) => word(token) === "ORDER" && word(top[i + 1]) === "BY")) add("UNORDERED_PAGINATION", "warning", "Pagina\xE7\xE3o com OFFSET sem ORDER BY identificado: defina ordena\xE7\xE3o est\xE1vel com desempate \xFAnico.", head, ordinal);
  const projection = top.slice(1, top.findIndex((token) => word(token) === "FROM") < 0 ? void 0 : top.findIndex((token) => word(token) === "FROM"));
  if (projection.some((token, i) => symbol(token, "*") && (i === 0 || ["DISTINCT", "ALL"].includes(word(projection[i - 1])) || symbol(projection[i - 1], ",") || symbol(projection[i - 1], ".")))) add("WILDCARD_PROJECTION", "warning", "Proje\xE7\xE3o com *: confirme se todas as colunas s\xE3o necess\xE1rias e evite expor campos sens\xEDveis ou depender de altera\xE7\xF5es de schema.", head, ordinal);
}
function getLocalVariables(tokens, dialect, add) {
  const locals = /* @__PURE__ */ new Set();
  if (dialect !== "sqlserver") return locals;
  tokens.forEach((token, index) => {
    if (word(token) !== "DECLARE") return;
    add("LOCAL_VARIABLES_REVIEW", "warning", "Vari\xE1veis DECLARE foram separadas dos bindings externos; escopo entre batches e tipos precisam de revis\xE3o SQL Server.", token);
    for (let i = index + 1; i < tokens.length && !symbol(tokens[i], ";"); i++) {
      if (tokens[i].depth === token.depth && (COMMANDS.has(word(tokens[i])) || word(tokens[i]) === "GO")) break;
      if (tokens[i].depth !== token.depth || tokens[i].kind !== "parameter" || !/^@[A-Za-z_]/.test(tokens[i].text)) continue;
      if (i === index + 1 || symbol(tokens[i - 1], ",")) locals.add(tokens[i].text);
    }
  });
  return locals;
}
function getBindings(tokens, dialect, add) {
  const locals = getLocalVariables(tokens, dialect, add);
  const bindings = [];
  let position = 0;
  for (const token of tokens.filter((item) => item.kind === "parameter")) {
    const raw = token.text;
    if (locals.has(raw) || raw.startsWith("@@")) continue;
    if (dialect === "mysql" && raw.startsWith("@")) {
      add("MYSQL_SESSION_VARIABLE", "warning", `${raw} \xE9 vari\xE1vel de sess\xE3o MySQL, n\xE3o placeholder de prepared statement.`, token);
      continue;
    }
    if (dialect === "postgresql" && /^\$\d+$/.test(raw)) bindings.push({ raw, key: String(Number(raw.slice(1))), style: "positional", token });
    else if (dialect === "mysql" && raw === "?") bindings.push({ raw, key: String(++position), style: "positional", token });
    else if (dialect === "sqlite" && /^\?\d*$/.test(raw)) {
      const index = raw.length === 1 ? position + 1 : Number(raw.slice(1));
      position = Math.max(position, index);
      bindings.push({ raw, key: String(index), style: "positional", token });
    } else if (dialect === "sqlite" && /^[:@$][A-Za-z_][A-Za-z0-9_]*$/.test(raw)) bindings.push({ raw, key: raw.slice(1), style: "named", token });
    else if (dialect === "sqlserver" && /^@[A-Za-z_][A-Za-z0-9_]*$/.test(raw)) bindings.push({ raw, key: raw.slice(1), style: "named", token });
    else add("PARAMETER_STYLE", "error", `Placeholder ${raw} n\xE3o pertence ao formato nativo adotado para ${dialect}. Ajuste o binding ou documente um adaptador espec\xEDfico.`, token);
  }
  for (const binding of bindings) if (binding.style === "positional" && !positivePosition(Number(binding.key))) add("PARAMETER_POSITION", "error", `${binding.raw} precisa indicar uma posi\xE7\xE3o inteira positiva.`, binding.token);
  const styles = new Set(bindings.map((binding) => binding.style));
  if (styles.size > 1) add("MIXED_PARAMETER_STYLES", "error", "N\xE3o misture bindings nomeados e posicionais no mesmo arquivo. Separe as consultas ou padronize o contrato.");
  if (dialect === "postgresql") {
    const positions = [...new Set(bindings.map((binding) => Number(binding.key)))].sort((a, b) => a - b);
    if (positions.some((value, index) => value !== index + 1)) add("PARAMETER_GAP", "error", "Use par\xE2metros PostgreSQL cont\xEDguos desde $1; posi\xE7\xF5es ausentes deixam o contrato de bindings incompleto.");
  }
  if (dialect === "sqlite") {
    for (const key of new Set(bindings.filter((binding) => binding.style === "named").map((binding) => binding.key))) {
      if (new Set(bindings.filter((binding) => binding.key === key).map((binding) => binding.raw)).size > 1) add("AMBIGUOUS_PARAMETER_PREFIX", "error", `O nome ${key} aparece com prefixos SQLite diferentes. Padronize o placeholder para evitar slots amb\xEDguos.`);
    }
  }
  return bindings;
}
function checkParameter(item, index, style, add) {
  const label = `Par\xE2metro ${index + 1}`;
  if (!record(item)) {
    add("PARAMETERS_INVALID", "error", `${label} deve ser um objeto.`);
    return false;
  }
  let valid = true;
  const error = (message) => {
    valid = false;
    add("PARAMETERS_INVALID", "error", `${label}: ${message}`);
  };
  if (Object.keys(item).some((key) => !["name", "position", "sqlType", "required", "nullable", "description", "example"].includes(key))) error("propriedade desconhecida. Valores reais de execu\xE7\xE3o n\xE3o pertencem a este manifesto.");
  if (item.name !== void 0 && (typeof item.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.name))) error("name deve ser identificador sem prefixo :/@/$, quando informado.");
  if (style === "named" && (typeof item.name !== "string" || item.position !== void 0)) error("style named exige name e n\xE3o aceita position.");
  if (style === "positional" && !positivePosition(item.position)) error("style positional exige position inteiro, come\xE7ando em 1.");
  if (typeof item.sqlType !== "string" || !item.sqlType.trim() || item.sqlType.length > 200) error("informe sqlType n\xE3o vazio, com at\xE9 200 caracteres.");
  if (typeof item.description !== "string" || !item.description.trim() || item.description.length > 2e3) error("informe description n\xE3o vazia, com at\xE9 2000 caracteres.");
  if (typeof item.required !== "boolean" || typeof item.nullable !== "boolean") error("required e nullable devem ser booleanos.");
  if (item.example !== void 0 && item.example !== null && !["string", "number", "boolean"].includes(typeof item.example)) error("example deve ser literal simples ou null.");
  if (typeof item.example === "number" && !Number.isFinite(item.example)) error("example num\xE9rico deve ser finito.");
  if (item.example === null && item.nullable === false) error("example null contradiz nullable=false.");
  return valid;
}
function getManifest(input, dialect, add) {
  if (!record(input) || input.version !== 1 || !["named", "positional"].includes(String(input.style)) || !Array.isArray(input.parameters)) {
    add("PARAMETERS_INVALID", "error", "O manifesto exige version:1, dialect, style named/positional e parameters como lista.");
    return null;
  }
  if (Object.keys(input).some((key) => !["version", "dialect", "style", "parameters"].includes(key))) add("PARAMETERS_INVALID", "error", "O manifesto cont\xE9m propriedades desconhecidas.");
  if (input.dialect !== dialect) add("PARAMETERS_DIALECT", "error", "O dialeto do manifesto n\xE3o corresponde ao SQL revisado.");
  if (["postgresql", "mysql"].includes(dialect) && input.style !== "positional" || dialect === "sqlserver" && input.style !== "named") add("PARAMETERS_STYLE", "error", `O formato de binding declarado n\xE3o corresponde ao formato nativo de ${dialect}.`);
  const valid = input.parameters.map((item, index) => checkParameter(item, index, String(input.style), add)).every(Boolean);
  return valid ? input : null;
}
function reviewManifest(input, dialect, bindings, add) {
  if (input === void 0) {
    if (bindings.length) add("PARAMETERS_UNDOCUMENTED", "warning", "H\xE1 placeholders sem manifesto de par\xE2metros. Documente ordem/nome, tipo, nulidade e significado antes da entrega.");
    return;
  }
  const manifest = getManifest(input, dialect, add);
  if (!manifest) return;
  const declared = /* @__PURE__ */ new Set();
  for (const parameter of manifest.parameters) {
    const key = manifest.style === "named" ? parameter.name : String(parameter.position);
    if (declared.has(key)) add("DUPLICATE_PARAMETER", "error", `Binding ${key} est\xE1 repetido no manifesto.`);
    declared.add(key);
  }
  const used = new Set(bindings.map((binding) => binding.key));
  if (bindings.some((binding) => binding.style !== manifest.style)) add("PARAMETERS_STYLE", "error", "O estilo do manifesto n\xE3o corresponde aos placeholders encontrados.");
  for (const key of used) if (!declared.has(key)) add("MISSING_PARAMETER", "error", `Falta documentar o binding ${key} no manifesto.`);
  for (const key of declared) if (!used.has(key)) add("UNUSED_PARAMETER", "warning", `O binding ${key} est\xE1 documentado, mas n\xE3o \xE9 usado neste arquivo SQL.`);
}
function getName(tokens, start) {
  if (!isName(tokens[start])) return null;
  const names = [tokens[start].value], quoted = [tokens[start].kind === "identifier"];
  let end = start + 1;
  while (symbol(tokens[end], ".") && isName(tokens[end + 1])) {
    names.push(tokens[end + 1].value);
    quoted.push(tokens[end + 1].kind === "identifier");
    end += 2;
  }
  return { names, quoted, end };
}
function getCteNames(tokens, dialect) {
  const names = /* @__PURE__ */ new Set();
  tokens.forEach((token, index) => {
    if (word(token) !== "WITH") return;
    let cursor = index + 1;
    if (word(tokens[cursor]) === "RECURSIVE") cursor++;
    while (isName(tokens[cursor])) {
      const name = normalizeName(tokens[cursor].value, tokens[cursor].kind === "identifier", dialect);
      cursor++;
      if (symbol(tokens[cursor], "(")) {
        const depth2 = tokens[cursor].depth;
        cursor++;
        while (cursor < tokens.length && !(symbol(tokens[cursor], ")") && tokens[cursor].depth === depth2)) cursor++;
        cursor++;
      }
      if (word(tokens[cursor]) !== "AS") break;
      cursor++;
      if (word(tokens[cursor]) === "NOT") cursor++;
      if (word(tokens[cursor]) === "MATERIALIZED") cursor++;
      if (!symbol(tokens[cursor], "(")) break;
      names.add(name);
      const depth = tokens[cursor].depth;
      cursor++;
      while (cursor < tokens.length && !(symbol(tokens[cursor], ")") && tokens[cursor].depth === depth)) cursor++;
      cursor++;
      if (!symbol(tokens[cursor], ",")) break;
      cursor++;
    }
  });
  return names;
}
function getReferences(tokens, scopes, dialect, add, ordinal) {
  const output = [];
  for (let i = 0; i < tokens.length; i++) {
    const kind = word(tokens[i]);
    if (!["FROM", "JOIN", "UPDATE", "INTO"].includes(kind)) continue;
    const scope = scopes.find((item) => item.depth === tokens[i].depth && item.head <= i && item.end > i && ["SELECT", "UPDATE", "DELETE", "INSERT", "MERGE", "REPLACE"].includes(word(tokens[item.head])));
    if (!scope) continue;
    if (kind === "UPDATE" && scope.head !== i) continue;
    if (kind === "INTO" && !["INSERT", "MERGE", "REPLACE"].includes(word(tokens[scope.head]))) continue;
    let start = i + 1;
    while (["ONLY", "LATERAL"].includes(word(tokens[start]))) start++;
    if (word(tokens[start]) === "TOP") {
      add("REFERENCE_UNRESOLVED", "warning", "Alvo com TOP exige resolu\xE7\xE3o manual de alias/tabela.", tokens[i], ordinal);
      continue;
    }
    if (tokens[start]?.kind === "parameter") {
      add(dialect === "sqlserver" ? "TABLE_VARIABLE_REVIEW" : "PARAMETER_AS_IDENTIFIER", dialect === "sqlserver" ? "warning" : "error", "Um binding de valor n\xE3o substitui nome de tabela. No SQL Server, confira separadamente vari\xE1vel de tabela/TVP.", tokens[start], ordinal);
      continue;
    }
    if (symbol(tokens[start], "#") || tokens[start]?.value.startsWith("#")) {
      add("TEMPORARY_OBJECT_REVIEW", "warning", "Objeto tempor\xE1rio: sua exist\xEAncia e escopo n\xE3o s\xE3o comprovados pelo cat\xE1logo.", tokens[start], ordinal);
      continue;
    }
    const name = getName(tokens, start);
    if (!name) continue;
    if (["FROM", "JOIN"].includes(kind) && symbol(tokens[name.end], "(")) {
      add("TABLE_FUNCTION_REVIEW", "warning", "Fonte com chamada de fun\xE7\xE3o: confira assinatura, retorno e efeitos no servidor.", tokens[start], ordinal);
      continue;
    }
    output.push({ ...name, start, kind, token: tokens[start] });
  }
  return output;
}
function normalizeName(value, quoted, dialect) {
  return dialect === "postgresql" && quoted ? value : value.toLowerCase();
}
function reviewCatalog(catalog, statements, dialect, add) {
  if (!catalog) return;
  if (!record(catalog) || catalog.version !== 1 || catalog.kind !== "sql-schema-index" || !Array.isArray(catalog.objects) || !Array.isArray(catalog.files) || !Array.isArray(catalog.issues) || catalog.issues.some((issue) => !record(issue) || !["error", "warning", "info"].includes(String(issue.severity))) || catalog.objects.some((object) => !record(object) || !Array.isArray(object.name) || !object.name.length || object.name.some((name) => typeof name !== "string") || !Array.isArray(object.quoted) || object.quoted.length !== object.name.length || object.quoted.some((quoted) => typeof quoted !== "boolean"))) {
    add("CATALOG_INVALID", "error", "O cat\xE1logo n\xE3o tem o formato sql-schema-index vers\xE3o 1 esperado. Gere-o novamente com catalog.");
    return;
  }
  if (catalog.dialect && catalog.dialect !== dialect) add("CATALOG_DIALECT", "error", "O dialeto do cat\xE1logo difere do dialeto informado para a query.");
  if (catalog.issues.some((issue) => issue.severity === "error")) add("CATALOG_HAS_ERRORS", "error", "O cat\xE1logo cont\xE9m erros de leitura ou an\xE1lise; revise suas fontes antes de usar refer\xEAncias dele.");
  if (catalog.mode === "migrations" || catalog.objects.some((object) => object.operation !== "create")) add("SCHEMA_STATE_REVIEW", "warning", "H\xE1 migrations ou altera\xE7\xF5es DDL. O \xEDndice n\xE3o representa automaticamente o estado final do banco.");
  add("CATALOG_SOURCE_UNVERIFIED", "info", "Refer\xEAncias foram comparadas com o \xEDndice fornecido. Use verify-sources para conferir os hashes; a exist\xEAncia real no banco n\xE3o foi verificada.");
  const known = catalog.objects.filter((object) => ["table", "view"].includes(object.kind) && object.operation === "create");
  statements.forEach((statement, index) => {
    const tokens = statement.tokens.filter((token) => token.kind !== "comment");
    const references = getReferences(tokens, getScopes(tokens), dialect, add, index + 1);
    const ctes = getCteNames(tokens, dialect);
    const aliases = /* @__PURE__ */ new Map();
    for (const reference of references.filter((item) => ["FROM", "JOIN"].includes(item.kind))) {
      let next = reference.end;
      if (word(tokens[next]) === "AS") next++;
      if (isName(tokens[next]) && !ALIAS_STOP.has(word(tokens[next]))) aliases.set(normalizeName(tokens[next].value, tokens[next].kind === "identifier", dialect), reference);
    }
    const checked = /* @__PURE__ */ new Set();
    for (let reference of references) {
      const firstName = normalizeName(reference.names[0], reference.quoted[0], dialect);
      if (reference.names.length === 1 && ctes.has(firstName)) continue;
      if (reference.kind === "UPDATE" && reference.names.length === 1 && aliases.has(firstName)) reference = aliases.get(firstName);
      const normalized = reference.names.map((name, part) => normalizeName(name, reference.quoted[part], dialect));
      const identity = JSON.stringify(normalized);
      if (checked.has(identity)) continue;
      checked.add(identity);
      const matches = known.filter((object) => {
        const names = object.name.map((name, part) => normalizeName(name, object.quoted[part], dialect));
        return normalized.length <= names.length && normalized.every((name, part) => name === names[names.length - normalized.length + part]);
      });
      if (!matches.length) add("TABLE_NOT_INDEXED", "warning", `A refer\xEAncia ${reference.names.join(".")} n\xE3o foi localizada no \xEDndice parcial. Confira a defini\xE7\xE3o SQL, schema, CTEs e objetos tempor\xE1rios antes de entregar.`, reference.token, index + 1);
      const candidates = new Set(matches.map((object) => JSON.stringify(object.name.map((name, part) => normalizeName(name, object.quoted[part], dialect)))));
      if (candidates.size > 1) add("AMBIGUOUS_TABLE", "warning", `A refer\xEAncia ${reference.names.join(".")} corresponde a mais de um objeto. Qualifique o schema e confira search_path/default schema.`, reference.token, index + 1);
    }
  });
}
function getQueryReview(options) {
  const { sql, dialect } = options;
  const issues = [];
  const add = (code, severity, message, token, statement) => issues.push({ code, severity, message, ...token ? { line: token.line } : {}, ...statement ? { statement } : {} });
  const lexical = lexSQL(sql, dialect);
  issues.push(...lexical.issues);
  for (const issue of lexical.issues) if (["EXECUTABLE_COMMENT", "DELIMITER_DIRECTIVE"].includes(issue.code)) add("OPAQUE_SQL", "error", "H\xE1 SQL execut\xE1vel ou delimitadores fora da an\xE1lise lexical suportada. A aus\xEAncia de comandos vis\xEDveis n\xE3o comprova aus\xEAncia de efeitos.");
  const statements = splitStatements(lexical.tokens, dialect);
  if (!statements.length) add("EMPTY_SQL", "error", "O arquivo n\xE3o cont\xE9m uma instru\xE7\xE3o SQL revis\xE1vel.");
  const reviewed = statements.map((statement, index) => {
    const tokens2 = statement.tokens.filter((token) => token.kind !== "comment");
    const scopes = getScopes(tokens2), main2 = scopes.find((scope) => scope.start === 0 && scope.depth === 0);
    const kind = main2 ? word(tokens2[main2.head]) : "UNKNOWN";
    if (!main2) add("UNRECOGNIZED_STATEMENT", "warning", "A instru\xE7\xE3o n\xE3o foi reconhecida pelo auditor lexical. Fa\xE7a revis\xE3o manual de sintaxe e efeitos.", tokens2[0], index + 1);
    reviewUnsegmentedWrites(tokens2, scopes, index + 1, add);
    scopes.forEach((scope) => reviewScope(tokens2, scope, dialect, index + 1, options.allowAllRows === true, add));
    const hiddenExecution = tokens2.find((token, i) => OPAQUE.has(word(token)) && !scopes.some((scope) => scope.head === i) && !(word(token) === "DO" && ["UPDATE", "NOTHING"].includes(word(tokens2[i + 1]))));
    if (hiddenExecution) add("OPAQUE_EXECUTION", "error", "Comando de execu\xE7\xE3o em bloco ou trecho n\xE3o resolvido: separe e revise o corpo executado. A an\xE1lise lexical n\xE3o determina seus efeitos.", hiddenExecution, index + 1);
    const hiddenCommit = tokens2.find((token, i) => word(token) === "COMMIT" && !scopes.some((scope) => scope.head === i));
    if (hiddenCommit) add("COMMIT_PRESENT", "warning", "H\xE1 COMMIT dentro de bloco/batch; confira os limites da transa\xE7\xE3o antes de qualquer execu\xE7\xE3o.", hiddenCommit, index + 1);
    if (tokens2.some((token) => word(token) === "AUTOCOMMIT" || token.text.toLowerCase() === "@@autocommit")) add("AUTOCOMMIT_REVIEW", "warning", "H\xE1 refer\xEAncia a autocommit. Confira o estado da conex\xE3o e a sem\xE2ntica transacional do driver e servidor.", tokens2.find((token) => word(token) === "AUTOCOMMIT" || token.text.toLowerCase() === "@@autocommit"), index + 1);
    if (!options.catalog) getReferences(tokens2, scopes, dialect, add, index + 1);
    if (tokens2.some((token) => ["OUTFILE", "DUMPFILE"].includes(word(token)))) add("FILE_EXPORT_EFFECT", "warning", "H\xE1 destino OUTFILE/DUMPFILE: revise escrita de arquivos e permiss\xF5es do servidor.", tokens2.find((token) => ["OUTFILE", "DUMPFILE"].includes(word(token))), index + 1);
    const effectFunction = tokens2.find((token, i) => ["NEXTVAL", "SETVAL", "LO_IMPORT", "LO_EXPORT", "DBLINK_EXEC"].includes(word(token)) && symbol(tokens2[i + 1], "("));
    if (effectFunction) add("FUNCTION_EFFECT_REVIEW", "warning", "Foi identificada fun\xE7\xE3o conhecida por poder alterar estado ou acessar recursos externos. SELECT n\xE3o significa aus\xEAncia de efeitos.", effectFunction, index + 1);
    const writes = scopes.filter((scope) => ["UPDATE", "DELETE"].includes(word(tokens2[scope.head])));
    const hasWhere = writes.length ? writes.every((scope) => tokens2.slice(scope.head + 1, scope.end).some((token) => token.depth === scope.depth && word(token) === "WHERE")) : void 0;
    return { ordinal: index + 1, kind, startLine: statement.startLine, endLine: statement.endLine, mutates: scopes.some((scope) => WRITES.has(word(tokens2[scope.head]))) || !!effectFunction || kind === "SELECT" && tokens2.some((token) => word(token) === "INTO"), ...hasWhere !== void 0 ? { hasWhere } : {} };
  });
  const tokens = lexical.tokens.filter((token) => token.kind !== "comment");
  const bindings = getBindings(tokens, dialect, add);
  if (bindings.length && statements.length > 1) add("MULTI_STATEMENT_PARAMETERS", "warning", "H\xE1 par\xE2metros em arquivo com m\xFAltiplas instru\xE7\xF5es. O manifesto representa um contrato lexical do arquivo; bindings por chamada do driver devem ser separados e conferidos. Prefira uma query parametrizada por arquivo.");
  reviewManifest(options.parameters, dialect, bindings, add);
  reviewCatalog(options.catalog, statements, dialect, add);
  const parameters = /* @__PURE__ */ new Map();
  bindings.forEach((binding) => parameters.set(binding.raw, (parameters.get(binding.raw) ?? 0) + 1));
  const errors = issues.filter((issue) => issue.severity === "error").length;
  return { version: 1, kind: "sql-query-review", dialect, sqlSha256: createHash2("sha256").update(sql).digest("hex"), status: errors ? "blocked" : "review_required", notExecuted: true, method: "offline-lexical", errors, warnings: issues.filter((issue) => issue.severity === "warning").length, issues, statements: reviewed, parameters: [...parameters].map(([placeholder, occurrences]) => ({ placeholder, occurrences })), limitations: [...LIMITATIONS] };
}

// source/files.ts
import { constants as constants2 } from "node:fs";
import { lstat as lstat2, mkdir, open as open2, realpath as realpath2, rename, stat, unlink } from "node:fs/promises";
import { createHash as createHash3, randomUUID } from "node:crypto";
import { dirname as dirname2, extname, join as join2, parse as parse2, resolve as resolve2 } from "node:path";
var CommandError = class extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
  exitCode;
};
var getErrorMessage = (error) => error instanceof Error ? error.message : String(error);
var getSameFile = (first, second) => first.dev === second.dev && first.ino === second.ino;
var getSameVersion = (first, second) => getSameFile(first, second) && first.size === second.size && first.mtimeMs === second.mtimeMs;
async function getPathStats(path) {
  try {
    return await lstat2(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
async function loadDocument(path, maximumBytes, label) {
  let handle;
  try {
    const absolute = await realpath2(resolve2(path));
    const initial = await stat(absolute);
    if (!initial.isFile()) throw new CommandError(`${label} precisa ser um arquivo comum.`);
    if (initial.size > maximumBytes) throw new CommandError(`${label} excede o limite de ${maximumBytes} bytes.`);
    handle = await open2(absolute, constants2.O_RDONLY | (constants2.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (!getSameVersion(initial, opened)) throw new CommandError(`${label} mudou antes da leitura.`);
    const buffer = Buffer.alloc(Math.min(maximumBytes + 1, 65536));
    const chunks = [];
    let total = 0;
    while (true) {
      const result = await handle.read(buffer, 0, Math.min(buffer.length, maximumBytes + 1 - total), null);
      if (!result.bytesRead) break;
      total += result.bytesRead;
      if (total > maximumBytes) throw new CommandError(`${label} excede o limite de ${maximumBytes} bytes.`);
      chunks.push(Buffer.from(buffer.subarray(0, result.bytesRead)));
    }
    if (!getSameVersion(opened, await handle.stat())) throw new CommandError(`${label} mudou durante a leitura.`);
    const bytes = Buffer.concat(chunks);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { path: absolute, text, sha256: createHash3("sha256").update(bytes).digest("hex"), signature: opened };
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError(`N\xE3o foi poss\xEDvel ler ${label}: ${getErrorMessage(error)}`);
  } finally {
    await handle?.close();
  }
}
function loadJSON(document) {
  try {
    return JSON.parse(document.text);
  } catch {
    throw new CommandError(`JSON inv\xE1lido em ${document.path}.`);
  }
}
function getParentPaths2(directory) {
  const result = [];
  let current = resolve2(directory);
  while (current !== parse2(current).root) {
    result.unshift(current);
    current = dirname2(current);
  }
  return [current, ...result];
}
async function getWritableParents(directory, create) {
  for (const path of getParentPaths2(directory)) {
    const info = await getPathStats(path);
    if (info?.isSymbolicLink() || info && !info.isDirectory()) throw new CommandError(`Caminho de sa\xEDda bloqueado ou simb\xF3lico: ${path}. Use um diret\xF3rio real.`);
    if (!info && create) await mkdir(path);
  }
}
async function saveJSON(path, value, inputs, overwrite) {
  const absolute = resolve2(path);
  if (extname(absolute).toLowerCase() !== ".json") throw new CommandError("O destino do relat\xF3rio deve terminar em .json.");
  const directory = dirname2(absolute);
  await getWritableParents(directory, false);
  const previous = await getPathStats(absolute);
  if (previous?.isSymbolicLink() || previous && !previous.isFile()) throw new CommandError("O destino precisa ser um arquivo comum, sem link simb\xF3lico.");
  if (inputs.some((input) => input.path === absolute || previous && getSameFile(input.signature, previous))) throw new CommandError("O relat\xF3rio n\xE3o pode substituir um arquivo de entrada.");
  if (previous && !overwrite) throw new CommandError("O relat\xF3rio j\xE1 existe. Escolha outro destino ou use --overwrite para substitu\xED-lo.");
  const content = `${JSON.stringify(value, null, 2)}
`;
  await getWritableParents(directory, true);
  const temporary = join2(directory, `.sql-design-${randomUUID()}.tmp`);
  let written = false;
  try {
    const handle = await open2(temporary, "wx", 420);
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await getWritableParents(directory, false);
    const current = await getPathStats(absolute);
    if (current?.isSymbolicLink() || (previous ? !current || !getSameVersion(previous, current) : !!current)) throw new CommandError("O destino mudou durante a grava\xE7\xE3o. Tente novamente.");
    if (previous) await rename(temporary, absolute);
    else {
      const { link } = await import("node:fs/promises");
      await link(temporary, absolute);
      await unlink(temporary);
    }
    written = true;
    return absolute;
  } finally {
    if (!written) {
      try {
        await unlink(temporary);
      } catch {
      }
    }
  }
}

// source/cli.ts
var DIALECTS = ["postgresql", "mysql", "sqlite", "sqlserver"];
var SKILL_ROOT = resolve3(dirname3(fileURLToPath(import.meta.url)), "..");
var MAX_SQL_BYTES = 2 * 1024 * 1024;
var MAX_JSON_BYTES = 16 * 1024 * 1024;
var HELP = `SQL Design \u2014 arquivos locais para queries fundamentadas no schema

Uso:
  node scripts/sql-design.mjs doctor
  node scripts/sql-design.mjs catalog --schema pasta-ou-arquivo.sql [--dialect postgresql|mysql|sqlite|sqlserver] [--mode snapshot|migrations] [--order ordem.json] [--out catalog.json] [--overwrite]
  node scripts/sql-design.mjs check --sql query.sql --dialect postgresql|mysql|sqlite|sqlserver [--catalog catalog.json] [--parameters parameters.json] [--out review.json] [--overwrite] [--allow-all-rows]
  node scripts/sql-design.mjs verify-sources --catalog catalog.json [--out sources-review.json] [--overwrite]

Node.js 20+. Nenhum comando conecta ao banco, executa SQL ou chama uma IA.
O cat\xE1logo \xE9 um \xEDndice parcial e a revis\xE3o \xE9 lexical. Nenhum resultado prova que uma query est\xE1 correta ou segura para executar.
`;
var printJSON = (value) => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}
`);
};
var getRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);
function getOptions(args) {
  if (args.length === 1 && args[0] === "--help") return null;
  const command = args[0];
  const allowed = {
    doctor: [],
    catalog: ["schema", "dialect", "mode", "order", "out", "overwrite"],
    check: ["sql", "dialect", "catalog", "parameters", "out", "overwrite", "allow-all-rows"],
    "verify-sources": ["catalog", "out", "overwrite"]
  };
  if (!Object.hasOwn(allowed, command)) throw new CommandError("Informe um comando v\xE1lido. Consulte --help.");
  if (args.length === 2 && args[1] === "--help") return null;
  const values = {};
  for (let index = 1; index < args.length; index++) {
    const flag = args[index].startsWith("--") ? args[index].slice(2) : "";
    if (!allowed[command].includes(flag)) throw new CommandError(`Op\xE7\xE3o inv\xE1lida para ${command}: ${args[index]}.`);
    if (Object.hasOwn(values, flag)) throw new CommandError(`Op\xE7\xE3o repetida: --${flag}.`);
    if (flag === "overwrite" || flag === "allow-all-rows") {
      values[flag] = true;
      continue;
    }
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new CommandError(`Informe o valor de --${flag}.`);
    values[flag] = value;
  }
  const required = command === "catalog" ? ["schema"] : command === "check" ? ["sql", "dialect"] : command === "verify-sources" ? ["catalog"] : [];
  for (const flag of required) if (!values[flag]) throw new CommandError(`A op\xE7\xE3o --${flag} \xE9 obrigat\xF3ria.`);
  if (values.dialect && !DIALECTS.includes(values.dialect)) throw new CommandError("Dialeto inv\xE1lido. Use postgresql, mysql, sqlite ou sqlserver.");
  if (values.mode && !["snapshot", "migrations"].includes(values.mode)) throw new CommandError("Modo inv\xE1lido. Use snapshot ou migrations.");
  if (values.overwrite && !values.out) throw new CommandError("--overwrite exige --out.");
  return { command, ...values, overwrite: values.overwrite === true, allowAllRows: values["allow-all-rows"] === true };
}
function getCatalog(value) {
  if (!getRecord(value) || value.version !== 1 || value.kind !== "sql-schema-index" || typeof value.root !== "string" || !isAbsolute2(value.root) || !Array.isArray(value.files) || value.files.length === 0 || value.files.length > 500 || !Array.isArray(value.objects) || !Array.isArray(value.issues) || !getRecord(value.coverage) || value.coverage.authoritative !== false) throw new CommandError("Cat\xE1logo incompat\xEDvel. Gere-o com o comando catalog.");
  if (value.dialect !== null && !DIALECTS.includes(value.dialect)) throw new CommandError("Dialeto do cat\xE1logo inv\xE1lido.");
  const paths = /* @__PURE__ */ new Set();
  for (const file of value.files) {
    if (!getRecord(file) || typeof file.path !== "string" || !file.path || file.path.includes("\\") || isAbsolute2(file.path) || file.path.split("/").some((part) => !part || part === "." || part === "..") || paths.has(file.path) || typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new CommandError("O cat\xE1logo cont\xE9m um caminho ou hash de origem inv\xE1lido.");
    paths.add(file.path);
  }
  for (const object of value.objects) {
    if (!getRecord(object) || typeof object.kind !== "string" || typeof object.operation !== "string" || !Array.isArray(object.name) || object.name.length === 0 || !object.name.every((name) => typeof name === "string" && name.length > 0) || !Array.isArray(object.quoted) || !object.quoted.every((quoted) => typeof quoted === "boolean") || !Array.isArray(object.columns) || !Array.isArray(object.references) || !getRecord(object.source)) throw new CommandError("Objeto inv\xE1lido no cat\xE1logo. Recrie o \xEDndice a partir dos SQLs.");
  }
  return value;
}
async function setReport(options, value, inputs) {
  if (options.out) await saveJSON(options.out, value, inputs, options.overwrite);
  printJSON(value);
}
async function runDoctor() {
  const required = ["SKILL.md", "assets/parameters.schema.json"];
  const resources = [];
  for (const path of required) {
    const file = await loadDocument(resolve3(SKILL_ROOT, path), MAX_JSON_BYTES, path);
    resources.push({ path, bytes: file.signature.size });
  }
  printJSON({
    ok: true,
    tool: "sql-design",
    node: process.versions.node,
    minimumNode: "20",
    resources,
    scope: "Verifica o toolkit local. N\xE3o verifica instala\xE7\xE3o, autentica\xE7\xE3o ou comportamento do Claude Code nem acesso a bancos."
  });
}
async function runCatalog(options) {
  let order;
  const inputs = [];
  if (options.order) {
    const file = await loadDocument(options.order, MAX_JSON_BYTES, "Ordem de arquivos");
    inputs.push(file);
    const input = loadJSON(file);
    if (!Array.isArray(input) || !input.every((item) => typeof item === "string")) throw new CommandError("--order deve apontar para um JSON com uma lista de caminhos relativos.");
    order = input;
  }
  const catalog = await getSchemaCatalog({ schemaPath: options.schema, dialect: options.dialect, mode: options.mode, order });
  if (options.out && catalog.files.some((file) => resolve3(catalog.root, file.path) === resolve3(options.out))) throw new CommandError("O relat\xF3rio n\xE3o pode substituir um SQL de origem.");
  await setReport(options, catalog, inputs);
  if (catalog.issues.some((issue) => issue.severity === "error")) process.exitCode = 2;
}
async function runCheck(options) {
  const query = await loadDocument(options.sql, MAX_SQL_BYTES, "Query SQL");
  const inputs = [query];
  let catalog;
  let parameters;
  if (options.catalog) {
    const file = await loadDocument(options.catalog, MAX_JSON_BYTES, "Cat\xE1logo");
    inputs.push(file);
    catalog = getCatalog(loadJSON(file));
    if (catalog.dialect && catalog.dialect !== options.dialect) throw new CommandError("O dialeto do cat\xE1logo diverge da query. Gere um \xEDndice para o dialeto correto.");
  }
  if (options.parameters) {
    const file = await loadDocument(options.parameters, MAX_JSON_BYTES, "Par\xE2metros");
    inputs.push(file);
    parameters = loadJSON(file);
  }
  const report = { ...getQueryReview({ sql: query.text, dialect: options.dialect, catalog, parameters, allowAllRows: options.allowAllRows }), sqlSha256: query.sha256 };
  await setReport(options, report, inputs);
  if (report.errors > 0) process.exitCode = 2;
}
async function runVerifySources(options) {
  const input = await loadDocument(options.catalog, MAX_JSON_BYTES, "Cat\xE1logo");
  const catalog = getCatalog(loadJSON(input));
  const root = await realpath3(catalog.root);
  if (root !== resolve3(catalog.root)) throw new CommandError("A raiz do cat\xE1logo mudou para um link simb\xF3lico. Gere o cat\xE1logo novamente.");
  const files = [];
  for (const file of catalog.files) {
    try {
      const absolute = resolve3(root, file.path);
      const rel = relative2(root, absolute);
      if (!rel || rel.startsWith(`..${sep2}`) || isAbsolute2(rel)) throw new CommandError("Origem fora da pasta do cat\xE1logo.");
      let current = root;
      for (const part of file.path.split("/")) {
        current = resolve3(current, part);
        if ((await lstat3(current)).isSymbolicLink()) throw new CommandError("Origem substitu\xEDda por link simb\xF3lico.");
      }
      const document = await loadDocument(absolute, MAX_SQL_BYTES, "SQL de origem");
      const actualSha256 = document.sha256;
      files.push({ path: file.path, status: actualSha256 === file.sha256 ? "unchanged" : "changed", expectedSha256: file.sha256, actualSha256 });
    } catch {
      files.push({ path: file.path, status: "unavailable", expectedSha256: file.sha256 });
    }
  }
  const unchanged = files.every((file) => file.status === "unchanged");
  await setReport(options, {
    version: 1,
    kind: "sql-source-review",
    unchanged,
    files,
    scope: "Compara somente as origens j\xE1 indexadas. Arquivos novos n\xE3o s\xE3o descobertos; gere um novo cat\xE1logo antes de cada pedido."
  }, [input]);
  if (!unchanged) process.exitCode = 2;
}
async function main() {
  const options = getOptions(process.argv.slice(2));
  if (!options) {
    process.stdout.write(HELP);
    return;
  }
  if (Number(process.versions.node.split(".")[0]) < 20) throw new CommandError("Esta CLI exige Node.js 20 ou superior.");
  if (options.command === "doctor") await runDoctor();
  else if (options.command === "catalog") await runCatalog(options);
  else if (options.command === "check") await runCheck(options);
  else await runVerifySources(options);
}
main().catch((error) => {
  process.stderr.write(`Erro: ${getErrorMessage(error)}
`);
  process.exitCode = error instanceof CommandError ? error.exitCode : 1;
});
