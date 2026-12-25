import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as atomic from '../util/atomic-file';
import * as storage from '../util/state-file-backup';
import type { DurableAgentConfig } from '../../shared/types';
import * as files from './agents-file';
import * as git from './agent-git';
import {
  cancelFlushTimer, configCache, newCacheEntry, recordAgentFieldWriters, type CacheEntry,
} from './agent-config-cache';
import {
  AgentConfigFlushError, flushAgentConfig, flushAllAgentConfigs, flushEntry, scheduleFlush, writeAgentsToDisk,
} from './agent-config-flush';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-config-watch', async (original) => ({
  ...await original<typeof import('./agent-config-watch')>(), ensureConfigWatcher: vi.fn(),
}));

// Windows can temporarily lock a real file while the debounce clock is frozen.
const realSetTimeout = globalThis.setTimeout;
let restoreRenameSleep: () => void;
const row = { id: 'a', name: 'Alpha', color: 'blue', createdAt: 'first' };
const other = { ...row, id: 'b', name: 'Bravo' };
const ioError = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
let project: string;
let primary: string;
let backup: string;
const read = (file = primary) => JSON.parse(fs.readFileSync(file, 'utf8'));
function dirty(dir = project, agents: DurableAgentConfig[] = [{ ...row }]) {
  const entry = newCacheEntry(agents, '[]', true);
  configCache.set(dir, entry);
  return entry;
}

function guardedEdit(entry: CacheEntry, precondition: atomic.CommitPrecondition) {
  const before = { ...entry.agents[0] };
  const after = entry.agents[0];
  after.name = 'guarded';
  entry.revision++;
  recordAgentFieldWriters(entry, { before, after, precondition });
}

function creation() {
  const scope: NonNullable<ReturnType<typeof git.currentCreationGit>> = {
    active: true, assertConsent: vi.fn(), assertFilesystem: vi.fn(), assertCurrent: async () => {},
    operation: { importId: 'i', requestId: 'r', key: 'key', state: 'creating' },
    preserveOnFailure: true, run: vi.fn(),
  };
  vi.spyOn(git, 'currentCreationGit').mockReturnValue(scope);
  return scope;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  restoreRenameSleep = atomic._setRenameSleepForTesting(ms => new Promise(resolve => { realSetTimeout(resolve, ms); }));
  project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'config-flush-')));
  primary = files.agentsConfigPath(project);
  backup = files.agentsBackupPath(project);
  fs.mkdirSync(path.dirname(primary));
});

afterEach(() => {
  for (const entry of configCache.values()) cancelFlushTimer(entry);
  configCache.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  restoreRenameSleep();
  removeTestTempDirSync(project);
});

describe('atomic commit and backup authority', () => {
  it('prepares before touching storage and rechecks creation consent', async () => {
    const guard = { prepare: vi.fn().mockRejectedValue(ioError), check: vi.fn() };
    await expect(writeAgentsToDisk(project, [row], { precondition: guard })).rejects.toBe(ioError);
    expect(guard.check).not.toHaveBeenCalled();
    const scope = creation();
    scope.assertConsent = () => { throw new Error('consent expired'); };
    await expect(writeAgentsToDisk(project, [row], {})).rejects.toThrow('consent expired');
    expect(fs.readdirSync(path.dirname(primary))).toEqual([]);
  });

  it('keeps both original files and cleans staging if the primary rename fails', async () => {
    fs.writeFileSync(primary, '[]');
    fs.writeFileSync(backup, JSON.stringify([other]));
    const committed = vi.fn();
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(ioError);
    await expect(writeAgentsToDisk(project, [row], { committed })).rejects.toBe(ioError);
    expect(rename).toHaveBeenCalledWith(expect.stringContaining('.agents.json.tmp-'), primary);
    expect(committed).not.toHaveBeenCalled();
    expect(read()).toEqual([]);
    expect(read(backup)).toEqual([other]);
    expect(fs.readdirSync(path.dirname(primary)).sort()).toEqual(['agents.json', 'agents.json.bak']);
  });

  it('signals the new primary before rotating the old bytes and tolerates a backup I/O failure', async () => {
    fs.writeFileSync(primary, '[]');
    fs.writeFileSync(backup, JSON.stringify([other]));
    const publish = atomic.replaceFile;
    const replace = vi.spyOn(atomic, 'replaceFile').mockImplementation(async (...args) => {
      if (args[0] === backup) throw ioError;
      await publish(...args);
    });
    const committed = vi.fn(() => [read(), read(backup)]);
    await writeAgentsToDisk(project, [row], { committed });
    expect(committed).toHaveReturnedWith([[row], [other]]);
    expect(replace).toHaveBeenCalledWith(backup, '[]', undefined, expect.anything());
    expect(read()).toEqual([row]);
    expect(read(backup)).toEqual([other]);
  });

  it('reports a late backup refusal without rolling back or retrying a committed primary', async () => {
    fs.writeFileSync(primary, JSON.stringify([row]));
    fs.writeFileSync(backup, JSON.stringify([other]));
    const entry = dirty();
    entry.diskSnapshot = JSON.stringify([row]);
    entry.partial = true;
    let expired = false;
    guardedEdit(entry, {
      prepare: async () => {},
      check() { if (expired) throw new Error('retired'); },
    });
    // Retire between the last async backup check and its synchronous rename fence.
    const publish = atomic.replaceFile;
    vi.spyOn(atomic, 'replaceFile').mockImplementation(async (...args) => {
      if (args[0] !== backup) return publish(...args);
      const fence = args[3];
      await fence!.prepare();
      expired = true;
      fence!.check();
    });
    await expect(flushAgentConfig(project)).rejects.toBeInstanceOf(files.AgentConfigBackupGuardError);
    expect(read()).toEqual([{ ...row, name: 'guarded' }]);
    expect(read(backup)).toEqual([other]);
    expect(entry).toMatchObject({ dirty: false, flushTimer: null, persistence: [] });
    expect(entry.partial).toBeUndefined();
    expect(JSON.parse(entry.diskSnapshot)).toEqual(read());
    expect(entry.agents).toEqual(read());
  });
});

describe('queued writes', () => {
  it('restarts the debounce interval and shares the latest revision with concurrent barriers', async () => {
    const entry = dirty();
    const writes = vi.spyOn(storage, 'writeStateFileWithBackup');
    scheduleFlush(project, entry);
    vi.advanceTimersByTime(60);
    scheduleFlush(project, entry);
    vi.advanceTimersByTime(99);
    expect(entry.pendingFlush).toBeNull();
    vi.advanceTimersByTime(1);
    expect(entry.pendingFlush).not.toBeNull();
    const joined = flushAgentConfig(project);
    entry.agents[0].name = 'same turn';
    entry.revision++;
    await joined;
    expect(writes).toHaveBeenCalledTimes(1);
    expect(read()).toEqual([{ ...row, name: 'same turn' }]);
    expect(entry).toMatchObject({ flushTimer: null, pendingFlush: null, dirty: false });
  });

  it('waits for pending cleanup even if the entry is already clean', async () => {
    const entry = dirty();
    entry.dirty = false;
    const error = new Error('late failure');
    const promise = Promise.reject(error).finally(() => { entry.pendingFlush = null; });
    entry.pendingFlush = { promise, creation: false };
    await expect(flushEntry(project, entry)).rejects.toBe(error);
  });

  it('retires only refused fields and lets a later waiter save the remaining edit', async () => {
    const entry = dirty();
    entry.diskSnapshot = JSON.stringify([row]);
    const error = new Error('refused');
    let expired = false;
    guardedEdit(entry, { prepare: async () => {}, check() { if (expired) throw error; } });
    entry.agents[0].color = 'green';
    entry.revision++;
    recordAgentFieldWriters(entry);
    let observed: string | undefined;
    let later: Promise<void> | undefined;
    vi.spyOn(storage, 'writeStateFileWithBackup').mockImplementationOnce(async (_file, _body, options) => {
      expired = true;
      try { options.precondition!.check(); } finally {
        // Another caller arrives while the refused attempt is still cleaning up.
        observed = entry.agentsById.get(row.id)?.name;
        later = flushEntry(project, entry);
      }
    });
    await expect(flushEntry(project, entry)).rejects.toBe(error);
    await later;
    expect(observed).toBe(row.name);
    expect(read()).toEqual([{ ...row, color: 'green' }]);
    expect(entry.agentsById.get(row.id)).toEqual(read()[0]);
    expect(entry.fieldOwnership).toBeUndefined();
  });

  it('rolls back a prepare refusal before publishing and suppresses automatic retries', async () => {
    const entry = dirty();
    entry.diskSnapshot = JSON.stringify([row]);
    guardedEdit(entry, { prepare: async () => { throw new Error('expired'); }, check() {} });
    await expect(flushEntry(project, entry)).rejects.toThrow('expired');
    expect(entry.agents).toEqual([row]);
    expect(entry).toMatchObject({ dirty: false, flushTimer: null, pendingFlush: null });
    expect(fs.existsSync(primary)).toBe(false);
  });

  it('preserves an invalid external edit and leaves the local change available for retry', async () => {
    const entry = dirty();
    fs.writeFileSync(primary, '{}');
    await expect(flushAgentConfig(project)).rejects.toThrow(/externally changed/);
    expect(entry).toMatchObject({ dirty: true, flushTimer: null, diskSnapshot: '[]' });
    expect(fs.readFileSync(primary, 'utf8')).toBe('{}');
  });

  it('rebuilds the index from the merged snapshot, ignoring unusable external rows', async () => {
    const entry = dirty();
    fs.writeFileSync(primary, JSON.stringify([other, null]));
    await flushAgentConfig(project);
    expect(read()).toEqual([other, row]);
    expect(entry.agentsById.get(other.id)).toBe(entry.agents[0]);
    expect(JSON.parse(entry.diskSnapshot)).toEqual(read());
  });

  it('folds a concurrent external addition into the next revision while preserving its own fence', async () => {
    const entry = dirty();
    fs.writeFileSync(primary, JSON.stringify([other]));
    const write = storage.writeStateFileWithBackup;
    const check = vi.fn();
    const writes = vi.spyOn(storage, 'writeStateFileWithBackup').mockImplementationOnce(async (...args) => {
      guardedEdit(entry, { prepare: async () => {}, check });
      await write(...args);
    });
    await flushAgentConfig(project);
    expect(check).toHaveBeenCalled();
    expect(writes).toHaveBeenCalledTimes(2);
    expect(read(backup)).toEqual([other, row]);
    expect(read()).toEqual([other, { ...row, name: 'guarded' }]);
    expect(entry.agents).toEqual(read());
    expect(entry.agentsById.get(other.id)).toBe(entry.agents[0]);
    expect(entry).toMatchObject({ persistence: [], dirty: false });
  });

  it('freezes the file text before awaiting disk even when callers edit rows in place', async () => {
    const entry = dirty();
    vi.spyOn(files, 'readConfigFileIfPresent').mockImplementationOnce(async () => {
      entry.agents[0].name = 'second';
      entry.revision++;
      return null;
    });
    await flushAgentConfig(project);
    expect(read(backup)).toEqual([row]);
    expect(read()).toEqual([{ ...row, name: 'second' }]);
  });
});

describe('retries and shutdown', () => {
  it('backs off to a 30s cap, bypasses the timer on demand and resets after success', async () => {
    const entry = dirty();
    const load = vi.spyOn(files, 'readConfigFileIfPresent').mockRejectedValue(ioError);
    await expect(flushAgentConfig(project)).rejects.toBe(ioError);
    for (const delay of [250, 1000, 5000, 30000, 30000]) {
      vi.advanceTimersByTime(delay - 1);
      expect(entry.pendingFlush).toBeNull();
      vi.advanceTimersByTime(1);
      await expect(entry.pendingFlush!.promise).rejects.toBe(ioError);
    }
    expect(load).toHaveBeenCalledTimes(6);
    load.mockRestore();
    await flushAgentConfig(project);
    expect(entry).toMatchObject({ dirty: false, flushFailures: 0, flushTimer: null });
    expect(read()).toEqual([row]);
  });

  it('does not let a background retry resurrect an evicted entry', async () => {
    const entry = dirty();
    vi.spyOn(files, 'readConfigFileIfPresent').mockImplementationOnce(async () => {
      configCache.delete(project);
      throw ioError;
    });
    await expect(flushAgentConfig(project)).rejects.toBe(ioError);
    expect(entry.flushTimer).toBeNull();
  });

  it('does not schedule an unscoped retry when a creation hits a transient error', async () => {
    const entry = dirty();
    creation();
    vi.spyOn(files, 'readConfigFileIfPresent').mockRejectedValue(ioError);
    await expect(flushAgentConfig(project)).rejects.toBe(ioError);
    expect(entry).toMatchObject({ dirty: true, flushTimer: null, flushFailures: 0 });
  });

  it('classifies a joined creation by its original scope, with no unscoped retry', async () => {
    const entry = dirty();
    creation();
    vi.spyOn(files, 'readConfigFileIfPresent').mockRejectedValue(ioError);
    const pending = flushAgentConfig(project);
    vi.mocked(git.currentCreationGit).mockReturnValue(undefined);
    const drain = flushAllAgentConfigs();
    await expect(pending).rejects.toBe(ioError);
    await expect(drain).rejects.toMatchObject({
      failures: [{ projectPath: project, kind: 'creation', attempts: 1, error: ioError }],
    });
    expect(entry).toMatchObject({ flushTimer: null, flushBarriers: 0, dirty: true });
  });

  it('aggregates failures, drains newly added projects and resumes only live I/O retries', async () => {
    const stuck = dirty();
    const removed = path.join(project, 'removed');
    const evicted = dirty(removed);
    const allowed = path.join(project, 'allowed');
    const success = dirty(allowed);
    const late = path.join(project, 'late');
    const readFile = files.readConfigFileIfPresent;
    const load = vi.spyOn(files, 'readConfigFileIfPresent').mockImplementation(async file => {
      if (file === primary) {
        scheduleFlush(project, stuck);
        expect(stuck.flushTimer).toBeNull();
        throw ioError;
      }
      if (file === files.agentsConfigPath(removed)) {
        configCache.delete(removed);
        throw ioError;
      }
      if (file === files.agentsConfigPath(allowed)) dirty(late, [other]);
      return readFile(file);
    });
    const error = await flushAllAgentConfigs().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentConfigFlushError);
    expect(error).toMatchObject({
      failures: [
        { projectPath: project, kind: 'io', attempts: 5, error: ioError },
        { projectPath: removed, kind: 'policy', attempts: 1, error: ioError },
      ],
      errors: [ioError, ioError],
    });
    expect(load.mock.calls.filter(([file]) => file === primary)).toHaveLength(5);
    expect(read(files.agentsConfigPath(allowed))).toEqual([row]);
    expect(read(files.agentsConfigPath(late))).toEqual([other]);
    expect(success).toMatchObject({ flushBarriers: 0, dirty: false });
    expect(evicted).toMatchObject({ flushBarriers: 0, flushTimer: null });
    expect(stuck.flushBarriers).toBe(0);
    expect(stuck.flushTimer).not.toBeNull();
    expect(vi.getTimerCount()).toBe(1);
  });
});
