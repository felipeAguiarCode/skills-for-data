// tests/lexer.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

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

// tests/lexer.test.ts
test("comments and string contents do not become statements or SQL keywords", () => {
  const sql = "-- DELETE FROM private_data;\nSELECT 'UPDATE users; WHERE 1=1', 'it''s safe'; /* DROP TABLE users */ SELECT 2;";
  const result = lexSQL(sql, "postgresql");
  const statements = splitStatements(result.tokens, "postgresql");
  assert.equal(statements.length, 2);
  assert.equal(statements[0].tokens[0].value, "SELECT");
  assert.equal(statements[0].tokens.some((token) => token.kind === "word" && token.value === "DELETE"), false);
  assert.equal(statements[0].tokens.some((token) => token.kind === "comment"), false);
  assert.deepEqual(result.issues, []);
});
test("nested comments remain opaque and unsupported nested dialects are reported", () => {
  const sql = "/* start /* DELETE FROM x */ still comment */ SELECT 1;";
  assert.equal(splitStatements(lexSQL(sql, "postgresql").tokens).length, 1);
  assert.equal(lexSQL(sql, "postgresql").tokens[0].kind, "comment");
  assert.ok(lexSQL(sql, "mysql").issues.some((issue) => issue.code === "NESTED_COMMENT_DIALECT"));
});
test("PostgreSQL dollar quotes, escaped literals and bind values retain their boundaries", () => {
  const sql = "DO $body$ BEGIN DELETE FROM users; RAISE NOTICE '$1'; END $body$;\nSELECT E'can\\'t;delete', $1, $2::uuid;";
  const result = lexSQL(sql, "postgresql");
  const statements = splitStatements(result.tokens, "postgresql");
  assert.equal(statements.length, 2);
  assert.deepEqual(result.tokens.filter((token) => token.kind === "parameter").map((token) => token.value), ["$1", "$2"]);
  assert.equal(statements[1].startLine, 2);
  assert.ok(result.tokens.some((token) => token.kind === "symbol" && token.value === "::"));
  assert.deepEqual(result.issues, []);
});
test("identifier decoding preserves quoted keyword names, embedded quotes and brackets", () => {
  const pg = lexSQL('SELECT "where", "odd""name" FROM "Sales"."Order";', "postgresql");
  assert.deepEqual(pg.tokens.filter((token) => token.kind === "identifier").map((token) => token.value), ["where", 'odd"name', "Sales", "Order"]);
  const ms = lexSQL("SELECT [odd]]name] FROM [dbo].[Order];", "sqlserver");
  assert.deepEqual(ms.tokens.filter((token) => token.kind === "identifier").map((token) => token.value), ["odd]name", "dbo", "Order"]);
  const mysql = lexSQL("SELECT `odd``name` FROM `Order`;", "mysql");
  assert.equal(mysql.tokens[1].value, "odd`name");
});
test("parenthesis depth identifies outer predicates separately from inner clauses", () => {
  const result = lexSQL("UPDATE users SET status=(SELECT value FROM settings WHERE id=$1) WHERE id=$2;", "postgresql");
  const wheres = result.tokens.filter((token) => token.kind === "word" && token.value === "WHERE");
  assert.deepEqual(wheres.map((token) => token.depth), [1, 0]);
  assert.equal(result.tokens.find((token) => token.value === "(")?.depth, 0);
  assert.equal(result.tokens.find((token) => token.value === ")")?.depth, 0);
  assert.deepEqual(result.issues, []);
});
test("parameters follow dialect-specific rules and PostgreSQL JSON operators are not binds", () => {
  const pg = lexSQL("SELECT payload ? 'key', payload ?| array['x'], payload ?& array['y'] WHERE id=$1;", "postgresql");
  assert.deepEqual(pg.tokens.filter((token) => token.kind === "parameter").map((token) => token.value), ["$1"]);
  assert.deepEqual(pg.tokens.filter((token) => ["?", "?|", "?&"].includes(token.value)).map((token) => token.kind), ["symbol", "symbol", "symbol"]);
  const sqlite = lexSQL("SELECT ?1, ?, :name, @value, $label;", "sqlite");
  assert.deepEqual(sqlite.tokens.filter((token) => token.kind === "parameter").map((token) => token.value), ["?1", "?", ":name", "@value", "$label"]);
  const sqlserver = lexSQL("SELECT @tenant_id, @@ROWCOUNT, N'@not_a_bind';", "sqlserver");
  assert.deepEqual(sqlserver.tokens.filter((token) => token.kind === "parameter").map((token) => token.value), ["@tenant_id"]);
  assert.equal(sqlserver.tokens.find((token) => token.value === "@@ROWCOUNT")?.kind, "word");
});
test("SQL Server GO splits only whole-line batches and other dialects keep a column named go", () => {
  const ms = lexSQL("CREATE TABLE dbo.a(id int)\nGO -- batch\nCREATE TABLE dbo.b(id int)\nGO\n", "sqlserver");
  assert.equal(splitStatements(ms.tokens, "sqlserver").length, 2);
  const pg = lexSQL("SELECT\ngo\nFROM demo;", "postgresql");
  assert.equal(splitStatements(pg.tokens, "postgresql").length, 1);
  assert.equal(splitStatements(pg.tokens).length, 1);
});
test("MySQL comments obey dash whitespace and executable blocks remain explicit gaps", () => {
  const result = lexSQL('SELECT 1--2; # normal comment\n/*!50000 DELETE FROM users */; SELECT "text";', "mysql");
  assert.equal(splitStatements(result.tokens, "mysql").length, 2);
  assert.ok(result.issues.some((issue) => issue.code === "EXECUTABLE_COMMENT"));
  assert.ok(result.issues.some((issue) => issue.code === "MYSQL_DOUBLE_QUOTE_MODE"));
  assert.equal(result.tokens.filter((token) => token.kind === "comment").length, 2);
  assert.equal(result.tokens.find((token) => token.text === '"text"')?.kind, "string");
});
test("DELIMITER is reported without silently claiming procedural SQL parsing", () => {
  const result = lexSQL("DELIMITER $$\nCREATE PROCEDURE sample() BEGIN SELECT 1; END$$\nDELIMITER ;", "mysql");
  assert.ok(result.issues.some((issue) => issue.code === "DELIMITER_DIRECTIVE"));
});
test("malformed strings, identifiers, comments and parentheses produce errors", () => {
  for (const [sql, code] of [["SELECT 'unfinished", "UNTERMINATED_STRING"], ['SELECT "unfinished', "UNTERMINATED_IDENTIFIER"], ["/* unfinished", "UNTERMINATED_COMMENT"], ["SELECT (1", "UNBALANCED_PARENTHESES"], ["SELECT 1)", "UNBALANCED_PARENTHESES"], ["SELECT $tag$unfinished", "UNTERMINATED_STRING"]]) {
    const result = lexSQL(sql, "postgresql");
    assert.ok(result.issues.some((issue) => issue.code === code && issue.severity === "error"), sql);
  }
});
test("line and column anchors remain correct for LF, CRLF and CR", () => {
  const result = lexSQL('-- heading\r\nSELECT\r  "hello"\nFROM t;', "postgresql");
  const hello = result.tokens.find((token) => token.value === "hello");
  assert.equal(hello.line, 3);
  assert.equal(hello.column, 3);
  const statement = splitStatements(result.tokens)[0];
  assert.equal(statement.startLine, 2);
  assert.equal(statement.endLine, 4);
  assert.equal(result.tokens.find((token) => token.value === "FROM")?.line, 4);
});
test("empty/comment-only input has no statements and delimiters inside literals do not split", () => {
  assert.deepEqual(splitStatements(lexSQL("-- only\n/* comment */").tokens), []);
  const result = lexSQL(`SELECT ';', '()', "semi;colon"; SELECT 2;`, "postgresql");
  assert.equal(splitStatements(result.tokens).length, 2);
  assert.deepEqual(result.issues, []);
});
