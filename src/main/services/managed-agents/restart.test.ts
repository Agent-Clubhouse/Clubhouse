import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../../shared/types';
import { BUILTINS_SEED_BUDGET_MS, buildBuiltinsSeed, copyBuiltinsSeed, removeBuiltinsSeed } from '../../../../test/managed-builtins-seed';

const state = vi.hoisted(() => ({
  agents: new Map<string, DurableAgentConfig>(), running: new Set<string>(),
  runtimes: new Map<string, { kind: 'chat'; getState(): string }>(),
  /** False models a cache entry the agents.json watcher dropped: peeks miss, launch reads still see disk (#4728). */
  cacheLoaded: true,
}));
const spawnAgent = vi.hoisted(() => vi.fn(async ({ agentId }: { agentId: string }) => {
  state.runtimes.set(agentId, { kind: 'chat', getState: () => 'idle' });
  state.running.add(agentId);
}));
const killAgent = vi.hoisted(() => vi.fn(async (agentId: string, ..._rest: unknown[]) => { state.running.delete(agentId); }));

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/tmp' } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
// A retired built-in for the D99 test below: none ships now (#3958).
vi.mock('./builtins', async (importOriginal) =>
  (await import('../../../../test/retired-builtins-fixture')).withRetiredBuiltins(await importOriginal()));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
vi.mock('../project-store', () => ({ peekProjects: async () => [], projectRegistryMutationState: () => ({ generation: 0, pending: false }) }));
vi.mock('../agent-config', () => ({
  agentConfigGeneration: () => 0,
  peekCachedDurableConfig: (_p: string, id: string) => state.cacheLoaded ? structuredClone(state.agents.get(id) ?? null) : null,
  initializeDurableProject: async () => { state.cacheLoaded = true; },
  getDurableConfig: async (_p: string, id: string) => state.agents.get(id) ?? null,
  peekDurableConfigs: async () => [...state.agents.values()],
  setManagedSetup: async () => undefined,
}));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: (id: string) => state.running.has(id) ? state.runtimes.get(id) : undefined }));
vi.mock('../pty-manager', () => ({ getLastActivity: () => null, processIdentity: () => undefined }));
const deliver = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
vi.mock('./delivery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./delivery')>()),
  deliverManagedSetup: deliver,
}));
const queueExcludes = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./git-excludes', () => ({ queueManagedExcludes: queueExcludes }));
vi.mock('../agent-system', () => ({
  resolveOrchestrator: async (_p: string, cli?: string) => ({ id: cli ?? 'claude-code' }),
  isAgentRunning: (id: string) => state.running.has(id),
  killAgent,
  spawnAgent,
}));

import { deliverForSpawn, forgetDelivery, recordMcpStartProblems, restartManagedAgent, statusFor } from './index';
import type { OrchestratorProvider } from '../../orchestrators/types';
import * as agentConfig from '../agent-config';
import { agentRegistry } from '../agent-registry';

function add(id: string, managed: boolean): void {
  state.runtimes.set(id, { kind: 'chat', getState: () => 'idle' });
  agentRegistry.register(id, { projectPath: '/p', orchestrator: 'claude-code', runtime: 'chat' });
  state.agents.set(id, {
    id, name: id, color: 'indigo', createdAt: '', worktreePath: `/w/${id}`,
    ...(managed && { managed: { version: 1, blocks: [], skills: [], mcps: [] } }),
  });
}

let receiptRoot: string;
// Installing the built-ins is dozens of fsync'd writes (slow on hosted Windows): once per file, copied per test.
let seed: string;
beforeAll(async () => { seed = await buildBuiltinsSeed('managed-restart'); }, BUILTINS_SEED_BUDGET_MS);
afterAll(() => { removeBuiltinsSeed(seed); });

beforeEach(async () => {
  state.agents.clear();
  state.running.clear();
  state.runtimes.clear();
  state.cacheLoaded = true;
  spawnAgent.mockClear();
  killAgent.mockClear();
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createAssetCatalogStore } = await import('../asset-catalog/store');
  const { createManagedStateStore } = await import('./state-store');
  const { createManagedAgentsService } = await import('./service');
  const { _setManagedAgentsForTesting } = await import('./index');
  const { _resetSettingsAuditForTesting } = await import('../settings-audit');
  receiptRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-restart-'));
  _resetSettingsAuditForTesting(false);
  copyBuiltinsSeed(seed, receiptRoot);
  _setManagedAgentsForTesting(createManagedAgentsService({
    catalog: createAssetCatalogStore({ dir: path.join(receiptRoot, 'catalog') }),
    state: createManagedStateStore(path.join(receiptRoot, 'managed')),
    listProjects: async () => [],
    listAgents: async () => [],
    getAgent: async (_p, id) => state.agents.get(id) ?? null,
    setManagedSetup: async () => undefined,
    isRunning: (id) => state.running.has(id),
  }));
});

afterEach(async () => {
  for (const id of state.agents.keys()) agentRegistry.untrack(id);
  (await import('./index'))._setManagedAgentsForTesting(null);
  (await import('node:fs')).rmSync(receiptRoot, { recursive: true, force: true });
});

describe('built-in skill status (#3517)', () => {
  it('exposes current applicability and only a successful current running delivery', async () => {
    const { managedAgents } = await import('./index');
    const { setGrantedSkills, resolveManagedSetup, setupFingerprint } = await import('./delivery');
    const { delivered, failedDeliveries } = await import('./delivery-records');
    const { PREPARE_HANDOFF_SKILL_ID } = await import('../../../shared/managed-agents-types');
    const { notifyToolGateChange } = await import('../clubhouse-mcp/orchestration-gate');
    const { broadcastToAllWindows } = await import('../../util/ipc-broadcast');
    const { IPC } = await import('../../../shared/ipc-channels');
    let holds = true;
    const stop = setGrantedSkills(() => holds ? [PREPARE_HANDOFF_SKILL_ID] : []);
    try {
      add('handoff', true);
      const agent = state.agents.get('handoff')!;
      const svc = managedAgents();
      await svc.ensureBuiltins();
      const expected = { id: PREPARE_HANDOFF_SKILL_ID, name: 'Prepare handoff' };
      expect((await statusFor('/p', agent.id)).builtinSkills).toEqual([expected]);
      state.running.add(agent.id);
      expect((await statusFor('/p', agent.id)).builtinSkills).toEqual([expected]);
      const record = { ...setupFingerprint(agent, await resolveManagedSetup(svc, agent.managed!, agent)), deliveredSkillIds: [PREPARE_HANDOFF_SKILL_ID] };
      delivered.set(agent.id, record);
      expect(await statusFor('/p', agent.id)).toMatchObject({ builtinSkills: [{ ...expected, deliveredAt: record.deliveredAt }], deliveredSkillIds: [PREPARE_HANDOFF_SKILL_ID] });
      agent.model = 'changed';
      expect(await statusFor('/p', agent.id)).toMatchObject({ builtinSkills: [expected], deliveredSkillIds: [] });
      delete agent.model;
      failedDeliveries.set(agent.id, 'failed');
      expect((await statusFor('/p', agent.id)).builtinSkills).toEqual([expected]);
      failedDeliveries.delete(agent.id);
      state.running.delete(agent.id);
      expect((await statusFor('/p', agent.id)).builtinSkills).toEqual([expected]);
      holds = false;
      expect((await statusFor('/p', agent.id)).builtinSkills).toEqual([]);
      vi.mocked(broadcastToAllWindows).mockClear();
      notifyToolGateChange(agent.id);
      expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.MANAGED.CHANGED);
      delete agent.managed;
      expect((await statusFor('/p', agent.id)).builtinSkills ?? []).toEqual([]);
    } finally { stop(); forgetDelivery('handoff'); }
  });
});

describe('restartManagedAgent', () => {
  it('verifies strictly before the first target read or lifecycle effect (#3686)', async () => {
    add('worker', true);
    state.running.add('worker');
    let ordinary = false;
    const read = vi.spyOn(agentConfig, 'getDurableConfig').mockImplementation(async (_p, id, options) => {
      if (options?.forLaunch) throw new Error('Cannot verify the saved execution policy');
      ordinary = true;
      return state.agents.get(id) ?? null;
    });
    try {
      await expect(restartManagedAgent('/p', 'worker')).rejects.toThrow('Cannot verify');
      expect(ordinary).toBe(false);
      expect(killAgent).not.toHaveBeenCalled();
      expect(spawnAgent).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
  });

  it('refuses an agent that isn\'t managed, even when it is running', async () => {
    add('plain', false);
    state.running.add('plain');
    await expect(restartManagedAgent('/p', 'plain')).rejects.toMatchObject({ code: 'not_managed' });
    expect(killAgent).not.toHaveBeenCalled();
  });

  it('still refuses a real non-managed agent when the settings cache was dropped (#4781)', async () => {
    add('plain-dropped', false);
    state.running.add('plain-dropped');
    state.cacheLoaded = false;
    await expect(restartManagedAgent('/p', 'plain-dropped')).rejects.toMatchObject({ code: 'not_managed' });
    expect(killAgent).not.toHaveBeenCalled();
    expect(spawnAgent).not.toHaveBeenCalled();
  });

  it('never starts a sleeping agent', async () => {
    add('sleepy', true);
    await expect(restartManagedAgent('/p', 'sleepy')).rejects.toThrow(/isn't running/);
    expect(spawnAgent).not.toHaveBeenCalled();
  });

  it('stops and starts a running managed agent', async () => {
    add('worker', true);
    state.running.add('worker');
    await restartManagedAgent('/p', 'worker', { fresh: true });
    expect(killAgent).toHaveBeenCalledTimes(1);
    expect(spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'worker', resume: false }));
  });

  it('restarts a running managed agent whose settings cache was dropped (#4728)', async () => {
    add('dropped', true);
    state.running.add('dropped');
    state.cacheLoaded = false;
    await expect(restartManagedAgent('/p', 'dropped', { fresh: true })).resolves.toMatchObject({ resumed: false });
    expect(killAgent).toHaveBeenCalledTimes(1);
    expect(spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'dropped', resume: false }));
  });

  it('prepares again when the cache is dropped before the stop, stopping only once (#4728)', async () => {
    add('again', true);
    state.running.add('again');
    killAgent.mockImplementationOnce(async (_id: string, ...rest: unknown[]) => {
      state.cacheLoaded = false;
      (rest[3] as { beforeStop?: () => void } | undefined)?.beforeStop?.();
      throw new Error('a refused fence must not reach the stop');
    });
    await expect(restartManagedAgent('/p', 'again', { fresh: true })).resolves.toMatchObject({ resumed: false });
    expect(killAgent).toHaveBeenCalledTimes(2);
    expect(state.running.has('again')).toBe(true);
    expect(spawnAgent).toHaveBeenCalledTimes(1);
  });

  it('a refusal says why, through the restart receipt (#4728)', async () => {
    add('unmanaged-later', true);
    state.running.add('unmanaged-later');
    killAgent.mockImplementationOnce(async (id: string) => {
      state.running.delete(id);
      delete state.agents.get(id)!.managed;
    });
    const error = await restartManagedAgent('/p', 'unmanaged-later', { fresh: true }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'not_managed' });
    expect((error as Error).message).toMatch(/^Managed restart failed\. unmanaged-later is no longer Clubhouse managed in its saved settings\. No new runtime was started\. Inspect its lifecycle receipt/);
    expect(spawnAgent).not.toHaveBeenCalled();
  });

  /** Authorization whose refresh after the stop runs `atStart`: the last step before the start fence. */
  const authorizeThen = (atStart: () => void) => {
    let calls = 0;
    return async () => {
      const call = ++calls;
      return Object.assign(() => {}, { refresh: async () => { if (call === 2) atStart(); } });
    };
  };

  it('a cache reload of the same saved config between the stop and the start is not a change (#4619)', async () => {
    add('reload', true);
    // In-memory only shape: a key holding undefined, which agents.json can't store.
    state.agents.get('reload')!.model = undefined;
    state.running.add('reload');
    // The agents.json watcher dropped the cache; the fence's read comes from disk.
    const authorize = authorizeThen(() => state.agents.set('reload', JSON.parse(JSON.stringify(state.agents.get('reload')))));
    await expect(restartManagedAgent('/p', 'reload', { fresh: true, authorize })).resolves.toMatchObject({ resumed: false });
    expect(spawnAgent).toHaveBeenCalledTimes(1);
  });

  it('a real config change between the stop and the start still refuses the start', async () => {
    add('changed', true);
    state.running.add('changed');
    const authorize = authorizeThen(() => state.agents.set('changed', { ...state.agents.get('changed')!, model: 'another-model' }));
    await expect(restartManagedAgent('/p', 'changed', { fresh: true, authorize })).rejects.toThrow(/Managed restart failed|pinned managed configuration/);
    expect(spawnAgent).not.toHaveBeenCalled();
  });

  it('does not replace the original runtime identity while waiting for its turn', async () => {
    add('waiting', true);
    state.running.add('waiting');
    let entered!: () => void;
    const atWait = new Promise<void>((resolve) => { entered = resolve; });
    state.runtimes.set('waiting', { kind: 'chat', getState: () => { entered(); return 'running'; } });
    vi.useFakeTimers();
    try {
      const restart = restartManagedAgent('/p', 'waiting', { whenTurnEnds: true });
      const observed = restart.then(() => undefined, (error: unknown) => error);
      await Promise.race([atWait, observed.then(() => { throw new Error('Restart ended before waiting for its turn'); })]);
      state.runtimes.set('waiting', { kind: 'chat', getState: () => 'idle' });
      await vi.advanceTimersByTimeAsync(2000);
      expect(await observed).toMatchObject({ message: expect.stringContaining('Managed restart failed') });
      expect(killAgent).not.toHaveBeenCalled();
      expect(spawnAgent).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each(['authorize', 'stop'] as const)('waits out a turn that starts during %s instead of cutting it off (#2855)', async (when) => {
    add('busy', true);
    state.running.add('busy');
    let turn = 'idle';
    let authorizations = 0;
    state.runtimes.set('busy', { kind: 'chat', getState: () => turn });
    // As the real killAgent does: the fence runs synchronously right before the stop.
    killAgent.mockImplementation(async (agentId: string, ...rest: unknown[]) => {
      const opts = rest[3] as { beforeStop?: () => void } | undefined;
      if (when === 'stop' && authorizations === 1) turn = 'running';
      opts?.beforeStop?.();
      state.running.delete(agentId);
    });
    const authorize = async () => {
      if (++authorizations === 1 && when === 'authorize') turn = 'running';
      return Object.assign(() => {}, { refresh: async () => {} });
    };
    // Barriers, not tick counts: the receipt and config reads are real file I/O, slow on Windows runners.
    // Real setImmediate lets that I/O finish; only the restart's own timers are fake.
    const until = async (done: () => boolean, what: string) => {
      const deadline = performance.now() + 15_000;
      while (!done()) {
        if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    try {
      let settled = false;
      const observed = restartManagedAgent('/p', 'busy', { whenTurnEnds: true, authorize }).then((r) => r, (e: unknown) => e)
        .finally(() => { settled = true; });
      // The turn started, the stop fence refused, and the restart is parked in its next turn-end poll.
      await until(() => settled || (authorizations >= 1 && turn === 'running' && vi.getTimerCount() > 0), 'the restart to wait again');
      expect(settled).toBe(false);
      // The turn is still running: nothing was stopped, started or recorded as completed.
      expect(state.running.has('busy')).toBe(true);
      expect(spawnAgent).not.toHaveBeenCalled();
      expect(await (await import('./index')).managedAgents().latestRestartReceipt('busy')).toMatchObject({ outcome: 'requested' });
      turn = 'idle';
      await vi.advanceTimersByTimeAsync(2000);
      await until(() => settled, 'the restart after the turn ended');
      expect(await observed).toEqual({ resumed: false, noSession: true });
      expect(spawnAgent).toHaveBeenCalledTimes(1);
      expect(await (await import('./index')).managedAgents().latestRestartReceipt('busy')).toMatchObject({ outcome: 'completed' });
    } finally {
      vi.useRealTimers();
      killAgent.mockImplementation(async (agentId: string) => { state.running.delete(agentId); });
    }
  });
});

describe('restart outcome (#2819)', () => {
  it('says when there was no conversation to resume', async () => {
    add('fresh-one', true);
    state.running.add('fresh-one');
    expect(await restartManagedAgent('/p', 'fresh-one')).toEqual({ resumed: false, noSession: true });
  });

  it('resumes when there is a session, and asking for fresh is not a surprise', async () => {
    add('resumer', true);
    state.agents.get('resumer')!.lastSessionId = 's1';
    state.running.add('resumer');
    expect(await restartManagedAgent('/p', 'resumer')).toEqual({ resumed: true });
    expect(await restartManagedAgent('/p', 'resumer', { fresh: true })).toEqual({ resumed: false });
  });
});

describe('delivery failure status (#2819)', () => {
  const provider = { id: 'claude-code', conventions: { configDir: '.claude', skillsDir: 'skills', mcpConfigFile: '.mcp.json', localSettingsFile: 'settings.local.json' } } as unknown as OrchestratorProvider;

  it('reports a failed delivery as waiting with the reason until a delivery succeeds', async () => {
    add('broken', true);
    state.running.add('broken');
    deliver.mockRejectedValueOnce(new Error('disk full'));
    await expect(deliverForSpawn('/p', state.agents.get('broken')!, provider)).rejects.toThrow('disk full');
    expect(await statusFor('/p', 'broken')).toMatchObject({
      waiting: true, deliveryFailed: 'disk full', changes: ["Setup couldn't be written: disk full"],
    });
    deliver.mockResolvedValueOnce(null);
    await deliverForSpawn('/p', state.agents.get('broken')!, provider);
    expect(await statusFor('/p', 'broken')).toMatchObject({ waiting: false });
    expect((await statusFor('/p', 'broken')).deliveryFailed).toBeUndefined();
  });
});

describe('a retired built-in swapped for its copy while the agent runs (D99)', () => {
  it('shows no changes waiting: the copy delivers the same text', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { createAssetCatalogStore, installBuiltinAsset } = await import('../asset-catalog/store');
    const { createManagedStateStore } = await import('./state-store');
    const { createManagedAgentsService } = await import('./service');
    const { _setManagedAgentsForTesting, followRemappedSetup } = await import('./index');
    const { _resetSettingsAuditForTesting, withSettingsSurface } = await import('../settings-audit');
    const { builtinParts } = await import('./builtins');
    const { RETIRED_BLOCK_ID } = await import('../../../../test/retired-builtins-fixture');
    const { CLUBHOUSE_MCP_PART_ID } = await import('../../../shared/managed-agents-types');
    const actual = await vi.importActual<typeof import('./delivery')>('./delivery');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-retired-running-'));
    _resetSettingsAuditForTesting(false);
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
    // As an earlier version left it: the retired built-ins installed too.
    await withSettingsSurface('system', undefined, async () => {
      for (const p of builtinParts()) await installBuiltinAsset(catalog, { assetId: p.id, kind: p.kind, name: p.name, builtinId: p.id, expectedRevision: 0, payload: p.payload });
    });
    const svc = createManagedAgentsService({
      catalog,
      state: createManagedStateStore(path.join(root, 'managed')),
      listProjects: async () => [{ path: '/p', name: 'p' }],
      listAgents: async () => [...state.agents.values()],
      getAgent: async (_p, id) => state.agents.get(id) ?? null,
      setManagedSetup: async (_p, id, setup) => { const a = state.agents.get(id)!; if (setup) a.managed = setup; else delete a.managed; },
      isRunning: (id) => state.running.has(id),
      onSetupRemapped: (_p, a, before, after) => followRemappedSetup(a, before, after),
    });
    _setManagedAgentsForTesting(svc);
    try {
      const provider = { id: 'claude-code', conventions: { configDir: '.claude', skillsDir: 'skills', mcpConfigFile: '.mcp.json', legacyInstructionsFile: 'CLAUDE.md', localSettingsFile: 'settings.local.json' }, writeInstructions: async () => {} } as unknown as OrchestratorProvider;
      const worktreePath = path.join(root, 'wt');
      fs.mkdirSync(worktreePath);
      state.agents.set('pm', { id: 'pm', name: 'pm', color: 'indigo', createdAt: '', worktreePath, managed: { version: 1, blocks: [RETIRED_BLOCK_ID], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] } });
      state.running.add('pm');
      deliver.mockImplementationOnce(actual.deliverManagedSetup as never);
      await deliverForSpawn('/p', state.agents.get('pm')!, provider);
      expect(await statusFor('/p', 'pm')).toMatchObject({ waiting: false });
      await svc.ensureBuiltins();
      expect(state.agents.get('pm')!.managed!.blocks[0]).not.toBe(RETIRED_BLOCK_ID);
      expect(await statusFor('/p', 'pm')).toMatchObject({ waiting: false, changes: [] });
    } finally {
      _setManagedAgentsForTesting(null);
      fs.rmSync(root, { recursive: true, force: true });
    }
    // Installs every built-in twice on a real catalog: slow on a loaded machine.
  }, 20_000); // installs every built-in twice into a real on-disk catalog
});

describe('a setup saved before the Clubhouse MCP part was required (D69)', () => {
  const provider = { id: 'claude-code', conventions: { configDir: '.claude', skillsDir: 'skills', mcpConfigFile: '.mcp.json', legacyInstructionsFile: 'CLAUDE.md', localSettingsFile: 'settings.local.json' }, writeInstructions: async () => {} } as unknown as OrchestratorProvider;

  it('shows no changes waiting after a start, before or after its first save adds the part', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { createAssetCatalogStore } = await import('../asset-catalog/store');
    const { createManagedStateStore } = await import('./state-store');
    const { createManagedAgentsService } = await import('./service');
    const { _setManagedAgentsForTesting } = await import('./index');
    const { _resetSettingsAuditForTesting } = await import('../settings-audit');
    const { CLUBHOUSE_MCP_PART_ID } = await import('../../../shared/managed-agents-types');
    const actual = await vi.importActual<typeof import('./delivery')>('./delivery');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-old-setup-'));
    _resetSettingsAuditForTesting(false);
    copyBuiltinsSeed(seed, root);
    const svc = createManagedAgentsService({
      catalog: createAssetCatalogStore({ dir: path.join(root, 'catalog') }),
      state: createManagedStateStore(path.join(root, 'managed')),
      listProjects: async () => [],
      listAgents: async () => [],
      getAgent: async (_p, id) => state.agents.get(id) ?? null,
      setManagedSetup: async () => undefined,
      isRunning: (id) => state.running.has(id),
    });
    await svc.ensureBuiltins();
    _setManagedAgentsForTesting(svc);
    try {
      const worktreePath = path.join(root, 'wt');
      fs.mkdirSync(worktreePath);
      state.agents.set('old', { id: 'old', name: 'old', color: 'indigo', createdAt: '', worktreePath, managed: { version: 1, blocks: [], skills: [], mcps: [] } });
      state.running.add('old');
      deliver.mockImplementationOnce(actual.deliverManagedSetup as never);
      await deliverForSpawn('/p', state.agents.get('old')!, provider);
      expect(await statusFor('/p', 'old')).toMatchObject({ waiting: false, changes: [] });
      // The first save writes the part in; the session still has what it needs.
      state.agents.get('old')!.managed = { version: 1, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] };
      expect(await statusFor('/p', 'old')).toMatchObject({ waiting: false, changes: [] });
    } finally {
      _setManagedAgentsForTesting(null);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the managed exclude block (D16, D97)', () => {
  it('refreshes the project\'s blocks after every delivery', async () => {
    add('excl', true);
    queueExcludes.mockClear();
    const provider = { id: 'claude-code', conventions: {} } as unknown as OrchestratorProvider;
    await deliverForSpawn('/p', state.agents.get('excl')!, provider);
    expect(queueExcludes).toHaveBeenCalledWith('/p');
  });
});

describe('MCP start problems in the status (#2896, D95)', () => {
  it('reports what a running session\'s servers lack, by name, and forgets it when the agent stops', async () => {
    add('mcp-user', true);
    state.running.add('mcp-user');
    recordMcpStartProblems('mcp-user', [{ server: 'workiq', missingEnv: ['WORKIQ_TENANT'] }]);
    expect((await statusFor('/p', 'mcp-user')).mcpProblems).toEqual([{ server: 'workiq', missingEnv: ['WORKIQ_TENANT'] }]);
    state.running.delete('mcp-user');
    expect((await statusFor('/p', 'mcp-user')).mcpProblems).toBeUndefined();
    state.running.add('mcp-user');
    recordMcpStartProblems('mcp-user', []);
    expect((await statusFor('/p', 'mcp-user')).mcpProblems).toBeUndefined();
    recordMcpStartProblems('mcp-user', [{ server: 'jira', missingEnv: ['JIRA_URL'] }]);
    forgetDelivery('mcp-user');
    expect((await statusFor('/p', 'mcp-user')).mcpProblems).toBeUndefined();
  });
});

describe('the setup-changed bar shows only for what a restart delivers (#3197)', () => {
  const provider = { id: 'claude-code', conventions: { configDir: '.claude', skillsDir: 'skills', mcpConfigFile: '.mcp.json', legacyInstructionsFile: 'CLAUDE.md', localSettingsFile: 'settings.local.json' }, writeInstructions: async () => {} } as unknown as OrchestratorProvider;
  let root: string;
  let svc: import('./service').ManagedAgentsService;
  let rules: { id: string; revision: number };
  const user = async <T>(fn: () => Promise<T>): Promise<T> => (await import('../settings-audit')).withSettingsSurface('ui', undefined, fn);

  beforeEach(async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { createAssetCatalogStore } = await import('../asset-catalog/store');
    const { createManagedStateStore } = await import('./state-store');
    const { createManagedAgentsService } = await import('./service');
    const { _setManagedAgentsForTesting } = await import('./index');
    const { _resetSettingsAuditForTesting } = await import('../settings-audit');
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-bar-'));
    _resetSettingsAuditForTesting(false);
    svc = createManagedAgentsService({
      catalog: createAssetCatalogStore({ dir: path.join(root, 'catalog') }),
      state: createManagedStateStore(path.join(root, 'managed')),
      listProjects: async () => [],
      listAgents: async () => [],
      getAgent: async (_p, id) => state.agents.get(id) ?? null,
      setManagedSetup: async () => undefined,
      isRunning: (id) => state.running.has(id),
    });
    _setManagedAgentsForTesting(svc);
    rules = await user(() => svc.createPart({ name: 'Rules', content: { kind: 'block', content: 'Work on @@StandbyBranch.' } }));
    const worktreePath = path.join(root, 'wt');
    fs.mkdirSync(worktreePath);
    state.agents.set('orch', {
      id: 'orch', name: 'orch', color: 'indigo', createdAt: '', worktreePath, orchestrator: 'claude-code', model: 'opus',
      orchestration: { orchestrate: true, maxHelpers: 3 },
      managed: { version: 1, blocks: [rules.id], skills: [], mcps: [] },
    });
    state.running.add('orch');
    const actual = await vi.importActual<typeof import('./delivery')>('./delivery');
    deliver.mockImplementationOnce(actual.deliverManagedSetup as never);
    await deliverForSpawn('/p', state.agents.get('orch')!, provider);
    expect(await statusFor('/p', 'orch')).toMatchObject({ waiting: false, changes: [] });
  });

  afterEach(async () => {
    const fs = await import('node:fs');
    (await import('./index'))._setManagedAgentsForTesting(null);
    forgetDelivery('orch');
    fs.rmSync(root, { recursive: true, force: true });
  });

  const orch = () => state.agents.get('orch')!;

  it('shows nothing for orchestration changes: the session reads them live', async () => {
    orch().orchestration = { orchestrate: true, maxHelpers: 8, control: 'ask-everything', access: 'standard', crossProjectHelpers: true, connectToDispatcher: true, autoHelpers: false };
    expect(await statusFor('/p', 'orch')).toMatchObject({ waiting: false, changes: [] });
    orch().orchestration = { orchestrate: false };
    expect(await statusFor('/p', 'orch')).toMatchObject({ waiting: false, changes: [] });
  });

  it('shows an instruction block edit', async () => {
    await user(() => svc.updatePart({ id: rules.id, expectedRevision: rules.revision, content: { kind: 'block', content: 'Work carefully.' } }));
    expect(await statusFor('/p', 'orch')).toMatchObject({ waiting: true, changes: ['Rules was edited'] });
  });

  it('shows a CLI change', async () => {
    orch().orchestrator = 'codex-cli';
    expect(await statusFor('/p', 'orch')).toMatchObject({ waiting: true, cliChanged: true, changes: ['The CLI changed'] });
  });

  it('reports a Context-only edit as waiting without restarting', async () => {
    orch().contextWindow = 'long_context';
    expect(await statusFor('/p', 'orch')).toMatchObject({ waiting: true, changes: ['Context changed'] });
    delete orch().contextWindow;
    expect(await statusFor('/p', 'orch')).toMatchObject({ waiting: false });
  });

  it('names the launch setting that changed', async () => {
    orch().model = 'sonnet';
    expect(await statusFor('/p', 'orch')).toMatchObject({ waiting: true, changes: ['The model changed'] });
    orch().model = 'opus';
    orch().effort = 'high';
    expect(await statusFor('/p', 'orch')).toMatchObject({ waiting: true, changes: ['The effort changed'] });
    delete orch().effort;
    orch().access = 'full_access';
    expect(await statusFor('/p', 'orch')).toMatchObject({ waiting: true, changes: ['Access changed'] });
    // Ask first and unset start the same way.
    orch().access = 'ask';
    expect(await statusFor('/p', 'orch')).toMatchObject({ waiting: false });
    orch().freeAgentMode = true;
    expect(await statusFor('/p', 'orch')).toMatchObject({ waiting: true, changes: ['Access changed'] });
  });

  it('shows orchestration as it is now in "Running now", and the launch settings as started', async () => {
    const { runningSnapshotFor } = await import('./index');
    orch().model = 'sonnet';
    orch().orchestration = { orchestrate: true, maxHelpers: 8 };
    const snapshot = await runningSnapshotFor('/p', 'orch');
    expect(snapshot?.settings.find((r) => r.key === 'model')?.value).toBe('opus');
    expect(snapshot?.settings.find((r) => r.key === 'helpers')?.value).toMatch(/^Up to 8 at once/);
  });
});
