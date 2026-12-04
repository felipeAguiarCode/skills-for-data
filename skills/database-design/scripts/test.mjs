import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const files = [
  'tests/compiled/schema-engine.test.mjs',
  'tests/compiled/project-storage.test.mjs',
  'tests/cli.test.mjs',
];
const python = spawnSync('python3', ['--version'], { encoding: 'utf8' });
if (python.status !== 0) {
  console.error('Os testes de integração SQLite precisam de Python 3 no comando python3.');
  console.error('Para testar apenas a CLI, use: node --test tests/cli.test.mjs');
  process.exitCode = 1;
} else {
  const result = spawnSync(process.execPath, ['--test', ...files.map((file) => resolve(root, file))], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
