import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const editorOnly = process.argv.slice(2).includes('--editor-only');
if (process.argv.slice(2).some((value) => value !== '--editor-only')) {
  throw new Error('Use node scripts/build.mjs [--editor-only].');
}

const browserBundle = await build({
  absWorkingDir: root,
  entryPoints: ['source/editor/entry.tsx'],
  outfile: resolve(root, '.work/editor.js'),
  bundle: true,
  minify: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'automatic',
  legalComments: 'inline',
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
});
const script = browserBundle.outputFiles.find((file) => file.path.endsWith('.js'));
const style = browserBundle.outputFiles.find((file) => file.path.endsWith('.css'));
if (!script || !style) throw new Error('O editor precisa de JavaScript e CSS incorporados.');
const favicon = Buffer.from(await readFile(resolve(root, 'source/editor/favicon.svg'))).toString('base64');
const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta name="theme-color" content="#141619">
  <meta name="description" content="Editor visual offline gerado pela skill database-design para Claude Code.">
  <title>Schema Studio · Database Design</title>
  <link rel="icon" href="data:image/svg+xml;base64,${favicon}">
  <style>${style.text.replace(/<\/style/gi, '<\\/style')}</style>
</head>
<body>
  <div id="root"></div>
  <noscript>Ative o JavaScript para editar as tabelas e gerar o SQL.</noscript>
  <script id="schema-embedded-project" type="application/json">null</script>
  <script>${script.text.replace(/<\/script/gi, '<\\/script')}</script>
</body>
</html>
`;
const marker = '<script id="schema-embedded-project" type="application/json">null</script>';
if (html.split(marker).length !== 2) throw new Error('O HTML precisa de um único marcador de projeto.');
if (/<(?:script|link)\b[^>]*(?:src|href)=["']https?:/i.test(html)) {
  throw new Error('O editor não pode depender de recursos externos.');
}
if (/\bfetch\s*\(|\/api\/v1\/design|apiKey/.test(script.text)) {
  throw new Error('O editor offline não pode chamar serviços de IA ou solicitar chaves.');
}
await mkdir(resolve(root, 'assets'), { recursive: true });
await writeFile(resolve(root, 'assets/schema-studio.html'), html);
const outputs = ['assets/schema-studio.html'];

if (!editorOnly) {
  await build({
    absWorkingDir: root,
    entryPoints: ['source/cli.ts'],
    outfile: resolve(root, 'scripts/database-design.mjs'),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    legalComments: 'inline',
    logLevel: 'warning',
  });
  outputs.push('scripts/database-design.mjs');
  for (const testName of ['schema-engine', 'project-storage']) {
    await build({
      absWorkingDir: root,
      entryPoints: [`tests/${testName}.test.ts`],
      outfile: resolve(root, `tests/compiled/${testName}.test.mjs`),
      bundle: true,
      platform: 'node',
      target: 'node20',
      format: 'esm',
      logLevel: 'warning',
    });
    outputs.push(`tests/compiled/${testName}.test.mjs`);
  }
}
console.log(JSON.stringify({ success: true, htmlBytes: Buffer.byteLength(html), outputs }, null, 2));
