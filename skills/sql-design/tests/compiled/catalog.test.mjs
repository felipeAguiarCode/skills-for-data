// tests/catalog.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, rm, realpath as realpath2, symlink, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename as basename2, join as join2 } from "node:path";
import { createHash as createHash2 } from "node:crypto";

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
      const word = sql.slice(start, end);
      if (word.toUpperCase() === "DELIMITER" && !sql.slice(sql.lastIndexOf("\n", start - 1) + 1, start).trim()) {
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

// tests/catalog.test.ts
async function withDirectory(run) {
  const allocated = await mkdtemp(join2(tmpdir(), "sql-design-catalog-"));
  const directory = await realpath2(allocated);
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
test("table definitions retain names, columns, composite keys, foreign keys and line anchors", async () => {
  await withDirectory(async (directory) => {
    const sql = `-- schema
CREATE TABLE "sales"."Orders" (
  "tenant_id" UUID NOT NULL,
  id BIGINT NOT NULL,
  amount NUMERIC(12, 2) DEFAULT 0,
  note TEXT NULL,
  PRIMARY KEY ("tenant_id", id),
  CONSTRAINT fk_org FOREIGN KEY ("tenant_id") REFERENCES "core".organizations(id)
);
CREATE TABLE detail (id INTEGER PRIMARY KEY, order_id BIGINT REFERENCES "sales"."Orders"(id));
`;
    await writeFile(join2(directory, "schema.sql"), sql);
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: "postgresql" });
    assert.equal(catalog.coverage.authoritative, false);
    assert.equal(catalog.coverage.requiresManualReview, true);
    assert.equal(catalog.root, directory);
    assert.deepEqual(catalog.objects[0].name, ["sales", "Orders"]);
    assert.deepEqual(catalog.objects[0].quoted, [true, true]);
    assert.equal(catalog.objects[0].source.startLine, 2);
    assert.equal(catalog.objects[0].source.endLine, 9);
    assert.deepEqual(catalog.objects[0].columns.map((column) => [column.name, column.primaryKey, column.nullable]), [["tenant_id", true, false], ["id", true, false], ["amount", false, null], ["note", false, true]]);
    assert.equal(catalog.objects[0].columns[2].dataType, "NUMERIC(12, 2)");
    assert.equal(catalog.objects[0].columns[2].source.startLine, 5);
    assert.deepEqual(catalog.objects[0].references[0].columns, ["tenant_id"]);
    assert.deepEqual(catalog.objects[0].references[0].target, ["core", "organizations"]);
    assert.deepEqual(catalog.objects[1].references[0].columns, ["order_id"]);
    assert.equal(catalog.files[0].sha256, createHash2("sha256").update(sql).digest("hex"));
    assert.equal(catalog.objects.every((object) => object.complete === false), true);
  });
});
test("schemaPath file uses its real parent as root and hashes exact BOM bytes", async () => {
  await withDirectory(async (directory) => {
    const file = join2(directory, "schema.SQL");
    const contents = "\uFEFFCREATE TABLE demos(id INTEGER PRIMARY KEY);\r\n";
    await writeFile(file, contents);
    const catalog = await getSchemaCatalog({ schemaPath: file, dialect: "sqlite" });
    assert.equal(catalog.root, directory);
    assert.equal(catalog.files[0].path, basename2(file));
    assert.equal(catalog.files[0].sha256, createHash2("sha256").update(Buffer.from(contents)).digest("hex"));
    assert.equal(catalog.files[0].bytes, Buffer.byteLength(contents));
    assert.equal(catalog.objects[0].name[0], "demos");
  });
});
test("quoted keywords and comment/literal SQL are not invented as schema objects", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join2(directory, "one.sql"), `-- CREATE TABLE invented(id INTEGER);
CREATE TABLE "where" ("select" TEXT DEFAULT 'CREATE TABLE leak(id INTEGER)');
INSERT INTO "where" VALUES ('PRIVATE_EXAMPLE_VALUE');`);
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: "postgresql" });
    assert.equal(catalog.objects.length, 1);
    assert.equal(catalog.objects[0].name[0], "where");
    assert.equal(catalog.objects[0].columns[0].name, "select");
    assert.equal(JSON.stringify(catalog).includes("PRIVATE_EXAMPLE_VALUE"), false);
    assert.equal(JSON.stringify(catalog).includes("invented"), false);
    assert.ok(catalog.issues.some((issue) => issue.code === "NON_SCHEMA_STATEMENT"));
  });
});
test("nested SQL inventory skips build/dependency folders and non-SQL files deterministically", async () => {
  await withDirectory(async (directory) => {
    await mkdir(join2(directory, "nested"));
    await mkdir(join2(directory, "node_modules"));
    await mkdir(join2(directory, ".sql-design"));
    await writeFile(join2(directory, "z.sql"), "CREATE TABLE z(id int);");
    await writeFile(join2(directory, "nested/a.SQL"), "CREATE TABLE a(id int);");
    await writeFile(join2(directory, "node_modules/vendor.sql"), "CREATE TABLE vendor(id int);");
    await writeFile(join2(directory, ".sql-design/output.sql"), "SELECT private_data;");
    await writeFile(join2(directory, ".env"), "DATABASE_PASSWORD=not-a-real-password");
    const first = await getSchemaCatalog({ schemaPath: directory });
    const second = await getSchemaCatalog({ schemaPath: directory });
    assert.deepEqual(first, second);
    assert.deepEqual(first.files.map((file) => file.path), ["nested/a.SQL", "z.sql"]);
    assert.ok(first.issues.some((issue) => issue.code === "DIALECT_UNCONFIRMED"));
    assert.equal(JSON.stringify(first).includes("DATABASE_PASSWORD"), false);
  });
});
test("ALTER, DROP, repeated definitions and opaque objects remain explicit unresolved evidence", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join2(directory, "schema.sql"), "CREATE TABLE a(id int); CREATE TABLE a(id bigint); ALTER TABLE a ADD COLUMN name text; DROP TABLE a,b; CREATE VIEW view_a AS SELECT id FROM a; CREATE TABLE copy AS SELECT * FROM a; DO $$ BEGIN ALTER TABLE a ADD x int; END $$;");
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: "postgresql", mode: "migrations" });
    assert.deepEqual(catalog.objects.filter((object) => object.name[0] === "a").map((object) => object.operation), ["create", "create", "alter", "drop"]);
    for (const code of ["DUPLICATE_DEFINITION", "SCHEMA_MUTATION", "MULTI_OBJECT_DROP", "VIEW_SHAPE_UNRESOLVED", "TABLE_COLUMNS_UNRESOLVED", "DYNAMIC_SQL_UNRESOLVED", "MIGRATION_ORDER_UNRESOLVED"]) assert.ok(catalog.issues.some((issue) => issue.code === code), code);
    assert.equal(catalog.objects.filter((object) => object.name[0] === "a" && object.operation === "create")[0].columns.length, 1);
  });
});
test("explicit migration order must exactly cover the inventory and never implies application", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join2(directory, "001.sql"), "CREATE TABLE a(id int);");
    await writeFile(join2(directory, "002.sql"), "ALTER TABLE a ADD label text;");
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: "postgresql", mode: "migrations", order: ["002.sql", "001.sql"] });
    assert.deepEqual(catalog.files.map((file) => file.path), ["002.sql", "001.sql"]);
    assert.equal(catalog.fileOrder, "explicit");
    assert.ok(catalog.issues.some((issue) => issue.code === "MIGRATION_STATE_UNRESOLVED"));
    for (const order of [["001.sql"], ["001.sql", "001.sql"], ["001.sql", "../002.sql"], ["001.sql", "./002.sql"], ["001.sql", "unknown.sql"], ["001.sql", "sub\\002.sql"]]) {
      await assert.rejects(getSchemaCatalog({ schemaPath: directory, order }), /ordem|Caminho|arquivo/);
    }
  });
});
test("symlinked schema inputs are rejected and descendant links are skipped with a warning", async () => {
  await withDirectory(async (directory) => {
    const input = join2(directory, "input");
    await mkdir(input);
    const target = join2(directory, "external.sql");
    await writeFile(target, "CREATE TABLE external_table(id int);");
    await writeFile(join2(input, "schema.sql"), "CREATE TABLE real_table(id int);");
    await symlink(target, join2(input, "alias.sql"));
    const catalog = await getSchemaCatalog({ schemaPath: input, dialect: "sqlite" });
    assert.equal(catalog.files.length, 1);
    assert.ok(catalog.issues.some((issue) => issue.code === "SYMLINK_SKIPPED"));
    await assert.rejects(getSchemaCatalog({ schemaPath: join2(input, "alias.sql") }), /link simbólico/);
  });
});
test("hard-linked aliases are rejected to avoid misleading file order and duplicate provenance", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join2(directory, "a.sql"), "CREATE TABLE a(id int);");
    await link(join2(directory, "a.sql"), join2(directory, "b.sql"));
    await assert.rejects(getSchemaCatalog({ schemaPath: directory }), /mesmo arquivo/);
  });
});
test("invalid UTF-8, missing SQL, unexpected input types and oversized input abort", async () => {
  await withDirectory(async (directory) => {
    await assert.rejects(getSchemaCatalog({ schemaPath: directory }), /Nenhum arquivo/);
    await writeFile(join2(directory, "invalid.sql"), Buffer.from([192, 175]));
    await assert.rejects(getSchemaCatalog({ schemaPath: directory }), /UTF-8/);
    await rm(join2(directory, "invalid.sql"));
    await writeFile(join2(directory, "huge.sql"), Buffer.alloc(2 * 1024 * 1024 + 1, 32));
    await assert.rejects(getSchemaCatalog({ schemaPath: directory }), /2 MiB/);
    await writeFile(join2(directory, "readme.txt"), "not sql");
    await assert.rejects(getSchemaCatalog({ schemaPath: join2(directory, "readme.txt") }), /extensão/);
  });
});
test("total byte count, SQL file count and excessive directory depth fail before producing a partial index", async () => {
  await withDirectory(async (directory) => {
    await Promise.all(Array.from({ length: 9 }, (_, index) => writeFile(join2(directory, `${index}.sql`), Buffer.alloc(2 * 1024 * 1024, 32))));
    await assert.rejects(getSchemaCatalog({ schemaPath: directory }), /16 MiB/);
  });
  await withDirectory(async (directory) => {
    await Promise.all(Array.from({ length: 501 }, (_, index) => writeFile(join2(directory, `${index}.sql`), "-- small")));
    await assert.rejects(getSchemaCatalog({ schemaPath: directory }), /500 arquivos/);
  });
  await withDirectory(async (directory) => {
    let nested = directory;
    for (let index = 0; index < 21; index++) nested = join2(nested, `n${index}`);
    await mkdir(nested, { recursive: true });
    await writeFile(join2(nested, "schema.sql"), "CREATE TABLE a(id int);");
    await assert.rejects(getSchemaCatalog({ schemaPath: directory }), /20 níveis/);
  });
});
test("SQL Server batches, schema-qualified names, indexes, sequences and routines are indexed without executing", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join2(directory, "schema.sql"), "CREATE SCHEMA [store]\nGO\nCREATE TABLE [store].[Order]([Id] int PRIMARY KEY, [Name] nvarchar(100))\nGO\nCREATE UNIQUE INDEX [uq_name] ON [store].[Order]([Name]); CREATE SEQUENCE [store].[seq]; CREATE PROCEDURE [store].[run] AS SELECT 1;");
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: "sqlserver" });
    assert.deepEqual(catalog.objects.map((object) => object.kind), ["schema", "table", "index", "sequence", "routine"]);
    assert.deepEqual(catalog.objects[1].name, ["store", "Order"]);
    assert.equal(catalog.objects[1].columns[1].dataType, "nvarchar(100)");
    assert.ok(catalog.issues.some((issue) => issue.code === "ROUTINE_BODY_UNRESOLVED"));
  });
});
test("lexical errors and executable comments survive in the catalog diagnostics", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join2(directory, "bad.sql"), "/*! CREATE TABLE hidden(id int); */ CREATE TABLE visible(id int;");
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: "mysql" });
    assert.ok(catalog.issues.some((issue) => issue.code === "EXECUTABLE_COMMENT"));
    assert.ok(catalog.issues.some((issue) => issue.code === "UNBALANCED_PARENTHESES" && issue.file === "bad.sql"));
    assert.equal(catalog.objects.some((object) => object.name[0] === "hidden"), false);
  });
});
test("NULL in expressions and SQLite primary keys never imply a column nullability declaration", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join2(directory, "schema.sql"), `CREATE TABLE sample (id TEXT PRIMARY KEY, value TEXT DEFAULT NULL, note TEXT CHECK (note IS NOT NULL), explicit TEXT NOT NULL, optional TEXT NULL, later TEXT DEFAULT 'x' NOT NULL);`);
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: "sqlite" });
    assert.deepEqual(catalog.objects[0].columns.map((column) => column.nullable), [null, null, null, false, true, null]);
    assert.equal(catalog.objects[0].columns[0].primaryKey, true);
  });
});
test("unsupported DDL, repeated quoted names and unseparated DDL produce reviewable gaps", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join2(directory, "schema.sql"), 'CREATE ROLE table_name; CREATE TABLE sample(id int); CREATE TABLE "sample"(id int); CREATE SCHEMA AUTHORIZATION admin; ALTER TABLE IF EXISTS ONLY sample ADD title text; CREATE TABLE one(id int) CREATE TABLE two(id int);');
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: "postgresql" });
    assert.equal(catalog.objects.some((object) => object.name[0] === "AUTHORIZATION"), false);
    assert.equal(catalog.objects.find((object) => object.operation === "alter")?.name[0], "sample");
    for (const code of ["DDL_UNRESOLVED", "DUPLICATE_DEFINITION", "COMPOUND_DDL_UNRESOLVED"]) assert.ok(catalog.issues.some((issue) => issue.code === code), code);
  });
});
