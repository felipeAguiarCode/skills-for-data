import type { Project } from './schema-types';
import { normalizeProject } from './schema-engine';

export const STORAGE_KEY = 'database-design.projects.v1';
export const ACTIVE_KEY = 'database-design.active.v1';
const MAX_PROJECTS = 30;

export interface ProjectStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

type ReadableStorage = Pick<ProjectStorage, 'getItem'>;

function getBrowserStorage(): ProjectStorage | undefined {
  try {
    if (typeof window === 'undefined') return undefined;
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function getValidProject(input: unknown): Project | null {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const record = input as Record<string, unknown>;
    // Persisted projects need a stable identity and an actual timestamp. Do not
    // turn damaged records into newly dated projects during normalization.
    if (typeof record.id !== 'string' || !record.id.trim()) return null;
    if (typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt))) return null;
    return normalizeProject(input);
  } catch {
    return null;
  }
}

function getNewerProject(first: Project, second: Project): Project {
  return Date.parse(second.updatedAt) > Date.parse(first.updatedAt) ? second : first;
}

function readProjects(storage: ReadableStorage): Project[] {
  // Deliberately outside the parsing catch: a read-denied write must not erase
  // other projects by treating an inaccessible collection as an empty one.
  const serialized = storage.getItem(STORAGE_KEY);
  if (!serialized) return [];
  let input: unknown;
  try { input = JSON.parse(serialized); } catch { return []; }
  if (!Array.isArray(input)) return [];

  const projects = new Map<string, Project>();
  for (const candidate of input) {
    const project = getValidProject(candidate);
    if (!project) continue;
    const previous = projects.get(project.id);
    projects.set(project.id, previous ? getNewerProject(previous, project) : project);
  }
  return [...projects.values()];
}

/** Read usable local projects without requiring storage or a browser. */
export function getStoredProjects(storage?: ReadableStorage): Project[] {
  try {
    const source = storage ?? getBrowserStorage();
    return source ? readProjects(source) : [];
  } catch {
    return [];
  }
}

/** Restore exported HTML edits without replacing them with its older snapshot. */
export function loadInitialProject(storage: ReadableStorage | undefined, embedded: unknown | null): Project | null {
  const embeddedProject = getValidProject(embedded);
  const source = storage ?? getBrowserStorage();
  const savedProjects = getStoredProjects(source);

  if (embeddedProject) {
    const savedCopy = savedProjects.find((project) => project.id === embeddedProject.id);
    return savedCopy ? getNewerProject(embeddedProject, savedCopy) : embeddedProject;
  }

  let activeId: string | null = null;
  try { activeId = source?.getItem(ACTIVE_KEY) ?? null; } catch { /* Keep the best readable project. */ }
  return savedProjects.find((project) => project.id === activeId) ?? savedProjects[0] ?? null;
}

/** Save the current project first and retain at most thirty recent projects. */
export function persistProject(project: Project, storage?: ProjectStorage): void {
  const destination = storage ?? getBrowserStorage();
  if (!destination) throw new Error('O armazenamento local está indisponível. Exporte o projeto em JSON para preservar suas alterações.');
  if (!project || typeof project.id !== 'string' || !project.id.trim()) throw new Error('Não é possível salvar um projeto sem identidade.');

  const previousProjects = readProjects(destination);
  const nextProjects = [project, ...previousProjects.filter((item) => item.id !== project.id)].slice(0, MAX_PROJECTS);
  // Write data before its active pointer. If a quota check fails, the previous
  // pointer continues to identify an existing, intact saved project.
  destination.setItem(STORAGE_KEY, JSON.stringify(nextProjects));
  destination.setItem(ACTIVE_KEY, project.id);
}
