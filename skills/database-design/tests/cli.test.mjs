import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'scripts', 'database-design.mjs');
const EXAMPLE = join(ROOT, 'examples', 'musicbox.schema.json');
const OUTPUTS = ['database.md', 'diagram.html', 'schema.json', 'schema.sql', 'validation.json'];

function workspace(t) {
  const directory = mkdtempSync(join(tmpdir(), 'database-design-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function run(args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, `A CLI foi interrompida: ${result.stderr}`);
  return result;
}

function expectStatus(result, expected) {
  assert.equal(result.status, expected, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  return result;
}

function schema(overrides = {}) {
  return {
    version: 1, id: 'project_test', name: 'Projeto de teste', description: '',
    dialect: 'postgresql', updatedAt: '2026-01-01T00:00:00.000Z',
    tables: [{ id: 'table_accounts', name: 'accounts', columns: [
      { id: 'accounts_id', name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
      { id: 'accounts_name', name: 'name', type: 'VARCHAR', length: '120' },
    ], indexes: [] }], relations: [], ...overrides,
  };
}

function inputFile(directory, value = schema(), filename = 'input.json') {
  const file = join(directory, filename);
  writeFileSync(file, JSON.stringify(value), 'utf8');
  return file;
}

function readJSON(file) { return JSON.parse(readFileSync(file, 'utf8')); }
function snapshot(value, attributes = 'id="schema-embedded-project" type="application/json"') {
  return `<!doctype html><html><body><script ${attributes}>${JSON.stringify(value).replaceAll('<', '\\u003c')}</script></body></html>`;
}

test('doctor checks the bundled CLI and asset without claiming Claude Code setup', () => {
  const result = expectStatus(run(['doctor']), 0);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.command, 'doctor');
  assert.equal(receipt.checks.embeddedMarker, true);
  assert.equal(receipt.nodeMinimum, '20');
  assert.match(receipt.scope, /Não verifica/);
});

test('argument parsing rejects unknown, duplicate and unsupported flags', () => {
  for (const args of [[], ['unknown'], ['doctor', '--schema', 'x'], ['validate'], ['sql', '--schema', 'x', '--out', 'x', '--dialect', 'postgres'], ['extract', '--html', 'x', '--out', 'y', '--overwrite', '--overwrite'], ['validate', '--schema', 'x', '--overwrite'], ['build', '--schema', 'x', '--out']]) {
    expectStatus(run(args), 1);
  }
  assert.match(expectStatus(run(['--help']), 0).stdout, /build --schema/);
  expectStatus(run(['build', '--help']), 0);
});

test('example build creates all artifacts and survives HTML extraction', t => {
  const directory = workspace(t);
  const output = join(directory, 'model');
  const result = expectStatus(run(['build', '--schema', EXAMPLE, '--out', output]), 0);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.dialect, 'postgresql');
  assert.deepEqual(readdirSync(output).sort(), OUTPUTS);
  const project = readJSON(join(output, 'schema.json'));
  assert.equal(project.tables.length, 6);
  assert.equal(project.relations.length, 6);
  assert.match(readFileSync(join(output, 'schema.sql'), 'utf8'), /CREATE TABLE "playlists"/);
  assert.match(readFileSync(join(output, 'database.md'), 'utf8'), /\| Campo \| Tipo \|/);
  assert.equal(readJSON(join(output, 'validation.json')).valid, true);
  const extracted = join(directory, 'extracted.json');
  const extractReceipt = JSON.parse(expectStatus(run(['extract', '--html', join(output, 'diagram.html'), '--out', extracted]), 0).stdout);
  assert.match(extractReceipt.snapshot, /Não acessa alterações não exportadas/);
  assert.deepEqual(readJSON(extracted), project);
  expectStatus(run(['validate', '--schema', extracted]), 0);
});

test('JSON embedding escapes markup and Unicode separators without losing the snapshot', t => {
  const directory = workspace(t);
  const description = '</script><script>globalThis.unwanted = true</script> <svg onload="alert(1)">\u2028\u2029 & < >';
  const input = inputFile(directory, schema({ description }));
  const output = join(directory, 'output');
  expectStatus(run(['build', '--schema', input, '--out', output]), 0);
  const html = readFileSync(join(output, 'diagram.html'), 'utf8');
  const marker = /<script id="schema-embedded-project" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(marker);
  assert.equal(marker[1].includes('<'), false);
  assert.equal(marker[1].includes('\u2028'), false);
  assert.equal(marker[1].includes('\u2029'), false);
  assert.match(marker[1], /\\u003c\/script>/);
  assert.match(marker[1], /\\u2028\\u2029/);
  assert.equal(JSON.parse(marker[1]).description, description);
  const extracted = join(directory, 'safe.json');
  expectStatus(run(['extract', '--html', join(output, 'diagram.html'), '--out', extracted]), 0);
  assert.equal(readJSON(extracted).description, description);
});

test('build is deterministic, including a missing updatedAt', t => {
  const directory = workspace(t);
  const project = schema();
  delete project.updatedAt;
  const input = inputFile(directory, project);
  for (const name of ['one', 'two']) expectStatus(run(['build', '--schema', input, '--out', join(directory, name)]), 0);
  for (const name of OUTPUTS) assert.equal(readFileSync(join(directory, 'one', name), 'utf8'), readFileSync(join(directory, 'two', name), 'utf8'));
  assert.equal(readJSON(join(directory, 'one', 'schema.json')).updatedAt, '1970-01-01T00:00:00.000Z');
});

test('dialect override is reflected in schema, SQL, report and receipt', t => {
  const directory = workspace(t);
  const project = schema();
  project.tables[0].columns.push({ id: 'accounts_balance', name: 'balance', type: 'DECIMAL', length: '12,2' });
  const input = inputFile(directory, project);
  const output = join(directory, 'sqlite');
  const receipt = JSON.parse(expectStatus(run(['build', '--schema', input, '--out', output, '--dialect', 'sqlite']), 0).stdout);
  assert.equal(receipt.dialect, 'sqlite');
  assert.equal(readJSON(join(output, 'schema.json')).dialect, 'sqlite');
  const report = readJSON(join(output, 'validation.json'));
  assert.equal(report.dialect, 'sqlite');
  assert.equal(report.errors, 0);
  assert.ok(report.warnings > 0);
  assert.match(report.issues.find(issue => issue.severity === 'warning').message, /SQLite/);
  assert.match(readFileSync(join(output, 'schema.sql'), 'utf8'), /PRAGMA foreign_keys = ON;/);
  const mysql = join(directory, 'mysql.sql');
  expectStatus(run(['sql', '--schema', input, '--out', mysql, '--dialect', 'mysql']), 0);
  assert.match(readFileSync(mysql, 'utf8'), /CREATE TABLE `accounts`/);
  assert.match(readFileSync(mysql, 'utf8'), /AUTO_INCREMENT/);
  assert.equal(readJSON(input).dialect, 'postgresql');
});

test('semantic errors prevent build and SQL output, even with overwrite', t => {
  const directory = workspace(t);
  const project = schema();
  project.tables[0].columns[0].nullable = true;
  const input = inputFile(directory, project);
  const absent = join(directory, 'not-created');
  expectStatus(run(['build', '--schema', input, '--out', absent]), 2);
  assert.equal(existsSync(absent), false);
  const sql = join(directory, 'existing.sql');
  writeFileSync(sql, 'keep this SQL');
  expectStatus(run(['sql', '--schema', input, '--out', sql, '--overwrite']), 2);
  assert.equal(readFileSync(sql, 'utf8'), 'keep this SQL');
  assert.deepEqual(readdirSync(directory).sort(), ['existing.sql', 'input.json']);
});

test('validate can save a diagnostic report for an invalid schema without replacing it', t => {
  const directory = workspace(t);
  const input = inputFile(directory, schema({ tables: [] }));
  const reportPath = join(directory, 'reports', 'diagnostic.json');
  const first = expectStatus(run(['validate', '--schema', input, '--report', reportPath]), 2);
  const report = readJSON(reportPath);
  assert.equal(report.valid, false);
  assert.ok(report.errors > 0);
  assert.deepEqual(JSON.parse(first.stdout), report);
  const previous = readFileSync(reportPath, 'utf8');
  expectStatus(run(['validate', '--schema', input, '--report', reportPath]), 1);
  assert.equal(readFileSync(reportPath, 'utf8'), previous);
  assert.deepEqual(readdirSync(dirname(reportPath)), ['diagnostic.json']);
});

test('warnings keep exit zero and appear in the actual report', t => {
  const directory = workspace(t);
  const project = schema();
  project.tables[0].columns[0].primaryKey = false;
  project.tables[0].columns[0].autoIncrement = false;
  const input = inputFile(directory, project);
  const result = expectStatus(run(['validate', '--schema', input]), 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.valid, true);
  assert.ok(report.warnings > 0);
  assert.match(result.stderr, /Aviso:/);
});

test('explicit IDs are mandatory and globally unique, including the project ID', t => {
  const directory = workspace(t);
  const cases = [
    project => { delete project.id; },
    project => { delete project.tables[0].columns[0].id; },
    project => { project.tables[0].id = ''; },
    project => { project.tables[0].columns[0].id = ' padded '; },
    project => { project.tables[0].columns[1].id = project.tables[0].columns[0].id; },
    project => { project.tables[0].columns[0].id = project.id; },
    project => { project.tables[0].indexes = [{ id: project.id, name: 'ix_name', columns: ['accounts_name'] }]; },
  ];
  for (let i = 0; i < cases.length; i++) {
    const project = schema();
    cases[i](project);
    const input = inputFile(directory, project, `invalid-${i}.json`);
    const output = join(directory, `output-${i}`);
    const report = JSON.parse(expectStatus(run(['build', '--schema', input, '--out', output]), 2).stdout);
    assert.equal(report.valid, false);
    assert.match(report.issues[0].message, /ID explícito, único/);
    assert.equal(existsSync(output), false);
  }
});

test('one output conflict aborts the complete build before other files are written', t => {
  const directory = workspace(t);
  const input = inputFile(directory);
  const output = join(directory, 'output');
  mkdirSync(output);
  writeFileSync(join(output, 'schema.sql'), 'original SQL');
  writeFileSync(join(output, 'notes.txt'), 'unrelated');
  expectStatus(run(['build', '--schema', input, '--out', output]), 1);
  assert.deepEqual(readdirSync(output).sort(), ['notes.txt', 'schema.sql']);
  assert.equal(readFileSync(join(output, 'schema.sql'), 'utf8'), 'original SQL');
});

test('overwrite replaces only the five known build artifacts and cleans temporary files', t => {
  const directory = workspace(t);
  const input = inputFile(directory);
  const output = join(directory, 'output');
  expectStatus(run(['build', '--schema', input, '--out', output]), 0);
  writeFileSync(join(output, 'notes.txt'), 'unrelated');
  const changed = schema({ name: 'Novo projeto' });
  inputFile(directory, changed);
  expectStatus(run(['build', '--schema', input, '--out', output, '--overwrite']), 0);
  assert.equal(readJSON(join(output, 'schema.json')).name, 'Novo projeto');
  assert.equal(readFileSync(join(output, 'notes.txt'), 'utf8'), 'unrelated');
  assert.deepEqual(readdirSync(output).sort(), [...OUTPUTS, 'notes.txt'].sort());
});

test('input/output aliases are refused even when overwrite is requested', t => {
  const directory = workspace(t);
  const input = inputFile(directory);
  const previous = readFileSync(input, 'utf8');
  expectStatus(run(['sql', '--schema', input, '--out', input, '--overwrite']), 1);
  expectStatus(run(['validate', '--schema', input, '--report', input]), 1);
  assert.equal(readFileSync(input, 'utf8'), previous);
  const alias = join(directory, 'hard-link.sql');
  linkSync(input, alias);
  expectStatus(run(['sql', '--schema', input, '--out', alias, '--overwrite']), 1);
  assert.equal(readFileSync(input, 'utf8'), previous);
  assert.equal(readFileSync(alias, 'utf8'), previous);
});

test('symbolic output files and directories are refused', t => {
  const directory = workspace(t);
  const input = inputFile(directory);
  const target = join(directory, 'target');
  mkdirSync(target);
  const directoryLink = join(directory, 'linked-directory');
  const fileLink = join(directory, 'linked-file');
  try { symlinkSync(target, directoryLink, 'dir'); symlinkSync(input, fileLink, 'file'); }
  catch (error) { if (error.code === 'EPERM') { t.skip('Criação de links simbólicos não permitida neste sistema.'); return; } throw error; }
  expectStatus(run(['build', '--schema', input, '--out', directoryLink, '--overwrite']), 1);
  expectStatus(run(['sql', '--schema', input, '--out', fileLink, '--overwrite']), 1);
  assert.deepEqual(readdirSync(target), []);
  assert.equal(readJSON(input).id, 'project_test');
});

test('extract accepts attribute order variations but rejects missing, duplicate and malformed markers', t => {
  const directory = workspace(t);
  const valid = snapshot(schema(), "type='application/json' id='schema-embedded-project'");
  const validPath = join(directory, 'valid.html');
  writeFileSync(validPath, valid);
  expectStatus(run(['extract', '--html', validPath, '--out', join(directory, 'valid.json')]), 0);
  const invalid = [
    '<html><body>Sem snapshot</body></html>',
    snapshot(schema()) + snapshot(schema()),
    snapshot(schema(), 'id="schema-embedded-project" type="text/javascript"'),
    snapshot(schema(), 'id="schema-embedded-project" id="other" type="application/json"'),
    '<script id="schema-embedded-project" type="application/json">{}',
    '<div id="schema-embedded-project">{}</div>',
  ];
  for (let i = 0; i < invalid.length; i++) {
    const file = join(directory, `bad-${i}.html`);
    const output = join(directory, `bad-${i}.json`);
    writeFileSync(file, invalid[i]);
    expectStatus(run(['extract', '--html', file, '--out', output]), 1);
    assert.equal(existsSync(output), false);
  }
});

test('extract never executes scripts and rejects invalid embedded JSON or schemas', t => {
  const directory = workspace(t);
  const unexpected = join(directory, 'executed.txt');
  const file = join(directory, 'inert.html');
  writeFileSync(file, `<script>require('node:fs').writeFileSync(${JSON.stringify(unexpected)}, 'executed');</script>${snapshot(schema())}`);
  expectStatus(run(['extract', '--html', file, '--out', join(directory, 'inert.json')]), 0);
  assert.equal(existsSync(unexpected), false);
  const invalid = [snapshot(schema({ tables: [] })), '<script id="schema-embedded-project" type="application/json">(()=>{throw 1})()</script>'];
  for (let i = 0; i < invalid.length; i++) {
    writeFileSync(file, invalid[i]);
    const output = join(directory, `invalid-${i}.json`);
    expectStatus(run(['extract', '--html', file, '--out', output]), 2);
    assert.equal(existsSync(output), false);
  }
});

test('malformed JSON, invalid UTF-8 and oversized files fail without generated artifacts', t => {
  const directory = workspace(t);
  const malformed = join(directory, 'malformed.json');
  writeFileSync(malformed, '{"tables":');
  const out = join(directory, 'absent');
  expectStatus(run(['build', '--schema', malformed, '--out', out]), 2);
  assert.equal(existsSync(out), false);
  writeFileSync(malformed, Buffer.from([0xff, 0xfe, 0xff]));
  expectStatus(run(['build', '--schema', malformed, '--out', out]), 1);
  assert.equal(existsSync(out), false);
  writeFileSync(malformed, ' '.repeat(2 * 1024 * 1024 + 1));
  expectStatus(run(['build', '--schema', malformed, '--out', out]), 1);
  assert.equal(existsSync(out), false);
});
