import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSchemaCatalog } from './catalog';
import { getQueryReview } from './review';
import { CommandError, getErrorMessage, loadDocument, loadJSON, saveJSON, type LocalDocument } from './files';
import type { Dialect, SchemaCatalog, SchemaMode } from './types';

const DIALECTS: Dialect[] = ['postgresql', 'mysql', 'sqlite', 'sqlserver'];
const SKILL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_SQL_BYTES = 2 * 1024 * 1024;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const HELP = `SQL Design — arquivos locais para queries fundamentadas no schema\n\nUso:\n  node scripts/sql-design.mjs doctor\n  node scripts/sql-design.mjs catalog --schema pasta-ou-arquivo.sql [--dialect postgresql|mysql|sqlite|sqlserver] [--mode snapshot|migrations] [--order ordem.json] [--out catalog.json] [--overwrite]\n  node scripts/sql-design.mjs check --sql query.sql --dialect postgresql|mysql|sqlite|sqlserver [--catalog catalog.json] [--parameters parameters.json] [--out review.json] [--overwrite] [--allow-all-rows]\n  node scripts/sql-design.mjs verify-sources --catalog catalog.json [--out sources-review.json] [--overwrite]\n\nNode.js 20+. Nenhum comando conecta ao banco, executa SQL ou chama uma IA.\nO catálogo é um índice parcial e a revisão é lexical. Nenhum resultado prova que uma query está correta ou segura para executar.\n`;

type Options = {
  command: 'doctor' | 'catalog' | 'check' | 'verify-sources';
  schema?: string; sql?: string; dialect?: Dialect; mode?: SchemaMode;
  order?: string; out?: string; catalog?: string; parameters?: string;
  overwrite: boolean; allowAllRows: boolean;
};
const printJSON = (value: unknown): void => { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); };
const getRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function getOptions(args: string[]): Options | null {
  if (args.length === 1 && args[0] === '--help') return null;
  const command = args[0] as Options['command'];
  const allowed = {
    doctor: [],
    catalog: ['schema', 'dialect', 'mode', 'order', 'out', 'overwrite'],
    check: ['sql', 'dialect', 'catalog', 'parameters', 'out', 'overwrite', 'allow-all-rows'],
    'verify-sources': ['catalog', 'out', 'overwrite'],
  } satisfies Record<Options['command'], string[]>;
  if (!Object.hasOwn(allowed, command)) throw new CommandError('Informe um comando válido. Consulte --help.');
  if (args.length === 2 && args[1] === '--help') return null;
  const values: Record<string, string | boolean> = {};
  for (let index = 1; index < args.length; index++) {
    const flag = args[index].startsWith('--') ? args[index].slice(2) : '';
    if (!(allowed[command] as string[]).includes(flag)) throw new CommandError(`Opção inválida para ${command}: ${args[index]}.`);
    if (Object.hasOwn(values, flag)) throw new CommandError(`Opção repetida: --${flag}.`);
    if (flag === 'overwrite' || flag === 'allow-all-rows') { values[flag] = true; continue; }
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new CommandError(`Informe o valor de --${flag}.`);
    values[flag] = value;
  }
  const required = command === 'catalog' ? ['schema'] : command === 'check' ? ['sql', 'dialect'] : command === 'verify-sources' ? ['catalog'] : [];
  for (const flag of required) if (!values[flag]) throw new CommandError(`A opção --${flag} é obrigatória.`);
  if (values.dialect && !DIALECTS.includes(values.dialect as Dialect)) throw new CommandError('Dialeto inválido. Use postgresql, mysql, sqlite ou sqlserver.');
  if (values.mode && !['snapshot', 'migrations'].includes(values.mode as string)) throw new CommandError('Modo inválido. Use snapshot ou migrations.');
  if (values.overwrite && !values.out) throw new CommandError('--overwrite exige --out.');
  return { command, ...values, overwrite: values.overwrite === true, allowAllRows: values['allow-all-rows'] === true } as Options;
}

function getCatalog(value: unknown): SchemaCatalog {
  if (!getRecord(value) || value.version !== 1 || value.kind !== 'sql-schema-index' || typeof value.root !== 'string' || !isAbsolute(value.root)
      || !Array.isArray(value.files) || value.files.length === 0 || value.files.length > 500 || !Array.isArray(value.objects)
      || !Array.isArray(value.issues) || !getRecord(value.coverage) || value.coverage.authoritative !== false) throw new CommandError('Catálogo incompatível. Gere-o com o comando catalog.');
  if (value.dialect !== null && !DIALECTS.includes(value.dialect as Dialect)) throw new CommandError('Dialeto do catálogo inválido.');
  const paths = new Set<string>();
  for (const file of value.files) {
    if (!getRecord(file) || typeof file.path !== 'string' || !file.path || file.path.includes('\\') || isAbsolute(file.path)
        || file.path.split('/').some(part => !part || part === '.' || part === '..') || paths.has(file.path)
        || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new CommandError('O catálogo contém um caminho ou hash de origem inválido.');
    paths.add(file.path);
  }
  for (const object of value.objects) {
    if (!getRecord(object) || typeof object.kind !== 'string' || typeof object.operation !== 'string' || !Array.isArray(object.name)
        || object.name.length === 0 || !object.name.every(name => typeof name === 'string' && name.length > 0)
        || !Array.isArray(object.quoted) || !object.quoted.every(quoted => typeof quoted === 'boolean')
        || !Array.isArray(object.columns) || !Array.isArray(object.references) || !getRecord(object.source)) throw new CommandError('Objeto inválido no catálogo. Recrie o índice a partir dos SQLs.');
  }
  return value as SchemaCatalog;
}

async function setReport(options: Options, value: unknown, inputs: LocalDocument[]): Promise<void> {
  if (options.out) await saveJSON(options.out, value, inputs, options.overwrite);
  printJSON(value);
}

async function runDoctor(): Promise<void> {
  const required = ['SKILL.md', 'assets/parameters.schema.json'];
  const resources = [];
  for (const path of required) {
    const file = await loadDocument(resolve(SKILL_ROOT, path), MAX_JSON_BYTES, path);
    resources.push({ path, bytes: file.signature.size });
  }
  printJSON({ ok: true, tool: 'sql-design', node: process.versions.node, minimumNode: '20', resources,
    scope: 'Verifica o toolkit local. Não verifica instalação, autenticação ou comportamento do Claude Code nem acesso a bancos.' });
}

async function runCatalog(options: Options): Promise<void> {
  let order: string[] | undefined;
  const inputs: LocalDocument[] = [];
  if (options.order) {
    const file = await loadDocument(options.order, MAX_JSON_BYTES, 'Ordem de arquivos');
    inputs.push(file);
    const input = loadJSON(file);
    if (!Array.isArray(input) || !input.every(item => typeof item === 'string')) throw new CommandError('--order deve apontar para um JSON com uma lista de caminhos relativos.');
    order = input;
  }
  const catalog = await getSchemaCatalog({ schemaPath: options.schema!, dialect: options.dialect, mode: options.mode, order });
  if (options.out && catalog.files.some(file => resolve(catalog.root, file.path) === resolve(options.out!))) throw new CommandError('O relatório não pode substituir um SQL de origem.');
  await setReport(options, catalog, inputs);
  if (catalog.issues.some(issue => issue.severity === 'error')) process.exitCode = 2;
}

async function runCheck(options: Options): Promise<void> {
  const query = await loadDocument(options.sql!, MAX_SQL_BYTES, 'Query SQL');
  const inputs = [query];
  let catalog: SchemaCatalog | undefined;
  let parameters: unknown;
  if (options.catalog) {
    const file = await loadDocument(options.catalog, MAX_JSON_BYTES, 'Catálogo');
    inputs.push(file); catalog = getCatalog(loadJSON(file));
    if (catalog.dialect && catalog.dialect !== options.dialect) throw new CommandError('O dialeto do catálogo diverge da query. Gere um índice para o dialeto correto.');
  }
  if (options.parameters) {
    const file = await loadDocument(options.parameters, MAX_JSON_BYTES, 'Parâmetros');
    inputs.push(file); parameters = loadJSON(file);
  }
  const report = { ...getQueryReview({ sql: query.text, dialect: options.dialect!, catalog, parameters, allowAllRows: options.allowAllRows }), sqlSha256: query.sha256 };
  await setReport(options, report, inputs);
  if (report.errors > 0) process.exitCode = 2;
}

async function runVerifySources(options: Options): Promise<void> {
  const input = await loadDocument(options.catalog!, MAX_JSON_BYTES, 'Catálogo');
  const catalog = getCatalog(loadJSON(input));
  const root = await realpath(catalog.root);
  if (root !== resolve(catalog.root)) throw new CommandError('A raiz do catálogo mudou para um link simbólico. Gere o catálogo novamente.');
  const files: Array<{ path: string; status: 'unchanged' | 'changed' | 'unavailable'; expectedSha256: string; actualSha256?: string }> = [];
  for (const file of catalog.files) {
    try {
      const absolute = resolve(root, file.path);
      const rel = relative(root, absolute);
      if (!rel || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new CommandError('Origem fora da pasta do catálogo.');
      let current = root;
      for (const part of file.path.split('/')) {
        current = resolve(current, part);
        if ((await lstat(current)).isSymbolicLink()) throw new CommandError('Origem substituída por link simbólico.');
      }
      const document = await loadDocument(absolute, MAX_SQL_BYTES, 'SQL de origem');
      const actualSha256 = document.sha256;
      files.push({ path: file.path, status: actualSha256 === file.sha256 ? 'unchanged' : 'changed', expectedSha256: file.sha256, actualSha256 });
    } catch { files.push({ path: file.path, status: 'unavailable', expectedSha256: file.sha256 }); }
  }
  const unchanged = files.every(file => file.status === 'unchanged');
  await setReport(options, { version: 1, kind: 'sql-source-review', unchanged, files,
    scope: 'Compara somente as origens já indexadas. Arquivos novos não são descobertos; gere um novo catálogo antes de cada pedido.' }, [input]);
  if (!unchanged) process.exitCode = 2;
}

async function main(): Promise<void> {
  const options = getOptions(process.argv.slice(2));
  if (!options) { process.stdout.write(HELP); return; }
  if (Number(process.versions.node.split('.')[0]) < 20) throw new CommandError('Esta CLI exige Node.js 20 ou superior.');
  if (options.command === 'doctor') await runDoctor();
  else if (options.command === 'catalog') await runCatalog(options);
  else if (options.command === 'check') await runCheck(options);
  else await runVerifySources(options);
}

main().catch(error => {
  process.stderr.write(`Erro: ${getErrorMessage(error)}\n`);
  process.exitCode = error instanceof CommandError ? error.exitCode : 1;
});
