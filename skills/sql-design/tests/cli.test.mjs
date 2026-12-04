import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const skillRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = join(skillRoot, 'scripts', 'sql-design.mjs');
const bom = Buffer.from([0xef, 0xbb, 0xbf]);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function workspace(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'sql-design-cli-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    path: relative => join(root, relative),
    write(relative, value) {
      const destination = join(root, relative);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, value);
      return destination;
    },
    read: relative => readFileSync(join(root, relative)),
    json: relative => JSON.parse(readFileSync(join(root, relative), 'utf8')),
  };
}

function run(w, args) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: w.root,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, 'CLI terminated by signal: ' + result.signal);
  return result;
}

function expectExit(result, expected) {
  assert.equal(
    result.status,
    expected,
    'Unexpected exit code.\nstdout:\n' + result.stdout + '\nstderr:\n' + result.stderr,
  );
}

function jsonOutput(result, expected = 0) {
  expectExit(result, expected);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function expectInputFailure(result) {
  expectExit(result, 1);
  assert.match(result.stderr, /^Erro:/);
  assert.equal(result.stdout, '');
}

function manifest(dialect = 'postgresql') {
  return {
    version: 1,
    dialect,
    style: 'positional',
    parameters: [{
      position: 1,
      name: 'tenant_id',
      sqlType: 'bigint',
      required: true,
      nullable: false,
      description: 'Tenant whose accounts are requested.',
      example: 7,
    }],
  };
}

function makeCatalog(w, dialect = 'postgresql') {
  w.write('schema/accounts.sql', [
    'CREATE TABLE public.accounts (',
    '  tenant_id bigint NOT NULL,',
    '  id bigint NOT NULL,',
    '  active boolean NOT NULL DEFAULT true,',
    '  PRIMARY KEY (tenant_id, id)',
    ');',
    '',
  ].join('\n'));
  return jsonOutput(run(w, [
    'catalog', '--schema', 'schema', '--dialect', dialect, '--out', 'catalog.json',
  ]));
}

function tryLink(t, create) {
  try {
    create();
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'].includes(error.code)) {
      t.skip('Filesystem does not support this link operation: ' + error.code);
      return false;
    }
    throw error;
  }
}

test('doctor checks bundled resources from an unrelated working directory', t => {
  const w = workspace(t);
  const report = jsonOutput(run(w, ['doctor']));
  assert.equal(report.ok, true);
  assert.equal(report.tool, 'sql-design');
  assert.equal(report.minimumNode, '20');
  assert.ok(Number(report.node.split('.')[0]) >= 20);
  assert.deepEqual(report.resources.map(item => item.path), [
    'SKILL.md', 'assets/parameters.schema.json',
  ]);
  assert.ok(report.resources.every(item => item.bytes > 0));
  assert.match(report.scope, /Não verifica instalação/);
});

test('help works globally and for a supported command', t => {
  const w = workspace(t);
  for (const args of [['--help'], ['check', '--help']]) {
    const result = run(w, args);
    expectExit(result, 0);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /verify-sources/);
    assert.match(result.stdout, /--parameters/);
    assert.match(result.stdout, /Nenhum comando conecta ao banco/);
  }
});

test('invalid CLI arguments fail without a report', t => {
  const w = workspace(t);
  const cases = [
    [],
    ['unknown'],
    ['check', '--dialect', 'postgresql'],
    ['check', '--sql', 'query.sql'],
    ['check', '--sql', 'query.sql', '--dialect', 'oracle'],
    ['catalog', '--schema', 'schema', '--mode', 'replay'],
    ['doctor', '--sql', 'query.sql'],
    ['catalog', '--schema', 'schema', '--schema', 'again'],
    ['catalog', '--schema', '--dialect', 'postgresql'],
    ['catalog', '--schema', 'schema', '--overwrite'],
  ];
  for (const args of cases) expectInputFailure(run(w, args));
});

test('catalog indexes temporary SQL files with provenance and a partial-coverage disclaimer', t => {
  const w = workspace(t);
  const raw = Buffer.from([
    'CREATE TABLE public.accounts (',
    '  tenant_id bigint NOT NULL,',
    '  id bigint NOT NULL,',
    '  PRIMARY KEY (tenant_id, id)',
    ');',
    '',
  ].join('\n'));
  w.write('schema/001_accounts.sql', raw);
  w.write('schema/002_orders.sql', [
    'CREATE TABLE public.orders (',
    '  tenant_id bigint NOT NULL, id bigint NOT NULL, account_id bigint NOT NULL,',
    '  PRIMARY KEY (tenant_id,id),',
    '  FOREIGN KEY (tenant_id,account_id) REFERENCES public.accounts(tenant_id,id)',
    ');',
    '',
  ].join('\n'));
  const report = jsonOutput(run(w, [
    'catalog', '--schema', 'schema', '--dialect', 'postgresql',
    '--out', 'reports/catalog.json',
  ]));
  assert.equal(report.version, 1);
  assert.equal(report.kind, 'sql-schema-index');
  assert.equal(report.dialect, 'postgresql');
  assert.equal(report.mode, 'snapshot');
  assert.equal(report.coverage.authoritative, false);
  assert.equal(report.coverage.requiresManualReview, true);
  assert.equal(report.files.length, 2);
  const first = report.files.find(file => file.path === '001_accounts.sql');
  assert.equal(first.sha256, sha256(raw));
  assert.equal(first.bytes, raw.length);
  assert.ok(report.objects.some(object => object.name.join('.') === 'public.accounts'));
  const order = report.objects.find(object => object.name.join('.') === 'public.orders');
  assert.ok(order);
  assert.equal(order.source.file, '002_orders.sql');
  assert.ok(order.source.startLine >= 1);
  assert.ok(order.source.endLine >= order.source.startLine);
  assert.ok(order.references.length >= 1);
  assert.deepEqual(w.json('reports/catalog.json'), report);
});

test('a parameterized SELECT produces review_required and is never reported as executed', t => {
  const w = workspace(t);
  makeCatalog(w);
  const sql = 'SELECT id FROM public.accounts WHERE tenant_id = $1 ORDER BY id;\n';
  w.write('query.sql', sql);
  w.write('parameters.json', JSON.stringify(manifest()));
  const report = jsonOutput(run(w, [
    'check', '--sql', 'query.sql', '--dialect', 'postgresql',
    '--catalog', 'catalog.json', '--parameters', 'parameters.json',
    '--out', 'reports/review.json',
  ]));
  assert.equal(report.kind, 'sql-query-review');
  assert.equal(report.status, 'review_required');
  assert.equal(report.notExecuted, true);
  assert.equal(report.method, 'offline-lexical');
  assert.equal(report.errors, 0);
  assert.equal(report.sqlSha256, sha256(Buffer.from(sql)));
  assert.ok(report.parameters.some(item => item.placeholder === '$1' && item.occurrences === 1));
  assert.ok(report.limitations.length > 0);
  assert.deepEqual(w.json('reports/review.json'), report);
});

test('UPDATE without WHERE returns exit 2 and still saves its blocked report', t => {
  const w = workspace(t);
  w.write('query.sql', 'UPDATE accounts SET active = FALSE;\n');
  const report = jsonOutput(run(w, [
    'check', '--sql', 'query.sql', '--dialect', 'postgresql',
    '--out', 'blocked.json',
  ]), 2);
  assert.equal(report.status, 'blocked');
  assert.equal(report.notExecuted, true);
  assert.ok(report.errors > 0);
  assert.ok(report.issues.some(issue => issue.code === 'WRITE_WITHOUT_WHERE'));
  assert.deepEqual(w.json('blocked.json'), report);
});

test('an existing output is preserved unless --overwrite is explicit', t => {
  const w = workspace(t);
  w.write('query.sql', 'SELECT 1;\n');
  const previous = Buffer.from('{"preserve":"original report"}\n');
  w.write('review.json', previous);
  const args = ['check', '--sql', 'query.sql', '--dialect', 'postgresql', '--out', 'review.json'];
  expectInputFailure(run(w, args));
  assert.deepEqual(w.read('review.json'), previous);
  const report = jsonOutput(run(w, [...args, '--overwrite']));
  assert.equal(report.status, 'review_required');
  assert.deepEqual(w.json('review.json'), report);
});

test('even --overwrite cannot replace the query, parameter manifest or catalog input', t => {
  const w = workspace(t);
  makeCatalog(w);
  // An SQL input need not have a .sql suffix; this also exercises the JSON-output suffix rule.
  w.write('query.json', 'SELECT id FROM public.accounts WHERE tenant_id = $1;\n');
  w.write('parameters.json', JSON.stringify(manifest()));
  for (const destination of ['query.json', 'parameters.json', 'catalog.json']) {
    const before = w.read(destination);
    const result = run(w, [
      'check', '--sql', 'query.json', '--dialect', 'postgresql',
      '--parameters', 'parameters.json', '--catalog', 'catalog.json',
      '--out', destination, '--overwrite',
    ]);
    expectInputFailure(result);
    assert.match(result.stderr, /arquivo de entrada/);
    assert.deepEqual(w.read(destination), before);
  }
});

test('a hardlink to an input cannot be used as an overwritten report', t => {
  const w = workspace(t);
  const original = Buffer.from('SELECT 1;\n');
  w.write('query.sql', original);
  if (!tryLink(t, () => linkSync(w.path('query.sql'), w.path('review.json')))) return;
  assert.equal(lstatSync(w.path('query.sql')).ino, lstatSync(w.path('review.json')).ino);
  const result = run(w, [
    'check', '--sql', 'query.sql', '--dialect', 'postgresql',
    '--out', 'review.json', '--overwrite',
  ]);
  expectInputFailure(result);
  assert.match(result.stderr, /arquivo de entrada/);
  assert.deepEqual(w.read('query.sql'), original);
  assert.deepEqual(w.read('review.json'), original);
});

test('a symlink output is rejected without changing its target', t => {
  const w = workspace(t);
  const original = Buffer.from('{"preserve":true}\n');
  w.write('query.sql', 'SELECT 1;\n');
  w.write('target.json', original);
  if (!tryLink(t, () => symlinkSync(w.path('target.json'), w.path('review.json'), 'file'))) return;
  const result = run(w, [
    'check', '--sql', 'query.sql', '--dialect', 'postgresql',
    '--out', 'review.json', '--overwrite',
  ]);
  expectInputFailure(result);
  assert.match(result.stderr, /simbólico/);
  assert.ok(lstatSync(w.path('review.json')).isSymbolicLink());
  assert.deepEqual(w.read('target.json'), original);
});

test('a symlink in an output parent is rejected before creating the report', t => {
  const w = workspace(t);
  w.write('query.sql', 'SELECT 1;\n');
  mkdirSync(w.path('real-reports'));
  if (!tryLink(t, () => symlinkSync(w.path('real-reports'), w.path('linked-reports'), 'dir'))) return;
  const result = run(w, [
    'check', '--sql', 'query.sql', '--dialect', 'postgresql',
    '--out', 'linked-reports/review.json',
  ]);
  expectInputFailure(result);
  assert.match(result.stderr, /simbólico/);
  assert.equal(existsSync(w.path('real-reports/review.json')), false);
});

test('catalog and verify-sources hash original BOM bytes and detect a later source change', t => {
  const w = workspace(t);
  const first = Buffer.concat([bom, Buffer.from('CREATE TABLE items (id integer PRIMARY KEY);\r\n')]);
  w.write('schema/items.sql', first);
  const catalog = jsonOutput(run(w, [
    'catalog', '--schema', 'schema', '--dialect', 'postgresql', '--out', 'catalog.json',
  ]));
  assert.equal(catalog.files[0].sha256, sha256(first));
  assert.equal(catalog.files[0].bytes, first.length);
  let report = jsonOutput(run(w, ['verify-sources', '--catalog', 'catalog.json']));
  assert.equal(report.unchanged, true);
  assert.equal(report.files[0].status, 'unchanged');
  assert.equal(report.files[0].actualSha256, sha256(first));
  const changed = Buffer.concat([bom, Buffer.from('CREATE TABLE items (id integer PRIMARY KEY, label text);\r\n')]);
  w.write('schema/items.sql', changed);
  report = jsonOutput(run(w, [
    'verify-sources', '--catalog', 'catalog.json', '--out', 'sources-review.json',
  ]), 2);
  assert.equal(report.unchanged, false);
  assert.equal(report.files[0].status, 'changed');
  assert.equal(report.files[0].expectedSha256, sha256(first));
  assert.equal(report.files[0].actualSha256, sha256(changed));
  assert.deepEqual(w.json('sources-review.json'), report);
});

test('CLI query review reports the hash of raw SQL bytes including a BOM', t => {
  const w = workspace(t);
  const bytes = Buffer.concat([bom, Buffer.from('SELECT 1;\r\n')]);
  w.write('query.sql', bytes);
  const report = jsonOutput(run(w, ['check', '--sql', 'query.sql', '--dialect', 'postgresql']));
  assert.equal(report.status, 'review_required');
  assert.equal(report.sqlSha256, sha256(bytes));
  assert.notEqual(report.sqlSha256, sha256(Buffer.from('SELECT 1;\r\n')));
  assert.deepEqual(w.read('query.sql'), bytes);
});

test('malformed UTF-8 and oversized SQL fail before producing an output', t => {
  const w = workspace(t);
  w.write('invalid.sql', Buffer.from([0x53, 0x45, 0x4c, 0x45, 0x43, 0x54, 0x20, 0xc3, 0x28]));
  w.write('large.sql', Buffer.alloc(2 * 1024 * 1024 + 1, 0x20));
  for (const file of ['invalid.sql', 'large.sql']) {
    const output = file + '.json';
    const result = run(w, [
      'check', '--sql', file, '--dialect', 'postgresql', '--out', output,
    ]);
    expectInputFailure(result);
    assert.equal(existsSync(w.path(output)), false);
    if (file === 'large.sql') assert.match(result.stderr, /excede o limite/);
  }
});

test('catalog dialect mismatch is an input error, while a manifest mismatch blocks a review', t => {
  const w = workspace(t);
  makeCatalog(w, 'postgresql');
  w.write('query.sql', 'SELECT id FROM public.accounts WHERE tenant_id = $1;\n');
  let result = run(w, [
    'check', '--sql', 'query.sql', '--dialect', 'mysql',
    '--catalog', 'catalog.json', '--out', 'mismatched-catalog.json',
  ]);
  expectInputFailure(result);
  assert.match(result.stderr, /dialeto do catálogo diverge/);
  assert.equal(existsSync(w.path('mismatched-catalog.json')), false);
  w.write('parameters.json', JSON.stringify(manifest('mysql')));
  result = run(w, [
    'check', '--sql', 'query.sql', '--dialect', 'postgresql',
    '--parameters', 'parameters.json', '--out', 'mismatched-parameters.json',
  ]);
  const report = jsonOutput(result, 2);
  assert.equal(report.status, 'blocked');
  assert.equal(report.notExecuted, true);
  assert.ok(report.issues.some(issue => issue.code === 'PARAMETERS_DIALECT'));
  assert.deepEqual(w.json('mismatched-parameters.json'), report);
});
