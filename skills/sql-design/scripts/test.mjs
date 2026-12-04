import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const files = ['tests/compiled/lexer.test.mjs', 'tests/compiled/catalog.test.mjs',
  'tests/compiled/review.test.mjs', 'tests/cli.test.mjs', 'tests/examples.test.mjs'];
const result = spawnSync(process.execPath, ['--test', ...files.map(file => resolve(root, file))], { cwd: root, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
