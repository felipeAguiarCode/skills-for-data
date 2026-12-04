import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const python = process.env.SQL_DESIGN_PYTHON || 'python3';
const pythonAvailable = spawnSync(python, ['--version'], { encoding: 'utf8' });
for (const name of ['revenue','update','update-sample','delete','insert']) {
  test(`SQLite example preserves business semantics: ${name}`, { skip: pythonAvailable.error?.code === 'ENOENT' ? 'Python 3 absent; fixture was not executed' : false }, () => {
    // Arrange: disposable synthetic schema and bindings are local to the Python case.
    const runner = resolve(root,'tests/fixtures/verify_examples.py');
    // Act: the runner opens only SQLite :memory:.
    const result = spawnSync(python,[runner,name],{encoding:'utf8',cwd:root,timeout:10000});
    // Assert: SQL results and exact mutation boundaries are checked in the runner.
    assert.equal(result.status,0,result.stderr || String(result.error));
    const report = JSON.parse(result.stdout);
    assert.equal(report.passed,true);
    assert.equal(report.database,'SQLite :memory:');
  });
}

test('PostgreSQL examples link exact source lines, columns and raw schema hash', () => {
  const schema = readFileSync(resolve(root,'examples/postgresql/schema/schema.sql'));
  const lines = schema.toString('utf8').split('\n');
  const digest = createHash('sha256').update(schema).digest('hex');
  const slugs = readdirSync(resolve(root,'examples/postgresql/queries'));
  assert.equal(slugs.length,4);
  for (const slug of slugs) {
    const map = JSON.parse(readFileSync(resolve(root,'examples/postgresql/queries',slug,'source-map.json'),'utf8'));
    assert.equal(map.sources[0].sha256,digest,slug);
    for (const entity of map.entities) {
      assert.ok(entity.endLine >= entity.startLine,slug);
      const definition = lines.slice(entity.startLine-1,entity.endLine).join('\n');
      assert.ok(definition.startsWith(`CREATE TABLE ${entity.name} (`),`${slug}: ${entity.name}`);
      for (const column of entity.columns) assert.match(definition,new RegExp(`\\b${column}\\b`));
    }
  }
});

test('Example parameter manifests cover every main and auxiliary SQL binding', () => {
  for (const slug of readdirSync(resolve(root,'examples/postgresql/queries'))) {
    const dir = resolve(root,'examples/postgresql/queries',slug);
    const manifest = JSON.parse(readFileSync(resolve(dir,'parameters.json'),'utf8'));
    assert.equal(manifest.version,1);
    assert.equal(manifest.dialect,'postgresql');
    assert.equal(manifest.style,'positional');
    const declared = manifest.parameters.map(p=>p.position).sort((a,b)=>a-b);
    for (const file of readdirSync(dir).filter(f=>f.endsWith('.sql'))) {
      const positions = [...new Set([...readFileSync(resolve(dir,file),'utf8').matchAll(/\$(\d+)/g)].map(m=>Number(m[1])))].sort((a,b)=>a-b);
      assert.deepEqual(positions,declared,`${slug}/${file}`);
    }
  }
});


test('Bundled offline reviews match the exact example SQL they describe', () => {
  for (const slug of readdirSync(resolve(root,'examples/postgresql/queries'))) {
    const dir = resolve(root,'examples/postgresql/queries',slug);
    for (const file of readdirSync(dir).filter(f=>f.endsWith('.sql'))) {
      const bytes = readFileSync(resolve(dir,file));
      const reportName = file === 'query.sql' ? 'review.json' : file.replace('.sql','-review.json');
      const report = JSON.parse(readFileSync(resolve(dir,reportName),'utf8'));
      assert.equal(report.sqlSha256,createHash('sha256').update(bytes).digest('hex'),`${slug}/${file}`);
      assert.equal(report.notExecuted,true);
      assert.equal(report.method,'offline-lexical');
      assert.equal(report.status,'review_required');
      assert.equal(report.errors,0);
    }
  }
});
