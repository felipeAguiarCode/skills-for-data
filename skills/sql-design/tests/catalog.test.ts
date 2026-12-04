import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath, symlink, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { getSchemaCatalog } from '../source/catalog';

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const allocated = await mkdtemp(join(tmpdir(), 'sql-design-catalog-'));
  const directory = await realpath(allocated);
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test('table definitions retain names, columns, composite keys, foreign keys and line anchors', async () => {
  await withDirectory(async directory => {
    // Arrange
    const sql = `-- schema\nCREATE TABLE "sales"."Orders" (\n  "tenant_id" UUID NOT NULL,\n  id BIGINT NOT NULL,\n  amount NUMERIC(12, 2) DEFAULT 0,\n  note TEXT NULL,\n  PRIMARY KEY ("tenant_id", id),\n  CONSTRAINT fk_org FOREIGN KEY ("tenant_id") REFERENCES "core".organizations(id)\n);\nCREATE TABLE detail (id INTEGER PRIMARY KEY, order_id BIGINT REFERENCES "sales"."Orders"(id));\n`;
    await writeFile(join(directory, 'schema.sql'), sql);
    // Act
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: 'postgresql' });
    // Assert
    assert.equal(catalog.coverage.authoritative, false);
    assert.equal(catalog.coverage.requiresManualReview, true);
    assert.equal(catalog.root, directory);
    assert.deepEqual(catalog.objects[0].name, ['sales', 'Orders']);
    assert.deepEqual(catalog.objects[0].quoted, [true, true]);
    assert.equal(catalog.objects[0].source.startLine, 2);
    assert.equal(catalog.objects[0].source.endLine, 9);
    assert.deepEqual(catalog.objects[0].columns.map(column => [column.name, column.primaryKey, column.nullable]), [['tenant_id', true, false], ['id', true, false], ['amount', false, null], ['note', false, true]]);
    assert.equal(catalog.objects[0].columns[2].dataType, 'NUMERIC(12, 2)');
    assert.equal(catalog.objects[0].columns[2].source.startLine, 5);
    assert.deepEqual(catalog.objects[0].references[0].columns, ['tenant_id']);
    assert.deepEqual(catalog.objects[0].references[0].target, ['core', 'organizations']);
    assert.deepEqual(catalog.objects[1].references[0].columns, ['order_id']);
    assert.equal(catalog.files[0].sha256, createHash('sha256').update(sql).digest('hex'));
    assert.equal(catalog.objects.every(object => object.complete === false), true);
  });
});

test('schemaPath file uses its real parent as root and hashes exact BOM bytes', async () => {
  await withDirectory(async directory => {
    const file = join(directory, 'schema.SQL');
    const contents = '\uFEFFCREATE TABLE demos(id INTEGER PRIMARY KEY);\r\n';
    await writeFile(file, contents);
    const catalog = await getSchemaCatalog({ schemaPath: file, dialect: 'sqlite' });
    assert.equal(catalog.root, directory);
    assert.equal(catalog.files[0].path, basename(file));
    assert.equal(catalog.files[0].sha256, createHash('sha256').update(Buffer.from(contents)).digest('hex'));
    assert.equal(catalog.files[0].bytes, Buffer.byteLength(contents));
    assert.equal(catalog.objects[0].name[0], 'demos');
  });
});

test('quoted keywords and comment/literal SQL are not invented as schema objects', async () => {
  await withDirectory(async directory => {
    await writeFile(join(directory, 'one.sql'), `-- CREATE TABLE invented(id INTEGER);\nCREATE TABLE "where" ("select" TEXT DEFAULT 'CREATE TABLE leak(id INTEGER)');\nINSERT INTO "where" VALUES ('PRIVATE_EXAMPLE_VALUE');`);
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: 'postgresql' });
    assert.equal(catalog.objects.length, 1);
    assert.equal(catalog.objects[0].name[0], 'where');
    assert.equal(catalog.objects[0].columns[0].name, 'select');
    assert.equal(JSON.stringify(catalog).includes('PRIVATE_EXAMPLE_VALUE'), false);
    assert.equal(JSON.stringify(catalog).includes('invented'), false);
    assert.ok(catalog.issues.some(issue => issue.code === 'NON_SCHEMA_STATEMENT'));
  });
});

test('nested SQL inventory skips build/dependency folders and non-SQL files deterministically', async () => {
  await withDirectory(async directory => {
    await mkdir(join(directory, 'nested'));
    await mkdir(join(directory, 'node_modules'));
    await mkdir(join(directory, '.sql-design'));
    await writeFile(join(directory, 'z.sql'), 'CREATE TABLE z(id int);');
    await writeFile(join(directory, 'nested/a.SQL'), 'CREATE TABLE a(id int);');
    await writeFile(join(directory, 'node_modules/vendor.sql'), 'CREATE TABLE vendor(id int);');
    await writeFile(join(directory, '.sql-design/output.sql'), 'SELECT private_data;');
    await writeFile(join(directory, '.env'), 'DATABASE_PASSWORD=not-a-real-password');
    const first = await getSchemaCatalog({ schemaPath: directory });
    const second = await getSchemaCatalog({ schemaPath: directory });
    assert.deepEqual(first, second);
    assert.deepEqual(first.files.map(file => file.path), ['nested/a.SQL', 'z.sql']);
    assert.ok(first.issues.some(issue => issue.code === 'DIALECT_UNCONFIRMED'));
    assert.equal(JSON.stringify(first).includes('DATABASE_PASSWORD'), false);
  });
});

test('ALTER, DROP, repeated definitions and opaque objects remain explicit unresolved evidence', async () => {
  await withDirectory(async directory => {
    await writeFile(join(directory, 'schema.sql'), 'CREATE TABLE a(id int); CREATE TABLE a(id bigint); ALTER TABLE a ADD COLUMN name text; DROP TABLE a,b; CREATE VIEW view_a AS SELECT id FROM a; CREATE TABLE copy AS SELECT * FROM a; DO $$ BEGIN ALTER TABLE a ADD x int; END $$;');
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: 'postgresql', mode: 'migrations' });
    assert.deepEqual(catalog.objects.filter(object => object.name[0] === 'a').map(object => object.operation), ['create', 'create', 'alter', 'drop']);
    for (const code of ['DUPLICATE_DEFINITION', 'SCHEMA_MUTATION', 'MULTI_OBJECT_DROP', 'VIEW_SHAPE_UNRESOLVED', 'TABLE_COLUMNS_UNRESOLVED', 'DYNAMIC_SQL_UNRESOLVED', 'MIGRATION_ORDER_UNRESOLVED']) assert.ok(catalog.issues.some(issue => issue.code === code), code);
    assert.equal(catalog.objects.filter(object => object.name[0] === 'a' && object.operation === 'create')[0].columns.length, 1);
  });
});

test('explicit migration order must exactly cover the inventory and never implies application', async () => {
  await withDirectory(async directory => {
    await writeFile(join(directory, '001.sql'), 'CREATE TABLE a(id int);');
    await writeFile(join(directory, '002.sql'), 'ALTER TABLE a ADD label text;');
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: 'postgresql', mode: 'migrations', order: ['002.sql', '001.sql'] });
    assert.deepEqual(catalog.files.map(file => file.path), ['002.sql', '001.sql']);
    assert.equal(catalog.fileOrder, 'explicit');
    assert.ok(catalog.issues.some(issue => issue.code === 'MIGRATION_STATE_UNRESOLVED'));
    for (const order of [['001.sql'], ['001.sql', '001.sql'], ['001.sql', '../002.sql'], ['001.sql', './002.sql'], ['001.sql', 'unknown.sql'], ['001.sql', 'sub\\002.sql']]) {
      await assert.rejects(getSchemaCatalog({ schemaPath: directory, order }), /ordem|Caminho|arquivo/);
    }
  });
});

test('symlinked schema inputs are rejected and descendant links are skipped with a warning', async () => {
  await withDirectory(async directory => {
    const input = join(directory, 'input'); await mkdir(input);
    const target = join(directory, 'external.sql'); await writeFile(target, 'CREATE TABLE external_table(id int);');
    await writeFile(join(input, 'schema.sql'), 'CREATE TABLE real_table(id int);');
    await symlink(target, join(input, 'alias.sql'));
    const catalog = await getSchemaCatalog({ schemaPath: input, dialect: 'sqlite' });
    assert.equal(catalog.files.length, 1);
    assert.ok(catalog.issues.some(issue => issue.code === 'SYMLINK_SKIPPED'));
    await assert.rejects(getSchemaCatalog({ schemaPath: join(input, 'alias.sql') }), /link simbólico/);
  });
});

test('hard-linked aliases are rejected to avoid misleading file order and duplicate provenance', async () => {
  await withDirectory(async directory => {
    await writeFile(join(directory, 'a.sql'), 'CREATE TABLE a(id int);');
    await link(join(directory, 'a.sql'), join(directory, 'b.sql'));
    await assert.rejects(getSchemaCatalog({ schemaPath: directory }), /mesmo arquivo/);
  });
});

test('invalid UTF-8, missing SQL, unexpected input types and oversized input abort', async () => {
  await withDirectory(async directory => {
    await assert.rejects(getSchemaCatalog({ schemaPath: directory }), /Nenhum arquivo/);
    await writeFile(join(directory, 'invalid.sql'), Buffer.from([0xc0, 0xaf]));
    await assert.rejects(getSchemaCatalog({ schemaPath: directory }), /UTF-8/);
    await rm(join(directory, 'invalid.sql'));
    await writeFile(join(directory, 'huge.sql'), Buffer.alloc(2 * 1024 * 1024 + 1, 32));
    await assert.rejects(getSchemaCatalog({ schemaPath: directory }), /2 MiB/);
    await writeFile(join(directory, 'readme.txt'), 'not sql');
    await assert.rejects(getSchemaCatalog({ schemaPath: join(directory, 'readme.txt') }), /extensão/);
  });
});

test('total byte count, SQL file count and excessive directory depth fail before producing a partial index', async () => {
  await withDirectory(async directory => {
    await Promise.all(Array.from({ length: 9 }, (_, index) => writeFile(join(directory, `${index}.sql`), Buffer.alloc(2 * 1024 * 1024, 32))));
    await assert.rejects(getSchemaCatalog({ schemaPath: directory }), /16 MiB/);
  });
  await withDirectory(async directory => {
    await Promise.all(Array.from({ length: 501 }, (_, index) => writeFile(join(directory, `${index}.sql`), '-- small')));
    await assert.rejects(getSchemaCatalog({ schemaPath: directory }), /500 arquivos/);
  });
  await withDirectory(async directory => {
    let nested = directory;
    for (let index = 0; index < 21; index++) nested = join(nested, `n${index}`);
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, 'schema.sql'), 'CREATE TABLE a(id int);');
    await assert.rejects(getSchemaCatalog({ schemaPath: directory }), /20 níveis/);
  });
});

test('SQL Server batches, schema-qualified names, indexes, sequences and routines are indexed without executing', async () => {
  await withDirectory(async directory => {
    await writeFile(join(directory, 'schema.sql'), 'CREATE SCHEMA [store]\nGO\nCREATE TABLE [store].[Order]([Id] int PRIMARY KEY, [Name] nvarchar(100))\nGO\nCREATE UNIQUE INDEX [uq_name] ON [store].[Order]([Name]); CREATE SEQUENCE [store].[seq]; CREATE PROCEDURE [store].[run] AS SELECT 1;');
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: 'sqlserver' });
    assert.deepEqual(catalog.objects.map(object => object.kind), ['schema', 'table', 'index', 'sequence', 'routine']);
    assert.deepEqual(catalog.objects[1].name, ['store', 'Order']);
    assert.equal(catalog.objects[1].columns[1].dataType, 'nvarchar(100)');
    assert.ok(catalog.issues.some(issue => issue.code === 'ROUTINE_BODY_UNRESOLVED'));
  });
});

test('lexical errors and executable comments survive in the catalog diagnostics', async () => {
  await withDirectory(async directory => {
    await writeFile(join(directory, 'bad.sql'), '/*! CREATE TABLE hidden(id int); */ CREATE TABLE visible(id int;');
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: 'mysql' });
    assert.ok(catalog.issues.some(issue => issue.code === 'EXECUTABLE_COMMENT'));
    assert.ok(catalog.issues.some(issue => issue.code === 'UNBALANCED_PARENTHESES' && issue.file === 'bad.sql'));
    assert.equal(catalog.objects.some(object => object.name[0] === 'hidden'), false);
  });
});

test('NULL in expressions and SQLite primary keys never imply a column nullability declaration', async () => {
  await withDirectory(async directory => {
    await writeFile(join(directory, 'schema.sql'), `CREATE TABLE sample (id TEXT PRIMARY KEY, value TEXT DEFAULT NULL, note TEXT CHECK (note IS NOT NULL), explicit TEXT NOT NULL, optional TEXT NULL, later TEXT DEFAULT 'x' NOT NULL);`);
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: 'sqlite' });
    assert.deepEqual(catalog.objects[0].columns.map(column => column.nullable), [null, null, null, false, true, null]);
    assert.equal(catalog.objects[0].columns[0].primaryKey, true);
  });
});

test('unsupported DDL, repeated quoted names and unseparated DDL produce reviewable gaps', async () => {
  await withDirectory(async directory => {
    await writeFile(join(directory, 'schema.sql'), 'CREATE ROLE table_name; CREATE TABLE sample(id int); CREATE TABLE "sample"(id int); CREATE SCHEMA AUTHORIZATION admin; ALTER TABLE IF EXISTS ONLY sample ADD title text; CREATE TABLE one(id int) CREATE TABLE two(id int);');
    const catalog = await getSchemaCatalog({ schemaPath: directory, dialect: 'postgresql' });
    assert.equal(catalog.objects.some(object => object.name[0] === 'AUTHORIZATION'), false);
    assert.equal(catalog.objects.find(object => object.operation === 'alter')?.name[0], 'sample');
    for (const code of ['DDL_UNRESOLVED', 'DUPLICATE_DEFINITION', 'COMPOUND_DDL_UNRESOLVED']) assert.ok(catalog.issues.some(issue => issue.code === code), code);
  });
});
