import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDemoProject, createTable, validateProject } from '../source/schema-engine';
import type { Project } from '../source/schema-types';
import { ACTIVE_KEY, STORAGE_KEY, getStoredProjects, loadInitialProject, persistProject, type ProjectStorage } from '../source/project-storage';

class MemoryStorage implements ProjectStorage {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
}

function getProject(id: string, date = '2026-12-01T12:00:00.000Z', name = id): Project {
  return { ...createDemoProject('blank'), id, name, updatedAt: date };
}

function setProjects(storage: MemoryStorage, projects: unknown[], activeId?: string): void {
  storage.setItem(STORAGE_KEY, JSON.stringify(projects));
  if (activeId) storage.setItem(ACTIVE_KEY, activeId);
}

test('an older HTML snapshot restores the newer saved copy with the same ID', () => {
  const storage = new MemoryStorage();
  const embedded = getProject('music-export', '2026-12-01T10:00:00.000Z', 'Versão exportada');
  const edited = getProject(embedded.id, '2026-12-01T11:00:00.000Z', 'Minha edição posterior');
  setProjects(storage, [edited], edited.id);
  assert.deepEqual(loadInitialProject(storage, embedded), edited);
  persistProject(loadInitialProject(storage, embedded)!, storage);
  assert.equal(getStoredProjects(storage)[0].name, 'Minha edição posterior');
});

test('a newer embedded schema wins over an older saved copy', () => {
  const storage = new MemoryStorage();
  const saved = getProject('same-project', '2026-11-30T08:00:00.000Z', 'Cópia antiga');
  const embedded = getProject(saved.id, '2026-12-01T08:00:00.000Z', 'Snapshot atualizado');
  setProjects(storage, [saved], saved.id);
  assert.deepEqual(loadInitialProject(storage, embedded), embedded);
});

test('an embedded schema takes precedence over a different active project', () => {
  const storage = new MemoryStorage();
  const active = getProject('other-active-project', '2026-12-01T15:00:00.000Z');
  const embedded = getProject('exported-project', '2026-12-01T10:00:00.000Z');
  setProjects(storage, [active], active.id);
  assert.deepEqual(loadInitialProject(storage, embedded), embedded);
});

test('equal timestamps preserve the embedded schema rather than silently replacing it', () => {
  const storage = new MemoryStorage();
  const embedded = getProject('same-project', undefined, 'Embedded');
  setProjects(storage, [getProject(embedded.id, embedded.updatedAt, 'Saved')]);
  assert.equal(loadInitialProject(storage, embedded)?.name, 'Embedded');
});

test('without a valid embedded schema the active saved project is restored', () => {
  const storage = new MemoryStorage();
  const first = getProject('first');
  const active = getProject('active');
  setProjects(storage, [first, active], active.id);
  assert.deepEqual(loadInitialProject(storage, null), active);
  assert.deepEqual(loadInitialProject(storage, { broken: true }), active);
});

test('missing or damaged active pointers fall back to the first valid saved project', () => {
  const storage = new MemoryStorage();
  const first = getProject('first');
  setProjects(storage, [first, getProject('second')], 'deleted-project');
  assert.deepEqual(loadInitialProject(storage, null), first);
  const reader = { getItem: (key: string) => { if (key === ACTIVE_KEY) throw new Error('Blocked pointer'); return storage.getItem(key); } };
  assert.deepEqual(loadInitialProject(reader, null), first);
});

test('blocked storage preserves the valid embedded project and never crashes restoration', () => {
  const embedded = getProject('offline-project');
  const blocked = { getItem: () => { throw new Error('SecurityError'); } };
  assert.deepEqual(loadInitialProject(blocked, embedded), embedded);
  assert.deepEqual(getStoredProjects(blocked), []);
  assert.equal(loadInitialProject(blocked, null), null);
});

test('a blocked browser localStorage getter still allows embedded HTML to open', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const embedded = getProject('private-browsing-export');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.defineProperty({}, 'localStorage', { get() { throw new Error('SecurityError'); } }) });
  try {
    assert.deepEqual(getStoredProjects(), []);
    assert.deepEqual(loadInitialProject(undefined, embedded), embedded);
    assert.throws(() => persistProject(embedded), /armazenamento local está indisponível/);
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('malformed saved records are omitted without dropping other valid projects', () => {
  const storage = new MemoryStorage();
  const valid = getProject('valid');
  setProjects(storage, [null, [], {}, { ...valid, id: '' }, { ...valid, updatedAt: 'yesterday' }, { ...valid, tables: 'invalid' }, { ...valid, dialect: 'unsupported' }, valid]);
  assert.deepEqual(getStoredProjects(storage), [valid]);
  storage.setItem(STORAGE_KEY, '{invalid JSON');
  assert.deepEqual(getStoredProjects(storage), []);
  assert.deepEqual(loadInitialProject(storage, valid), valid);
});

test('duplicate saved identities retain the newest valid version', () => {
  const storage = new MemoryStorage();
  const older = getProject('duplicate', '2026-12-01T10:00:00.000Z', 'Older');
  const newer = getProject('duplicate', '2026-12-01T12:00:00.000Z', 'Newer');
  setProjects(storage, [older, getProject('other'), newer]);
  const stored = getStoredProjects(storage);
  assert.equal(stored.length, 2);
  assert.equal(stored[0].name, 'Newer');
});

test('projects created from the same template remain separate when IDs are unique', () => {
  const storage = new MemoryStorage();
  const first = getProject('unique-template-copy-1', undefined, 'Projeto de música');
  const second = getProject('unique-template-copy-2', undefined, 'Projeto de música');
  persistProject(first, storage);
  persistProject(second, storage);
  assert.deepEqual(getStoredProjects(storage).map((project) => project.id), [second.id, first.id]);
  assert.equal(storage.getItem(ACTIVE_KEY), second.id);
  assert.deepEqual(loadInitialProject(storage, null), second);
});

test('saving edits replaces only the current identity and retains other saved projects', () => {
  const storage = new MemoryStorage();
  const current = getProject('current');
  const other = getProject('other');
  setProjects(storage, [current, other], current.id);
  const edited = { ...current, name: 'Nome atualizado', updatedAt: '2026-12-01T16:00:00.000Z' };
  persistProject(edited, storage);
  assert.deepEqual(getStoredProjects(storage), [edited, other]);
  assert.equal(storage.getItem(ACTIVE_KEY), current.id);
});

test('an unfinished draft with empty SQL names is restored for correction without data loss', () => {
  const storage = new MemoryStorage();
  const table = createTable('notes');
  table.name = '';
  table.columns[1].name = '';
  const draft = { ...getProject('unfinished-draft'), tables: [table] };
  persistProject(draft, storage);
  const restored = loadInitialProject(storage, null);
  assert.ok(restored);
  assert.equal(restored.id, draft.id);
  assert.equal(restored.tables[0].name, '');
  assert.equal(restored.tables[0].columns[1].name, '');
  assert.ok(validateProject(restored).some((issue) => issue.severity === 'error'));
});

test('saving unique projects retains the thirty most recently saved models', () => {
  const storage = new MemoryStorage();
  for (let index = 0; index < 35; index++) persistProject(getProject(`project-${index}`), storage);
  const stored = getStoredProjects(storage);
  assert.equal(stored.length, 30);
  assert.equal(stored[0].id, 'project-34');
  assert.equal(stored[29].id, 'project-5');
  assert.equal(storage.getItem(ACTIVE_KEY), 'project-34');
});

test('a blocked collection read prevents a write that could erase other projects', () => {
  const writes: [string, string][] = [];
  const storage: ProjectStorage = { getItem() { throw new Error('Read blocked'); }, setItem(key, value) { writes.push([key, value]); } };
  assert.throws(() => persistProject(getProject('new'), storage), /Read blocked/);
  assert.deepEqual(writes, []);
});

test('a quota failure preserves the original collection and active pointer', () => {
  const memory = new MemoryStorage();
  const current = getProject('existing');
  setProjects(memory, [current], current.id);
  const storage: ProjectStorage = { getItem: (key) => memory.getItem(key), setItem() { throw new Error('QuotaExceededError'); } };
  assert.throws(() => persistProject(getProject('new'), storage), /QuotaExceededError/);
  assert.deepEqual(getStoredProjects(memory), [current]);
  assert.equal(memory.getItem(ACTIVE_KEY), current.id);
});
