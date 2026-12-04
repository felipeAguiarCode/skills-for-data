import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import type { Column, Dialect, Project, Relation, Template } from '../source/schema-types';

import * as engine from '../source/schema-engine';
const { createColumn, createDemoProject, createId, createTable, exportProjectMarkdown, generateSQL, getColumnSQLMetadata, normalizeProject, validateProject } = engine;

function getProject(dialect: Dialect = 'sqlite'): Project {
  const project = createDemoProject('blank');
  project.dialect = dialect;
  return project;
}

function getErrors(project: Project): string[] {
  return validateProject(project).filter(issue => issue.severity === 'error').map(issue => issue.message);
}

function runSQLite(sql: string, statements = ''): string {
  const python = [
    'import sqlite3,json,sys',
    'payload=json.load(sys.stdin)',
    'connection=sqlite3.connect(":memory:")',
    'connection.execute("PRAGMA foreign_keys = ON")',
    'connection.executescript(payload["sql"])',
    'exec(payload["statements"])',
    'print("OK")',
  ].join('\n');
  const result = spawnSync('python3', ['-c', python], { input: JSON.stringify({ sql, statements }), encoding: 'utf8' });
  assert.equal(result.status, 0, `SQLite failure:\n${result.stderr}\nSQL:\n${sql}`);
  return result.stdout;
}

function getRelation(project: Project, overrides: Partial<Relation> = {}): Relation {
  const from = project.tables[1];
  const to = project.tables[0];
  return { id: createId(), name: 'fk_child_parent', fromTableId: from.id, fromColumnId: from.columns[1].id, toTableId: to.id, toColumnId: to.columns[0].id, kind: 'one-to-many', onDelete: 'CASCADE', onUpdate: 'CASCADE', ...overrides };
}

test('all templates produce valid creation SQL for all three dialects', () => {
  const templates: Template[] = ['music', 'commerce', 'saas'];
  const dialects: Dialect[] = ['postgresql', 'mysql', 'sqlite'];
  for (const template of templates) for (const dialect of dialects) {
    const project = createDemoProject(template);
    project.dialect = dialect;
    assert.deepEqual(getErrors(project), [], `${template}/${dialect}`);
    const sql = generateSQL(project);
    assert.equal((sql.match(/CREATE TABLE/g) ?? []).length, 6);
    assert.ok(sql.includes('FOREIGN KEY'));
    if (dialect === 'sqlite') runSQLite(sql);
  }
});

test('SQLite music schema enforces foreign keys, composite keys, unique order and cascade/restrict', () => {
  const project = createDemoProject('music');
  project.dialect = 'sqlite';
  const statements = `
def rejects(sql, args=()):
    try:
        connection.execute(sql, args)
    except sqlite3.IntegrityError:
        return
    raise AssertionError("Expected integrity rejection: " + sql)
connection.execute("INSERT INTO users(name,email) VALUES ('Felipe','dev@example.test')")
user_id = connection.execute("SELECT id FROM users").fetchone()[0]
assert len(user_id) == 36 and user_id[14] == '4'
connection.execute("INSERT INTO playlists(id,user_id,name) VALUES ('playlist',?,'Favoritas')",(user_id,))
connection.execute("INSERT INTO artists(id,name) VALUES ('artist','Artista')")
connection.execute("INSERT INTO albums(id,artist_id,title) VALUES ('album','artist','Álbum')")
connection.execute("INSERT INTO tracks(id,album_id,artist_id,title,duration_seconds,audio_url) VALUES ('track','album','artist','Música',200,'/music.mp3')")
connection.execute("INSERT INTO tracks(id,album_id,artist_id,title,duration_seconds,audio_url) VALUES ('track2','album','artist','Outra',180,'/music2.mp3')")
connection.execute("INSERT INTO playlist_tracks(playlist_id,track_id,position) VALUES ('playlist','track',1)")
rejects("INSERT INTO playlist_tracks(playlist_id,track_id,position) VALUES ('playlist','track',2)")
rejects("INSERT INTO playlist_tracks(playlist_id,track_id,position) VALUES ('playlist','track2',1)")
rejects("INSERT INTO playlists(user_id,name) VALUES ('missing','Inválida')")
rejects("DELETE FROM artists WHERE id='artist'")
connection.execute("DELETE FROM users WHERE id=?",(user_id,))
assert connection.execute("SELECT count(*) FROM playlists").fetchone()[0] == 0
assert connection.execute("SELECT count(*) FROM playlist_tracks").fetchone()[0] == 0
assert connection.execute("SELECT count(*) FROM tracks").fetchone()[0] == 2
assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
`;
  assert.match(runSQLite(generateSQL(project), statements), /OK/);
});

test('one-to-one relation creates a uniqueness constraint without requiring a UI checkbox', () => {
  const project = createDemoProject('saas');
  project.dialect = 'sqlite';
  runSQLite(generateSQL(project), `
connection.execute("INSERT INTO organizations(id,name,slug) VALUES ('org','Equipe','equipe')")
connection.execute("INSERT INTO subscriptions(organization_id) VALUES ('org')")
try:
    connection.execute("INSERT INTO subscriptions(organization_id) VALUES ('org')")
except sqlite3.IntegrityError:
    pass
else:
    raise AssertionError('one-to-one uniqueness missing')
`);
});

test('SET NULL has a real effect for nullable foreign keys', () => {
  const project = createDemoProject('commerce');
  project.dialect = 'sqlite';
  runSQLite(generateSQL(project), `
connection.execute("INSERT INTO categories(id,name,slug) VALUES ('category','Categoria','categoria')")
connection.execute("INSERT INTO products(id,category_id,name,sku,price) VALUES ('product','category','Produto','SKU',12.34)")
connection.execute("DELETE FROM categories WHERE id='category'")
assert connection.execute("SELECT category_id FROM products").fetchone()[0] is None
`);
});

test('unsafe reference targets, incompatible types and SET NULL requirements block SQL', () => {
  const project = createDemoProject('music');
  const relation = project.relations[0];
  const child = project.tables.find(table => table.id === relation.fromTableId)!;
  const column = child.columns.find(item => item.id === relation.fromColumnId)!;
  relation.onDelete = 'SET NULL';
  column.type = 'INTEGER';
  assert.ok(getErrors(project).some(error => error.includes('SET NULL')));
  assert.ok(getErrors(project).some(error => error.includes('compatíveis')));
  assert.throws(() => generateSQL(project), /Corrija/);
  const parent = project.tables.find(table => table.id === relation.toTableId)!;
  relation.toColumnId = parent.columns.find(item => item.name === 'name')!.id;
  assert.ok(getErrors(project).some(error => error.includes('chave primária simples ou única')));
});

test('a member of a composite primary key is not independently unique', () => {
  const project = getProject('postgresql');
  project.tables = [createTable('parent'), createTable('child')];
  project.tables[0].columns.push(createColumn('tenant_id', { type: 'UUID', length: '', primaryKey: true }));
  project.tables[1].columns[1] = createColumn('parent_id', { type: 'UUID', length: '' });
  project.relations = [getRelation(project)];
  assert.ok(getErrors(project).some(error => error.includes('chave primária simples ou única')));
  project.tables[0].columns[0].unique = true;
  assert.deepEqual(getErrors(project), []);
});

test('autoincrement is translated correctly and SQLite actually allocates IDs', () => {
  const project = getProject();
  const id: Column = createColumn('id', { type: 'BIGINT', length: '', autoIncrement: true, defaultValue: '' });
  project.tables = [{ ...createTable('items'), columns: [id, createColumn('name')] }];
  assert.deepEqual(getErrors(project), []);
  runSQLite(generateSQL(project), `
connection.execute("INSERT INTO items(name) VALUES ('A'),('B')")
assert connection.execute("SELECT id FROM items ORDER BY id").fetchall() == [(1,), (2,)]
`);
  project.dialect = 'mysql';
  assert.match(generateSQL(project), /`id` BIGINT NOT NULL AUTO_INCREMENT/);
  project.dialect = 'postgresql';
  assert.match(generateSQL(project), /BIGINT GENERATED BY DEFAULT AS IDENTITY/);
  id.defaultValue = '1';
  assert.ok(getErrors(project).some(error => error.includes('remova o valor padrão')));
});

test('MySQL creates an identity index inside CREATE TABLE before it is required', () => {
  const project = getProject('mysql');
  const id = createColumn('counter', { type: 'INTEGER', length: '', autoIncrement: true });
  const table = { ...createTable('events'), columns: [id] };
  table.indexes = [{ id: createId(), name: 'idx_events_counter', columns: [id.id], unique: false }];
  project.tables = [table];
  assert.deepEqual(getErrors(project), []);
  const sql = generateSQL(project);
  assert.match(sql, /AUTO_INCREMENT,\n  INDEX `idx_events_counter`/);
});

test('SQLite rejects invalid composite autoincrement configurations', () => {
  const project = getProject();
  const table = createTable('items');
  table.columns[0] = createColumn('id', { type: 'INTEGER', autoIncrement: true, defaultValue: '' });
  table.columns[1].primaryKey = true;
  project.tables = [table];
  assert.ok(getErrors(project).some(error => error.includes('chave primária simples')));
});

test('circular dependencies are added after CREATE TABLE on PostgreSQL and MySQL', () => {
  const project = getProject('postgresql');
  project.tables = [createTable('parents'), createTable('children')];
  project.tables[0].columns[1] = createColumn('child_id', { type: 'UUID', length: '', nullable: true });
  project.tables[1].columns[1] = createColumn('parent_id', { type: 'UUID', length: '', nullable: true });
  project.relations = [getRelation(project), { ...getRelation(project), id: createId(), name: 'fk_parent_child', fromTableId: project.tables[0].id, fromColumnId: project.tables[0].columns[1].id, toTableId: project.tables[1].id, toColumnId: project.tables[1].columns[0].id }];
  for (const dialect of ['postgresql', 'mysql'] as Dialect[]) {
    project.dialect = dialect;
    const sql = generateSQL(project);
    assert.ok(sql.indexOf('ALTER TABLE') > sql.lastIndexOf('CREATE TABLE'));
  }
  project.dialect = 'sqlite';
  runSQLite(generateSQL(project));
});

test('quoted identifiers and default text cannot escape into SQL statements', () => {
  const project = getProject();
  const hostile = "x'); DROP TABLE sentinel; --";
  const table = createTable('table"; DROP TABLE sentinel; --');
  table.comment = 'Olá\nDROP TABLE sentinel;';
  table.columns = [createColumn('id', { type: 'INTEGER', autoIncrement: true, defaultValue: '' }), createColumn('value', { defaultValue: hostile })];
  project.tables = [table];
  const sql = generateSQL(project);
  runSQLite(`CREATE TABLE sentinel(id INTEGER);\n${sql}`, `
table_name = 'table"; DROP TABLE sentinel; --'
quoted = '"' + table_name.replace('"','""') + '"'
connection.execute('INSERT INTO ' + quoted + ' DEFAULT VALUES')
assert connection.execute('SELECT value FROM ' + quoted).fetchone()[0] == "x'); DROP TABLE sentinel; --"
assert connection.execute("SELECT count(*) FROM sentinel").fetchone()[0] == 0
`);
});

test('unsupported expressions are not evaluated as arbitrary numeric SQL defaults', () => {
  const project = getProject();
  const table = createTable('items');
  table.columns.push(createColumn('amount', { type: 'DECIMAL', length: '10,2', defaultValue: '0); DROP TABLE items; --' }));
  project.tables = [table];
  assert.ok(getErrors(project).some(error => error.includes('número válido')));
  assert.throws(() => generateSQL(project), /Corrija/);
});

test('defaults are type-aware and zero/false do not disappear', () => {
  const project = getProject();
  project.tables = [{ ...createTable('defaults'), columns: [createColumn('id'), createColumn('active', { type: 'BOOLEAN', length: '', defaultValue: 'false' }), createColumn('count', { type: 'INTEGER', length: '', defaultValue: '0' }), createColumn('data', { type: 'JSON', length: '', defaultValue: '{"ok":true}' })] }];
  runSQLite(generateSQL(project), `
connection.execute('INSERT INTO defaults DEFAULT VALUES')
row = connection.execute('SELECT active,count,data FROM defaults').fetchone()
assert row == (0, 0, '{"ok":true}')
`);
  project.tables[0].columns[1].defaultValue = 'perhaps';
  assert.ok(getErrors(project).some(error => error.includes('BOOLEAN')));
});

test('normalization preserves data and rejects malformed or oversized imports', () => {
  const original = createDemoProject('music');
  assert.deepEqual(normalizeProject(JSON.parse(JSON.stringify(original))), original);
  assert.throws(() => normalizeProject({ tables: 'not-an-array' }), /lista/);
  assert.throws(() => normalizeProject({ version: 9, tables: [] }), /Versão/);
  assert.throws(() => normalizeProject({ tables: new Array(121).fill({}) }), /120/);
  assert.throws(() => normalizeProject({ ...original, tables: [{ ...original.tables[0], columns: [{ ...original.tables[0].columns[0], primaryKey: 'true' }] }] }), /true ou false/);
  assert.throws(() => normalizeProject({ ...original, tables: [{ ...original.tables[0], x: Infinity }] }), /posições/);
  assert.throws(() => normalizeProject({ ...original, tables: [{ ...original.tables[0], color: 'url(javascript:evil)' }] }), /hexadecimal/);
});

test('normalization handles portable aliases and missing optional properties', () => {
  const result = normalizeProject({ tables: [{ name: 'events', columns: [{ name: 'number', type: 'INT' }] }] });
  assert.equal(result.tables[0].columns[0].type, 'INTEGER');
  assert.equal(result.tables[0].columns[0].nullable, false);
  assert.deepEqual(result.tables[0].indexes, []);
  assert.deepEqual(result.relations, []);
});

test('normalization preserves temporarily empty editable names for autosaved drafts', () => {
  const draft = createDemoProject('music');
  draft.tables[0].name = '';
  draft.tables[0].columns[0].name = '';
  draft.tables[2].indexes[0].name = '';
  draft.relations[0].name = '';
  draft.tables[1].columns[1].name = ' user_id ';

  const reloaded = normalizeProject(JSON.parse(JSON.stringify(draft)));

  assert.deepEqual(reloaded, draft);
  const errors = getErrors(reloaded);
  assert.equal(errors.filter(error => error.includes('O nome não pode ficar vazio')).length, 4);
  assert.ok(errors.some(error => error.includes('Remova os espaços')));
  assert.throws(() => generateSQL(reloaded), /Corrija/);
});

test('normalization requires name properties and nonempty internal IDs and references', () => {
  const original = createDemoProject('music');
  const missingName = structuredClone(original) as unknown as {tables: {name?: string}[]};
  delete missingName.tables[0].name;
  assert.throws(() => normalizeProject(missingName), /Nome da tabela precisa ser uma propriedade de texto/);

  for (const name of [null, 42, false]) {
    const draft = structuredClone(original) as unknown as {tables: {columns: {name: unknown}[]}[]};
    draft.tables[0].columns[0].name = name;
    assert.throws(() => normalizeProject(draft), /Nome do campo precisa ser uma propriedade de texto/);
  }
  const emptyId = structuredClone(original);
  emptyId.tables[0].id = '';
  assert.throws(() => normalizeProject(emptyId), /ID da tabela é obrigatório/);
  const emptyReference = structuredClone(original);
  emptyReference.relations[0].fromColumnId = ' ';
  assert.throws(() => normalizeProject(emptyReference), /Campo de origem é obrigatório/);
  const emptyIndexReference = structuredClone(original);
  emptyIndexReference.tables[2].indexes[0].columns[0] = '';
  assert.throws(() => normalizeProject(emptyIndexReference), /ID de campo no índice é obrigatório/);
});

test('removed columns, duplicate names and duplicate IDs are detected', () => {
  const project = createDemoProject('music');
  const table = project.tables[0];
  table.columns.push({ ...table.columns[0] });
  project.tables[2].indexes[0].columns.push('missing-column');
  project.relations[0].toColumnId = 'deleted-column';
  const errors = getErrors(project);
  assert.ok(errors.some(error => error.includes('Identificador interno')));
  assert.ok(errors.some(error => error.includes('duplicado')));
  assert.ok(errors.some(error => error.includes('campo removido')));
});

test('generated constraint names do not collide with explicit index names', () => {
  const project = getProject('postgresql');
  const table = createTable('items');
  table.indexes = [{ id: createId(), name: 'pk_items', columns: [table.columns[1].id], unique: false }];
  project.tables = [table];
  const sql = generateSQL(project);
  assert.match(sql, /CONSTRAINT "pk_items_1" PRIMARY KEY/);
  assert.match(sql, /CREATE INDEX "pk_items"/);
});

test('MySQL detects unsupported indexing of text and excessive UTF-8 key sizes', () => {
  const project = getProject('mysql');
  const table = createTable('items');
  table.columns.push(createColumn('description', { type: 'TEXT', length: '', unique: true }));
  table.columns.push(createColumn('long_key', { type: 'VARCHAR', length: '1000', unique: true }));
  project.tables = [table];
  const errors = getErrors(project);
  assert.ok(errors.some(error => error.includes('tipo não pode ser usado')));
  assert.ok(errors.some(error => error.includes('3072')));
});

test('Markdown export includes tables, indexes, relationship policies and escaped pipe content', () => {
  const project = createDemoProject('music');
  project.tables[0].columns[1].comment = 'Nome | completo';
  const markdown = exportProjectMarkdown(project);
  assert.ok(markdown.includes('| Campo | Tipo |'));
  assert.ok(markdown.includes('Nome \\| completo'));
  assert.ok(markdown.includes('uq_playlist_tracks_position'));
  assert.ok(markdown.includes('ON DELETE'));
  assert.ok(markdown.includes('N:N'));
});

test('Markdown documents the SQL dialect default alongside its mapped type', () => {
  const cases: Array<{ dialect: Dialect; type: string; canonical: string; sqlType: string; sqlDefault: string }> = [
    { dialect: 'mysql', type: 'UUID', canonical: 'gen_random_uuid()', sqlType: 'CHAR(36)', sqlDefault: '(UUID())' },
    { dialect: 'postgresql', type: 'UUID', canonical: 'UUID()', sqlType: 'UUID', sqlDefault: 'gen_random_uuid()' },
    { dialect: 'sqlite', type: 'BOOLEAN', canonical: 'false', sqlType: 'INTEGER', sqlDefault: '0' },
    { dialect: 'postgresql', type: 'BOOLEAN', canonical: '0', sqlType: 'BOOLEAN', sqlDefault: 'FALSE' },
    { dialect: 'mysql', type: 'DATE', canonical: 'CURRENT_DATE', sqlType: 'DATE', sqlDefault: '(CURRENT_DATE)' },
    { dialect: 'mysql', type: 'TIMESTAMPTZ', canonical: 'NOW()', sqlType: 'TIMESTAMP', sqlDefault: 'CURRENT_TIMESTAMP' },
    { dialect: 'mysql', type: 'JSON', canonical: '{"ok":true}', sqlType: 'JSON', sqlDefault: '(\'{"ok":true}\')' },
    { dialect: 'postgresql', type: 'JSON', canonical: '{"ok":true}', sqlType: 'JSONB', sqlDefault: '\'{"ok":true}\'' },
    { dialect: 'mysql', type: 'TEXT', canonical: "O'Brien", sqlType: 'TEXT', sqlDefault: "('O''Brien')" },
    { dialect: 'sqlite', type: 'INTEGER', canonical: '0', sqlType: 'INTEGER', sqlDefault: '0' },
  ];
  for (const item of cases) {
    const project = getProject(item.dialect);
    const column = createColumn('value', { type: item.type, length: '', defaultValue: item.canonical });
    project.tables = [{ ...createTable('documented_defaults'), columns: [createColumn('id'), column] }];
    const before = JSON.stringify(project);
    const metadata = getColumnSQLMetadata(column, item.dialect);
    assert.deepEqual(metadata, { type: item.sqlType, defaultSQL: item.sqlDefault, canonicalDefault: item.canonical });
    const markdown = exportProjectMarkdown(project);
    const row = markdown.split('\n').find(line => line.startsWith('| `value` | '));
    assert.ok(row, `${item.dialect}/${item.type}: documentação do campo ausente`);
    const cells = row.split(' | ');
    assert.equal(cells[1], `\`${item.sqlType}\``, `${item.dialect}/${item.type}: tipo`);
    assert.equal(cells[6], `\`${item.sqlDefault}\``, `${item.dialect}/${item.type}: padrão`);
    assert.match(markdown, /Padrão SQL/);
    const quote = item.dialect === 'mysql' ? '`' : '"';
    assert.ok(generateSQL(project).includes(`${quote}value${quote} ${item.sqlType} NOT NULL DEFAULT ${item.sqlDefault}`));
    assert.equal(JSON.stringify(project), before, 'Documentar não deve reescrever o valor canônico do modelo.');
  }
});

test('SQLite UUID documentation contains the executable expression and missing defaults remain absent', () => {
  const project = getProject('sqlite');
  project.tables = [createTable('items')];
  const id = project.tables[0].columns[0];
  const metadata = getColumnSQLMetadata(id, 'sqlite');
  assert.equal(metadata.type, 'TEXT');
  assert.equal(metadata.canonicalDefault, 'gen_random_uuid()');
  assert.match(metadata.defaultSQL!, /lower\(hex\(randomblob\(4\)\)\)/);
  assert.ok(generateSQL(project).includes(`DEFAULT ${metadata.defaultSQL}`));
  const markdown = exportProjectMarkdown(project);
  const row = markdown.split('\n').find(line => line.startsWith('| `id` | '))!;
  assert.match(row, /\| `TEXT` \|/);
  assert.match(row, /randomblob\(4\)/);
  assert.ok(row.includes('\\|\\|'), 'O operador de concatenação deve ser escapado dentro da tabela Markdown.');
  assert.equal(row.includes('gen_random_uuid()'), false);
  const noDefault = createColumn('optional_value', { defaultValue: '' });
  project.tables[0].columns.push(noDefault);
  assert.equal(getColumnSQLMetadata(noDefault, 'sqlite').defaultSQL, undefined);
  const emptyRow = exportProjectMarkdown(project).split('\n').find(line => line.startsWith('| `optional_value` | '))!;
  assert.equal(emptyRow.split(' | ')[6], '—');
});

test('invalid draft defaults remain visible and escaped without being presented as SQL', () => {
  const project = getProject('mysql');
  const rawDefault = 'inválido | <script>1</script>';
  const column = createColumn('amount', { type: 'DECIMAL', length: '10,2', defaultValue: rawDefault });
  project.tables = [{ ...createTable('drafts'), columns: [createColumn('id'), column] }];
  const metadata = getColumnSQLMetadata(column, 'mysql');
  assert.equal(metadata.defaultSQL, undefined);
  assert.equal(metadata.canonicalDefault, rawDefault);
  assert.match(metadata.defaultError!, /número válido/);
  const markdown = exportProjectMarkdown(project);
  assert.ok(markdown.includes('**Inválido no modelo:** `inválido \\| &lt;script&gt;1&lt;/script&gt;`'));
  assert.match(markdown, /número válido/);
  assert.equal(markdown.includes('<script>'), false);
  assert.equal(column.defaultValue, rawDefault);
  assert.throws(() => generateSQL(project), /número válido/);
});

test('an empty project cannot export SQL and a missing PK is an explicit warning', () => {
  const project = getProject();
  assert.throws(() => generateSQL(project), /pelo menos uma tabela/);
  project.tables = [{ ...createTable('logs'), columns: [createColumn('message', { type: 'TEXT', length: '' })] }];
  assert.deepEqual(getErrors(project), []);
  assert.ok(validateProject(project).some(issue => issue.severity === 'warning' && issue.message.includes('chave primária')));
});
