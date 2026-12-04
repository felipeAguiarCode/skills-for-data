import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lexSQL, splitStatements } from '../source/lexer';

test('comments and string contents do not become statements or SQL keywords', () => {
  // Arrange
  const sql = "-- DELETE FROM private_data;\nSELECT 'UPDATE users; WHERE 1=1', 'it''s safe'; /* DROP TABLE users */ SELECT 2;";
  // Act
  const result = lexSQL(sql, 'postgresql');
  const statements = splitStatements(result.tokens, 'postgresql');
  // Assert
  assert.equal(statements.length, 2);
  assert.equal(statements[0].tokens[0].value, 'SELECT');
  assert.equal(statements[0].tokens.some(token => token.kind === 'word' && token.value === 'DELETE'), false);
  assert.equal(statements[0].tokens.some(token => token.kind === 'comment'), false);
  assert.deepEqual(result.issues, []);
});

test('nested comments remain opaque and unsupported nested dialects are reported', () => {
  const sql = '/* start /* DELETE FROM x */ still comment */ SELECT 1;';
  assert.equal(splitStatements(lexSQL(sql, 'postgresql').tokens).length, 1);
  assert.equal(lexSQL(sql, 'postgresql').tokens[0].kind, 'comment');
  assert.ok(lexSQL(sql, 'mysql').issues.some(issue => issue.code === 'NESTED_COMMENT_DIALECT'));
});

test('PostgreSQL dollar quotes, escaped literals and bind values retain their boundaries', () => {
  const sql = "DO $body$ BEGIN DELETE FROM users; RAISE NOTICE '$1'; END $body$;\nSELECT E'can\\'t;delete', $1, $2::uuid;";
  const result = lexSQL(sql, 'postgresql');
  const statements = splitStatements(result.tokens, 'postgresql');
  assert.equal(statements.length, 2);
  assert.deepEqual(result.tokens.filter(token => token.kind === 'parameter').map(token => token.value), ['$1', '$2']);
  assert.equal(statements[1].startLine, 2);
  assert.ok(result.tokens.some(token => token.kind === 'symbol' && token.value === '::'));
  assert.deepEqual(result.issues, []);
});

test('identifier decoding preserves quoted keyword names, embedded quotes and brackets', () => {
  const pg = lexSQL('SELECT "where", "odd""name" FROM "Sales"."Order";', 'postgresql');
  assert.deepEqual(pg.tokens.filter(token => token.kind === 'identifier').map(token => token.value), ['where', 'odd"name', 'Sales', 'Order']);
  const ms = lexSQL('SELECT [odd]]name] FROM [dbo].[Order];', 'sqlserver');
  assert.deepEqual(ms.tokens.filter(token => token.kind === 'identifier').map(token => token.value), ['odd]name', 'dbo', 'Order']);
  const mysql = lexSQL('SELECT `odd``name` FROM `Order`;', 'mysql');
  assert.equal(mysql.tokens[1].value, 'odd`name');
});

test('parenthesis depth identifies outer predicates separately from inner clauses', () => {
  const result = lexSQL('UPDATE users SET status=(SELECT value FROM settings WHERE id=$1) WHERE id=$2;', 'postgresql');
  const wheres = result.tokens.filter(token => token.kind === 'word' && token.value === 'WHERE');
  assert.deepEqual(wheres.map(token => token.depth), [1, 0]);
  assert.equal(result.tokens.find(token => token.value === '(')?.depth, 0);
  assert.equal(result.tokens.find(token => token.value === ')')?.depth, 0);
  assert.deepEqual(result.issues, []);
});

test('parameters follow dialect-specific rules and PostgreSQL JSON operators are not binds', () => {
  const pg = lexSQL("SELECT payload ? 'key', payload ?| array['x'], payload ?& array['y'] WHERE id=$1;", 'postgresql');
  assert.deepEqual(pg.tokens.filter(token => token.kind === 'parameter').map(token => token.value), ['$1']);
  assert.deepEqual(pg.tokens.filter(token => ['?', '?|', '?&'].includes(token.value)).map(token => token.kind), ['symbol', 'symbol', 'symbol']);
  const sqlite = lexSQL('SELECT ?1, ?, :name, @value, $label;', 'sqlite');
  assert.deepEqual(sqlite.tokens.filter(token => token.kind === 'parameter').map(token => token.value), ['?1', '?', ':name', '@value', '$label']);
  const sqlserver = lexSQL("SELECT @tenant_id, @@ROWCOUNT, N'@not_a_bind';", 'sqlserver');
  assert.deepEqual(sqlserver.tokens.filter(token => token.kind === 'parameter').map(token => token.value), ['@tenant_id']);
  assert.equal(sqlserver.tokens.find(token => token.value === '@@ROWCOUNT')?.kind, 'word');
});

test('SQL Server GO splits only whole-line batches and other dialects keep a column named go', () => {
  const ms = lexSQL('CREATE TABLE dbo.a(id int)\nGO -- batch\nCREATE TABLE dbo.b(id int)\nGO\n', 'sqlserver');
  assert.equal(splitStatements(ms.tokens, 'sqlserver').length, 2);
  const pg = lexSQL('SELECT\ngo\nFROM demo;', 'postgresql');
  assert.equal(splitStatements(pg.tokens, 'postgresql').length, 1);
  assert.equal(splitStatements(pg.tokens).length, 1);
});

test('MySQL comments obey dash whitespace and executable blocks remain explicit gaps', () => {
  const result = lexSQL('SELECT 1--2; # normal comment\n/*!50000 DELETE FROM users */; SELECT "text";', 'mysql');
  assert.equal(splitStatements(result.tokens, 'mysql').length, 2);
  assert.ok(result.issues.some(issue => issue.code === 'EXECUTABLE_COMMENT'));
  assert.ok(result.issues.some(issue => issue.code === 'MYSQL_DOUBLE_QUOTE_MODE'));
  assert.equal(result.tokens.filter(token => token.kind === 'comment').length, 2);
  assert.equal(result.tokens.find(token => token.text === '"text"')?.kind, 'string');
});

test('DELIMITER is reported without silently claiming procedural SQL parsing', () => {
  const result = lexSQL('DELIMITER $$\nCREATE PROCEDURE sample() BEGIN SELECT 1; END$$\nDELIMITER ;', 'mysql');
  assert.ok(result.issues.some(issue => issue.code === 'DELIMITER_DIRECTIVE'));
});

test('malformed strings, identifiers, comments and parentheses produce errors', () => {
  for (const [sql, code] of [["SELECT 'unfinished", 'UNTERMINATED_STRING'], ['SELECT "unfinished', 'UNTERMINATED_IDENTIFIER'], ['/* unfinished', 'UNTERMINATED_COMMENT'], ['SELECT (1', 'UNBALANCED_PARENTHESES'], ['SELECT 1)', 'UNBALANCED_PARENTHESES'], ['SELECT $tag$unfinished', 'UNTERMINATED_STRING']]) {
    const result = lexSQL(sql, 'postgresql');
    assert.ok(result.issues.some(issue => issue.code === code && issue.severity === 'error'), sql);
  }
});

test('line and column anchors remain correct for LF, CRLF and CR', () => {
  const result = lexSQL('-- heading\r\nSELECT\r  "hello"\nFROM t;', 'postgresql');
  const hello = result.tokens.find(token => token.value === 'hello')!;
  assert.equal(hello.line, 3);
  assert.equal(hello.column, 3);
  const statement = splitStatements(result.tokens)[0];
  assert.equal(statement.startLine, 2);
  assert.equal(statement.endLine, 4);
  assert.equal(result.tokens.find(token => token.value === 'FROM')?.line, 4);
});

test('empty/comment-only input has no statements and delimiters inside literals do not split', () => {
  assert.deepEqual(splitStatements(lexSQL('-- only\n/* comment */').tokens), []);
  const result = lexSQL("SELECT ';', '()', \"semi;colon\"; SELECT 2;", 'postgresql');
  assert.equal(splitStatements(result.tokens).length, 2);
  assert.deepEqual(result.issues, []);
});
