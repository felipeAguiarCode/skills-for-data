// tests/review.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { createHash as createHash2 } from "node:crypto";

// source/review.ts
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

// source/review.ts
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
  const main = scopes[0];
  if (main.head >= 0 && word(tokens[main.head]) === "EXPLAIN") {
    const head = tokens.findIndex((token, index) => index > main.head && token.depth === 0 && ["SELECT", "UPDATE", "DELETE", "INSERT", "MERGE", "REPLACE"].includes(word(token)));
    if (head >= 0) scopes.push({ ...main, head });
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
function reviewCatalog(catalog2, statements, dialect, add) {
  if (!catalog2) return;
  if (!record(catalog2) || catalog2.version !== 1 || catalog2.kind !== "sql-schema-index" || !Array.isArray(catalog2.objects) || !Array.isArray(catalog2.files) || !Array.isArray(catalog2.issues) || catalog2.issues.some((issue) => !record(issue) || !["error", "warning", "info"].includes(String(issue.severity))) || catalog2.objects.some((object) => !record(object) || !Array.isArray(object.name) || !object.name.length || object.name.some((name) => typeof name !== "string") || !Array.isArray(object.quoted) || object.quoted.length !== object.name.length || object.quoted.some((quoted) => typeof quoted !== "boolean"))) {
    add("CATALOG_INVALID", "error", "O cat\xE1logo n\xE3o tem o formato sql-schema-index vers\xE3o 1 esperado. Gere-o novamente com catalog.");
    return;
  }
  if (catalog2.dialect && catalog2.dialect !== dialect) add("CATALOG_DIALECT", "error", "O dialeto do cat\xE1logo difere do dialeto informado para a query.");
  if (catalog2.issues.some((issue) => issue.severity === "error")) add("CATALOG_HAS_ERRORS", "error", "O cat\xE1logo cont\xE9m erros de leitura ou an\xE1lise; revise suas fontes antes de usar refer\xEAncias dele.");
  if (catalog2.mode === "migrations" || catalog2.objects.some((object) => object.operation !== "create")) add("SCHEMA_STATE_REVIEW", "warning", "H\xE1 migrations ou altera\xE7\xF5es DDL. O \xEDndice n\xE3o representa automaticamente o estado final do banco.");
  add("CATALOG_SOURCE_UNVERIFIED", "info", "Refer\xEAncias foram comparadas com o \xEDndice fornecido. Use verify-sources para conferir os hashes; a exist\xEAncia real no banco n\xE3o foi verificada.");
  const known = catalog2.objects.filter((object) => ["table", "view"].includes(object.kind) && object.operation === "create");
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
    const scopes = getScopes(tokens2), main = scopes.find((scope) => scope.start === 0 && scope.depth === 0);
    const kind = main ? word(tokens2[main.head]) : "UNKNOWN";
    if (!main) add("UNRECOGNIZED_STATEMENT", "warning", "A instru\xE7\xE3o n\xE3o foi reconhecida pelo auditor lexical. Fa\xE7a revis\xE3o manual de sintaxe e efeitos.", tokens2[0], index + 1);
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
  return { version: 1, kind: "sql-query-review", dialect, sqlSha256: createHash("sha256").update(sql).digest("hex"), status: errors ? "blocked" : "review_required", notExecuted: true, method: "offline-lexical", errors, warnings: issues.filter((issue) => issue.severity === "warning").length, issues, statements: reviewed, parameters: [...parameters].map(([placeholder, occurrences]) => ({ placeholder, occurrences })), limitations: [...LIMITATIONS] };
}

// tests/review.test.ts
var review = (sql, dialect = "postgresql") => getQueryReview({ sql, dialect });
var codes = (result) => result.issues.map((issue) => issue.code);
var positional = (dialect, positions) => ({ version: 1, dialect, style: "positional", parameters: positions.map((position) => ({ position, name: `binding_${position}`, sqlType: "integer", required: true, nullable: false, description: `Identificador ${position}` })) });
var named = (dialect, names) => ({ version: 1, dialect, style: "named", parameters: names.map((name) => ({ name, sqlType: "integer", required: true, nullable: false, description: `Identificador ${name}` })) });
var catalog = () => ({
  version: 1,
  kind: "sql-schema-index",
  root: "/virtual/schema",
  dialect: "postgresql",
  mode: "snapshot",
  fileOrder: "lexical-inventory",
  files: [{ path: "schema.sql", sha256: "a".repeat(64), bytes: 25, lines: 1 }],
  issues: [],
  coverage: { authoritative: false, requiresManualReview: true, reason: "\xCDndice lexical parcial." },
  objects: ["customers", "orders"].map((name) => ({ kind: "table", operation: "create", name: ["public", name], quoted: [false, false], source: { file: "schema.sql", startLine: 1, endLine: 1 }, columns: [], references: [], complete: false }))
});
test("SELECT permanece review_required, nunca executado, com hash e limita\xE7\xF5es", () => {
  const sql = "SELECT 1;";
  const result = review(sql);
  assert.equal(result.status, "review_required");
  assert.equal(result.notExecuted, true);
  assert.equal(result.method, "offline-lexical");
  assert.equal(result.errors, 0);
  assert.equal(result.sqlSha256, createHash2("sha256").update(sql).digest("hex"));
  assert.ok(result.limitations.length >= 4);
  assert.equal(result.statements[0].mutates, false);
});
test("arquivo vazio e coment\xE1rios n\xE3o s\xE3o uma query", () => {
  assert.ok(codes(review("-- SELECT 1\n /* comment */")).includes("EMPTY_SQL"));
});
test("UPDATE e DELETE exigem WHERE pr\xF3prio", () => {
  for (const sql of ["UPDATE customers SET active = false;", "DELETE FROM customers;"]) {
    const result = review(sql);
    assert.equal(result.status, "blocked");
    assert.ok(codes(result).includes("WRITE_WITHOUT_WHERE"));
    assert.equal(result.statements[0].hasWhere, false);
  }
});
test("strings, identificadores e coment\xE1rios n\xE3o fabricam WHERE", () => {
  for (const sql of ["UPDATE customers SET name = 'WHERE id = 1' -- WHERE id=2", 'UPDATE customers SET "where" = 1 /* WHERE id=2 */', "UPDATE customers SET name = $$WHERE id=3$$;"]) {
    assert.ok(codes(review(sql)).includes("WRITE_WITHOUT_WHERE"));
  }
});
test("WHERE dentro de subconsulta n\xE3o restringe UPDATE externo", () => {
  const result = review("UPDATE customers SET name = (SELECT name FROM orders WHERE id = 7);");
  assert.ok(codes(result).includes("WRITE_WITHOUT_WHERE"));
  assert.equal(result.statements[0].hasWhere, false);
});
test("CTE com DELETE sem filtro bloqueia mesmo com SELECT principal filtrado", () => {
  const result = review("WITH removed AS (DELETE FROM orders RETURNING id) SELECT id FROM removed WHERE id = 1;");
  assert.equal(result.statements[0].kind, "SELECT");
  assert.equal(result.statements[0].mutates, true);
  assert.equal(result.statements[0].hasWhere, false);
  assert.ok(codes(result).includes("WRITE_WITHOUT_WHERE"));
});
test("WHERE da CTE SELECT n\xE3o restringe UPDATE principal", () => {
  assert.ok(codes(review("WITH chosen AS (SELECT id FROM orders WHERE id=1) UPDATE customers SET active=false;")).includes("WRITE_WITHOUT_WHERE"));
});
test("CTE DML com filtro pr\xF3prio \xE9 identificada sem fabricar erro de filtro", () => {
  const result = review("WITH changed AS (UPDATE orders SET state=2 WHERE id=1 RETURNING id) SELECT id FROM changed;");
  assert.equal(result.statements[0].hasWhere, true);
  assert.ok(!codes(result).includes("WRITE_WITHOUT_WHERE"));
});
test("FOR UPDATE e ON CONFLICT DO UPDATE n\xE3o viram UPDATE independente", () => {
  assert.ok(!codes(review("SELECT id FROM orders WHERE id=1 FOR UPDATE;")).includes("WRITE_WITHOUT_WHERE"));
  assert.ok(!codes(review("SELECT id FROM orders WHERE id=1 FOR NO KEY UPDATE;")).includes("UNSEGMENTED_SQL"));
  assert.ok(!codes(review("INSERT INTO orders (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET id=excluded.id;")).includes("WRITE_WITHOUT_WHERE"));
  assert.ok(!codes(review("INSERT INTO orders (id) VALUES (1) ON DUPLICATE KEY UPDATE id=1;", "mysql")).includes("WRITE_WITHOUT_WHERE"));
});
test("batch sem separadores n\xE3o empresta WHERE de uma opera\xE7\xE3o para outra", () => {
  for (const sql of ["UPDATE orders SET state=1 DELETE FROM customers WHERE id=2;", "UPDATE orders SET state=1 SELECT id FROM customers WHERE id=2;", "BEGIN TRANSACTION UPDATE orders SET state=1 SELECT id FROM customers WHERE id=2;"]) {
    const result = review(sql, "sqlserver");
    assert.ok(codes(result).includes("UNSEGMENTED_SQL"));
    assert.ok(codes(result).includes("WRITE_WITHOUT_WHERE"));
  }
});
test("allowAllRows registra inten\xE7\xE3o e n\xE3o autoriza execu\xE7\xE3o", () => {
  const result = getQueryReview({ sql: "DELETE FROM orders;", dialect: "postgresql", allowAllRows: true });
  assert.equal(result.status, "review_required");
  assert.ok(codes(result).includes("ALL_ROWS_EXPLICIT"));
  assert.ok(!codes(result).includes("WRITE_WITHOUT_WHERE"));
  assert.equal(result.notExecuted, true);
});
test("tautologias s\xE3o bloqueadas inclusive com allowAllRows", () => {
  for (const predicate of ["1 = 1", "TRUE", "(TRUE)", "NOT FALSE", "(id = 2) OR (1=1)", "'same' = 'same'", "TRUE AND (1=1)"]) {
    const result = getQueryReview({ sql: `DELETE FROM orders WHERE ${predicate};`, dialect: "postgresql", allowAllRows: true });
    assert.ok(codes(result).includes("TAUTOLOGICAL_WHERE"), predicate);
    assert.equal(result.status, "blocked");
  }
});
test("1=1 AND filtro n\xE3o \xE9 reduzido a tautologia", () => {
  assert.ok(!codes(review("DELETE FROM orders WHERE 1=1 AND id=2;")).includes("TAUTOLOGICAL_WHERE"));
});
test("literal num\xE9rico verdadeiro s\xF3 nos perfis MySQL/SQLite", () => {
  for (const dialect of ["mysql", "sqlite"]) assert.ok(codes(review("DELETE FROM orders WHERE 42;", dialect)).includes("TAUTOLOGICAL_WHERE"));
  assert.ok(!codes(review("DELETE FROM orders WHERE 42;")).includes("TAUTOLOGICAL_WHERE"));
});
test("WHERE vazio \xE9 bloqueado", () => {
  assert.ok(codes(review("DELETE FROM orders WHERE RETURNING id;")).includes("EMPTY_WHERE"));
});
test("UPDATE FROM, UPDATE JOIN e DELETE alias t\xEAm revis\xE3o de cardinalidade", () => {
  for (const [sql, dialect] of [
    ["UPDATE customers c SET active=false FROM orders o WHERE c.id=o.customer_id;", "postgresql"],
    ["UPDATE customers c JOIN orders o ON o.customer_id=c.id SET active=0 WHERE c.id=2;", "mysql"],
    ["DELETE c FROM customers c JOIN orders o ON o.customer_id=c.id WHERE c.id=2;", "mysql"]
  ]) assert.ok(codes(review(sql, dialect)).includes("JOINED_WRITE_REVIEW"));
});
test("coment\xE1rios execut\xE1veis e DELIMITER bloqueiam a revis\xE3o incompleta", () => {
  assert.ok(codes(review("SELECT 1; /*! DELETE FROM orders */", "mysql")).includes("OPAQUE_SQL"));
  assert.ok(codes(review("DELIMITER $$\nSELECT 1$$", "mysql")).includes("OPAQUE_SQL"));
});
test("literais n\xE3o fechados e par\xEAnteses desequilibrados preservam erro lexical", () => {
  assert.ok(codes(review("SELECT 'unterminated")).includes("UNTERMINATED_STRING"));
  assert.ok(codes(review("SELECT (1;")).includes("UNBALANCED_PARENTHESES"));
  assert.equal(review("SELECT /* not closed").status, "blocked");
});
test("comandos citados em string n\xE3o s\xE3o tratados como efeitos", () => {
  const result = review("SELECT 'DROP TABLE orders; COMMIT; DELETE FROM customers;' AS text;");
  assert.equal(result.errors, 0);
  assert.ok(!codes(result).includes("DDL_OR_PRIVILEGE_REVIEW"));
  assert.ok(!codes(result).includes("COMMIT_PRESENT"));
});
test("EXPLAIN ANALYZE avisa execu\xE7\xE3o e revisa o UPDATE inclu\xEDdo", () => {
  const result = review("EXPLAIN (ANALYZE, BUFFERS) UPDATE orders SET state=1;");
  assert.ok(codes(result).includes("EXPLAIN_ANALYZE_EXECUTES"));
  assert.ok(codes(result).includes("WRITE_WITHOUT_WHERE"));
});
test("efeitos de SELECT INTO, exporta\xE7\xE3o, COMMIT e DDL s\xE3o sinalizados", () => {
  assert.ok(codes(review("SELECT id INTO archived FROM orders;")).includes("SELECT_INTO_EFFECT"));
  assert.ok(codes(review("SELECT id FROM orders INTO OUTFILE '/tmp/out';", "mysql")).includes("FILE_EXPORT_EFFECT"));
  assert.ok(codes(review("COMMIT;")).includes("COMMIT_PRESENT"));
  assert.ok(codes(review("TRUNCATE TABLE orders; DROP TABLE customers;")).includes("DDL_OR_PRIVILEGE_REVIEW"));
  assert.ok(codes(review("SET autocommit = 1;", "mysql")).includes("SESSION_OR_EXTERNAL_EFFECT"));
});
test("SQL din\xE2mico e rotinas t\xEAm bloqueio expl\xEDcito", () => {
  for (const sql of ["DO $$BEGIN DELETE FROM orders; END$$;", "CALL perform_cleanup();", "EXECUTE 'DELETE FROM orders';"]) assert.ok(codes(review(sql)).includes("OPAQUE_EXECUTION"));
  assert.ok(codes(review("CREATE FUNCTION run() RETURNS void AS $$DELETE FROM orders;$$ LANGUAGE SQL;")).includes("ROUTINE_BODY_REVIEW"));
});
test("fun\xE7\xE3o com efeito \xE9 distinguida de coluna com mesmo nome", () => {
  assert.ok(codes(review("SELECT nextval('seq');")).includes("FUNCTION_EFFECT_REVIEW"));
  assert.ok(!codes(review("SELECT nextval FROM orders;")).includes("FUNCTION_EFFECT_REVIEW"));
});
test("wildcard avisa mas COUNT(*) n\xE3o \xE9 exposi\xE7\xE3o de todas as colunas", () => {
  assert.ok(codes(review("SELECT o.* FROM orders o;")).includes("WILDCARD_PROJECTION"));
  assert.ok(!codes(review("SELECT COUNT(*) FROM orders;")).includes("WILDCARD_PROJECTION"));
});
test("pagina\xE7\xE3o exige revis\xE3o de ordena\xE7\xE3o", () => {
  assert.ok(codes(review("SELECT id FROM orders OFFSET 20 LIMIT 10;")).includes("UNORDERED_PAGINATION"));
  assert.ok(!codes(review("SELECT id FROM orders ORDER BY id OFFSET 20 LIMIT 10;")).includes("UNORDERED_PAGINATION"));
});
test("PostgreSQL conta repeti\xE7\xF5es e aceita cast sem inventar placeholder", () => {
  const result = getQueryReview({ sql: "SELECT $1::integer + $1 + $2;", dialect: "postgresql", parameters: positional("postgresql", [1, 2]) });
  assert.equal(result.errors, 0);
  assert.deepEqual(result.parameters, [{ placeholder: "$1", occurrences: 2 }, { placeholder: "$2", occurrences: 1 }]);
});
test("PostgreSQL bloqueia lacunas, posi\xE7\xE3o zero e posi\xE7\xE3o n\xE3o represent\xE1vel", () => {
  assert.ok(codes(review("SELECT $1, $3;")).includes("PARAMETER_GAP"));
  assert.ok(codes(review("SELECT $0;")).includes("PARAMETER_POSITION"));
  assert.ok(codes(review("SELECT $9007199254740993;")).includes("PARAMETER_POSITION"));
});
test("operadores JSON PostgreSQL n\xE3o contam como bindings MySQL", () => {
  const result = review("SELECT data ? 'key', data ?| ARRAY['a'], data ?& ARRAY['b'] FROM orders;");
  assert.deepEqual(result.parameters, []);
  assert.ok(!codes(result).includes("PARAMETER_STYLE"));
});
test("MySQL ? segue ordem de ocorr\xEAncia, @variable \xE9 estado de sess\xE3o", () => {
  const result = getQueryReview({ sql: "SELECT ?, ?, @session_value;", dialect: "mysql", parameters: positional("mysql", [1, 2]) });
  assert.equal(result.errors, 0);
  assert.deepEqual(result.parameters, [{ placeholder: "?", occurrences: 2 }]);
  assert.ok(codes(result).includes("MYSQL_SESSION_VARIABLE"));
});
test("SQLite nomes repetidos usam um contrato e prefixos misturados s\xE3o amb\xEDguos", () => {
  const result = getQueryReview({ sql: "SELECT :id + :id, @tenant;", dialect: "sqlite", parameters: named("sqlite", ["id", "tenant"]) });
  assert.equal(result.errors, 0);
  assert.ok(codes(review("SELECT :id, @id;", "sqlite")).includes("AMBIGUOUS_PARAMETER_PREFIX"));
  assert.ok(codes(review("SELECT :id, ?;", "sqlite")).includes("MIXED_PARAMETER_STYLES"));
});
test("SQLite ?NNN preserva posi\xE7\xF5es expl\xEDcitas e avan\xE7a a pr\xF3xima posi\xE7\xE3o", () => {
  const result = getQueryReview({ sql: "SELECT ?3, ?, ?3;", dialect: "sqlite", parameters: positional("sqlite", [3, 4]) });
  assert.equal(result.errors, 0);
  assert.deepEqual(result.parameters, [{ placeholder: "?3", occurrences: 2 }, { placeholder: "?", occurrences: 1 }]);
});
test("SQL Server separa DECLARE local e @@system de par\xE2metros externos", () => {
  const result = getQueryReview({ sql: "DECLARE @limit int = 10; SELECT @limit, @cutoff, @@ROWCOUNT;", dialect: "sqlserver", parameters: named("sqlserver", ["cutoff"]) });
  assert.equal(result.errors, 0);
  assert.deepEqual(result.parameters, [{ placeholder: "@cutoff", occurrences: 1 }]);
  assert.ok(codes(result).includes("LOCAL_VARIABLES_REVIEW"));
});
test("SQL Server DECLARE sem ponto e v\xEDrgula n\xE3o captura bindings do SELECT", () => {
  const result = review("DECLARE @local int\nSELECT @local, @external;", "sqlserver");
  assert.deepEqual(result.parameters, [{ placeholder: "@external", occurrences: 1 }]);
});
test("n\xE3o aceita um binding de valor em posi\xE7\xE3o de tabela", () => {
  assert.ok(codes(review("SELECT id FROM $1;")).includes("PARAMETER_AS_IDENTIFIER"));
  assert.ok(codes(review("SELECT id FROM @table;", "sqlserver")).includes("TABLE_VARIABLE_REVIEW"));
});
test("manifesto detecta ausentes, duplicados e n\xE3o utilizados", () => {
  const result = getQueryReview({ sql: "SELECT $1, $2;", dialect: "postgresql", parameters: positional("postgresql", [1, 1, 3]) });
  for (const code of ["DUPLICATE_PARAMETER", "MISSING_PARAMETER", "UNUSED_PARAMETER"]) assert.ok(codes(result).includes(code));
});
test("manifesto exige tipos booleanos, formato e exemplos coerentes", () => {
  const parameter = { name: ":id", sqlType: "", description: "", required: "true", nullable: false, example: null, values: [1] };
  const result = getQueryReview({ sql: "SELECT :id;", dialect: "sqlite", parameters: { version: 1, dialect: "sqlite", style: "named", parameters: [parameter] } });
  assert.equal(result.status, "blocked");
  assert.ok(result.errors >= 5);
  assert.ok(codes(result).includes("PARAMETERS_INVALID"));
});
test("manifesto rejeita dialeto e estilo incompat\xEDveis e aceita lista vazia", () => {
  const bad = getQueryReview({ sql: "SELECT $1;", dialect: "postgresql", parameters: named("sqlite", ["id"]) });
  assert.ok(codes(bad).includes("PARAMETERS_DIALECT"));
  assert.ok(codes(bad).includes("PARAMETERS_STYLE"));
  assert.equal(getQueryReview({ sql: "SELECT 1;", dialect: "postgresql", parameters: positional("postgresql", []) }).errors, 0);
});
test("cat\xE1logo reconhece schema qualificado e CTE sem falsos desconhecidos", () => {
  const result = getQueryReview({ sql: "WITH chosen AS (SELECT id FROM public.orders) SELECT id FROM CHOSEN;", dialect: "postgresql", catalog: catalog() });
  assert.ok(!codes(result).includes("TABLE_NOT_INDEXED"));
  assert.ok(codes(result).includes("CATALOG_SOURCE_UNVERIFIED"));
});
test("cat\xE1logo malformado gera erro revis\xE1vel em vez de exce\xE7\xE3o", () => {
  const index = catalog();
  index.issues = [null];
  const result = getQueryReview({ sql: "SELECT id FROM orders;", dialect: "postgresql", catalog: index });
  assert.ok(codes(result).includes("CATALOG_INVALID"));
});
test("cat\xE1logo n\xE3o interpreta EXTRACT FROM como uma tabela", () => {
  const result = getQueryReview({ sql: "SELECT EXTRACT(YEAR FROM created_at) FROM orders;", dialect: "postgresql", catalog: catalog() });
  assert.ok(!codes(result).includes("TABLE_NOT_INDEXED"));
});
test("cat\xE1logo resolve UPDATE alias a partir de FROM sem prometer colunas", () => {
  const result = getQueryReview({ sql: "UPDATE o SET state=1 FROM orders o WHERE o.id=2;", dialect: "postgresql", catalog: catalog() });
  assert.ok(!codes(result).includes("TABLE_NOT_INDEXED"));
  assert.ok(codes(result).includes("JOINED_WRITE_REVIEW"));
});
test("cat\xE1logo desconhecido e ambiguidades s\xE3o avisos expl\xEDcitos", () => {
  const index = catalog();
  index.objects.push({ ...index.objects[1], name: ["archive", "orders"] });
  const result = getQueryReview({ sql: "SELECT id FROM missing; SELECT id FROM orders;", dialect: "postgresql", catalog: index });
  assert.ok(codes(result).includes("TABLE_NOT_INDEXED"));
  assert.ok(codes(result).includes("AMBIGUOUS_TABLE"));
  assert.equal(result.status, "review_required");
});
test("cat\xE1logo respeita capitaliza\xE7\xE3o de nomes PostgreSQL delimitados", () => {
  const index = catalog();
  index.objects.push({ ...index.objects[0], name: ["public", "Customer"], quoted: [false, true] });
  const found = getQueryReview({ sql: 'SELECT id FROM "Customer";', dialect: "postgresql", catalog: index });
  const missing = getQueryReview({ sql: "SELECT id FROM customer;", dialect: "postgresql", catalog: index });
  assert.ok(!codes(found).includes("TABLE_NOT_INDEXED"));
  assert.ok(codes(missing).includes("TABLE_NOT_INDEXED"));
});
test("cat\xE1logo de migrations n\xE3o \xE9 apresentado como estado final", () => {
  const index = catalog();
  index.mode = "migrations";
  assert.ok(codes(getQueryReview({ sql: "SELECT id FROM orders;", dialect: "postgresql", catalog: index })).includes("SCHEMA_STATE_REVIEW"));
});
test("auditor n\xE3o modifica fontes, manifesto ou cat\xE1logo recebidos", () => {
  const options = { sql: "SELECT $1 FROM orders;", dialect: "postgresql", catalog: catalog(), parameters: positional("postgresql", [1]) };
  const before = JSON.stringify(options);
  getQueryReview(options);
  assert.equal(JSON.stringify(options), before);
});
