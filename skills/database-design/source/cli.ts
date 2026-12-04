import { constants, type Stats } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, open, realpath, rename, rm, rmdir, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportProjectMarkdown, generateSQL, normalizeProject, validateProject } from './schema-engine';
import type { Dialect, Project, ValidationIssue } from './schema-types';

const SKILL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = join(SKILL_ROOT, 'assets', 'schema-studio.html');
const MARKER = '<script id="schema-embedded-project" type="application/json">null</script>';
const MARKER_ID = 'schema-embedded-project';
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_HTML_BYTES = 8 * 1024 * 1024;
const UNKNOWN_DATE = '1970-01-01T00:00:00.000Z';
const DIALECTS: Dialect[] = ['postgresql', 'mysql', 'sqlite'];
const HELP = `Database Design — CLI local, sem dependências de execução\n\nUso:\n  node scripts/database-design.mjs doctor\n  node scripts/database-design.mjs validate --schema arquivo.json [--report relatório.json]\n  node scripts/database-design.mjs build --schema arquivo.json --out pasta [--dialect postgresql|mysql|sqlite] [--overwrite]\n  node scripts/database-design.mjs sql --schema arquivo.json --out criação.sql [--dialect postgresql|mysql|sqlite] [--overwrite]\n  node scripts/database-design.mjs extract --html diagrama.html --out arquivo.json [--overwrite]\n\nUse --help para esta ajuda. Node.js 20 ou superior é obrigatório.\nA CLI não executa SQL, não usa a rede e não chama modelos de linguagem.\n`;

type Command = 'doctor' | 'validate' | 'build' | 'sql' | 'extract';
type Options = { command: Command; schema?: string; out?: string; html?: string; report?: string; dialect?: Dialect; overwrite: boolean };
type Signature = { dev: number; ino: number; size: number; mtimeMs: number };
type InputFile = { path: string; content: string; signature: Signature };
type OutputFile = { path: string; content: string; previous: Signature | null };
type Report = {
  tool: 'database-design'; reportVersion: 1; valid: boolean; dialect: Dialect | null;
  project: { id: string; name: string; tables: number; relations: number } | null;
  errors: number; warnings: number; issues: ValidationIssue[];
};
type Assessment = { project: Project | null; report: Report };

class CliError extends Error {
  constructor(message: string, readonly exitCode = 1) { super(message); }
}

function printJSON(value: unknown): void { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); }
function toJSON(value: unknown): string { return `${JSON.stringify(value, null, 2)}\n`; }
function projectJSON(project: Project): string {
  const content = toJSON(project);
  if (Buffer.byteLength(content, 'utf8') > MAX_JSON_BYTES) throw new CliError('O JSON normalizado excede o limite de 2 MiB para exportação.');
  return content;
}
function isRecord(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function isMissing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT'; }
function sameFile(a: Signature, b: Signature): boolean { return a.dev === b.dev && a.ino === b.ino; }
function unchanged(a: Signature, b: Signature): boolean { return sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs; }
function signature(value: Signature): Signature { return { dev: value.dev, ino: value.ino, size: value.size, mtimeMs: value.mtimeMs }; }

function parseOptions(args: string[]): Options | null {
  if (args.length === 1 && args[0] === '--help') return null;
  const command = args[0] as Command;
  const allowed: Record<Command, string[]> = {
    doctor: [], validate: ['schema', 'report'],
    build: ['schema', 'out', 'dialect', 'overwrite'],
    sql: ['schema', 'out', 'dialect', 'overwrite'],
    extract: ['html', 'out', 'overwrite'],
  };
  if (!Object.hasOwn(allowed, command)) throw new CliError('Informe um comando válido. Use --help para consultar a sintaxe.');
  if (args.length === 2 && args[1] === '--help') return null;
  const values: Record<string, string | boolean> = {};
  for (let i = 1; i < args.length; i++) {
    const key = args[i].startsWith('--') ? args[i].slice(2) : '';
    if (!allowed[command].includes(key)) throw new CliError(`Opção não reconhecida para ${command}: ${args[i]}.`);
    if (Object.hasOwn(values, key)) throw new CliError(`A opção --${key} está repetida.`);
    if (key === 'overwrite') { values[key] = true; continue; }
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new CliError(`Informe um valor depois de --${key}.`);
    values[key] = value;
  }
  const required = command === 'doctor' ? [] : command === 'validate' ? ['schema'] : command === 'extract' ? ['html', 'out'] : ['schema', 'out'];
  for (const key of required) if (!values[key]) throw new CliError(`A opção --${key} é obrigatória para ${command}.`);
  if (values.dialect && !DIALECTS.includes(values.dialect as Dialect)) throw new CliError('Dialeto inválido. Use postgresql, mysql ou sqlite.');
  return { command, ...values, overwrite: values.overwrite === true } as Options;
}

function requireNode(): void {
  if (Number(process.versions.node.split('.')[0]) < 20) throw new CliError('Esta CLI exige Node.js 20 ou superior.');
}

async function readInput(path: string, limit: number, label: string): Promise<InputFile> {
  const absolute = resolve(path);
  let handle;
  try {
    const canonical = await realpath(absolute);
    const initial = await stat(canonical);
    if (!initial.isFile()) throw new CliError(`${label} precisa ser um arquivo comum: ${absolute}.`);
    if (initial.size > limit) throw new CliError(`${label} excede o limite de ${limit / 1024 / 1024} MiB.`);
    handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (!opened.isFile() || !sameFile(initial, opened)) throw new CliError(`${label} mudou durante a leitura. Tente novamente.`);
    const buffer = Buffer.alloc(Math.min(limit + 1, Math.max(opened.size + 1, 4096)));
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, limit + 1 - total), null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > limit) throw new CliError(`${label} excede o limite de ${limit / 1024 / 1024} MiB.`);
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    if (!unchanged(opened, await handle.stat())) throw new CliError(`${label} mudou durante a leitura. Tente novamente.`);
    const content = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return { path: canonical, content, signature: signature(opened) };
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(`Não foi possível ler ${label.toLowerCase()} em ${absolute}: ${errorMessage(error)}`);
  } finally { await handle?.close(); }
}

function identityIssues(raw: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  const check = (value: unknown, label: string) => {
    if (!isRecord(value)) return;
    const id = value.id;
    const valid = typeof id === 'string' && id.length > 0 && id.length <= 160 && id === id.trim() && !/[\u0000-\u001f\u007f]/.test(id);
    if (!valid || seen.has(id as string)) issues.push({ id: `import_id_${issues.length}`, severity: 'error', message: `${label}: informe um ID explícito, único, com 1 a 160 caracteres, sem espaços nas extremidades ou caracteres de controle.` });
    if (valid) seen.add(id);
  };
  check(raw, 'Projeto');
  if (!isRecord(raw)) return issues;
  if (Array.isArray(raw.tables)) raw.tables.forEach((table, i) => {
    check(table, `Tabela ${i + 1}`);
    if (!isRecord(table)) return;
    if (Array.isArray(table.columns)) table.columns.forEach((column, j) => check(column, `Campo ${j + 1} da tabela ${i + 1}`));
    if (Array.isArray(table.indexes)) table.indexes.forEach((index, j) => check(index, `Índice ${j + 1} da tabela ${i + 1}`));
  });
  if (Array.isArray(raw.relations)) raw.relations.forEach((relation, i) => check(relation, `Relação ${i + 1}`));
  return issues;
}

function createReport(project: Project | null, issues: ValidationIssue[], dialect: Dialect | null): Report {
  const errors = issues.filter(issue => issue.severity === 'error').length;
  return {
    tool: 'database-design', reportVersion: 1, valid: errors === 0, dialect,
    project: project ? { id: project.id, name: project.name, tables: project.tables.length, relations: project.relations.length } : null,
    errors, warnings: issues.length - errors, issues,
  };
}

function assessJSON(content: string, dialectOverride?: Dialect): Assessment {
  let raw: unknown;
  let project: Project | null = null;
  let dialect: Dialect | null = dialectOverride ?? null;
  let issues: ValidationIssue[] = [];
  try {
    raw = JSON.parse(content);
    if (isRecord(raw)) {
      if (!dialect) dialect = raw.dialect === undefined ? 'postgresql' : DIALECTS.includes(raw.dialect as Dialect) ? raw.dialect as Dialect : null;
      raw = { ...raw, ...(dialectOverride ? { dialect: dialectOverride } : {}), updatedAt: raw.updatedAt === undefined ? UNKNOWN_DATE : raw.updatedAt };
    }
    issues = identityIssues(raw);
    if (issues.length === 0) {
      project = normalizeProject(raw);
      dialect = project.dialect;
      issues = validateProject(project);
    }
  } catch (error) {
    const message = error instanceof SyntaxError ? `JSON inválido: ${error.message}` : errorMessage(error);
    issues.push({ id: 'import_error', severity: 'error', message });
  }
  return { project, report: createReport(project, issues, dialect) };
}

function requireValid(assessment: Assessment): Project {
  if (!assessment.report.valid || !assessment.project) {
    printJSON(assessment.report);
    throw new CliError(`O schema contém ${assessment.report.errors} erro(s). Nenhum artefato foi criado ou alterado.`, 2);
  }
  return assessment.project;
}

function decodeAttribute(value: string): string {
  return value.replace(/&(?:#(\d+)|#x([\da-f]+)|(amp|quot|apos|lt|gt));/gi, (match, decimal, hex, named) => {
    if (named) return ({ amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' } as Record<string, string>)[named.toLowerCase()];
    const point = parseInt(decimal ?? hex, decimal ? 10 : 16);
    return point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
  });
}

function embeddedJSON(html: string): string {
  const tokens = /<!--[\s\S]*?-->|<([a-z][\w:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  const candidates: Array<{ tag: string; types: string[]; ids: string[]; content: string | null }> = [];
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(html))) {
    if (!match[1]) continue;
    const tag = match[1].toLowerCase();
    const attributes = [...match[2].matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)];
    const values = (name: string) => attributes.filter(item => item[1].toLowerCase() === name).map(item => decodeAttribute(item[2] ?? item[3] ?? item[4] ?? ''));
    const ids = values('id');
    let content: string | null = null;
    if (['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes'].includes(tag)) {
      const ending = new RegExp(`</${tag}\\s*>`, 'gi');
      ending.lastIndex = tokens.lastIndex;
      const end = ending.exec(html);
      if (end) { content = html.slice(tokens.lastIndex, end.index); tokens.lastIndex = ending.lastIndex; }
      else tokens.lastIndex = html.length;
    }
    if (ids.includes(MARKER_ID)) candidates.push({ tag, types: values('type'), ids, content });
  }
  if (candidates.length !== 1) throw new CliError('O HTML deve conter exatamente um marcador schema-embedded-project. Use um HTML exportado por esta skill.');
  const marker = candidates[0];
  if (marker.tag !== 'script' || marker.ids.length !== 1 || marker.types.length !== 1 || marker.types[0] !== 'application/json' || marker.content === null) throw new CliError('O marcador do HTML está malformado; é necessário um script inerte do tipo application/json.');
  if (Buffer.byteLength(marker.content, 'utf8') > MAX_JSON_BYTES) throw new CliError('O snapshot JSON incorporado excede o limite de 2 MiB.');
  return marker.content;
}

function embedProject(template: string, project: Project): string {
  if (embeddedJSON(template).trim() !== 'null' || template.indexOf(MARKER) < 0 || template.indexOf(MARKER) !== template.lastIndexOf(MARKER)) throw new CliError('O template HTML está incompatível: o marcador exato deve aparecer uma vez, com o valor null.');
  const encoded = JSON.stringify(project).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  if (Buffer.byteLength(encoded, 'utf8') > MAX_JSON_BYTES) throw new CliError('O JSON normalizado excede o limite de 2 MiB para exportação.');
  const html = template.replace(MARKER, () => `<script id="${MARKER_ID}" type="application/json">${encoded}</script>`);
  if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) throw new CliError('O HTML gerado excede o limite de 8 MiB.');
  return html;
}

async function existingPath(path: string): Promise<Stats | null> {
  try { return await lstat(path); } catch (error) { if (isMissing(error)) return null; throw error; }
}

function parentPaths(directory: string): string[] {
  const parts: string[] = [];
  let current = resolve(directory);
  while (current !== parse(current).root) { parts.unshift(current); current = dirname(current); }
  parts.unshift(current);
  return parts;
}

async function checkParents(directory: string): Promise<void> {
  for (const path of parentPaths(directory)) {
    const info = await existingPath(path);
    if (info?.isSymbolicLink()) throw new CliError(`O caminho de saída passa por um link simbólico: ${path}. Use o caminho real.`);
    if (info && !info.isDirectory()) throw new CliError(`O diretório de saída está bloqueado por um arquivo: ${path}.`);
  }
}

async function planOutputs(files: Array<{ path: string; content: string }>, inputs: InputFile[], overwrite: boolean): Promise<OutputFile[]> {
  const plans: OutputFile[] = [];
  for (const file of files) {
    const path = resolve(file.path);
    await checkParents(dirname(path));
    const info = await existingPath(path);
    if (info?.isSymbolicLink() || (info && !info.isFile())) throw new CliError(`A saída precisa ser um arquivo comum, sem link simbólico: ${path}.`);
    if (inputs.some(input => input.path === path || (info && sameFile(input.signature, info)))) throw new CliError(`Entrada e saída apontam para o mesmo arquivo: ${path}. Escolha outro destino.`);
    if (info && !overwrite) throw new CliError(`A saída já existe: ${path}. Escolha outro destino${files.length > 1 || basename(path) !== 'validation.json' ? ' ou use --overwrite quando o comando permitir' : ''}.`);
    if (plans.some(plan => plan.path === path || (info && plan.previous && sameFile(info, plan.previous)))) throw new CliError('Dois arquivos de saída apontam para o mesmo destino.');
    plans.push({ path, content: file.content, previous: info ? signature(info) : null });
  }
  return plans;
}

async function createParents(directory: string, created: string[]): Promise<void> {
  for (const path of parentPaths(directory)) {
    const info = await existingPath(path);
    if (info?.isSymbolicLink() || (info && !info.isDirectory())) throw new CliError(`O destino mudou durante a preparação: ${path}.`);
    if (!info) { await mkdir(path); created.push(path); }
  }
}

async function assertUnchanged(plan: OutputFile): Promise<void> {
  const current = await existingPath(plan.path);
  if (current?.isSymbolicLink() || (plan.previous ? !current || !unchanged(plan.previous, current) : !!current)) throw new CliError(`A saída mudou durante a operação: ${plan.path}. Tente novamente.`);
}

async function writeAtomic(plans: OutputFile[]): Promise<void> {
  const createdDirectories: string[] = [];
  const committed: Array<{ plan: OutputFile; backup: string | null; installed: Signature }> = [];
  let staging: string | null = null;
  let preserveStaging = false;
  try {
    const directory = dirname(plans[0].path);
    if (plans.some(plan => dirname(plan.path) !== directory)) throw new CliError('As saídas de uma operação devem compartilhar o mesmo diretório.');
    await createParents(directory, createdDirectories);
    staging = await mkdtemp(join(directory, '.database-design-'));
    for (let i = 0; i < plans.length; i++) {
      const handle = await open(join(staging, `new-${i}`), 'wx', 0o644);
      try { await handle.writeFile(plans[i].content, 'utf8'); await handle.sync(); } finally { await handle.close(); }
      await assertUnchanged(plans[i]);
      if (plans[i].previous) await copyFile(plans[i].path, join(staging, `old-${i}`), constants.COPYFILE_EXCL);
    }
    for (const plan of plans) await assertUnchanged(plan);
    for (let i = 0; i < plans.length; i++) {
      const plan = plans[i];
      await checkParents(directory);
      await assertUnchanged(plan);
      const prepared = join(staging, `new-${i}`);
      const installed = signature(await stat(prepared));
      if (plan.previous) await rename(prepared, plan.path);
      else await link(prepared, plan.path);
      committed.push({ plan, installed, backup: plan.previous ? join(staging, `old-${i}`) : null });
    }
  } catch (error) {
    for (const item of committed.reverse()) {
      try {
        const current = await existingPath(item.plan.path);
        if (!current || !sameFile(current, item.installed)) throw new Error('A saída foi alterada por outro processo.');
        if (item.backup) await rename(item.backup, item.plan.path);
        else await unlink(item.plan.path);
      } catch { preserveStaging = true; }
    }
    const recovery = preserveStaging ? ` Há cópias de recuperação em ${staging}; preserve essa pasta.` : '';
    throw new CliError(`Não foi possível concluir a gravação: ${errorMessage(error)}${recovery}`);
  } finally {
    if (staging && !preserveStaging) {
      try { await rm(staging, { recursive: true, force: true }); }
      catch { process.stderr.write(`Aviso: não foi possível remover os temporários em ${staging}.\n`); }
    }
    if (!committed.length || committed.length < plans.length) {
      for (const directory of createdDirectories.reverse()) {
        try { await rmdir(directory); } catch { /* Keep directories that acquired other files. */ }
      }
    }
  }
}

async function saveFiles(files: Array<{ path: string; content: string }>, inputs: InputFile[], overwrite: boolean): Promise<string[]> {
  const plans = await planOutputs(files, inputs, overwrite);
  await writeAtomic(plans);
  return plans.map(plan => plan.path);
}

function showWarnings(report: Report): void {
  for (const issue of report.issues.filter(item => item.severity === 'warning')) process.stderr.write(`Aviso: ${issue.message}\n`);
}

async function doctor(): Promise<void> {
  const template = await readInput(TEMPLATE, MAX_HTML_BYTES, 'Template HTML');
  if (embeddedJSON(template.content).trim() !== 'null' || template.content.indexOf(MARKER) < 0 || template.content.indexOf(MARKER) !== template.content.lastIndexOf(MARKER)) throw new CliError('O template não contém exatamente um marcador vazio compatível.');
  printJSON({ ok: true, command: 'doctor', node: process.versions.node, nodeMinimum: '20', template: template.path, templateBytes: template.signature.size, checks: { node: true, template: true, embeddedMarker: true }, scope: 'Verifica a CLI e seus assets. Não verifica a instalação ou autenticação do Claude Code.' });
}

async function validate(options: Options): Promise<void> {
  const input = await readInput(options.schema!, MAX_JSON_BYTES, 'Schema JSON');
  const { report } = assessJSON(input.content);
  if (options.report) await saveFiles([{ path: options.report, content: toJSON(report) }], [input], false);
  printJSON(report);
  showWarnings(report);
  if (!report.valid) throw new CliError(`O schema contém ${report.errors} erro(s). Consulte o relatório JSON.`, 2);
}

async function buildOrSQL(options: Options): Promise<void> {
  const input = await readInput(options.schema!, MAX_JSON_BYTES, 'Schema JSON');
  const assessment = assessJSON(input.content, options.dialect);
  const project = requireValid(assessment);
  const sql = generateSQL(project);
  const inputs = [input];
  let files = [{ path: options.out!, content: sql }];
  if (options.command === 'build') {
    const template = await readInput(TEMPLATE, MAX_HTML_BYTES, 'Template HTML');
    inputs.push(template);
    files = [
      { path: join(options.out!, 'schema.json'), content: projectJSON(project) },
      { path: join(options.out!, 'diagram.html'), content: embedProject(template.content, project) },
      { path: join(options.out!, 'schema.sql'), content: sql },
      { path: join(options.out!, 'database.md'), content: exportProjectMarkdown(project) },
      { path: join(options.out!, 'validation.json'), content: toJSON(assessment.report) },
    ];
  }
  const outputs = await saveFiles(files, inputs, options.overwrite);
  showWarnings(assessment.report);
  printJSON({ ok: true, command: options.command, dialect: project.dialect, project: assessment.report.project, files: outputs, validation: { errors: assessment.report.errors, warnings: assessment.report.warnings } });
}

async function extract(options: Options): Promise<void> {
  const input = await readInput(options.html!, MAX_HTML_BYTES, 'HTML');
  const assessment = assessJSON(embeddedJSON(input.content));
  const project = requireValid(assessment);
  const outputs = await saveFiles([{ path: options.out!, content: projectJSON(project) }], [input], options.overwrite);
  showWarnings(assessment.report);
  printJSON({ ok: true, command: 'extract', dialect: project.dialect, project: assessment.report.project, files: outputs, snapshot: 'Extrai o último snapshot incorporado ao HTML exportado. Não acessa alterações não exportadas no navegador ou localStorage.' });
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  if (!options) { process.stdout.write(HELP); return; }
  requireNode();
  if (options.command === 'doctor') await doctor();
  else if (options.command === 'validate') await validate(options);
  else if (options.command === 'extract') await extract(options);
  else await buildOrSQL(options);
}

main().catch(error => {
  process.stderr.write(`Erro: ${errorMessage(error)}\n`);
  process.exitCode = error instanceof CliError ? error.exitCode : 1;
});
