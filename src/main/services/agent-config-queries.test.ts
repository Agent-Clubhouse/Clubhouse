import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';
import { newCacheEntry } from './agent-config-cache';
import {
  agentsBackupPath, agentsConfigPath, chatTipUncertainProjects, clearAgentConfigCache, configCache,
  ensureConfigWatcher, notifyAgentConfigChanged, onAgentConfigChanged, projectInitializations, readAgents,
} from './agent-config-store';
import {
  getBackupInfo, getDurableConfig, isLoadedDurableAgentId, listDurable, listDurableChecked,
  peekCachedDurableConfig, peekCachedDurableConfigs, peekDurableConfigs, peekDurableConfigsChecked,
  peekDurableConfigsComplete, readDurableRegistrationLease, restoreFromBackup, type DurableRegistrationLease,
} from './agent-config-queries';

vi.mock('fs', async (original) => ({ ...await original<typeof import('fs')>() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-config-watch', async (original) => ({
  ...await original<typeof import('./agent-config-watch')>(), ensureConfigWatcher: vi.fn(),
}));

const row = { id: 'a', name: 'Alpha', color: 'blue', createdAt: 'original' };
const other = { ...row, id: 'b', name: 'Bravo' };
const launch = { forLaunch: true };
const strict = { strict: true };
let project: string;
let primary: string;
let backup: string;
const leases: DurableRegistrationLease[] = [];
function save(records: unknown, file = primary) {
  fs.writeFileSync(file, JSON.stringify(records));
}
function cache(agents: DurableAgentConfig[] = [{ ...row }], dir = project) {
  const entry = newCacheEntry(agents, JSON.stringify(agents), false);
  entry.identity = dir;
  configCache.set(dir, entry);
  return entry;
}

beforeEach(() => {
  project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'config-query-')));
  primary = agentsConfigPath(project);
  backup = agentsBackupPath(project);
  fs.mkdirSync(path.dirname(primary));
});

afterEach(async () => {
  for (const lease of leases.splice(0)) await lease.close();
  clearAgentConfigCache();
  chatTipUncertainProjects.clear();
  projectInitializations.clear();
  vi.restoreAllMocks();
  removeTestTempDirSync(project);
});

describe('passive inventories', () => {
  it('waits for initialization and returns an independent list of all saved roles, including history', async () => {
    let release!: () => void;
    projectInitializations.set(project, new Promise<void>(resolve => { release = resolve; }));
    const entry = cache([]);
    const pending = listDurable(project);
    await new Promise(resolve => setImmediate(resolve));
    const before = vi.mocked(ensureConfigWatcher).mock.calls.length;
    const helper = { ...other, parentAgentId: row.id, parentProjectPath: path.join(project, 'parent') };
    const disposed = { ...other, id: 'history', disposedAt: 'yesterday', parentAgentId: 'gone' };
    entry.agents = [row, helper, disposed];
    release();
    const list = await pending;
    expect(before).toBe(0);
    expect(list).toEqual([row, helper, disposed]);
    list.pop();
    expect(entry.agents).toHaveLength(3);
    expect(ensureConfigWatcher).toHaveBeenCalledWith(project);
  });

  it('distinguishes an unavailable project, a new project, and a cached first edit', async () => {
    expect(await peekDurableConfigsChecked(path.join(project, 'missing'))).toEqual({ agents: [], readable: false });
    expect(await listDurableChecked(project)).toEqual({ agents: [], source: 'none' });
    expect(await peekDurableConfigsComplete(project)).toEqual({ agents: [], complete: true });
    const entry = cache([]);
    entry.unfiled = true;
    expect((await listDurableChecked(project)).source).toBe('none');
    entry.revision++;
    expect((await listDurableChecked(project)).source).toBe('cache');
    entry.partial = true;
    expect(await peekDurableConfigsComplete(project)).toEqual({ agents: [], complete: false });
  });

  it('uses surviving primary rows ahead of backup without certifying missing agents or repairing the file', async () => {
    save([null, row]);
    save([other], backup);
    expect(await listDurableChecked(project)).toEqual({ agents: [row], source: 'uncertain' });
    expect(chatTipUncertainProjects.has(project)).toBe(true);
    expect(await peekDurableConfigsChecked(project)).toEqual({ agents: [row], readable: true });
    expect(await peekDurableConfigsComplete(project)).toEqual({ agents: [row], complete: false });
    expect(await peekDurableConfigsChecked(project, strict)).toEqual({ agents: [], readable: false });
    expect(configCache.has(project)).toBe(false);
    expect(JSON.parse(fs.readFileSync(primary, 'utf8'))).toEqual([null, row]);
  });

  it('shows backup-only records passively, never using them for strict reads or launch', async () => {
    save([row], backup);
    expect(await peekDurableConfigs(project)).toEqual([row]);
    expect(chatTipUncertainProjects.has(project)).toBe(true);
    expect(await getDurableConfig(project, row.id)).toEqual(row);
    expect(await getDurableConfig(project, other.id)).toBeNull();
    await expect(getDurableConfig(project, row.id, launch)).rejects.toThrow(/Cannot verify/);
    expect(await peekDurableConfigsChecked(project, strict)).toEqual({ agents: [], readable: false });
    expect(await getBackupInfo(project)).toEqual({ backupAgents: [row], currentCount: 0, recoveryRequired: true });
    expect(fs.existsSync(primary)).toBe(false);
    expect(configCache.size).toBe(0);
  });

  it('distinguishes a damaged primary from an intentional empty list even with a populated backup', async () => {
    fs.writeFileSync(primary, '{');
    expect(await peekDurableConfigsChecked(project)).toEqual({ agents: [], readable: false });
    save([other], backup);
    expect(await listDurableChecked(project)).toEqual({ agents: [other], source: 'uncertain' });
    save([]);
    expect(await listDurableChecked(project)).toEqual({ agents: [], source: 'primary' });
    expect(await peekDurableConfigs(project)).toEqual([]);
    expect(await getDurableConfig(project, row.id, launch)).toBeNull();
  });

  it('bypasses a healthy cache for strict reads and refuses local orphans but accepts cross-project parents', async () => {
    cache();
    const orphan = { ...other, parentAgentId: 'elsewhere' };
    save([orphan]);
    expect(await peekDurableConfigsChecked(project)).toEqual({ agents: [row], readable: true });
    expect(await peekDurableConfigsChecked(project, strict)).toEqual({ agents: [], readable: false });
    const linked = { ...orphan, parentProjectPath: path.join(project, 'other') };
    save([linked]);
    expect(await peekDurableConfigsChecked(project, strict)).toEqual({ agents: [linked], readable: true });
  });
});

describe('backup offers and user-initiated restoration', () => {
  it.each([
    { issue: 'duplicate ids', rows: [row, row] },
    { issue: 'invalid policy', rows: [{ ...row, sandbox: null }] },
    { issue: 'partial records', rows: [row, null] },
  ])('refuses to offer a backup with $issue for a corrupt primary', async ({ rows }) => {
    fs.writeFileSync(primary, '{');
    save(rows, backup);
    expect(await getBackupInfo(project)).toEqual({ backupAgents: [], currentCount: 0, recoveryRequired: true });
    await expect(restoreFromBackup(project)).rejects.toThrow(/No valid backup/);
    expect(fs.readFileSync(primary, 'utf8')).toBe('{');
  });

  it('will not offer or restore over local changes or an in-flight flush', async () => {
    save([row], backup);
    const entry = cache([]);
    entry.dirty = true;
    expect(await getBackupInfo(project)).toBeNull();
    await expect(restoreFromBackup(project)).rejects.toThrow(/unsaved changes/);
    entry.dirty = false;
    entry.pendingFlush = { promise: Promise.resolve(), creation: false };
    expect(await getBackupInfo(project)).toBeNull();
    await expect(restoreFromBackup(project)).rejects.toThrow(/unsaved changes/);
    expect(fs.existsSync(primary)).toBe(false);
  });

  it('replaces a corrupt primary, preserves backup bytes and notifies after cache replacement', async () => {
    cache([other]);
    fs.writeFileSync(primary, '{');
    save([row], backup);
    const seen: unknown[] = [];
    const off = onAgentConfigChanged(p => seen.push([p, peekCachedDurableConfig(p, row.id)]));
    try {
      expect(await restoreFromBackup(project)).toEqual({ agents: [row], restoredCount: 1 });
      expect(seen).toEqual([[project, row]]);
      expect(JSON.parse(fs.readFileSync(primary, 'utf8'))).toEqual([row]);
      expect(fs.readFileSync(backup, 'utf8')).toBe(JSON.stringify([row]));
    } finally { off(); }
  });

  it('adds only missing agents, reassigning a foreign id and durably saving before returning', async () => {
    const foreign = path.join(project, 'foreign');
    fs.mkdirSync(path.dirname(agentsConfigPath(foreign)), { recursive: true });
    save([other], agentsConfigPath(foreign));
    await readAgents(foreign);
    save([row]);
    const older = { ...row, name: 'stale' };
    save([older], backup);
    expect(await getBackupInfo(project)).toBeNull();
    save([older, other], backup);
    expect(await getBackupInfo(project)).toEqual({ backupAgents: [older, other], currentCount: 1 });
    const result = await restoreFromBackup(project);
    expect(result.restoredCount).toBe(1);
    expect(result.agents).toEqual([row, { ...other, id: expect.not.stringMatching(/^b$/) }]);
    expect(JSON.parse(fs.readFileSync(primary, 'utf8'))).toEqual(result.agents);
    expect(await getDurableConfig(foreign, other.id)).toEqual(other);
  });
});

describe('launch verification', () => {
  it.each([
    { reason: 'duplicate target', rows: [row, row] }, { reason: 'invalid sibling', rows: [row, null] },
    { reason: 'invalid sandbox', rows: [{ ...row, sandbox: 'invalid' }] },
  ])('rejects a primary with $reason even when a valid backup exists', async ({ rows }) => {
    save(rows);
    save([row], backup);
    await expect(getDurableConfig(project, row.id, launch)).rejects.toThrow(/Cannot verify/);
  });

  it.each([{ sandbox: 'read-only' }, { approvalPolicy: 'never' }])('rejects changed execution settings on disk ($0)', async policy => {
    cache();
    save([{ ...row, ...policy }]);
    expect(await getDurableConfig(project, row.id)).toEqual(row);
    await expect(getDurableConfig(project, row.id, launch)).rejects.toThrow(/changed/);
  });

  it('uses a validated pending record instead of stale disk and still refuses unknown policies', async () => {
    save([row]);
    const updated = { ...row, name: 'pending' };
    const entry = cache([updated]);
    entry.pendingFlush = { promise: Promise.resolve(), creation: false };
    expect(await getDurableConfig(project, row.id, launch)).toEqual(updated);
    entry.pendingFlush = null;
    entry.dirty = true;
    Object.assign(updated, { sandbox: 'invalid' });
    await expect(getDurableConfig(project, row.id, launch)).rejects.toThrow(/Unknown sandbox/);
  });
});

describe('synchronous cache observations', () => {
  function loaded() {
    const snapshot = peekCachedDurableConfigs(project);
    if (snapshot.state !== 'loaded') throw new Error('Expected cached records');
    return snapshot;
  }

  it('rejects relative, NUL and oversized scopes without loading a valid absolute path', () => {
    const limit = project.padEnd(4096, 'x');
    for (const invalid of ['relative', project + '\0', limit + 'x']) {
      expect(() => peekCachedDurableConfigs(invalid)).toThrow(/Invalid registered cache scope/);
    }
    expect(peekCachedDurableConfigs(limit).state).toBe('unloaded');
    expect(configCache.size).toBe(0);
    expect(ensureConfigWatcher).not.toHaveBeenCalled();
  });

  it('isolates nested data and permanently retires observations of in-place changes', () => {
    const agent = { ...row, mcpIds: ['one'] };
    const entry = cache([agent]);
    const snapshot = loaded();
    const single = peekCachedDurableConfig(project, row.id);
    expect(snapshot.current()).toBe(true);
    agent.mcpIds.push('two');
    expect(snapshot.agents[0].mcpIds).toEqual(['one']);
    expect(single?.mcpIds).toEqual(['one']);
    expect(snapshot.current()).toBe(false);
    agent.mcpIds.pop();
    expect(snapshot.current()).toBe(false);
    expect(snapshot.sameEntry()).toBe(true);
    const revised = loaded();
    entry.revision++;
    expect(revised.current()).toBe(false);
    entry.identity = 'replaced';
    expect(snapshot.sameEntry()).toBe(false);
    entry.identity = project;
    expect(snapshot.sameEntry()).toBe(false);
  });

  it('separates project-scoped lookups from global ID presence and generation invalidation', () => {
    const elsewhere = path.join(project, 'elsewhere');
    cache([row], elsewhere);
    expect(isLoadedDurableAgentId(row.id)).toBe(true);
    expect(isLoadedDurableAgentId(other.id)).toBe(false);
    expect(peekCachedDurableConfig(project, row.id)).toBeNull();
    cache([other]);
    const snapshot = loaded();
    notifyAgentConfigChanged(elsewhere);
    expect(snapshot.current()).toBe(false);
    expect(snapshot.sameEntry()).toBe(true);
  });

  it('admits exactly 5,000 agents or 4 MiB of UTF-8 and never truncates excess data', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({ ...row, id: String(i) }));
    cache(rows);
    expect(loaded().agents).toHaveLength(5000);
    rows.push(other);
    expect(peekCachedDurableConfigs(project)).toEqual({ state: 'too_large' });
    const agent = { ...row, name: 'é' };
    agent.name += 'x'.repeat(4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify([agent])));
    cache([agent]);
    expect(loaded().agents[0].name.length).toBe(agent.name.length);
    agent.name += 'x';
    expect(peekCachedDurableConfigs(project)).toEqual({ state: 'too_large' });
  });
});

describe('registration leases', () => {
  async function acquire() {
    const lease = await readDurableRegistrationLease(project, row.id, row.createdAt, a => a.color === row.color);
    if (lease) leases.push(lease);
    return lease;
  }

  it.each([
    { disposedAt: 'yesterday' }, { createdAt: 'replacement' }, { color: 'red' },
    { name: '' }, { parentAgentId: 'orphan' }, { worktreePath: 42 },
  ])('refuses invalid or different primary registrations ($0)', async change => {
    save([{ ...row, ...change }]);
    save([row], backup);
    expect(await acquire()).toBeNull();
    expect(configCache.size).toBe(0);
  });

  it.each([{ disposedAt: 'now' }, { color: 'red' }, { createdAt: 'new' }])('checks the pending local registration at acquisition ($0)', async change => {
    save([row]);
    cache([{ ...row, ...change }]).dirty = true;
    expect(await acquire()).toBeNull();
  });

  it('remembers a local removal between calls even if the same id is promptly restored', async () => {
    save([row]);
    const lease = await acquire();
    expect(lease?.isCurrent()).toBe(true);
    cache([]);
    notifyAgentConfigChanged(project);
    cache();
    expect(lease?.isCurrent()).toBe(false);
  });

  it('rechecks current bytes, latches read failures and supports idempotent closure', async () => {
    save([row]);
    const lease = await acquire();
    save([other, row]);
    expect(lease?.isCurrent()).toBe(true);
    fs.writeFileSync(primary, '{');
    expect(lease?.isCurrent()).toBe(false);
    save([row]);
    expect(lease?.isCurrent()).toBe(false);
    const fresh = await acquire();
    expect(fresh?.isCurrent()).toBe(true);
    await fresh?.close();
    await fresh?.close();
    expect(fresh?.isCurrent()).toBe(false);
  });

  it('retries one path identity mismatch but never trusts a repeatedly displaced descriptor', async () => {
    save([row]);
    const lease = await acquire();
    expect(lease?.isCurrent()).toBe(true);
    // Simulate a concurrent rename at stat time without replacing an open file on Windows.
    const stat = fs.statSync;
    let mismatches = 1;
    vi.spyOn(fs, 'statSync').mockImplementation(((file, options) => {
      const result = stat(file, options);
      if (file === primary && mismatches > 0) {
        mismatches--;
        return Object.assign(result, { ino: -1n });
      }
      return result;
    }) as typeof fs.statSync);
    expect(lease?.isCurrent()).toBe(true);
    expect(mismatches).toBe(0);
    mismatches = 2;
    expect(lease?.isCurrent()).toBe(false);
    expect(mismatches).toBe(0);
    expect(lease?.isCurrent()).toBe(false);
  });
});
