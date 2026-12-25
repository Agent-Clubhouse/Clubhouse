import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { _setRenameSleepForTesting } from '../util/atomic-file';
import * as files from './agents-file';
import { dropCacheEntry, droppedBaselines, inFlightColdWrites } from './agent-config-cache';
import {
  agentConfigGeneration, chatTipUncertainProjects, clearAgentConfigCache, configCache, durableConfigFailure,
  flushAgentConfig, initializeDurableProject, initializeDurableProjects, isChatTipAgentReadUncertain,
  onAgentConfigChanged, projectInitializations, readAgents, readAgentsEntry, setCreationRecovery, writeAgents,
} from './agent-config-store';
import { withHandoffControlAuthority } from './handoff-control-authority';
import { withRemoteManagementAuthority } from './remote-management-authority';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-config-watch', async (original) => ({
  ...await original<typeof import('./agent-config-watch')>(), ensureConfigWatcher: vi.fn(),
}));

// Windows can temporarily lock a real file while the debounce clock is frozen.
const realSetTimeout = globalThis.setTimeout;
let restoreRenameSleep: () => void;
const row = { id: 'a', name: 'Alpha', color: 'blue', createdAt: 'day-one' };
const other = { ...row, id: 'b', name: 'Bravo' };
let project: string;
let primary: string;
let backup: string;
const saved = () => JSON.parse(fs.readFileSync(primary, 'utf8'));

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  restoreRenameSleep = _setRenameSleepForTesting(ms => new Promise(resolve => { realSetTimeout(resolve, ms); }));
  project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'config-store-')));
  primary = files.agentsConfigPath(project);
  backup = files.agentsBackupPath(project);
  fs.mkdirSync(path.dirname(primary));
});

afterEach(() => {
  clearAgentConfigCache();
  chatTipUncertainProjects.clear();
  projectInitializations.clear();
  setCreationRecovery(async () => {});
  vi.useRealTimers();
  restoreRenameSleep();
  vi.restoreAllMocks();
  removeTestTempDirSync(project);
});

describe('mutable disk reads', () => {
  it.each(['{', '{}', '[null, {"id":""}]'])('refuses %s even without a backup and can retry after repair', async raw => {
    fs.writeFileSync(primary, raw);
    await expect(readAgents(project)).rejects.toThrow(/Cannot verify/);
    await expect(writeAgents(project, [other])).rejects.toThrow(/Cannot verify/);
    expect(configCache.has(project)).toBe(false);
    expect(inFlightColdWrites.size).toBe(0);
    expect(fs.readFileSync(primary, 'utf8')).toBe(raw);
    fs.writeFileSync(primary, JSON.stringify([row]));
    expect(await readAgents(project)).toEqual([row]);
  });

  it('distinguishes absent storage, backup-only recovery and a deliberately empty primary', async () => {
    expect(await readAgents(project)).toEqual([]);
    expect(configCache.get(project)?.unfiled).toBe(true);
    clearAgentConfigCache(project);
    fs.writeFileSync(backup, JSON.stringify([row]));
    await expect(readAgents(project)).rejects.toThrow(/Restore saved backup/);
    expect(fs.existsSync(primary)).toBe(false);
    fs.writeFileSync(primary, '[]');
    expect(await readAgents(project)).toEqual([]);
    expect(configCache.get(project)?.unfiled).toBeFalsy();
    expect(fs.readFileSync(backup, 'utf8')).toBe(JSON.stringify([row]));
  });

  it('does not cache absence after the primary disappears during the read', async () => {
    vi.spyOn(files, 'readConfigFileIfPresent').mockImplementationOnce(async (_, uncertain) => {
      uncertain?.();
      return null;
    });
    await expect(readAgents(project)).rejects.toThrow(/Cannot verify/);
    expect(configCache.has(project)).toBe(false);
  });

  it('preserves the known-good backup and retains tip uncertainty beyond a healthy reload', async () => {
    fs.writeFileSync(primary, JSON.stringify([null, row, { id: 5 }]));
    fs.writeFileSync(backup, JSON.stringify([other]));
    expect(await readAgents(project)).toEqual([row]);
    expect(saved()).toEqual([row]);
    expect(fs.readFileSync(backup, 'utf8')).toBe(JSON.stringify([other]));
    expect(configCache.get(project)?.partial).toBe(true);
    clearAgentConfigCache(project);
    await readAgents(project);
    expect(configCache.get(project)?.partial).toBeFalsy();
    expect(isChatTipAgentReadUncertain()).toBe(true);
  });

  it.each([
    { reason: 'duplicate IDs', rows: [row, { ...row, name: 'later' }] },
    { reason: 'orphaned live helper', rows: [{ ...row, parentAgentId: 'gone', disposable: true, pendingTask: 'task' }] },
  ])('persists repair of $reason with the original bytes in the backup', async ({ rows }) => {
    const raw = JSON.stringify(rows);
    fs.writeFileSync(primary, raw);
    const { agents, agentsById } = await readAgentsEntry(project);
    expect(agents).toEqual([row]);
    expect(agentsById.get(row.id)).toBe(agents[0]);
    expect(saved()).toEqual([row]);
    expect(fs.readFileSync(backup, 'utf8')).toBe(raw);
  });

  it('discards verified rows when their file signature no longer matches', async () => {
    fs.writeFileSync(primary, JSON.stringify([row]));
    const signature = await files.agentsFileSignature(project);
    fs.writeFileSync(primary, JSON.stringify([row, other]));
    expect(await readAgents(project, { agents: [row], signature: signature! })).toEqual([row, other]);
  });

  it('shares the winning entry when an older read finishes last', async () => {
    const started = gate(), finish = gate();
    vi.spyOn(files, 'readConfigFileIfPresent').mockImplementationOnce(async () => {
      started.release();
      await finish.wait;
      return null;
    });
    const slow = readAgents(project);
    await started.wait;
    fs.writeFileSync(primary, JSON.stringify([row]));
    const winner = await readAgents(project);
    finish.release();
    expect(await slow).toBe(winner);
    expect(winner).toEqual([row]);
  });

  it('keeps copied helpers linked to the reassigned parent and merges concurrent disk edits', async () => {
    fs.writeFileSync(primary, JSON.stringify([row]));
    await readAgents(project);
    const copy = path.join(project, 'copy');
    const file = files.agentsConfigPath(copy);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const helper = { ...other, parentAgentId: row.id };
    fs.writeFileSync(file, JSON.stringify([row, helper]));
    const [parent, child] = await readAgents(copy);
    expect(parent.id).not.toBe(row.id);
    expect(child.parentAgentId).toBe(parent.id);
    fs.writeFileSync(file, JSON.stringify([row, { ...helper, color: 'green' }]));
    await flushAgentConfig(copy);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([parent, { ...child, color: 'green' }]);
    expect(saved()).toEqual([row]);
  });
});

describe('acceptance and cache invalidation', () => {
  it('installs the index before notifying, even if the private observer throws, and respects deferral', async () => {
    await readAgents(project);
    const origin = Symbol();
    const events: unknown[] = [];
    const off = onAgentConfigChanged((p, source) => events.push([p, source, configCache.get(p)?.agentsById.get('b')]));
    try {
      await writeAgents(project, [other], true, () => {
        events.push('accepted');
        throw new Error('observer');
      }, undefined, undefined, { check() {}, origin });
      expect(events).toEqual(['accepted', [project, origin, other]]);
      expect(configCache.get(project)?.flushTimer).toBeNull();
      expect(fs.existsSync(primary)).toBe(false);
      await flushAgentConfig(project);
      expect(saved()).toEqual([other]);
    } finally { off(); }
  });

  it('clears only the chosen pending timer and invalidates dependent inventories', async () => {
    const second = path.join(project, 'second');
    await writeAgents(project, [row]);
    await writeAgents(second, [other]);
    const generation = agentConfigGeneration();
    clearAgentConfigCache(project);
    expect(agentConfigGeneration()).toBeGreaterThan(generation);
    expect(configCache.has(project)).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await flushAgentConfig(second);
    expect(fs.existsSync(primary)).toBe(false);
    expect(JSON.parse(fs.readFileSync(files.agentsConfigPath(second), 'utf8'))).toEqual([other]);
  });

  it('uses the disk baseline for a cold write and retains it across a watcher drop', async () => {
    fs.writeFileSync(primary, JSON.stringify([row]));
    const local = { ...row, name: 'mine' };
    await writeAgents(project, [local], true);
    fs.writeFileSync(primary, JSON.stringify([{ ...row, color: 'red' }]));
    await flushAgentConfig(project);
    expect(saved()).toEqual([{ ...local, color: 'red' }]);
    const entry = configCache.get(project)!;
    dropCacheEntry(project, entry);
    fs.writeFileSync(primary, JSON.stringify([{ ...local, color: 'yellow' }]));
    await writeAgents(project, [{ ...local, color: 'red', name: 'next' }], true);
    await flushAgentConfig(project);
    expect(saved()).toEqual([{ ...local, name: 'next', color: 'yellow' }]);
    dropCacheEntry(project, configCache.get(project)!);
    await readAgents(project);
    expect(droppedBaselines.has(project)).toBe(false);
  });

  it.each(['clear', 'edit'])('rejects a cold write overtaken by a cache %s', async change => {
    const finish = gate();
    fs.writeFileSync(primary, JSON.stringify([row]));
    vi.spyOn(files, 'readConfigFileIfPresent').mockImplementationOnce(async () => {
      await finish.wait;
      return JSON.stringify([row]);
    });
    const accepted = vi.fn();
    const write = writeAgents(project, [other], true, accepted);
    if (change === 'clear') clearAgentConfigCache(project);
    else (await readAgents(project))[0].name = 'newer';
    finish.release();
    await expect(write).rejects.toThrow(/retry the operation/);
    expect(accepted).not.toHaveBeenCalled();
    expect(inFlightColdWrites.size).toBe(0);
    expect(saved()).toEqual([row]);
  });

  it('checks handoff authority before I/O and caller authority again after loading', async () => {
    const read = vi.spyOn(files, 'readConfigFileIfPresent');
    const deny = () => { throw new Error('revoked'); };
    await expect(withHandoffControlAuthority(deny, () => writeAgents(project, [row]))).rejects.toThrow('revoked');
    expect(read).not.toHaveBeenCalled();
    const check = vi.fn<() => void>(deny).mockImplementationOnce(() => undefined);
    await expect(writeAgents(project, [row], true, undefined, undefined, undefined, { check })).rejects.toThrow('revoked');
    expect(configCache.has(project)).toBe(false);
  });

  it('rolls back an in-place edit when remote authority expires after acceptance', async () => {
    fs.writeFileSync(primary, JSON.stringify([row]));
    let active = true;
    await withRemoteManagementAuthority(() => {
      if (!active) throw new Error('expired');
    }, async () => {
      const agents = await readAgents(project);
      agents[0].name = 'unapproved';
      await expect(writeAgents(project, agents, true, () => { active = false; })).rejects.toThrow('expired');
    });
    expect(await readAgents(project)).toEqual([row]);
    expect(saved()).toEqual([row]);
  });

  it('awaits deferred remote saves and identifies failures at the flush stage', async () => {
    fs.writeFileSync(primary, JSON.stringify([row]));
    await withRemoteManagementAuthority(() => {}, async () => {
      const agents = await readAgents(project);
      agents[0].name = 'remote';
      await writeAgents(project, agents, true);
      expect(saved()).toEqual([{ ...row, name: 'remote' }]);
      const failure = Object.assign(new Error('busy'), { code: 'EBUSY' });
      vi.spyOn(files, 'readConfigFileIfPresent').mockRejectedValueOnce(failure);
      agents[0].name = 'later';
      await expect(writeAgents(project, agents, true)).rejects.toBe(failure);
      expect(durableConfigFailure(failure)).toMatchObject({ stage: 'flush', code: 'EBUSY' });
    });
  });
});

describe('durable initialization', () => {
  it.each([
    [row, null], [{ ...row, sandbox: null }], [row, { ...row, approvalPolicy: 'never' }],
    [row, { ...row, freeAgentMode: true }], [row, { ...row, access: 'full_access' }],
  ].map(rows => ({ rows })))('rejects unsafe rows before normalization and releases waiters for retry ($rows)', async ({ rows }) => {
    fs.writeFileSync(primary, JSON.stringify(rows));
    await expect(initializeDurableProject(project)).rejects.toThrow();
    expect(projectInitializations.has(project)).toBe(false);
    expect(configCache.has(project)).toBe(false);
    expect(saved()).toEqual(rows);
    fs.writeFileSync(primary, JSON.stringify([row]));
    await initializeDurableProject(project);
    expect(configCache.get(project)?.agents).toEqual([row]);
  });

  it('leaves unsaved local edits alone even if the file became unreadable', async () => {
    await writeAgents(project, [row], true);
    fs.writeFileSync(primary, '{');
    await initializeDurableProject(project);
    expect(await readAgents(project)).toEqual([row]);
    expect(fs.readFileSync(primary, 'utf8')).toBe('{');
  });

  it('shares a single initialization through recovery and flushes its edit before resolving', async () => {
    fs.writeFileSync(primary, JSON.stringify([{ ...row, creation: { state: 'creating' } }]));
    const started = gate(), finish = gate();
    const recover = vi.fn(async () => {
      started.release();
      await finish.wait;
      await writeAgents(project, [row], true);
    });
    setCreationRecovery(recover);
    const first = initializeDurableProject(project);
    await started.wait;
    const second = initializeDurableProject(project);
    finish.release();
    await Promise.all([first, second]);
    expect(second).toBe(first);
    expect(saved()).toEqual([row]);
    clearAgentConfigCache(project);
    fs.writeFileSync(primary, JSON.stringify([{ ...row, creation: { state: 'creating' } }]));
    await readAgents(project);
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it('registers all waiters immediately and advances past a slow project at two seconds', async () => {
    const next = path.join(project, 'next');
    fs.mkdirSync(path.dirname(files.agentsConfigPath(next)), { recursive: true });
    fs.writeFileSync(files.agentsConfigPath(next), '[]');
    const finish = gate();
    const signature = vi.spyOn(files, 'agentsFileSignature').mockImplementationOnce(async () => {
      await finish.wait;
      return 'missing';
    });
    const pass = initializeDurableProjects([{ path: project }, { path: next }]);
    const registered = projectInitializations.has(next);
    await vi.advanceTimersByTimeAsync(1999);
    const early = signature.mock.calls.some(([p]) => p === next);
    await vi.advanceTimersByTimeAsync(1);
    const started = signature.mock.calls.some(([p]) => p === next);
    finish.release();
    await pass;
    expect({ registered, early, started }).toEqual({ registered: true, early: false, started: true });
    expect(configCache.get(next)?.agents).toEqual([]);
  });
});
