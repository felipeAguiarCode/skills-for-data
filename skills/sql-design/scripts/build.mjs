import { build } from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entries = [
  ['source/cli.ts', 'scripts/sql-design.mjs'],
  ['tests/lexer.test.ts', 'tests/compiled/lexer.test.mjs'],
  ['tests/catalog.test.ts', 'tests/compiled/catalog.test.mjs'],
  ['tests/review.test.ts', 'tests/compiled/review.test.mjs'],
];
for (const [input, output] of entries) {
  await build({ absWorkingDir: root, entryPoints: [input], outfile: resolve(root, output),
    bundle: true, platform: 'node', target: 'node20', format: 'esm', legalComments: 'inline', logLevel: 'warning' });
}
console.log(JSON.stringify({ built: entries.map((entry) => entry[1]), runtimeDependencies: [] }, null, 2));
