import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, stat, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, extname, join, parse, resolve } from 'node:path';

export class CommandError extends Error {
  constructor(message: string, readonly exitCode = 1) { super(message); }
}

export type LocalDocument = { path: string; text: string; sha256: string; signature: Stats };
export const getErrorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
const getSameFile = (first: Stats, second: Stats): boolean => first.dev === second.dev && first.ino === second.ino;
const getSameVersion = (first: Stats, second: Stats): boolean => getSameFile(first, second) && first.size === second.size && first.mtimeMs === second.mtimeMs;

async function getPathStats(path: string): Promise<Stats | null> {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

export async function loadDocument(path: string, maximumBytes: number, label: string): Promise<LocalDocument> {
  let handle;
  try {
    const absolute = await realpath(resolve(path));
    const initial = await stat(absolute);
    if (!initial.isFile()) throw new CommandError(`${label} precisa ser um arquivo comum.`);
    if (initial.size > maximumBytes) throw new CommandError(`${label} excede o limite de ${maximumBytes} bytes.`);
    handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (!getSameVersion(initial, opened)) throw new CommandError(`${label} mudou antes da leitura.`);
    const buffer = Buffer.alloc(Math.min(maximumBytes + 1, 65536));
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const result = await handle.read(buffer, 0, Math.min(buffer.length, maximumBytes + 1 - total), null);
      if (!result.bytesRead) break;
      total += result.bytesRead;
      if (total > maximumBytes) throw new CommandError(`${label} excede o limite de ${maximumBytes} bytes.`);
      chunks.push(Buffer.from(buffer.subarray(0, result.bytesRead)));
    }
    if (!getSameVersion(opened, await handle.stat())) throw new CommandError(`${label} mudou durante a leitura.`);
    const bytes = Buffer.concat(chunks);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { path: absolute, text, sha256: createHash('sha256').update(bytes).digest('hex'), signature: opened };
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError(`Não foi possível ler ${label}: ${getErrorMessage(error)}`);
  } finally { await handle?.close(); }
}

export function loadJSON(document: LocalDocument): unknown {
  try { return JSON.parse(document.text); }
  catch { throw new CommandError(`JSON inválido em ${document.path}.`); }
}

function getParentPaths(directory: string): string[] {
  const result: string[] = [];
  let current = resolve(directory);
  while (current !== parse(current).root) { result.unshift(current); current = dirname(current); }
  return [current, ...result];
}

async function getWritableParents(directory: string, create: boolean): Promise<void> {
  for (const path of getParentPaths(directory)) {
    const info = await getPathStats(path);
    if (info?.isSymbolicLink() || (info && !info.isDirectory())) throw new CommandError(`Caminho de saída bloqueado ou simbólico: ${path}. Use um diretório real.`);
    if (!info && create) await mkdir(path);
  }
}

/** Write only the explicitly requested JSON report; never overwrite an input. */
export async function saveJSON(path: string, value: unknown, inputs: LocalDocument[], overwrite: boolean): Promise<string> {
  const absolute = resolve(path);
  if (extname(absolute).toLowerCase() !== '.json') throw new CommandError('O destino do relatório deve terminar em .json.');
  const directory = dirname(absolute);
  await getWritableParents(directory, false);
  const previous = await getPathStats(absolute);
  if (previous?.isSymbolicLink() || (previous && !previous.isFile())) throw new CommandError('O destino precisa ser um arquivo comum, sem link simbólico.');
  if (inputs.some(input => input.path === absolute || (previous && getSameFile(input.signature, previous)))) throw new CommandError('O relatório não pode substituir um arquivo de entrada.');
  if (previous && !overwrite) throw new CommandError('O relatório já existe. Escolha outro destino ou use --overwrite para substituí-lo.');
  const content = `${JSON.stringify(value, null, 2)}\n`;
  await getWritableParents(directory, true);
  const temporary = join(directory, `.sql-design-${randomUUID()}.tmp`);
  let written = false;
  try {
    const handle = await open(temporary, 'wx', 0o644);
    try { await handle.writeFile(content, 'utf8'); await handle.sync(); } finally { await handle.close(); }
    await getWritableParents(directory, false);
    const current = await getPathStats(absolute);
    if (current?.isSymbolicLink() || (previous ? !current || !getSameVersion(previous, current) : !!current)) throw new CommandError('O destino mudou durante a gravação. Tente novamente.');
    if (previous) await rename(temporary, absolute);
    else {
      // Exclusive creation prevents replacing a file created concurrently.
      const { link } = await import('node:fs/promises');
      await link(temporary, absolute);
      await unlink(temporary);
    }
    written = true;
    return absolute;
  } finally {
    if (!written) { try { await unlink(temporary); } catch { /* Only our own temporary is eligible for cleanup. */ } }
  }
}
