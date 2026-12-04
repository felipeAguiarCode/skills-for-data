import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { getQueryReview } from '../source/review';
import type { Dialect, ParameterManifest, QueryReview, SchemaCatalog } from '../source/types';

const review = (sql: string, dialect: Dialect = 'postgresql') => getQueryReview({ sql, dialect });
const codes = (result: QueryReview) => result.issues.map(issue => issue.code);
const positional = (dialect: Dialect, positions: number[]): ParameterManifest => ({ version: 1, dialect, style: 'positional', parameters: positions.map(position => ({ position, name: `binding_${position}`, sqlType: 'integer', required: true, nullable: false, description: `Identificador ${position}` })) });
const named = (dialect: Dialect, names: string[]): ParameterManifest => ({ version: 1, dialect, style: 'named', parameters: names.map(name => ({ name, sqlType: 'integer', required: true, nullable: false, description: `Identificador ${name}` })) });
const catalog = (): SchemaCatalog => ({
  version: 1, kind: 'sql-schema-index', root: '/virtual/schema', dialect: 'postgresql', mode: 'snapshot', fileOrder: 'lexical-inventory',
  files: [{ path: 'schema.sql', sha256: 'a'.repeat(64), bytes: 25, lines: 1 }], issues: [],
  coverage: { authoritative: false, requiresManualReview: true, reason: 'Índice lexical parcial.' },
  objects: ['customers', 'orders'].map(name => ({ kind: 'table', operation: 'create', name: ['public', name], quoted: [false, false], source: { file: 'schema.sql', startLine: 1, endLine: 1 }, columns: [], references: [], complete: false })),
});

test('SELECT permanece review_required, nunca executado, com hash e limitações', () => {
  const sql = 'SELECT 1;';
  const result = review(sql);
  assert.equal(result.status, 'review_required');
  assert.equal(result.notExecuted, true);
  assert.equal(result.method, 'offline-lexical');
  assert.equal(result.errors, 0);
  assert.equal(result.sqlSha256, createHash('sha256').update(sql).digest('hex'));
  assert.ok(result.limitations.length >= 4);
  assert.equal(result.statements[0].mutates, false);
});

test('arquivo vazio e comentários não são uma query', () => {
  assert.ok(codes(review('-- SELECT 1\n /* comment */')).includes('EMPTY_SQL'));
});

test('UPDATE e DELETE exigem WHERE próprio', () => {
  for (const sql of ['UPDATE customers SET active = false;', 'DELETE FROM customers;']) {
    const result = review(sql);
    assert.equal(result.status, 'blocked');
    assert.ok(codes(result).includes('WRITE_WITHOUT_WHERE'));
    assert.equal(result.statements[0].hasWhere, false);
  }
});

test('strings, identificadores e comentários não fabricam WHERE', () => {
  for (const sql of ["UPDATE customers SET name = 'WHERE id = 1' -- WHERE id=2", 'UPDATE customers SET "where" = 1 /* WHERE id=2 */', "UPDATE customers SET name = $$WHERE id=3$$;"]) {
    assert.ok(codes(review(sql)).includes('WRITE_WITHOUT_WHERE'));
  }
});

test('WHERE dentro de subconsulta não restringe UPDATE externo', () => {
  const result = review('UPDATE customers SET name = (SELECT name FROM orders WHERE id = 7);');
  assert.ok(codes(result).includes('WRITE_WITHOUT_WHERE'));
  assert.equal(result.statements[0].hasWhere, false);
});

test('CTE com DELETE sem filtro bloqueia mesmo com SELECT principal filtrado', () => {
  const result = review('WITH removed AS (DELETE FROM orders RETURNING id) SELECT id FROM removed WHERE id = 1;');
  assert.equal(result.statements[0].kind, 'SELECT');
  assert.equal(result.statements[0].mutates, true);
  assert.equal(result.statements[0].hasWhere, false);
  assert.ok(codes(result).includes('WRITE_WITHOUT_WHERE'));
});

test('WHERE da CTE SELECT não restringe UPDATE principal', () => {
  assert.ok(codes(review('WITH chosen AS (SELECT id FROM orders WHERE id=1) UPDATE customers SET active=false;')).includes('WRITE_WITHOUT_WHERE'));
});

test('CTE DML com filtro próprio é identificada sem fabricar erro de filtro', () => {
  const result = review('WITH changed AS (UPDATE orders SET state=2 WHERE id=1 RETURNING id) SELECT id FROM changed;');
  assert.equal(result.statements[0].hasWhere, true);
  assert.ok(!codes(result).includes('WRITE_WITHOUT_WHERE'));
});

test('FOR UPDATE e ON CONFLICT DO UPDATE não viram UPDATE independente', () => {
  assert.ok(!codes(review('SELECT id FROM orders WHERE id=1 FOR UPDATE;')).includes('WRITE_WITHOUT_WHERE'));
  assert.ok(!codes(review('SELECT id FROM orders WHERE id=1 FOR NO KEY UPDATE;')).includes('UNSEGMENTED_SQL'));
  assert.ok(!codes(review('INSERT INTO orders (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET id=excluded.id;')).includes('WRITE_WITHOUT_WHERE'));
  assert.ok(!codes(review('INSERT INTO orders (id) VALUES (1) ON DUPLICATE KEY UPDATE id=1;', 'mysql')).includes('WRITE_WITHOUT_WHERE'));
});

test('batch sem separadores não empresta WHERE de uma operação para outra', () => {
  for (const sql of ['UPDATE orders SET state=1 DELETE FROM customers WHERE id=2;', 'UPDATE orders SET state=1 SELECT id FROM customers WHERE id=2;', 'BEGIN TRANSACTION UPDATE orders SET state=1 SELECT id FROM customers WHERE id=2;']) {
    const result = review(sql, 'sqlserver');
    assert.ok(codes(result).includes('UNSEGMENTED_SQL'));
    assert.ok(codes(result).includes('WRITE_WITHOUT_WHERE'));
  }
});

test('allowAllRows registra intenção e não autoriza execução', () => {
  const result = getQueryReview({ sql: 'DELETE FROM orders;', dialect: 'postgresql', allowAllRows: true });
  assert.equal(result.status, 'review_required');
  assert.ok(codes(result).includes('ALL_ROWS_EXPLICIT'));
  assert.ok(!codes(result).includes('WRITE_WITHOUT_WHERE'));
  assert.equal(result.notExecuted, true);
});

test('tautologias são bloqueadas inclusive com allowAllRows', () => {
  for (const predicate of ['1 = 1', 'TRUE', '(TRUE)', 'NOT FALSE', '(id = 2) OR (1=1)', "'same' = 'same'", 'TRUE AND (1=1)']) {
    const result = getQueryReview({ sql: `DELETE FROM orders WHERE ${predicate};`, dialect: 'postgresql', allowAllRows: true });
    assert.ok(codes(result).includes('TAUTOLOGICAL_WHERE'), predicate);
    assert.equal(result.status, 'blocked');
  }
});

test('1=1 AND filtro não é reduzido a tautologia', () => {
  assert.ok(!codes(review('DELETE FROM orders WHERE 1=1 AND id=2;')).includes('TAUTOLOGICAL_WHERE'));
});

test('literal numérico verdadeiro só nos perfis MySQL/SQLite', () => {
  for (const dialect of ['mysql', 'sqlite'] as const) assert.ok(codes(review('DELETE FROM orders WHERE 42;', dialect)).includes('TAUTOLOGICAL_WHERE'));
  assert.ok(!codes(review('DELETE FROM orders WHERE 42;')).includes('TAUTOLOGICAL_WHERE'));
});

test('WHERE vazio é bloqueado', () => {
  assert.ok(codes(review('DELETE FROM orders WHERE RETURNING id;')).includes('EMPTY_WHERE'));
});

test('UPDATE FROM, UPDATE JOIN e DELETE alias têm revisão de cardinalidade', () => {
  for (const [sql, dialect] of [
    ['UPDATE customers c SET active=false FROM orders o WHERE c.id=o.customer_id;', 'postgresql'],
    ['UPDATE customers c JOIN orders o ON o.customer_id=c.id SET active=0 WHERE c.id=2;', 'mysql'],
    ['DELETE c FROM customers c JOIN orders o ON o.customer_id=c.id WHERE c.id=2;', 'mysql'],
  ] as const) assert.ok(codes(review(sql, dialect)).includes('JOINED_WRITE_REVIEW'));
});

test('comentários executáveis e DELIMITER bloqueiam a revisão incompleta', () => {
  assert.ok(codes(review('SELECT 1; /*! DELETE FROM orders */', 'mysql')).includes('OPAQUE_SQL'));
  assert.ok(codes(review('DELIMITER $$\nSELECT 1$$', 'mysql')).includes('OPAQUE_SQL'));
});

test('literais não fechados e parênteses desequilibrados preservam erro lexical', () => {
  assert.ok(codes(review("SELECT 'unterminated")).includes('UNTERMINATED_STRING'));
  assert.ok(codes(review('SELECT (1;')).includes('UNBALANCED_PARENTHESES'));
  assert.equal(review('SELECT /* not closed').status, 'blocked');
});

test('comandos citados em string não são tratados como efeitos', () => {
  const result = review("SELECT 'DROP TABLE orders; COMMIT; DELETE FROM customers;' AS text;");
  assert.equal(result.errors, 0);
  assert.ok(!codes(result).includes('DDL_OR_PRIVILEGE_REVIEW'));
  assert.ok(!codes(result).includes('COMMIT_PRESENT'));
});

test('EXPLAIN ANALYZE avisa execução e revisa o UPDATE incluído', () => {
  const result = review('EXPLAIN (ANALYZE, BUFFERS) UPDATE orders SET state=1;');
  assert.ok(codes(result).includes('EXPLAIN_ANALYZE_EXECUTES'));
  assert.ok(codes(result).includes('WRITE_WITHOUT_WHERE'));
});

test('efeitos de SELECT INTO, exportação, COMMIT e DDL são sinalizados', () => {
  assert.ok(codes(review('SELECT id INTO archived FROM orders;')).includes('SELECT_INTO_EFFECT'));
  assert.ok(codes(review("SELECT id FROM orders INTO OUTFILE '/tmp/out';", 'mysql')).includes('FILE_EXPORT_EFFECT'));
  assert.ok(codes(review('COMMIT;')).includes('COMMIT_PRESENT'));
  assert.ok(codes(review('TRUNCATE TABLE orders; DROP TABLE customers;')).includes('DDL_OR_PRIVILEGE_REVIEW'));
  assert.ok(codes(review('SET autocommit = 1;', 'mysql')).includes('SESSION_OR_EXTERNAL_EFFECT'));
});

test('SQL dinâmico e rotinas têm bloqueio explícito', () => {
  for (const sql of ["DO $$BEGIN DELETE FROM orders; END$$;", 'CALL perform_cleanup();', "EXECUTE 'DELETE FROM orders';"]) assert.ok(codes(review(sql)).includes('OPAQUE_EXECUTION'));
  assert.ok(codes(review('CREATE FUNCTION run() RETURNS void AS $$DELETE FROM orders;$$ LANGUAGE SQL;')).includes('ROUTINE_BODY_REVIEW'));
});

test('função com efeito é distinguida de coluna com mesmo nome', () => {
  assert.ok(codes(review("SELECT nextval('seq');")).includes('FUNCTION_EFFECT_REVIEW'));
  assert.ok(!codes(review('SELECT nextval FROM orders;')).includes('FUNCTION_EFFECT_REVIEW'));
});

test('wildcard avisa mas COUNT(*) não é exposição de todas as colunas', () => {
  assert.ok(codes(review('SELECT o.* FROM orders o;')).includes('WILDCARD_PROJECTION'));
  assert.ok(!codes(review('SELECT COUNT(*) FROM orders;')).includes('WILDCARD_PROJECTION'));
});

test('paginação exige revisão de ordenação', () => {
  assert.ok(codes(review('SELECT id FROM orders OFFSET 20 LIMIT 10;')).includes('UNORDERED_PAGINATION'));
  assert.ok(!codes(review('SELECT id FROM orders ORDER BY id OFFSET 20 LIMIT 10;')).includes('UNORDERED_PAGINATION'));
});

test('PostgreSQL conta repetições e aceita cast sem inventar placeholder', () => {
  const result = getQueryReview({ sql: 'SELECT $1::integer + $1 + $2;', dialect: 'postgresql', parameters: positional('postgresql', [1, 2]) });
  assert.equal(result.errors, 0);
  assert.deepEqual(result.parameters, [{ placeholder: '$1', occurrences: 2 }, { placeholder: '$2', occurrences: 1 }]);
});

test('PostgreSQL bloqueia lacunas, posição zero e posição não representável', () => {
  assert.ok(codes(review('SELECT $1, $3;')).includes('PARAMETER_GAP'));
  assert.ok(codes(review('SELECT $0;')).includes('PARAMETER_POSITION'));
  assert.ok(codes(review('SELECT $9007199254740993;')).includes('PARAMETER_POSITION'));
});

test('operadores JSON PostgreSQL não contam como bindings MySQL', () => {
  const result = review("SELECT data ? 'key', data ?| ARRAY['a'], data ?& ARRAY['b'] FROM orders;");
  assert.deepEqual(result.parameters, []);
  assert.ok(!codes(result).includes('PARAMETER_STYLE'));
});

test('MySQL ? segue ordem de ocorrência, @variable é estado de sessão', () => {
  const result = getQueryReview({ sql: 'SELECT ?, ?, @session_value;', dialect: 'mysql', parameters: positional('mysql', [1, 2]) });
  assert.equal(result.errors, 0);
  assert.deepEqual(result.parameters, [{ placeholder: '?', occurrences: 2 }]);
  assert.ok(codes(result).includes('MYSQL_SESSION_VARIABLE'));
});

test('SQLite nomes repetidos usam um contrato e prefixos misturados são ambíguos', () => {
  const result = getQueryReview({ sql: 'SELECT :id + :id, @tenant;', dialect: 'sqlite', parameters: named('sqlite', ['id', 'tenant']) });
  assert.equal(result.errors, 0);
  assert.ok(codes(review('SELECT :id, @id;', 'sqlite')).includes('AMBIGUOUS_PARAMETER_PREFIX'));
  assert.ok(codes(review('SELECT :id, ?;', 'sqlite')).includes('MIXED_PARAMETER_STYLES'));
});

test('SQLite ?NNN preserva posições explícitas e avança a próxima posição', () => {
  const result = getQueryReview({ sql: 'SELECT ?3, ?, ?3;', dialect: 'sqlite', parameters: positional('sqlite', [3, 4]) });
  assert.equal(result.errors, 0);
  assert.deepEqual(result.parameters, [{ placeholder: '?3', occurrences: 2 }, { placeholder: '?', occurrences: 1 }]);
});

test('SQL Server separa DECLARE local e @@system de parâmetros externos', () => {
  const result = getQueryReview({ sql: 'DECLARE @limit int = 10; SELECT @limit, @cutoff, @@ROWCOUNT;', dialect: 'sqlserver', parameters: named('sqlserver', ['cutoff']) });
  assert.equal(result.errors, 0);
  assert.deepEqual(result.parameters, [{ placeholder: '@cutoff', occurrences: 1 }]);
  assert.ok(codes(result).includes('LOCAL_VARIABLES_REVIEW'));
});

test('SQL Server DECLARE sem ponto e vírgula não captura bindings do SELECT', () => {
  const result = review('DECLARE @local int\nSELECT @local, @external;', 'sqlserver');
  assert.deepEqual(result.parameters, [{ placeholder: '@external', occurrences: 1 }]);
});

test('não aceita um binding de valor em posição de tabela', () => {
  assert.ok(codes(review('SELECT id FROM $1;')).includes('PARAMETER_AS_IDENTIFIER'));
  assert.ok(codes(review('SELECT id FROM @table;', 'sqlserver')).includes('TABLE_VARIABLE_REVIEW'));
});

test('manifesto detecta ausentes, duplicados e não utilizados', () => {
  const result = getQueryReview({ sql: 'SELECT $1, $2;', dialect: 'postgresql', parameters: positional('postgresql', [1, 1, 3]) });
  for (const code of ['DUPLICATE_PARAMETER', 'MISSING_PARAMETER', 'UNUSED_PARAMETER']) assert.ok(codes(result).includes(code));
});

test('manifesto exige tipos booleanos, formato e exemplos coerentes', () => {
  const parameter = { name: ':id', sqlType: '', description: '', required: 'true', nullable: false, example: null, values: [1] };
  const result = getQueryReview({ sql: 'SELECT :id;', dialect: 'sqlite', parameters: { version: 1, dialect: 'sqlite', style: 'named', parameters: [parameter] } });
  assert.equal(result.status, 'blocked');
  assert.ok(result.errors >= 5);
  assert.ok(codes(result).includes('PARAMETERS_INVALID'));
});

test('manifesto rejeita dialeto e estilo incompatíveis e aceita lista vazia', () => {
  const bad = getQueryReview({ sql: 'SELECT $1;', dialect: 'postgresql', parameters: named('sqlite', ['id']) });
  assert.ok(codes(bad).includes('PARAMETERS_DIALECT'));
  assert.ok(codes(bad).includes('PARAMETERS_STYLE'));
  assert.equal(getQueryReview({ sql: 'SELECT 1;', dialect: 'postgresql', parameters: positional('postgresql', []) }).errors, 0);
});

test('catálogo reconhece schema qualificado e CTE sem falsos desconhecidos', () => {
  const result = getQueryReview({ sql: 'WITH chosen AS (SELECT id FROM public.orders) SELECT id FROM CHOSEN;', dialect: 'postgresql', catalog: catalog() });
  assert.ok(!codes(result).includes('TABLE_NOT_INDEXED'));
  assert.ok(codes(result).includes('CATALOG_SOURCE_UNVERIFIED'));
});

test('catálogo malformado gera erro revisável em vez de exceção', () => {
  const index = catalog(); index.issues = [null] as unknown as SchemaCatalog['issues'];
  const result = getQueryReview({ sql: 'SELECT id FROM orders;', dialect: 'postgresql', catalog: index });
  assert.ok(codes(result).includes('CATALOG_INVALID'));
});

test('catálogo não interpreta EXTRACT FROM como uma tabela', () => {
  const result = getQueryReview({ sql: 'SELECT EXTRACT(YEAR FROM created_at) FROM orders;', dialect: 'postgresql', catalog: catalog() });
  assert.ok(!codes(result).includes('TABLE_NOT_INDEXED'));
});

test('catálogo resolve UPDATE alias a partir de FROM sem prometer colunas', () => {
  const result = getQueryReview({ sql: 'UPDATE o SET state=1 FROM orders o WHERE o.id=2;', dialect: 'postgresql', catalog: catalog() });
  assert.ok(!codes(result).includes('TABLE_NOT_INDEXED'));
  assert.ok(codes(result).includes('JOINED_WRITE_REVIEW'));
});

test('catálogo desconhecido e ambiguidades são avisos explícitos', () => {
  const index = catalog();
  index.objects.push({ ...index.objects[1], name: ['archive', 'orders'] });
  const result = getQueryReview({ sql: 'SELECT id FROM missing; SELECT id FROM orders;', dialect: 'postgresql', catalog: index });
  assert.ok(codes(result).includes('TABLE_NOT_INDEXED'));
  assert.ok(codes(result).includes('AMBIGUOUS_TABLE'));
  assert.equal(result.status, 'review_required');
});

test('catálogo respeita capitalização de nomes PostgreSQL delimitados', () => {
  const index = catalog();
  index.objects.push({ ...index.objects[0], name: ['public', 'Customer'], quoted: [false, true] });
  const found = getQueryReview({ sql: 'SELECT id FROM "Customer";', dialect: 'postgresql', catalog: index });
  const missing = getQueryReview({ sql: 'SELECT id FROM customer;', dialect: 'postgresql', catalog: index });
  assert.ok(!codes(found).includes('TABLE_NOT_INDEXED'));
  assert.ok(codes(missing).includes('TABLE_NOT_INDEXED'));
});

test('catálogo de migrations não é apresentado como estado final', () => {
  const index = catalog(); index.mode = 'migrations';
  assert.ok(codes(getQueryReview({ sql: 'SELECT id FROM orders;', dialect: 'postgresql', catalog: index })).includes('SCHEMA_STATE_REVIEW'));
});

test('auditor não modifica fontes, manifesto ou catálogo recebidos', () => {
  const options = { sql: 'SELECT $1 FROM orders;', dialect: 'postgresql' as const, catalog: catalog(), parameters: positional('postgresql', [1]) };
  const before = JSON.stringify(options);
  getQueryReview(options);
  assert.equal(JSON.stringify(options), before);
});
