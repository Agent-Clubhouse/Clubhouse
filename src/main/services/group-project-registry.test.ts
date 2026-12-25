import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'path';

// Mock electron app
vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => '/tmp/test-clubhouse',
  },
}));

// Mock fs/promises — in-memory store
const store = new Map<string, string>();
let readFileHook: ((p: string) => Promise<string> | undefined) | null = null;
let replaceFileHook: ((file: string, body: string, precondition?: { prepare(): Promise<void>; check(): void }) => Promise<void> | undefined) | null = null;

vi.mock('fs/promises', () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  access: vi.fn(async (p: string) => {
    if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }),
  readFile: vi.fn(async (p: string) => {
    if (readFileHook) {
      const overridden = readFileHook(p);
      if (overridden) return overridden;
    }
    const data = store.get(p);
    if (data === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return data;
  }),
  writeFile: vi.fn(async (p: string, content: string) => {
    store.set(p, content);
  }),
}));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));
vi.mock('./log-failure', () => ({
  logFailure: vi.fn(),
}));
vi.mock('./project-store', () => ({
  list: vi.fn(async () => [
    { id: 'proj_a', name: 'A', path: '/projects/a' },
    { id: 'proj_b', name: 'B', path: '/projects/b' },
  ]),
}));

const collectLegacyScopesMock = vi.fn();
class MockScopeMigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GroupProjectScopeMigrationError';
  }
}
vi.mock('./group-project-scope-migration', () => ({
  collectLegacyGroupProjectScopes: (...args: unknown[]) => collectLegacyScopesMock(...args),
  GroupProjectScopeMigrationError: MockScopeMigrationError,
}));

vi.mock('./settings-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('./settings-store')>(),
  replaceFile: vi.fn(async (file: string, body: string, _opts?: unknown, precondition?: { prepare(): Promise<void>; check(): void }) => {
    if (replaceFileHook) {
      const overridden = replaceFileHook(file, body, precondition);
      if (overridden) return overridden;
    }
    if (precondition) {
      await precondition.prepare();
      precondition.check();
    }
    const fsp = await import('fs/promises');
    await fsp.writeFile(file, body, 'utf-8');
  }),
}));

import * as fsp from 'fs/promises';
import { replaceFile } from './settings-store';
import { groupProjectRegistry, type ScopeRecordTransition } from './group-project-registry';
import { StaleAnswerError } from './group-project-json-file';
import { withGroupWriteScope, withoutGroupWriteScope, type GroupWriteScope } from './group-project-write-authority';
import type { GroupProject, GroupProjectScope } from '../../shared/group-project-types';

const REGISTRY_FILE = path.join('/tmp/test-clubhouse', '.clubhouse-dev', 'group-projects', 'registry.json');
const TOMBSTONES_FILE = path.join('/tmp/test-clubhouse', '.clubhouse-dev', 'group-projects', 'tombstones.json');

function makeProject(overrides: Partial<GroupProject> = {}): GroupProject {
  return {
    id: 'gp_1',
    name: 'Alpha',
    description: '',
    instructions: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    scope: { level: 'app', reach: 'local' },
    host: { machine: null },
    metadata: {},
    ...overrides,
  };
}

function makeCreationScope(overrides: Partial<GroupWriteScope> = {}): GroupWriteScope {
  return {
    groupProjectId: '',
    check: vi.fn(),
    effects: new Set<string>(),
    active: true,
    creation: { published: false, notifications: [] },
    ...overrides,
  };
}

describe('GroupProjectRegistry', () => {
  beforeEach(() => {
    store.clear();
    readFileHook = null;
    replaceFileHook = null;
    collectLegacyScopesMock.mockReset();
    collectLegacyScopesMock.mockResolvedValue({ scopes: new Map(), assertUnchanged: async () => {} });
    groupProjectRegistry._resetForTesting();
    groupProjectRegistry.setMigrationHost({
      isReplica: () => false,
      reserveRegistryMigration: vi.fn().mockResolvedValue(undefined),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    groupProjectRegistry._resetForTesting();
  });

  describe('CRUD, persistence, and flush concurrency', () => {
    it('creates a project with expected shape, retries used ids, and copies metadata', async () => {
      const seen: string[] = [];
      let attempts = 0;
      const metadata = { tag: 'v1' };
      const p = await groupProjectRegistry.create(
        'Test Project',
        undefined,
        { machine: 'host-1' },
        undefined,
        (id) => {
          seen.push(id);
          return ++attempts >= 2;
        },
        metadata,
      );
      expect(seen).toHaveLength(2);
      expect(p.id).toBe(seen[1]);
      expect(p.id).toMatch(/^gp_\d+_[a-f0-9]+$/);
      expect(p.name).toBe('Test Project');
      expect(p.description).toBe('');
      expect(p.instructions).toBe('');
      expect(p.createdAt).toBeTruthy();
      expect(p.host).toEqual({ machine: 'host-1' });
      expect(p.metadata).toEqual({ tag: 'v1' });
      expect(p.metadata).not.toBe(metadata);
      expect(p.scope).toEqual({ level: 'app', reach: 'local' });
    });

    it('persists the registered project default across a registry reload', async () => {
      const project = await groupProjectRegistry.create('Project team', { projectId: 'proj_a' });
      await groupProjectRegistry.flush();
      groupProjectRegistry._resetForTesting();

      expect((await groupProjectRegistry.get(project.id))?.scope).toEqual({
        level: 'project', projectId: 'proj_a', reach: 'local',
      });
    });

    it('honors explicit app scope over the supplied project context', async () => {
      const project = await groupProjectRegistry.create('App team', {
        projectId: 'proj_a', scope: { level: 'app', reach: 'local' },
      });
      expect(project.scope).toEqual({ level: 'app', reach: 'local' });
    });

    it.each([
      { options: { projectId: 'unregistered' }, code: 'invalid_scope' },
      { options: { projectId: 'proj_a', scope: { level: 'project', projectId: 'proj_b', reach: 'local' } }, code: 'invalid_scope' },
      { options: { scope: { level: 'app', reach: 'network' } }, code: 'network_unavailable' },
    ] as const)('refuses $code creation without adding a record', async ({ options, code }) => {
      await expect(groupProjectRegistry.create('Must not create', options)).rejects.toMatchObject({ code });
      expect(await groupProjectRegistry.list()).toEqual([]);
    });

    it('lists, gets, updates (name, description, instructions, merged metadata), and deletes records', async () => {
      const a = await groupProjectRegistry.create('A');
      const b = await groupProjectRegistry.create('B');
      expect((await groupProjectRegistry.list()).map((p) => p.name).sort()).toEqual(['A', 'B']);
      expect(await groupProjectRegistry.get('gp_nonexistent')).toBeNull();
      expect(await groupProjectRegistry.update('gp_nope', { name: 'x' })).toBeNull();

      const updated = await groupProjectRegistry.update(a.id, {
        name: 'A2',
        description: 'Desc',
        instructions: 'Rules',
        metadata: { k1: 'v1' },
      });
      await groupProjectRegistry.update(a.id, { metadata: { k2: 'v2' } });
      expect(updated?.name).toBe('A2');
      expect(await groupProjectRegistry.get(a.id)).toMatchObject({
        name: 'A2',
        description: 'Desc',
        instructions: 'Rules',
        metadata: { k1: 'v1', k2: 'v2' },
      });

      expect(await groupProjectRegistry.delete(b.id)).toBe(true);
      expect(await groupProjectRegistry.get(b.id)).toBeNull();
      expect(await groupProjectRegistry.delete('gp_nope')).toBe(false);
    });

    it('refuses delete when current() returns false and throws StaleAnswerError without mutating', async () => {
      const p = await groupProjectRegistry.create('Keep Me');
      await expect(groupProjectRegistry.delete(p.id, () => false)).rejects.toThrow(StaleAnswerError);
      expect(await groupProjectRegistry.get(p.id)).not.toBeNull();
    });

    it('notifies onChange listeners on mutations and touch(), and stops after unsubscribe', async () => {
      const listener = vi.fn();
      const unsub = groupProjectRegistry.onChange(listener);
      await groupProjectRegistry.create('Notify Test');
      expect(listener).toHaveBeenCalledTimes(1);
      groupProjectRegistry.touch();
      expect(listener).toHaveBeenCalledTimes(2);
      unsub();
      await groupProjectRegistry.create('After Unsub');
      expect(listener).toHaveBeenCalledTimes(2);
    });

    it('deduplicates concurrent loads, skips clean flushes, supports preconditions, and re-flushes changes made mid-flush', async () => {
      store.set(REGISTRY_FILE, JSON.stringify([makeProject({ id: 'gp_once', name: 'Once' })]));
      let resolveRead!: (val: string) => void;
      let markReadStarted!: () => void;
      const readStarted = new Promise<void>((r) => { markReadStarted = r; });
      let readCount = 0;
      readFileHook = (p) => {
        if (p === REGISTRY_FILE) {
          readCount++;
          markReadStarted();
          return new Promise<string>((r) => { resolveRead = r; });
        }
        return undefined;
      };
      const [p1, p2] = [groupProjectRegistry.get('gp_once'), groupProjectRegistry.get('gp_once')];
      await readStarted;
      resolveRead(store.get(REGISTRY_FILE)!);
      expect((await p1)?.name).toBe('Once');
      expect((await p2)?.name).toBe('Once');
      expect(readCount).toBe(1);
      readFileHook = null;

      // Clean flush is a no-op
      vi.mocked(replaceFile).mockClear();
      await groupProjectRegistry.flush();
      expect(replaceFile).not.toHaveBeenCalled();

      // Debounced scheduleFlush writes after timer
      vi.useFakeTimers();
      await groupProjectRegistry.update('gp_once', { name: 'Debounced' });
      await vi.advanceTimersByTimeAsync(500);
      expect(JSON.parse(store.get(REGISTRY_FILE)!)[0].name).toBe('Debounced');
      vi.useRealTimers();

      // Flush with failing precondition aborts without writing
      await groupProjectRegistry.update('gp_once', { name: 'Blocked' });
      const prepare = vi.fn().mockResolvedValue(undefined);
      const check = vi.fn(() => { throw new Error('precondition failed'); });
      await expect(groupProjectRegistry.flush({ prepare, check })).rejects.toThrow('precondition failed');
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(JSON.parse(store.get(REGISTRY_FILE)!)[0].name).toBe('Debounced');

      // Mutation during an in-flight flush leaves dirty=true and triggers a follow-up write
      let releaseFirstWrite!: () => void;
      let writeCalls = 0;
      replaceFileHook = (file, body) => {
        writeCalls++;
        if (writeCalls === 1) {
          return new Promise<void>((resolve) => {
            releaseFirstWrite = () => {
              store.set(file, body);
              resolve();
            };
          });
        }
        store.set(file, body);
        return Promise.resolve();
      };
      const firstFlush = groupProjectRegistry.flush();
      const secondFlush = groupProjectRegistry.flush();
      await groupProjectRegistry.update('gp_once', { name: 'UpdatedMidFlush' });
      releaseFirstWrite();
      await Promise.all([firstFlush, secondFlush]);
      expect(writeCalls).toBe(2);
      expect(JSON.parse(store.get(REGISTRY_FILE)!)[0].name).toBe('UpdatedMidFlush');

      // Subsequent flush after everything settled is a no-op
      replaceFileHook = null;
      vi.mocked(replaceFile).mockClear();
      await groupProjectRegistry.flush();
      expect(replaceFile).not.toHaveBeenCalled();
    });
  });

  describe('load validation, tombstones fail-closed, and peek', () => {
    it('normalizes legacy entries missing description/instructions and rejects corrupt registry files', async () => {
      store.set(REGISTRY_FILE, JSON.stringify([{
        id: 'gp_old_abc',
        name: 'Legacy',
        createdAt: '2025-01-01T00:00:00.000Z',
        scope: { level: 'app', reach: 'local' },
        metadata: {},
      }]));
      const project = await groupProjectRegistry.get('gp_old_abc');
      expect(project).toMatchObject({ id: 'gp_old_abc', description: '', instructions: '' });

      const typedErrors: Array<[string, RegExp]> = [
        [JSON.stringify({ not: 'an-array' }), /Invalid group-projects registry/],
        [JSON.stringify([{ id: '', name: 'Empty', createdAt: 't', metadata: {} }]), /Invalid or duplicate group-project identity/],
        [JSON.stringify([{ id: 123, name: 'Num', createdAt: 't', metadata: {} }]), /Invalid or duplicate group-project identity/],
        [JSON.stringify([makeProject({ id: 'gp_dup' }), makeProject({ id: 'gp_dup' })]), /Invalid or duplicate group-project identity/],
        [JSON.stringify([{ ...makeProject({ id: 'gp_prov' }), _scopeInference: 'unknown-v9' }]), /Unrecognized group-project scope inference provenance/],
      ];
      for (const [badBody, expectedErr] of typedErrors) {
        groupProjectRegistry._resetForTesting();
        store.set(REGISTRY_FILE, badBody);
        await expect(groupProjectRegistry.list()).rejects.toThrow(expectedErr);
      }
    });

    it('hides tombstoned projects from readers while keeping hasRecord true, and supports hide()', async () => {
      store.set(REGISTRY_FILE, JSON.stringify([makeProject({ id: 'gp_visible' }), makeProject({ id: 'gp_tomb' })]));
      store.set(TOMBSTONES_FILE, JSON.stringify([{ groupProjectId: 'gp_tomb' }]));

      expect((await groupProjectRegistry.list()).map((p) => p.id)).toEqual(['gp_visible']);
      expect(await groupProjectRegistry.get('gp_tomb')).toBeNull();
      expect(groupProjectRegistry.getSync('gp_tomb')).toBeNull();
      expect(await groupProjectRegistry.hasRecord('gp_tomb')).toBe(true);
      expect(await groupProjectRegistry.hasRecord('gp_missing')).toBe(false);

      const listener = vi.fn();
      groupProjectRegistry.onChange(listener);
      await groupProjectRegistry.hide('gp_visible');
      expect(listener).toHaveBeenCalledTimes(1);
      expect(await groupProjectRegistry.get('gp_visible')).toBeNull();
      expect(await groupProjectRegistry.list()).toEqual([]);
      expect(await groupProjectRegistry.hasRecord('gp_visible')).toBe(true);
    });

    it('fails closed hiding all projects when tombstones.json is corrupt or malformed', async () => {
      store.set(REGISTRY_FILE, JSON.stringify([makeProject({ id: 'gp_1', metadata: { pollingEnabled: true } })]));
      for (const badTombstones of [
        '{corrupt',
        JSON.stringify({ not: 'array' }),
        JSON.stringify([null]),
        JSON.stringify([{ groupProjectId: 'gp_ok' }, { groupProjectId: 42 }]),
      ]) {
        groupProjectRegistry._resetForTesting();
        store.set(TOMBSTONES_FILE, badTombstones);
        await expect(groupProjectRegistry.peek()).rejects.toThrow(/tombstones could not be read/i);
        expect(await groupProjectRegistry.get('gp_1')).toBeNull();
        expect(groupProjectRegistry.getSync('gp_1')).toBeNull();
        await expect(groupProjectRegistry.list()).rejects.toThrow(/tombstones could not be read/i);
        // After load, peek() also throws because hideAll is set
        await expect(groupProjectRegistry.peek()).rejects.toThrow(/tombstones could not be read/i);
      }
    });

    it('reads legacy identities via peek without loading or writing, validates entries, and honors strict mode', async () => {
      // Missing registry returns []
      expect(await groupProjectRegistry.peek()).toEqual([]);

      const legacy = { id: 'gp_legacy', name: 'Renamed', createdAt: '2020-01-01', metadata: { admins: ['keep'] } };
      store.set(REGISTRY_FILE, JSON.stringify([legacy, { ...legacy, id: 'gp_tomb' }]));
      store.set(TOMBSTONES_FILE, JSON.stringify([{ groupProjectId: 'gp_tomb' }]));
      const before = new Map(store);
      vi.mocked(fsp.mkdir).mockClear();
      vi.mocked(fsp.writeFile).mockClear();

      expect(await groupProjectRegistry.peek()).toEqual([{ ...legacy, description: '', instructions: '' }]);
      expect(groupProjectRegistry.getSync('gp_legacy')).toBeNull();
      expect(store).toEqual(before);
      expect(fsp.mkdir).not.toHaveBeenCalled();
      expect(fsp.writeFile).not.toHaveBeenCalled();

      // Strict mode reads disk even when loaded in memory, and uses the friendly error message on parse failure
      groupProjectRegistry._setForTesting(makeProject({ id: 'gp_mem', name: 'MemoryOnly' }));
      expect((await groupProjectRegistry.peek()).map((p) => p.id)).toEqual(['gp_mem']);
      expect((await groupProjectRegistry.peek({ strict: true })).map((p) => p.id)).toEqual(['gp_legacy']);

      store.set(REGISTRY_FILE, '{invalid');
      await expect(groupProjectRegistry.peek({ strict: true })).rejects.toThrow('Group-project registry could not be read. Its file was left unchanged.');
      groupProjectRegistry._resetForTesting();
      await expect(groupProjectRegistry.peek()).rejects.toThrow(SyntaxError);

      // Structural validation errors in peek()
      const badPeekBodies: Array<[string, RegExp]> = [
        [JSON.stringify({ not: 'list' }), /not a list/],
        [JSON.stringify([null]), /invalid entry/],
        [JSON.stringify([[]]), /invalid entry/],
        [JSON.stringify([legacy, legacy]), /invalid or ambiguous identities/],
        [JSON.stringify([{ ...legacy, id: '' }]), /invalid or ambiguous identities/],
        [JSON.stringify([{ ...legacy, name: 123 }]), /invalid or ambiguous identities/],
        [JSON.stringify([{ ...legacy, createdAt: 123 }]), /invalid or ambiguous identities/],
        [JSON.stringify([{ ...legacy, metadata: null }]), /invalid or ambiguous identities/],
        [JSON.stringify([{ ...legacy, description: 123 }]), /invalid or ambiguous identities/],
        [JSON.stringify([{ ...legacy, instructions: 123 }]), /invalid or ambiguous identities/],
      ];
      for (const [bad, expectedErr] of badPeekBodies) {
        store.set(REGISTRY_FILE, bad);
        await expect(groupProjectRegistry.peek()).rejects.toThrow(expectedErr);
      }
      expect(fsp.writeFile).not.toHaveBeenCalled();
    });

    it('uses unsaved canonical cache deletions instead of resurrecting a disk identity during navigation', async () => {
      const project = makeProject({ id: 'gp_live', name: 'Live' });
      store.set(REGISTRY_FILE, JSON.stringify([project]));
      groupProjectRegistry._setForTesting(project);
      await groupProjectRegistry.delete(project.id);
      expect(await groupProjectRegistry.peek()).toEqual([]);
    });
  });

  describe('legacy scope migration and polling migration on load', () => {
    it('migrates legacy records with inferred scopes, preserves explicit scopes, and persists provenance', async () => {
      const legacy = { id: 'gp_legacy', name: 'Old', description: '', instructions: '', createdAt: 't', metadata: {} };
      const scoped = makeProject({ id: 'gp_scoped', scope: { level: 'project', projectId: 'proj_a', reach: 'local' } });
      store.set(REGISTRY_FILE, JSON.stringify([legacy, scoped]));
      const inferredScope: GroupProjectScope = { level: 'project', projectId: 'proj_b', reach: 'local' };
      collectLegacyScopesMock.mockResolvedValue({
        scopes: new Map([['gp_legacy', inferredScope]]),
        assertUnchanged: vi.fn().mockResolvedValue(undefined),
      });

      const list = await groupProjectRegistry.list();
      expect(list.find((p) => p.id === 'gp_legacy')?.scope).toEqual(inferredScope);
      expect(list.find((p) => p.id === 'gp_scoped')?.scope).toEqual({ level: 'project', projectId: 'proj_a', reach: 'local' });

      const saved = JSON.parse(store.get(REGISTRY_FILE)!);
      expect(saved.find((p: { id: string }) => p.id === 'gp_legacy')).toMatchObject({
        scope: inferredScope,
        _scopeInference: 'legacy-v1',
      });
      expect(saved.find((p: { id: string }) => p.id === 'gp_scoped')).not.toHaveProperty('_scopeInference');

      // Explicit setScope clears _scopeInference provenance on next flush
      await groupProjectRegistry.setScope('gp_legacy', { level: 'app', reach: 'local' });
      await groupProjectRegistry.flush();
      const afterSet = JSON.parse(store.get(REGISTRY_FILE)!);
      expect(afterSet.find((p: { id: string }) => p.id === 'gp_legacy')).not.toHaveProperty('_scopeInference');
    });

    it('re-verifies prior inferred scope candidates across reloads and defers when candidate changes', async () => {
      const priorProjectScope: GroupProjectScope = { level: 'project', projectId: 'proj_a', reach: 'local' };
      const priorAppScope: GroupProjectScope = { level: 'app', reach: 'local' };

      // Exact match for both project and app scopes succeeds
      store.set(REGISTRY_FILE, JSON.stringify([
        { ...makeProject({ id: 'gp_p', scope: priorProjectScope }), _scopeInference: 'legacy-v1' },
        { ...makeProject({ id: 'gp_a', scope: priorAppScope }), _scopeInference: 'legacy-v1' },
      ]));
      collectLegacyScopesMock.mockResolvedValue({
        scopes: new Map<string, GroupProjectScope>([
          ['gp_p', { level: 'project', projectId: 'proj_a', reach: 'local' }],
          ['gp_a', { level: 'app', reach: 'local' }],
        ]),
        assertUnchanged: async () => {},
      });
      expect((await groupProjectRegistry.get('gp_p'))?.scope).toEqual(priorProjectScope);
      expect((await groupProjectRegistry.get('gp_a'))?.scope).toEqual(priorAppScope);

      // Mismatch in projectId, level, reach, or missing candidate defers migration and preserves prior candidate on flush
      const mismatches: Array<GroupProjectScope | undefined> = [
        { level: 'project', projectId: 'proj_b', reach: 'local' },
        { level: 'project', projectId: 'proj_a', reach: 'network' },
        { level: 'app', reach: 'local' },
        undefined,
      ];
      for (const candidate of mismatches) {
        groupProjectRegistry._resetForTesting();
        store.set(REGISTRY_FILE, JSON.stringify([
          { ...makeProject({ id: 'gp_p', scope: priorProjectScope }), _scopeInference: 'legacy-v1' },
        ]));
        const scopes = new Map<string, GroupProjectScope>();
        if (candidate) scopes.set('gp_p', candidate);
        collectLegacyScopesMock.mockResolvedValue({ scopes, assertUnchanged: async () => {} });

        const loaded = await groupProjectRegistry.get('gp_p');
        expect(loaded?.scope).toBeUndefined();
        // Updating & flushing preserves the recorded prior candidate + provenance
        await groupProjectRegistry.update('gp_p', { name: 'DeferredRename' });
        await groupProjectRegistry.flush();
        const saved = JSON.parse(store.get(REGISTRY_FILE)!)[0];
        expect(saved.scope).toEqual(priorProjectScope);
        expect(saved._scopeInference).toBe('legacy-v1');
      }
    });

    it('skips write when inventory returns empty scopes, rolls back on post-write change, and rethrows unexpected errors', async () => {
      // Empty inventory scopes -> no snapshot written
      const legacy = { id: 'gp_empty', name: 'Empty', description: '', instructions: '', createdAt: 't', metadata: {} };
      store.set(REGISTRY_FILE, JSON.stringify([legacy]));
      collectLegacyScopesMock.mockResolvedValue({ scopes: new Map(), assertUnchanged: vi.fn().mockResolvedValue(undefined) });
      vi.mocked(replaceFile).mockClear();
      await groupProjectRegistry.list();
      expect(replaceFile).not.toHaveBeenCalled();

      // Post-write assertUnchanged failure rolls back original content and defers
      groupProjectRegistry._resetForTesting();
      const original = JSON.stringify([legacy]);
      store.set(REGISTRY_FILE, original);
      let checkCount = 0;
      collectLegacyScopesMock.mockResolvedValue({
        scopes: new Map<string, GroupProjectScope>([['gp_empty', { level: 'app', reach: 'local' }]]),
        assertUnchanged: async () => {
          if (++checkCount === 2) throw new MockScopeMigrationError('inventory drifted');
        },
      });
      const deferred = await groupProjectRegistry.get('gp_empty');
      expect(deferred?.scope).toBeUndefined();
      expect(store.get(REGISTRY_FILE)).toBe(original);

      // Post-write rollback failure throws combined error
      groupProjectRegistry._resetForTesting();
      store.set(REGISTRY_FILE, original);
      checkCount = 0;
      let writes = 0;
      replaceFileHook = (file, body) => {
        if (++writes === 2) return Promise.reject(new Error('disk full'));
        store.set(file, body);
        return Promise.resolve();
      };
      await expect(groupProjectRegistry.get('gp_empty')).rejects.toThrow(/rollback failed.*disk full/i);
      replaceFileHook = null;

      // Unexpected (non-GroupProjectScopeMigrationError) error is rethrown, not swallowed
      groupProjectRegistry._resetForTesting();
      store.set(REGISTRY_FILE, original);
      collectLegacyScopesMock.mockRejectedValue(new Error('boom'));
      await expect(groupProjectRegistry.get('gp_empty')).rejects.toThrow('boom');
    });

    it('retires legacy pollingEnabled only for authoritative non-tombstoned projects and persists snapshot', async () => {
      const own = makeProject({ id: 'gp_own', metadata: { pollingEnabled: true, keep: 1 } });
      const replica = makeProject({ id: 'gp_rep', host: { machine: 'remote' }, metadata: { pollingEnabled: true } });
      const tombstoned = makeProject({ id: 'gp_tomb', metadata: { pollingEnabled: true } });
      const alreadyOff = makeProject({ id: 'gp_off', metadata: { pollingEnabled: false } });
      store.set(REGISTRY_FILE, JSON.stringify([own, replica, tombstoned, alreadyOff]));
      store.set(TOMBSTONES_FILE, JSON.stringify([{ groupProjectId: 'gp_tomb' }]));

      const reserve = vi.fn().mockResolvedValue(undefined);
      groupProjectRegistry.setMigrationHost({
        isReplica: (p) => p.host?.machine === 'remote',
        reserveRegistryMigration: reserve,
      });

      const list = await groupProjectRegistry.list();
      expect(reserve).toHaveBeenCalledTimes(1);
      expect(reserve).toHaveBeenCalledWith('gp_own');
      expect(list.find((p) => p.id === 'gp_own')?.metadata).toEqual({ keep: 1 });
      expect(list.find((p) => p.id === 'gp_rep')?.metadata).toEqual({ pollingEnabled: true });
      expect(list.find((p) => p.id === 'gp_off')?.metadata).toEqual({ pollingEnabled: false });

      const persisted = JSON.parse(store.get(REGISTRY_FILE)!);
      expect(persisted.find((p: { id: string }) => p.id === 'gp_own').metadata).toEqual({ keep: 1 });

      // Standalone non-tombstoned pollingEnabled: true record (no tombstoned or pollingEnabled: false peers) still migrates
      groupProjectRegistry._resetForTesting();
      const soloOwn = makeProject({ id: 'gp_solo', metadata: { pollingEnabled: true } });
      store.set(REGISTRY_FILE, JSON.stringify([soloOwn]));
      store.delete(TOMBSTONES_FILE);
      reserve.mockClear();
      const soloList = await groupProjectRegistry.list();
      expect(reserve).toHaveBeenCalledTimes(1);
      expect(reserve).toHaveBeenCalledWith('gp_solo');
      expect(soloList[0].metadata).toEqual({});

      // When only a replica has pollingEnabled: true, no snapshot write occurs
      groupProjectRegistry._resetForTesting();
      store.set(REGISTRY_FILE, JSON.stringify([replica]));
      store.delete(TOMBSTONES_FILE);
      vi.mocked(replaceFile).mockClear();
      await groupProjectRegistry.list();
      expect(replaceFile).not.toHaveBeenCalled();
    });
  });

  describe('private creation lifecycle, replicas, host pinning, and scope transitions', () => {
    it('keeps scoped creations private until publishCreation and isolates discardCreation by owner', async () => {
      const listener = vi.fn();
      groupProjectRegistry.onChange(listener);
      const scope = makeCreationScope();

      await withGroupWriteScope(scope, async () => {
        const created = await groupProjectRegistry.create('Private');
        expect(listener).not.toHaveBeenCalled();
        // Visible inside owning scope
        expect(groupProjectRegistry.getSync(created.id)?.name).toBe('Private');
        expect((await groupProjectRegistry.list()).map((p) => p.id)).toContain(created.id);

        // Invisible and cannot be published or discarded from another scope
        const otherScope = makeCreationScope();
        await withGroupWriteScope(otherScope, async () => {
          expect(groupProjectRegistry.getSync(created.id)).toBeNull();
          expect(await groupProjectRegistry.list()).toEqual([]);
          await expect(groupProjectRegistry.publishCreation(created.id)).rejects.toThrow('The original group creation is unavailable.');
          groupProjectRegistry.discardCreation(created.id);
        });
        expect(groupProjectRegistry.getSync(created.id)?.name).toBe('Private');

        // Publish commits to disk, sets published=true, notifies listeners
        await groupProjectRegistry.publishCreation(created.id);
        expect(scope.creation?.published).toBe(true);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(JSON.parse(store.get(REGISTRY_FILE)!).map((p: { id: string }) => p.id)).toContain(created.id);

        // Subsequent flush does not stall (pendingFlush cleared cleanly)
        await groupProjectRegistry.flush();
      });

      // Unknown id cannot be published
      await expect(groupProjectRegistry.publishCreation('gp_unknown')).rejects.toThrow('The original group creation is unavailable.');

      // Owner can discard its own private creation
      const discardScope = makeCreationScope();
      let discardedId = '';
      await withGroupWriteScope(discardScope, async () => {
        const created = await groupProjectRegistry.create('DiscardMe');
        discardedId = created.id;
        groupProjectRegistry.discardCreation(created.id);
        expect(groupProjectRegistry.getSync(created.id)).toBeNull();
      });
      expect(await groupProjectRegistry.get(discardedId)).toBeNull();
    });

    it('aborts publishCreation if registry revision changes or entry is discarded, and serializes overlapping publications', async () => {
      const existing = await groupProjectRegistry.create('Existing');
      await groupProjectRegistry.flush();

      const scope = makeCreationScope();
      await withGroupWriteScope(scope, async () => {
        const created = await groupProjectRegistry.create('RaceCreate');
        // Mutate registry from outside the creation scope before precondition.check runs
        replaceFileHook = async (_file, _body, precondition) => {
          await withoutGroupWriteScope(() => groupProjectRegistry.update(existing.id, { name: 'MutatedDuringCreate' }));
          await precondition?.prepare();
          precondition?.check();
        };
        await expect(groupProjectRegistry.publishCreation(created.id)).rejects.toThrow('The group registry changed during creation.');
        expect(scope.creation?.published).toBe(false);
        expect(await groupProjectRegistry.hasRecord(created.id)).toBe(false);
      });

      // Discarding the private entry mid-commit (without changing revision) also aborts publication
      replaceFileHook = null;
      await groupProjectRegistry.flush();
      const discardRaceScope = makeCreationScope();
      await withGroupWriteScope(discardRaceScope, async () => {
        const created = await groupProjectRegistry.create('DiscardRace');
        replaceFileHook = async (_file, _body, precondition) => {
          groupProjectRegistry.discardCreation(created.id);
          await precondition?.prepare();
          precondition?.check();
        };
        await expect(groupProjectRegistry.publishCreation(created.id)).rejects.toThrow('The group registry changed during creation.');
        expect(discardRaceScope.creation?.published).toBe(false);
      });

      // Three overlapping publications serialize strictly (pub1 finishing does not clear pendingPublication while pub2 is queued)
      replaceFileHook = null;
      const scope1 = makeCreationScope();
      const scope2 = makeCreationScope();
      const scope3 = makeCreationScope();
      const id1 = await withGroupWriteScope(scope1, async () => (await groupProjectRegistry.create('Pub1')).id);
      scope1.active = true;
      const id2 = await withGroupWriteScope(scope2, async () => (await groupProjectRegistry.create('Pub2')).id);
      scope2.active = true;
      const id3 = await withGroupWriteScope(scope3, async () => (await groupProjectRegistry.create('Pub3')).id);
      scope3.active = true;

      const releases: Array<() => void> = [];
      let inFlight = 0;
      let maxConcurrent = 0;
      replaceFileHook = (file, body, precondition) => new Promise<void>((resolve, reject) => {
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        releases.push(async () => {
          try {
            if (precondition) {
              await precondition.prepare();
              precondition.check();
            }
            store.set(file, body);
            inFlight--;
            resolve();
          } catch (err) {
            inFlight--;
            reject(err);
          }
        });
      });

      const p1 = withGroupWriteScope(scope1, () => groupProjectRegistry.publishCreation(id1));
      const p2 = withGroupWriteScope(scope2, () => groupProjectRegistry.publishCreation(id2));
      // Wait for pub1 to enter replaceFileHook, then finish pub1 while pub2 is queued
      while (releases.length < 1) await Promise.resolve();
      releases.shift()!();
      await p1;
      // Wait for pub2 to enter replaceFileHook, then queue pub3 while pub2 is still in flight
      while (releases.length < 1) await Promise.resolve();
      const p3 = withGroupWriteScope(scope3, () => groupProjectRegistry.publishCreation(id3));
      // Yield a few microtasks: pub3 must NOT enter replaceFileHook before pub2 finishes
      await Promise.resolve();
      await Promise.resolve();
      expect(maxConcurrent).toBe(1);
      releases.shift()!();
      await p2;
      while (releases.length < 1) await Promise.resolve();
      releases.shift()!();
      await p3;
      expect(maxConcurrent).toBe(1);
      expect(JSON.parse(store.get(REGISTRY_FILE)!).map((p: { id: string }) => p.id)).toEqual(
        expect.arrayContaining([id1, id2, id3]),
      );
    });

    it('stores replicas stripping seq, ignores stale current(), and refuses cross-host replacement', async () => {
      const remoteRecord = makeProject({ id: 'gp_rep', host: { machine: 'host-A' }, seq: 99, metadata: { a: 1 } });

      // Stale answer stores nothing
      expect(await groupProjectRegistry.putReplica(remoteRecord, () => false)).toBeUndefined();
      expect(await groupProjectRegistry.get('gp_rep')).toBeNull();

      // Valid replica strips seq and stores a copy
      const stored = await groupProjectRegistry.putReplica(remoteRecord);
      expect(stored).toBeDefined();
      expect(stored).not.toHaveProperty('seq');
      expect(await groupProjectRegistry.get('gp_rep')).not.toHaveProperty('seq');

      // Same host may update its own replica
      const updated = await groupProjectRegistry.putReplica({ ...remoteRecord, name: 'Updated', seq: 100 });
      expect(updated?.name).toBe('Updated');
      expect(updated).not.toHaveProperty('seq');

      // Different host is refused
      await expect(groupProjectRegistry.putReplica({ ...remoteRecord, host: { machine: 'host-B' } })).rejects.toThrow(/another host/i);
      // Local (null host) record also cannot be overwritten by a remote host
      const local = await groupProjectRegistry.create('Local');
      await expect(groupProjectRegistry.putReplica({ ...local, host: { machine: 'host-A' } })).rejects.toThrow(/another host/i);
      // Same null host is permitted
      const sameNull = await groupProjectRegistry.putReplica({ ...local, host: { machine: null }, name: 'LocalCopy' });
      expect(sameNull?.name).toBe('LocalCopy');
    });

    it('pins host idempotently, refuses changing host, and enforces ScopeRecordTransition and write effects', async () => {
      const p = await groupProjectRegistry.create('PinMe');
      expect(await groupProjectRegistry.pinHost('gp_missing', 'host-1')).toBeNull();

      const check = vi.fn();
      const changed = vi.fn();
      const transition: ScopeRecordTransition = { record: p, check, changed };

      const pinned = await groupProjectRegistry.pinHost(p.id, 'host-1', transition);
      expect(pinned?.host).toEqual({ machine: 'host-1' });
      expect(check).toHaveBeenCalledTimes(1);
      expect(changed).toHaveBeenCalledTimes(1);

      // Idempotent re-pin to same machine succeeds
      expect((await groupProjectRegistry.pinHost(p.id, 'host-1'))?.host).toEqual({ machine: 'host-1' });

      // Different machine throws before transition.check
      const check2 = vi.fn();
      await expect(groupProjectRegistry.pinHost(p.id, 'host-2', { record: p, check: check2, changed: vi.fn() }))
        .rejects.toThrow('A group project keeps its host.');
      expect(check2).not.toHaveBeenCalled();

      // Replaced record fails ScopeRecordTransition identity check
      await expect(groupProjectRegistry.setScope(p.id, { level: 'app', reach: 'network' }, {
        record: { ...p },
        check: vi.fn(),
        changed: vi.fn(),
      })).rejects.toThrow('The original scope record was replaced.');

      // Write scope records 'record' effect on change
      const writeScope: GroupWriteScope = {
        groupProjectId: p.id,
        check: vi.fn(),
        effects: new Set(),
        active: true,
      };
      await withGroupWriteScope(writeScope, async () => {
        await groupProjectRegistry.setScope(p.id, { level: 'app', reach: 'network' }, {
          record: p,
          check: vi.fn(),
          changed: vi.fn(),
        });
      });
      expect(writeScope.effects.has('record')).toBe(true);
      expect((await groupProjectRegistry.get(p.id))?.scope).toEqual({ level: 'app', reach: 'network' });
    });
  });
});
