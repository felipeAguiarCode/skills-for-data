import type { Dialect, Issue, LexResult, SqlStatement, SqlToken } from './types';

type Cursor = { offset: number; line: number; column: number };
const isWordStart = (value: string): boolean => /[\p{L}_#]/u.test(value);
const isWordPart = (value: string): boolean => /[\p{L}\p{N}_$#]/u.test(value);

/** A conservative tokenizer, not a SQL parser or execution boundary. */
export function lexSQL(sql: string, dialect?: Dialect): LexResult {
  const tokens: SqlToken[] = [];
  const issues: Issue[] = [];
  const cursor: Cursor = { offset: 0, line: 1, column: 1 };
  const openings: number[] = [];
  let depth = 0;

  function advance(end: number): void {
    while (cursor.offset < end) {
      const char = sql[cursor.offset++];
      if (char === '\n') { cursor.line++; cursor.column = 1; }
      else if (char === '\r' && sql[cursor.offset] !== '\n') { cursor.line++; cursor.column = 1; }
      else cursor.column++;
    }
  }

  function emit(kind: SqlToken['kind'], end: number, value?: string): void {
    const text = sql.slice(cursor.offset, end);
    tokens.push({ kind, text, value: value ?? text, start: cursor.offset, end, line: cursor.line, column: cursor.column, depth });
    advance(end);
  }

  function issue(code: string, severity: Issue['severity'], message: string, line = cursor.line): void {
    issues.push({ code, severity, message, line });
  }

  function scanComment(): boolean {
    const start = cursor.offset;
    const mysqlDash = dialect !== 'mysql' || start + 2 === sql.length || /\s/.test(sql[start + 2]);
    if ((sql.startsWith('--', start) && mysqlDash) || (sql[start] === '#' && dialect === 'mysql')) {
      let end = start;
      while (end < sql.length && !/[\r\n]/.test(sql[end])) end++;
      emit('comment', end);
      return true;
    }
    if (!sql.startsWith('/*', start)) return false;
    let nesting = 1;
    let end = start + 2;
    let nested = false;
    while (end < sql.length && nesting) {
      if (sql.startsWith('/*', end)) { nesting++; nested = true; end += 2; }
      else if (sql.startsWith('*/', end)) { nesting--; end += 2; }
      else end++;
    }
    if (nesting) issue('UNTERMINATED_COMMENT', 'error', 'Comentário de bloco não foi fechado.');
    if (sql[start + 2] === '!' || /^\/\*[mM]!/.test(sql.slice(start, start + 4))) {
      issue('EXECUTABLE_COMMENT', 'warning', 'Comentário executável MySQL/MariaDB detectado; seu conteúdo não foi analisado como SQL.');
    }
    if (nested && (dialect === 'mysql' || dialect === 'sqlite')) {
      issue('NESTED_COMMENT_DIALECT', 'warning', 'Comentário aninhado exige revisão: o lexer conserva o bloco completo, sem afirmar a semântica do dialeto.');
    }
    emit('comment', end);
    return true;
  }

  function scanQuoted(): boolean {
    const start = cursor.offset;
    const prefix = /^(?:[eEnNbBxX]|[uU]&)'/.exec(sql.slice(start));
    const quoteAt = prefix ? start + prefix[0].length - 1 : start;
    const quote = sql[quoteAt];
    const bracket = quote === '[' && dialect !== 'postgresql' && dialect !== 'mysql';
    if (!prefix && quote !== "'" && quote !== '"' && quote !== '`' && !bracket) return false;
    const closer = bracket ? ']' : quote;
    const kind = quote === "'" || (quote === '"' && dialect === 'mysql') ? 'string' : 'identifier';
    const backslash = dialect === 'mysql' || (prefix?.[0].toUpperCase().startsWith('E') ?? false);
    let end = quoteAt + 1;
    let value = '';
    let closed = false;
    while (end < sql.length) {
      if (sql[end] === closer) {
        if (sql[end + 1] === closer) { value += closer; end += 2; continue; }
        end++; closed = true; break;
      }
      if (backslash && sql[end] === '\\' && end + 1 < sql.length) {
        value += sql.slice(end, end + 2); end += 2; continue;
      }
      value += sql[end++];
    }
    if (!closed) issue(kind === 'string' ? 'UNTERMINATED_STRING' : 'UNTERMINATED_IDENTIFIER', 'error', kind === 'string' ? 'Literal de texto não foi fechado.' : 'Identificador delimitado não foi fechado.');
    if (dialect === 'mysql' && quote === '"') issue('MYSQL_DOUBLE_QUOTE_MODE', 'warning', 'Aspas duplas foram tratadas como texto. Confirme SQL_MODE/ANSI_QUOTES antes de interpretar esse trecho.');
    emit(kind, end, value);
    return true;
  }

  function scanDollarString(): boolean {
    if (dialect && dialect !== 'postgresql') return false;
    const match = /^(?:\$\$|\$[A-Za-z_][A-Za-z0-9_]*\$)/.exec(sql.slice(cursor.offset));
    if (!match) return false;
    const start = cursor.offset;
    const after = start + match[0].length;
    const closing = sql.indexOf(match[0], after);
    if (closing < 0) issue('UNTERMINATED_STRING', 'error', 'Literal dollar-quoted PostgreSQL não foi fechado.');
    emit('string', closing < 0 ? sql.length : closing + match[0].length, sql.slice(after, closing < 0 ? sql.length : closing));
    return true;
  }

  function scanParameter(): boolean {
    const tail = sql.slice(cursor.offset);
    if (tail.startsWith('::') || tail.startsWith(':=')) { emit('symbol', cursor.offset + 2); return true; }
    if (tail.startsWith('@@')) {
      const system = /^@@[A-Za-z_][A-Za-z0-9_$]*/.exec(tail);
      if (system) { emit('word', cursor.offset + system[0].length); return true; }
    }
    if (dialect === 'postgresql' && tail[0] === '?') { emit('symbol', cursor.offset + (/^[?][|&]/.test(tail) ? 2 : 1)); return true; }
    const match = /^(?:\$\d+|\?\d*|:[A-Za-z_][A-Za-z0-9_]*|@[A-Za-z_][A-Za-z0-9_$]*)/.exec(tail)
      ?? (dialect === 'sqlite' ? /^\$[A-Za-z_][A-Za-z0-9_]*/.exec(tail) : null);
    if (!match) return false;
    emit('parameter', cursor.offset + match[0].length);
    return true;
  }

  while (cursor.offset < sql.length) {
    const start = cursor.offset;
    const char = sql[start];
    if (/\s/.test(char)) { advance(start + 1); continue; }
    if (scanComment() || scanDollarString() || scanQuoted() || scanParameter()) continue;
    if (isWordStart(char)) {
      let end = start + 1;
      while (end < sql.length && isWordPart(sql[end])) end++;
      const word = sql.slice(start, end);
      if (word.toUpperCase() === 'DELIMITER' && !sql.slice(sql.lastIndexOf('\n', start - 1) + 1, start).trim()) {
        issue('DELIMITER_DIRECTIVE', 'warning', 'DELIMITER é uma diretiva de cliente; rotinas e seus delimitadores exigem revisão manual.');
      }
      emit('word', end);
      continue;
    }
    const number = /^(?:0[xX][\da-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(sql.slice(start));
    if (number) { emit('number', start + number[0].length); continue; }
    if (char === ')') {
      if (!openings.length) issue('UNBALANCED_PARENTHESES', 'error', 'Parêntese de fechamento sem abertura correspondente.');
      else openings.pop();
      depth = Math.max(0, depth - 1);
    }
    if (char === '\0') issue('INVALID_CONTROL_CHARACTER', 'error', 'O SQL contém caractere NUL.');
    const operator = /^(?:->>|#>>|->|#>|<=|>=|<>|!=|\|\||&&|@>|<@)/.exec(sql.slice(start));
    emit('symbol', start + (operator?.[0].length ?? 1));
    if (char === '(') { openings.push(tokens[tokens.length - 1].line); depth++; }
  }
  if (openings.length) issue('UNBALANCED_PARENTHESES', 'error', `${openings.length} parêntese(s) de abertura sem fechamento.`, openings[0]);
  return { tokens, issues };
}

/** Split outside parentheses/literals; comments are not part of statement tokens. */
export function splitStatements(tokens: SqlToken[], dialect?: Dialect): SqlStatement[] {
  const meaningful = tokens.filter(token => token.kind !== 'comment');
  const statements: SqlStatement[] = [];
  let current: SqlToken[] = [];
  function finish(): void {
    if (!current.length) return;
    const first = current[0]; const last = current[current.length - 1];
    statements.push({ tokens: current, start: first.start, end: last.end, startLine: first.line, endLine: last.line + (last.text.match(/\r\n|\r|\n/g)?.length ?? 0) });
    current = [];
  }
  for (let index = 0; index < meaningful.length; index++) {
    const token = meaningful[index];
    const go = dialect === 'sqlserver' && token.kind === 'word' && token.value.toUpperCase() === 'GO' && token.depth === 0
      && meaningful[index - 1]?.line !== token.line && meaningful[index + 1]?.line !== token.line;
    if ((token.kind === 'symbol' && token.value === ';' && token.depth === 0) || go) { finish(); continue; }
    current.push(token);
  }
  finish();
  return statements;
}
