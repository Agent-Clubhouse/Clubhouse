import * as orchestrationSettings from './orchestration-settings';
import { setRoutingPolicyListener } from './helper-routing-changes';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';
import type { DurableAgentConfig, HelperCascadeResult } from '../../shared/types';

const PROJECT = path.join('projects', 'app');
const OTHER_PROJECT = path.join('projects', 'other');

/** Agent config change listeners, so the call gate refresh can be driven. */
const configListeners = vi.hoisted(() => new Set<(projectPath: string) => void>());
const state = vi.hoisted(() => ({
  agents: new Map<string, Record<string, unknown>[]>(),
  projectDefaults: {} as { helperAuto?: 'off' },
  globalCap: 20,
  controllerCap: 5,
  running: new Set<string>(),
}));

const mocks = vi.hoisted(() => ({
  resolveHelpersForDelete: vi.fn(),
  getDisposeChecks: vi.fn(),
  disposeHelper: vi.fn(),
  killAgent: vi.fn(),
  projectList: vi.fn(),
}));

function agentsOf(projectPath: string): DurableAgentConfig[] {
  return (state.agents.get(projectPath) ?? []) as unknown as DurableAgentConfig[];
}

vi.mock('./agent-config', () => ({
  getDurableConfig: vi.fn(async (projectPath: string, agentId: string) =>
    agentsOf(projectPath).find((a) => a.id === agentId) ?? null),
  listDurable: vi.fn(async (projectPath: string) => agentsOf(projectPath)),
  listHelpers: vi.fn(async (projectPath: string, agentId: string, options: { recursive?: boolean } = {}) => {
    const live = agentsOf(projectPath).filter((a) => !a.disposedAt);
    if (!options.recursive) return live.filter((a) => a.parentAgentId === agentId);
    const out: DurableAgentConfig[] = [];
    const queue = [agentId];
    while (queue.length) {
      const id = queue.shift()!;
      for (const a of live) if (a.parentAgentId === id) { out.push(a); queue.push(a.id); }
    }
    return out;
  }),
  setOrchestrationConfig: vi.fn(async (projectPath: string, agentId: string, config: unknown, precondition?: import('./agent-config').ManagedSetupCommitPrecondition) => {
    await precondition?.prepare();
    const agent = agentsOf(projectPath).find((a) => a.id === agentId);
    if (!agent) throw new Error('Agent not found');
    precondition?.check(agent);
    if (config) agent.orchestration = config as DurableAgentConfig['orchestration'];
    else delete agent.orchestration;
    precondition?.accepted?.(structuredClone(agent));
  }),
  resolveHelpersForDelete: mocks.resolveHelpersForDelete,
  // dispose_helper (#2229), for the lock race below.
  getDisposeChecks: mocks.getDisposeChecks,
  getWorktreeStatus: vi.fn(async () => ({ isValid: false, branch: '', uncommittedFiles: [], unpushedCommits: [], hasRemote: true })),
  disposeHelper: mocks.disposeHelper,
  isSameProject: vi.fn(async (a: string, b: string) => path.resolve(a) === path.resolve(b)),
  onAgentConfigChanged: (listener: (projectPath: string) => void) => {
    configListeners.add(listener);
    return () => configListeners.delete(listener);
  },
}));

/**
 * The helper index (#2511) over every project in `state.agents`, home first:
 * a row in another project is a helper of the home agent when its
 * parentProjectPath names the home project.
 */
vi.mock('./helper-index', () => {
  const homeOf = (projectPath: string, row: DurableAgentConfig) => row.parentProjectPath ?? projectPath;
  const all = (homePath: string) => {
    const paths = [homePath, ...[...state.agents.keys()].filter((p) => p !== homePath)];
    return paths.flatMap((projectPath) => agentsOf(projectPath).map((config) => ({ projectPath, config })));
  };
  return {
    listHelpersEverywhere: vi.fn(async (homePath: string, orchestratorId: string, options: { includeDisposed?: boolean; recursive?: boolean } = {}) => {
      const rows = all(homePath);
      const childrenOf = (parentPath: string, parentId: string) => rows.filter(({ projectPath, config }) =>
        config.parentAgentId === parentId && homeOf(projectPath, config) === parentPath);
      if (!options.recursive) {
        return childrenOf(homePath, orchestratorId).filter(({ config }) => options.includeDisposed || !config.disposedAt);
      }
      const out: Array<{ projectPath: string; config: DurableAgentConfig }> = [];
      const queue = [{ projectPath: homePath, id: orchestratorId }];
      while (queue.length) {
        const parent = queue.shift()!;
        for (const row of childrenOf(parent.projectPath, parent.id)) {
          queue.push({ projectPath: row.projectPath, id: row.config.id });
          if (!row.config.disposedAt) out.push(row);
        }
      }
      return out;
    }),
  };
});

vi.mock('./clubhouse-mcp/tool-registry', () => ({ registerGlobalTool: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
vi.mock('../ipc/window-handlers', () => ({ findMainWindow: () => undefined }));

vi.mock('./agent-system', () => ({
  isAgentRunning: (id: string) => state.running.has(id),
  killAgent: mocks.killAgent,
}));

const registry = vi.hoisted(() => new Map<string, { projectPath: string; orchestrator: string; runtime: string; launchAccess?: { freeAgentMode: boolean; permissionMode?: 'auto' | 'skip-all' } }>());
vi.mock('./agent-registry', () => ({
  agentRegistry: { get: (id: string) => registry.get(id), getAllRegistrations: () => new Map(registry) },
}));

vi.mock('./orchestration-settings', () => ({
  getAutoHelpers: vi.fn(() => false),
  getGlobalHelperCap: () => state.globalCap,
  getControllerHelperCap: () => state.controllerCap,
}));

vi.mock('./project-store', () => ({
  list: mocks.projectList,
}));

vi.mock('./agent-settings-service', () => ({
  readProjectAgentDefaults: vi.fn(async () => state.projectDefaults),
}));

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
const auditRows = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('./settings-audit', async (importOriginal) => {
  const original = await importOriginal<typeof import('./settings-audit')>();
  return {
    ...original,
    appendSettingsAudit: async (row: Record<string, unknown>) => { auditRows.push(row); return true; },
    currentSettingsOrigin: () => {
      const current = original.currentSettingsOrigin();
      return current.surface === 'system' ? { surface: 'ui' } : current;
    },
  };
});


import {
  OrchestrationPolicyChangedError,
  OrchestratorNotFoundError,
  checkControllerHelperLimitFor,
  checkHelperLimitFor,
  getHelperSummary,
  getOrchestrationPolicy,
  isCrossProjectAllowed,
  resolveHelperLaunchSettings,
  resolveOrchestrationPolicies,
  setOrchestrationPolicy,
  settleHelpers,
  syncOrchestrationGate,
  turnOffOrchestration,
  watchMcpCallers,
  withAgentLock,
} from './orchestration-policy';
import { isCrossProjectEnabled, isOrchestrationEnabled, setOrchestrationEnabled, _resetOrchestrationGateForTesting } from './clubhouse-mcp/orchestration-gate';
import { setDispatcherAgent, _resetDispatcherGateForTesting } from './clubhouse-mcp/dispatcher-gate';
import { getDispatcherPath } from './dispatcher/dispatcher-paths';
import * as dispatcherSettings from './dispatcher/dispatcher-settings';
import { withDeleteReview, type DeleteReviewProgress } from './delete-review-guard';
import { RemoteManagementAuthorityError } from './remote-management-authority';
import { readProjectAgentDefaults } from './agent-settings-service';
import * as agentConfig from './agent-config';
import { mcpCallAccess, mcpCallerKind, setMcpCaller, setMcpCallerUnreadable } from './clubhouse-mcp/mcp-call-gate';
import { disposeHelperTool } from './clubhouse-mcp/tools/helper-dispose-tools';
import { withSettingsSurface } from './settings-audit';

function agent(id: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return { id, name: id, color: 'blue', createdAt: '2026-10-18T00:00:00Z', ...extra };
}

function setAgents(projectPath: string, list: DurableAgentConfig[]): void {
  state.agents.set(projectPath, list as unknown as Record<string, unknown>[]);
}

/** Register the agent as running in `projectPath`, as a spawn does. */
function live(id: string, launchAccess?: { freeAgentMode: boolean; permissionMode?: 'auto' | 'skip-all' }, projectPath = PROJECT, orchestrator = 'claude-code'): void {
  registry.set(id, { projectPath, orchestrator, runtime: 'pty', ...(launchAccess && { launchAccess }) });
}

function find(id: string, projectPath = PROJECT): DurableAgentConfig {
  return agentsOf(projectPath).find((a) => a.id === id)!;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function flushMicrotasks(turns = 25): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetOrchestrationGateForTesting();
  _resetDispatcherGateForTesting();
  auditRows.length = 0;
  state.agents.clear();
  state.projectDefaults = {};
  registry.clear();
  state.globalCap = 20;
  state.controllerCap = 5;
  state.running.clear();
  mocks.projectList.mockResolvedValue([{ id: 'p1', name: 'app', path: PROJECT }]);
  mocks.killAgent.mockResolvedValue(undefined);
});

describe('getOrchestrationPolicy', () => {
  it('returns the defaults', async () => {
    setAgents(PROJECT, [agent('orch')]);
    expect(await getOrchestrationPolicy(PROJECT, 'orch')).toMatchObject({ orchestrate: false, access: 'same', control: 'hands-off', maxHelpers: 5 });
  });

  it('never opens the gate, even when the config on disk says on', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true } })]);
    live('orch');
    await getOrchestrationPolicy(PROJECT, 'orch');
    expect(isOrchestrationEnabled('orch')).toBe(false);
  });

  it('closes the gate when the policy on disk is now off', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: false } })]);
    live('orch');
    setOrchestrationEnabled('orch', true);
    await getOrchestrationPolicy(PROJECT, 'orch');
    expect(isOrchestrationEnabled('orch')).toBe(false);
  });

  it('leaves the gate of an agent running in another project alone', async () => {
    setAgents(PROJECT, [agent('orch')]);
    live('orch', undefined, OTHER_PROJECT);
    setOrchestrationEnabled('orch', true);
    await getOrchestrationPolicy(PROJECT, 'orch');
    expect(isOrchestrationEnabled('orch')).toBe(true);
  });

  it('returns null for an unknown agent and closes its gate only if live in this project', async () => {
    expect(await getOrchestrationPolicy(PROJECT, 'nope')).toBeNull();

    // Live in PROJECT with an open gate -> missing config fails closed.
    live('vanished', undefined, PROJECT);
    setOrchestrationEnabled('vanished', true);
    expect(await getOrchestrationPolicy(PROJECT, 'vanished')).toBeNull();
    expect(isOrchestrationEnabled('vanished')).toBe(false);

    // Live in OTHER_PROJECT -> lookup in PROJECT does not close its gate.
    live('elsewhere', undefined, OTHER_PROJECT);
    setOrchestrationEnabled('elsewhere', true);
    expect(await getOrchestrationPolicy(PROJECT, 'elsewhere')).toBeNull();
    expect(isOrchestrationEnabled('elsewhere')).toBe(true);
  });

  it('treats unreadable project defaults as not turning helper Auto off', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true } })]);
    vi.mocked(orchestrationSettings.getAutoHelpers).mockReturnValueOnce(true);
    vi.mocked(readProjectAgentDefaults).mockRejectedValueOnce(new Error('unreadable defaults'));
    const policy = await getOrchestrationPolicy(PROJECT, 'orch');
    expect(policy?.autoEffective).toMatchObject({ effective: true, source: 'app' });
  });

  it('an old persona decides nothing in the policy (#2901)', async () => {
    setAgents(PROJECT, [agent('orch', { persona: 'orchestrator' }), agent('own', { orchestration: { orchestrate: true } })]);
    expect(await getOrchestrationPolicy(PROJECT, 'orch')).toMatchObject({ orchestrate: false, maxHelpers: 5, sources: { orchestrate: 'default', maxHelpers: 'default' } });
    expect(await getOrchestrationPolicy(PROJECT, 'own')).toMatchObject({ orchestrate: true, sources: { orchestrate: 'agent' } });
  });
});

describe('resolveOrchestrationPolicies (mobile catalog)', () => {
  it('resolves each agent like getOrchestrationPolicy, without touching the gate', async () => {
    state.projectDefaults = { helperAuto: 'off' };
    const agents = [agent('a', { orchestration: { orchestrate: true } }), agent('b', { orchestration: { control: 'ask-everything', maxHelpers: 7 } }), agent('c', { persona: 'dev' })];
    setAgents(PROJECT, agents);
    setOrchestrationEnabled('a', true);
    const policies = await resolveOrchestrationPolicies(PROJECT, agents);
    for (const a of agents) expect(policies.get(a.id)).toEqual(await getOrchestrationPolicy(PROJECT, a.id));
    expect(policies.get('b')).toMatchObject({ orchestrate: false, control: 'ask-everything', maxHelpers: 7, sources: { orchestrate: 'default', control: 'agent' } });
    expect(policies.get('a')?.autoEffective).toMatchObject({ effective: false, reason: 'project_off' });
    expect(isOrchestrationEnabled('a')).toBe(true);
  });
});

describe('syncOrchestrationGate (spawn)', () => {
  it('opens the gate for an agent running in this project', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true } })]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');
    expect(isOrchestrationEnabled('orch')).toBe(true);
  });

  it('keeps it closed when the registry has the agent in another project', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true } })]);
    live('orch', undefined, OTHER_PROJECT);
    await syncOrchestrationGate(PROJECT, 'orch');
    expect(isOrchestrationEnabled('orch')).toBe(false);
  });

  it('keeps it closed for a disposed agent', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true }, disposedAt: '2026-10-18T00:00:00Z' })]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');
    expect(isOrchestrationEnabled('orch')).toBe(false);
  });

  it('fails closed when the config is missing or can\'t be read', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true } })]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');
    vi.mocked(agentConfig.getDurableConfig).mockRejectedValueOnce(new Error('disk gone'));
    await expect(syncOrchestrationGate(PROJECT, 'orch')).resolves.toBeUndefined();
    expect(isOrchestrationEnabled('orch')).toBe(false);

    // Unknown/deleted agent with an open gate must close cleanly without error logging.
    const { appLog } = await import('./log-service');
    vi.mocked(appLog).mockClear();
    setOrchestrationEnabled('missing-agent', true);
    await expect(syncOrchestrationGate(PROJECT, 'missing-agent')).resolves.toBeUndefined();
    expect(isOrchestrationEnabled('missing-agent')).toBe(false);
    expect(appLog).not.toHaveBeenCalled();
  });
});

describe('setOrchestrationPolicy audit (#2671)', () => {
  beforeEach(() => {
    auditRows.length = 0;
    setAgents(PROJECT, [agent('orch')]);
  });

  it('writes one row per field that changed, values and who asked', async () => {
    await setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 9, control: 'ask-before-start' }, { surface: 'dispatcher', actorId: 'disp' });
    expect(auditRows).toEqual(expect.arrayContaining([
      { surface: 'dispatcher', actorId: 'disp', targetId: 'orch', scope: 'agent', key: 'orchestration.maxHelpers', before: null, after: 9, outcome: 'ok' },
      { surface: 'dispatcher', actorId: 'disp', targetId: 'orch', scope: 'agent', key: 'orchestration.control', before: null, after: 'ask-before-start', outcome: 'ok' },
    ]));
    expect(auditRows).toHaveLength(2);
  });

  it('moves the routing revision when Auto is decided differently, and not otherwise', async () => {
    const listener = vi.fn();
    setRoutingPolicyListener(listener);
    try {
      await setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 9 });
      expect(listener).not.toHaveBeenCalled();
      await setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: true, autoHelpers: true });
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      setRoutingPolicyListener(null);
    }
  });

  it('a clear from false to unset moves the revision and is audited, though it resolves false both ways', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { autoHelpers: false } })]);
    const listener = vi.fn();
    setRoutingPolicyListener(listener);
    try {
      await setOrchestrationPolicy(PROJECT, 'orch', { autoHelpers: null });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(auditRows).toEqual([expect.objectContaining({ key: 'orchestration.autoHelpers', before: false, after: null })]);
    } finally {
      setRoutingPolicyListener(null);
    }
  });

  it('a clear that turns Auto on through the app moves the revision, and says so in the outcome', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true, autoHelpers: false } })]);
    vi.mocked(orchestrationSettings.getAutoHelpers).mockReturnValue(true);
    const listener = vi.fn();
    setRoutingPolicyListener(listener);
    try {
      const before = await getOrchestrationPolicy(PROJECT, 'orch');
      expect(before?.autoEffective).toMatchObject({ effective: false, source: 'agent' });
      const result = await setOrchestrationPolicy(PROJECT, 'orch', { autoHelpers: null });
      expect(result.policy?.autoEffective).toMatchObject({ effective: true, source: 'app' });
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      setRoutingPolicyListener(null);
      vi.mocked(orchestrationSettings.getAutoHelpers).mockReturnValue(false);
    }
  });

  it('a write of its own switch moves the revision and is audited', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true, autoHelpers: true } })]);
    const listener = vi.fn();
    setRoutingPolicyListener(listener);
    try {
      await setOrchestrationPolicy(PROJECT, 'orch', { autoHelpers: false });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(auditRows).toEqual([expect.objectContaining({ key: 'orchestration.autoHelpers', before: true, after: false })]);
    } finally {
      setRoutingPolicyListener(null);
    }
  });

  it('turning orchestration off moves the revision, even when settling a late helper then fails', async () => {
    // The first pass settles nothing away, so the helper still there counts as a late one, and that pass fails.
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true } }), agent('late', { parentAgentId: 'orch' })]);
    mocks.resolveHelpersForDelete
      .mockResolvedValueOnce({ ok: true, message: 'Kept', helperIds: [] })
      .mockResolvedValueOnce({ ok: false, message: 'it could not be released' });
    const listener = vi.fn();
    setRoutingPolicyListener(listener);
    try {
      const result = await turnOffOrchestration(PROJECT, 'orch', 'keep');
      expect(result.ok).toBe(false);
      expect(result.message).toContain('Orchestration is off, but');
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      setRoutingPolicyListener(null);
    }
  });

  it('moves the routing revision when orchestrate changes even if autoEffective stays false', async () => {
    const listener = vi.fn();
    setRoutingPolicyListener(listener);
    try {
      await setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: true });
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      setRoutingPolicyListener(null);
    }
  });

  it('defaults to the desktop UI, and records nothing when nothing changed', async () => {
    await setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 7 });
    expect(auditRows.at(-1)).toMatchObject({ surface: 'ui', key: 'orchestration.maxHelpers', after: 7 });
    auditRows.length = 0;
    await setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 7 });
    expect(auditRows).toEqual([]);
  });
});

describe('setOrchestrationPolicy for a managed agent (#2819)', () => {
  it('tells open windows after the write, so the setup-changed bar refreshes; not for an unmanaged agent', async () => {
    const { broadcastToAllWindows } = await import('../util/ipc-broadcast');
    const { IPC } = await import('../../shared/ipc-channels');
    setAgents(PROJECT, [agent('managed-orch', { managed: { version: 1, blocks: [], skills: [], mcps: [] } }), agent('plain-orch')]);
    vi.mocked(broadcastToAllWindows).mockClear();
    await setOrchestrationPolicy(PROJECT, 'managed-orch', { maxHelpers: 7 });
    expect(vi.mocked(broadcastToAllWindows).mock.calls.filter((c) => c[0] === IPC.MANAGED.CHANGED)).toHaveLength(1);
    vi.mocked(broadcastToAllWindows).mockClear();
    await setOrchestrationPolicy(PROJECT, 'plain-orch', { maxHelpers: 7 });
    expect(vi.mocked(broadcastToAllWindows).mock.calls.filter((c) => c[0] === IPC.MANAGED.CHANGED)).toHaveLength(0);
  });
});

describe('setOrchestrationPolicy precondition (#2661)', () => {
  it('forwards the detached acceptance receipt through guarded orchestration', async () => {
    setAgents(PROJECT, [agent('orch')]);
    const guard = { prepare: vi.fn(async () => {}), check: vi.fn(), accepted: vi.fn() };
    await setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 4 }, { agentPrecondition: guard });
    expect(guard.prepare).toHaveBeenCalledOnce(); expect(guard.check).toHaveBeenCalledOnce();
    expect(guard.accepted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'orch', orchestration: expect.objectContaining({ maxHelpers: 4 }) }));
    expect(guard.accepted.mock.calls[0][0]).not.toBe(agentsOf(PROJECT)[0]);
  });
  it('sees the fresh config and refuses by throwing, before anything is written', async () => {
    setAgents(PROJECT, [agent('orch')]);
    const before = await getOrchestrationPolicy(PROJECT, 'orch');
    const precondition = vi.fn(() => { throw new Error('refused'); });
    await expect(setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 9 }, { precondition })).rejects.toThrow('refused');
    expect(precondition).toHaveBeenCalledWith(expect.objectContaining({ id: 'orch' }), expect.objectContaining({ maxHelpers: before?.maxHelpers }));
    expect((await getOrchestrationPolicy(PROJECT, 'orch'))?.maxHelpers).toBe(before?.maxHelpers);
  });

  it('refuses policy replaced or mutated in-place during authorization instead of overwriting it with the earlier patch', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { maxHelpers: 2, control: 'hands-off' } })]);
    const replacement = agent('orch', { orchestration: { maxHelpers: 8, control: 'ask-before-start' } });
    const guard = {
      prepare: vi.fn(async () => { setAgents(PROJECT, [replacement]); }),
      check: vi.fn(),
    };
    await expect(setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 4 }, { agentPrecondition: guard })).rejects.toBeInstanceOf(OrchestrationPolicyChangedError);
    expect(guard.check).not.toHaveBeenCalled();
    expect(agentsOf(PROJECT)[0].orchestration).toEqual({ maxHelpers: 8, control: 'ask-before-start' });

    // In-place mutation of the original agent.orchestration object must also be detected via structuredClone.
    const inPlaceGuard = {
      prepare: vi.fn(async () => {
        agentsOf(PROJECT)[0].orchestration!.maxHelpers = 9;
      }),
      check: vi.fn(),
    };
    await expect(setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 3 }, { agentPrecondition: inPlaceGuard })).rejects.toBeInstanceOf(OrchestrationPolicyChangedError);
    expect(inPlaceGuard.check).not.toHaveBeenCalled();
  });

  it('requires both agentPrecondition and settingsUpdates when identityUpdates are passed', async () => {
    setAgents(PROJECT, [agent('orch')]);
    const guard = { prepare: vi.fn(async () => {}), check: vi.fn() };
    const identityUpdates = { name: 'renamed' };
    const settingsUpdates = { model: 'sonnet' };

    await expect(setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 4 }, { identityUpdates })).rejects.toThrow('Guarded mixed settings required');
    await expect(setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 4 }, { identityUpdates, agentPrecondition: guard })).rejects.toThrow('Guarded mixed settings required');
    await expect(setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 4 }, { identityUpdates, settingsUpdates })).rejects.toThrow('Guarded mixed settings required');

    const ok = await setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 4 }, { identityUpdates, agentPrecondition: guard, settingsUpdates });
    expect(ok.ok).toBe(true);
  });

  it('fences both pre-write and post-write commitPrecondition prepare/check before opening the gate', async () => {
    setAgents(PROJECT, [agent('orch')]);
    live('orch');

    // Pre-write prepare throws -> no write, gate stays closed.
    await expect(setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: true }, {
      commitPrecondition: { prepare: async () => { throw new Error('pre-prepare'); }, check: () => {} },
    })).rejects.toThrow('pre-prepare');
    expect(agentConfig.setOrchestrationConfig).not.toHaveBeenCalled();
    expect(isOrchestrationEnabled('orch')).toBe(false);

    // Pre-write check throws (prepare passes) -> no write, gate stays closed.
    await expect(setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: true }, {
      commitPrecondition: { prepare: async () => {}, check: () => { throw new Error('pre-check'); } },
    })).rejects.toThrow('pre-check');
    expect(agentConfig.setOrchestrationConfig).not.toHaveBeenCalled();
    expect(isOrchestrationEnabled('orch')).toBe(false);

    // Post-write prepare throws (2nd call after setOrchestrationConfig) -> gate never opens.
    let prepareCalls = 0;
    await expect(setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: true }, {
      commitPrecondition: {
        prepare: async () => { if (++prepareCalls === 2) throw new Error('post-prepare'); },
        check: () => {},
      },
    })).rejects.toThrow('post-prepare');
    expect(prepareCalls).toBe(2);
    expect(isOrchestrationEnabled('orch')).toBe(false);

    // Post-write check throws (2nd call after setOrchestrationConfig) -> gate never opens.
    setAgents(PROJECT, [agent('orch')]);
    let checkCalls = 0;
    await expect(setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: true }, {
      commitPrecondition: {
        prepare: async () => {},
        check: () => { if (++checkCalls === 2) throw new Error('post-check'); },
      },
    })).rejects.toThrow('post-check');
    expect(checkCalls).toBe(2);
    expect(isOrchestrationEnabled('orch')).toBe(false);
  });

  it('writes when it passes', async () => {
    setAgents(PROJECT, [agent('orch')]);
    const result = await setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 9 }, { precondition: () => undefined });
    expect(result.ok).toBe(true);
    expect((await getOrchestrationPolicy(PROJECT, 'orch'))?.maxHelpers).toBe(9);
  });
});

describe('setOrchestrationPolicy', () => {
  it.each([
    [{}, { connectToDispatcher: true }],
    [{}, { orchestrate: true }],
    [{ orchestrate: true, connectToDispatcher: false }, { connectToDispatcher: null }],
    [{ orchestrate: true, connectToDispatcher: false }, { connectToDispatcher: true }],
    [{ orchestrate: true }, { orchestrate: false }],
    [{ connectToDispatcher: true }, { connectToDispatcher: false }],
  ] as const)('refuses agent-originated effective connection changes from %j with %j', async (before, patch) => {
    for (const surface of ['mcp', 'dispatcher'] as const) {
      setAgents(PROJECT, [agent('target', { orchestration: { ...before } })]);
      const result = await withSettingsSurface(surface, 'caller', () => setOrchestrationPolicy(PROJECT, 'target', patch));
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining('connection.bootstrap') });
      expect(find('target').orchestration).toEqual(before);
      expect(agentConfig.setOrchestrationConfig).not.toHaveBeenCalled();
      expect(auditRows).toContainEqual(expect.objectContaining({
        surface, actorId: 'caller', targetId: 'target', outcome: 'refused', code: 'connection_bootstrap_required',
      }));
    }
  });

  it('lets an agent change helper policy when the effective connection stays unchanged', async () => {
    setAgents(PROJECT, [agent('target', { orchestration: { connectToDispatcher: false } })]);
    expect(await withSettingsSurface('dispatcher', 'caller', () => setOrchestrationPolicy(PROJECT, 'target', {
      orchestrate: true, maxHelpers: 3,
    }))).toMatchObject({ ok: true, policy: { orchestrate: true, connectToDispatcher: false, maxHelpers: 3 } });
  });

  it('uses the real caller origin even when the audit surface is overridden', async () => {
    setAgents(PROJECT, [agent('target')]);
    expect(await withSettingsSurface('mcp', 'caller', () => setOrchestrationPolicy(PROJECT, 'target', {
      orchestrate: true,
    }, { surface: 'ui' }))).toMatchObject({ ok: false, policy: { connectToDispatcher: false } });
    expect(agentConfig.setOrchestrationConfig).not.toHaveBeenCalled();
  });

  it('allows the internal authorized bootstrap write from an MCP call', async () => {
    setAgents(PROJECT, [agent('target')]);
    expect(await withSettingsSurface('mcp', 'dispatcher', () => setOrchestrationPolicy(PROJECT, 'target', {
      connectToDispatcher: true,
    }, { surface: 'dispatcher', connectionBootstrap: true }))).toMatchObject({ ok: true, policy: { connectToDispatcher: true } });
  });

  it('persists the change and opens the gate of a running agent', async () => {
    setAgents(PROJECT, [agent('orch')]);
    live('orch');
    const result = await setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: true, control: 'ask-everything' });
    expect(result.ok).toBe(true);
    expect(find('orch').orchestration).toEqual({ orchestrate: true, control: 'ask-everything' });
    expect(isOrchestrationEnabled('orch')).toBe(true);
  });

  it('connects an agent through its own orchestrate (#2578)', async () => {
    setAgents(PROJECT, [
      agent('orch', { orchestration: { orchestrate: true } }),
      agent('dev'),
      agent('off', { orchestration: { orchestrate: true, connectToDispatcher: false } }),
      agent('helper', { orchestration: { orchestrate: true }, parentAgentId: 'orch' }),
    ]);
    expect(await getOrchestrationPolicy(PROJECT, 'orch')).toMatchObject({ orchestrate: true, connectToDispatcher: true, sources: { connectToDispatcher: 'default' } });
    expect((await getOrchestrationPolicy(PROJECT, 'dev'))?.connectToDispatcher).toBe(false);
    expect((await getOrchestrationPolicy(PROJECT, 'off'))?.connectToDispatcher).toBe(false);
    // A helper talks only to its parent.
    const all = await resolveOrchestrationPolicies(PROJECT, agentsOf(PROJECT));
    expect((await getOrchestrationPolicy(PROJECT, 'helper'))?.connectToDispatcher).toBe(false);
    expect(Object.fromEntries([...all].map(([id, p]) => [id, p.connectToDispatcher]))).toEqual({ orch: true, dev: false, off: false, helper: false });
  });

  it('never connects a helper, from its own setting, in either read (#2578)', async () => {
    setAgents(PROJECT, [
      agent('orch', { orchestration: { orchestrate: true } }),
      agent('explicit', { parentAgentId: 'orch', orchestration: { connectToDispatcher: true } }),
      agent('orchestrating', { parentAgentId: 'orch', orchestration: { orchestrate: true } }),
    ]);
    const off = { connectToDispatcher: false, sources: { connectToDispatcher: 'default' } };
    expect(await getOrchestrationPolicy(PROJECT, 'explicit')).toMatchObject(off);
    expect(await getOrchestrationPolicy(PROJECT, 'orchestrating')).toMatchObject(off);
    const all = await resolveOrchestrationPolicies(PROJECT, agentsOf(PROJECT));
    expect(all.get('explicit')).toMatchObject(off);
    expect(all.get('orchestrating')).toMatchObject(off);
  });

  it('a phone or IPC write of true on a helper still resolves false (#2578)', async () => {
    setAgents(PROJECT, [agent('orch'), agent('h', { parentAgentId: 'orch' })]);
    const result = await setOrchestrationPolicy(PROJECT, 'h', { connectToDispatcher: true });
    expect(result).toMatchObject({ ok: true, policy: { connectToDispatcher: false, sources: { connectToDispatcher: 'default' } } });
  });

  it('turning orchestrate off takes an unset connection with it, and leaves an explicit one (#2578)', async () => {
    setAgents(PROJECT, [
      agent('follows', { orchestration: { orchestrate: true } }),
      agent('explicit', { orchestration: { orchestrate: true, connectToDispatcher: true } }),
    ]);
    expect(await setOrchestrationPolicy(PROJECT, 'follows', { orchestrate: false })).toMatchObject({ ok: true, policy: { connectToDispatcher: false } });
    expect(await setOrchestrationPolicy(PROJECT, 'explicit', { orchestrate: false })).toMatchObject({ ok: true, policy: { connectToDispatcher: true } });
  });

  it('a connected plain agent gets no orchestration tools (#2578)', async () => {
    setAgents(PROJECT, [agent('plain')]);
    live('plain');
    const result = await setOrchestrationPolicy(PROJECT, 'plain', { connectToDispatcher: true });
    expect(result).toMatchObject({ ok: true, policy: { orchestrate: false, connectToDispatcher: true } });
    expect(isOrchestrationEnabled('plain')).toBe(false);
    await syncOrchestrationGate(PROJECT, 'plain');
    expect(isOrchestrationEnabled('plain')).toBe(false);
    expect(await checkHelperLimitFor(PROJECT, 'plain')).toMatchObject({ ok: false, reason: 'orchestration-off' });
  });

  it('saves connectToDispatcher and logs it (#2534)', async () => {
    const { appLog } = await import('./log-service');
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true } })]);
    const result = await setOrchestrationPolicy(PROJECT, 'orch', { connectToDispatcher: true });
    expect(result).toMatchObject({ ok: true, policy: { connectToDispatcher: true } });
    expect(find('orch').orchestration).toEqual({ orchestrate: true, connectToDispatcher: true });
    expect(appLog).toHaveBeenLastCalledWith('core:orchestration', 'info', 'Orchestration policy changed', {
      meta: expect.objectContaining({ agentId: 'orch', connectToDispatcher: true }),
    });
  });

  it('saves for an agent that isn\'t running without opening a gate', async () => {
    setAgents(PROJECT, [agent('orch')]);
    expect((await setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: true })).ok).toBe(true);
    expect(isOrchestrationEnabled('orch')).toBe(false);
  });

  it('closes the gate when turned off without helpers', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true } })]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');
    expect((await setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: false })).ok).toBe(true);
    expect(isOrchestrationEnabled('orch')).toBe(false);
  });

  it('a null field goes back to the default, whatever an old persona said', async () => {
    setAgents(PROJECT, [agent('orch', { persona: 'orchestrator', orchestration: { maxHelpers: 8 } })]);
    const result = await setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: null });
    expect(result.policy?.maxHelpers).toBe(5);
    expect(find('orch').orchestration).toBeUndefined();
  });

  it('asks for a helper choice instead of turning off an agent with helpers', async () => {
    setAgents(PROJECT, [
      agent('orch', { orchestration: { orchestrate: true } }),
      agent('h1', { parentAgentId: 'orch' }),
      agent('h2', { parentAgentId: 'orch', disposedAt: '2026-10-18T00:00:00Z' }),
    ]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');
    const result = await setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: false });
    expect(result).toMatchObject({ ok: false, needsHelperChoice: { helperIds: ['h1'], projects: [{ projectPath: PROJECT, helperIds: ['h1'] }] } });
    expect(find('orch').orchestration).toEqual({ orchestrate: true });
    expect(isOrchestrationEnabled('orch')).toBe(true);
    expect(agentConfig.setOrchestrationConfig).not.toHaveBeenCalled();
    expect(auditRows).toContainEqual(expect.objectContaining({
      targetId: 'orch', scope: 'agent', key: 'orchestration.orchestrate', outcome: 'refused', code: 'has_helpers',
    }));
  });

  it('asks for a helper choice when the only helpers are in another project', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true } })]);
    setAgents(OTHER_PROJECT, [agent('x1', { parentAgentId: 'orch', parentProjectPath: PROJECT })]);
    const result = await setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: false });
    expect(result).toMatchObject({
      ok: false,
      needsHelperChoice: { helperIds: ['x1'], projects: [{ projectPath: OTHER_PROJECT, helperIds: ['x1'] }] },
    });
  });

  it('applies concurrent patches one after another, losing none', async () => {
    setAgents(PROJECT, [agent('orch')]);
    // Hold reads at the same boundary so unlocked patches would share stale state.
    const real = vi.mocked(agentConfig.getDurableConfig).getMockImplementation()!;
    let entered!: () => void;
    let release!: () => void;
    const readEntered = new Promise<void>((resolve) => { entered = resolve; });
    const readRelease = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(agentConfig.getDurableConfig).mockImplementation(async (p, id) => {
      const config = await real(p, id);
      entered();
      await readRelease;
      return config;
    });
    const pending = [
      setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: true }),
      setOrchestrationPolicy(PROJECT, 'orch', { control: 'ask-everything' }),
      setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 2 }),
    ];
    try {
      await readEntered;
      release();
      const results = await Promise.all(pending);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(find('orch').orchestration).toEqual({ orchestrate: true, control: 'ask-everything', maxHelpers: 2 });
    } finally {
      release();
      await Promise.allSettled(pending);
      vi.mocked(agentConfig.getDurableConfig).mockImplementation(real);
    }
  });

  it('rejects an invalid patch without writing', async () => {
    setAgents(PROJECT, [agent('orch')]);
    await expect(setOrchestrationPolicy(PROJECT, 'orch', { access: 'root' })).rejects.toThrow(/access/);
    expect(agentConfig.setOrchestrationConfig).not.toHaveBeenCalled();
  });

  it('refuses to turn on orchestration for a disposed agent and audits the refusal', async () => {
    setAgents(PROJECT, [agent('orch', { disposedAt: '2026-10-18T00:00:00Z' })]);
    expect((await setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: true })).ok).toBe(false);
    expect(auditRows).toContainEqual(expect.objectContaining({
      targetId: 'orch', scope: 'agent', key: 'orchestration.orchestrate', outcome: 'refused', code: 'agent_disposed',
    }));
  });

  it('reports an unknown agent', async () => {
    expect(await setOrchestrationPolicy(PROJECT, 'nope', { orchestrate: true })).toMatchObject({ ok: false, message: 'Agent not found' });
  });
});

describe('getHelperSummary', () => {
  it('lists live direct helpers only', async () => {
    setAgents(PROJECT, [
      agent('orch'),
      agent('h1', { parentAgentId: 'orch' }),
      agent('h1a', { parentAgentId: 'h1' }),
      agent('gone', { parentAgentId: 'orch', disposedAt: '2026-10-18T00:00:00Z' }),
    ]);
    expect(await getHelperSummary(PROJECT, 'orch')).toEqual({ hasHelpers: true, helperIds: ['h1'], projects: [{ projectPath: PROJECT, helperIds: ['h1'] }] });
    expect(await getHelperSummary(PROJECT, 'h1a')).toEqual({ hasHelpers: false, helperIds: [], projects: [] });
  });

  it('includes helpers in other projects, grouped by project, home first', async () => {
    setAgents(PROJECT, [agent('orch'), agent('h1', { parentAgentId: 'orch' })]);
    setAgents(OTHER_PROJECT, [
      agent('x1', { parentAgentId: 'orch', parentProjectPath: PROJECT }),
      agent('x2', { parentAgentId: 'orch', parentProjectPath: PROJECT }),
      // Same id, but a parent in its own project: not ours.
      agent('x3', { parentAgentId: 'orch' }),
    ]);
    expect(await getHelperSummary(PROJECT, 'orch')).toEqual({
      hasHelpers: true,
      helperIds: ['h1', 'x1', 'x2'],
      projects: [{ projectPath: PROJECT, helperIds: ['h1'] }, { projectPath: OTHER_PROJECT, helperIds: ['x1', 'x2'] }],
    });
  });
});

describe('turnOffOrchestration', () => {
  function releaseHelpers(projectPath: string, agentId: string): void {
    for (const a of agentsOf(projectPath)) if (a.parentAgentId === agentId) delete a.parentAgentId;
  }

  beforeEach(async () => {
    setAgents(PROJECT, [
      agent('orch', { orchestration: { orchestrate: true, maxHelpers: 3 } }),
      agent('h1', { parentAgentId: 'orch' }),
      agent('h2', { parentAgentId: 'orch' }),
    ]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');
  });

  it('cancel changes nothing', async () => {
    const result = await turnOffOrchestration(PROJECT, 'orch', 'cancel');
    expect(result).toMatchObject({ ok: true, cancelled: true });
    expect(mocks.resolveHelpersForDelete).not.toHaveBeenCalled();
    expect(agentConfig.setOrchestrationConfig).not.toHaveBeenCalled();
    expect(isOrchestrationEnabled('orch')).toBe(true);
  });

  it('keep releases the direct helpers and turns orchestration off', async () => {
    mocks.resolveHelpersForDelete.mockImplementation(async (projectPath: string, agentId: string) => {
      releaseHelpers(projectPath, agentId);
      return { ok: true, message: 'Kept 2 helper(s)', helperIds: ['h1', 'h2'] } satisfies HelperCascadeResult;
    });
    const result = await turnOffOrchestration(PROJECT, 'orch', 'keep');
    expect(mocks.resolveHelpersForDelete).toHaveBeenCalledWith(PROJECT, 'orch', 'keep');
    expect(result).toMatchObject({ ok: true, helperIds: ['h1', 'h2'] });
    expect(find('h1').parentAgentId).toBeUndefined();
    expect(find('orch').orchestration).toEqual({ orchestrate: false, maxHelpers: 3 });
    expect(result.policy?.orchestrate).toBe(false);
    expect(isOrchestrationEnabled('orch')).toBe(false);
    expect(auditRows).toContainEqual(expect.objectContaining({
      targetId: 'orch', scope: 'agent', key: 'orchestration.orchestrate', before: true, after: false, outcome: 'ok',
    }));
  });

  it('keeps the gate closed while the cascade runs', async () => {
    const gateDuring: boolean[] = [];
    mocks.resolveHelpersForDelete.mockImplementation(async (projectPath: string, agentId: string, _choice: string, opts: { dryRun?: boolean } = {}) => {
      gateDuring.push(isOrchestrationEnabled('orch'));
      if (!opts.dryRun) releaseHelpers(projectPath, agentId);
      return { ok: true, message: 'Disposed', helperIds: ['h1', 'h2'] };
    });
    state.running.add('h1');
    mocks.killAgent.mockImplementation(async () => { gateDuring.push(isOrchestrationEnabled('orch')); });
    await turnOffOrchestration(PROJECT, 'orch', 'dispose');
    expect(gateDuring).toEqual([false, false, false]);
  });

  it('dispose stops running helpers and disposes through the cascade checks', async () => {
    state.running.add('h2');
    mocks.resolveHelpersForDelete.mockImplementation(async (projectPath: string, agentId: string, _c: string, opts: { dryRun?: boolean } = {}) => {
      if (!opts.dryRun) releaseHelpers(projectPath, agentId);
      return { ok: true, message: 'Disposed 2 helper(s)', helperIds: ['h1', 'h2'] };
    });
    const result = await turnOffOrchestration(PROJECT, 'orch', 'dispose');
    expect(mocks.resolveHelpersForDelete).toHaveBeenNthCalledWith(1, PROJECT, 'orch', 'dispose', { dryRun: true, force: undefined });
    expect(mocks.resolveHelpersForDelete).toHaveBeenNthCalledWith(2, PROJECT, 'orch', 'dispose', { force: undefined });
    expect(mocks.killAgent).toHaveBeenCalledTimes(1);
    expect(mocks.killAgent).toHaveBeenCalledWith('h2', PROJECT, undefined, 'user', { waitForExit: true });
    expect(result.ok).toBe(true);
    expect(isOrchestrationEnabled('orch')).toBe(false);
  });

  it('dispose with work at risk changes nothing and reopens the gate', async () => {
    state.running.add('h1');
    const blocked = { ok: false, message: 'h1 has work', blocked: [{ agentId: 'h1', name: 'h1', checks: { dirty: 2, unpushed: 0, unmerged: 0 } }] };
    mocks.resolveHelpersForDelete.mockResolvedValue(blocked);
    const result = await turnOffOrchestration(PROJECT, 'orch', 'dispose');
    expect(result).toMatchObject(blocked);
    expect(mocks.killAgent).not.toHaveBeenCalled();
    expect(agentConfig.setOrchestrationConfig).not.toHaveBeenCalled();
    expect(isOrchestrationEnabled('orch')).toBe(true);
  });

  it('a failed or throwing cascade leaves orchestration on', async () => {
    mocks.resolveHelpersForDelete
      .mockResolvedValueOnce({ ok: true, message: 'Would dispose', helperIds: ['h1', 'h2'] })
      .mockResolvedValueOnce({ ok: false, message: 'Disposed 1 of 2 helpers', helperIds: ['h1'], failed: [{ agentId: 'h2', name: 'h2', reason: 'EBUSY' }] });
    expect((await turnOffOrchestration(PROJECT, 'orch', 'dispose')).ok).toBe(false);
    expect(isOrchestrationEnabled('orch')).toBe(true);

    mocks.resolveHelpersForDelete.mockRejectedValueOnce(new Error('disk gone'));
    await expect(turnOffOrchestration(PROJECT, 'orch', 'keep')).rejects.toThrow('disk gone');
    expect(isOrchestrationEnabled('orch')).toBe(true);
    expect(agentConfig.setOrchestrationConfig).not.toHaveBeenCalled();
  });

  it('a spawn sync during the cascade can\'t reopen the gate', async () => {
    let syncDone: Promise<void> | undefined;
    mocks.resolveHelpersForDelete.mockImplementation(async (projectPath: string, agentId: string) => {
      // The orchestrator respawns mid-turn-off.
      syncDone = syncOrchestrationGate(PROJECT, 'orch');
      await flushMicrotasks();
      expect(isOrchestrationEnabled('orch')).toBe(false);
      releaseHelpers(projectPath, agentId);
      return { ok: true, message: 'Kept', helperIds: ['h1', 'h2'] };
    });
    await turnOffOrchestration(PROJECT, 'orch', 'keep');
    await syncDone;
    expect(isOrchestrationEnabled('orch')).toBe(false);
    expect(find('orch').orchestration?.orchestrate).toBe(false);
  });

  it('does not reopen the gate after a failure when the agent is no longer running here', async () => {
    mocks.resolveHelpersForDelete.mockImplementation(async () => {
      registry.delete('orch');
      return { ok: false, message: 'blocked', blocked: [] };
    });
    await turnOffOrchestration(PROJECT, 'orch', 'dispose');
    expect(isOrchestrationEnabled('orch')).toBe(false);
  });

  it('settles a helper that appeared during the cascade with the same choice', async () => {
    let calls = 0;
    mocks.resolveHelpersForDelete.mockImplementation(async (projectPath: string, agentId: string) => {
      calls++;
      releaseHelpers(projectPath, agentId);
      // A start already in flight lands its helper during the first pass.
      if (calls === 1) agentsOf(projectPath).push(agent('late', { parentAgentId: 'orch' }));
      return { ok: true, message: 'Kept', helperIds: calls === 1 ? ['h1', 'h2'] : ['late'] };
    });
    const result = await turnOffOrchestration(PROJECT, 'orch', 'keep');
    expect(calls).toBe(2);
    expect(result).toMatchObject({ ok: true, helperIds: ['h1', 'h2', 'late'] });
    expect(find('late').parentAgentId).toBeUndefined();
  });

  it.each([true, false])('says which helpers both passes disposed, with the late pass ok: %s', async (ok) => {
    const first = { projectPath: PROJECT, agentId: 'h1' }, second = { projectPath: '/other', agentId: 'late' };
    let passes = 0;
    mocks.resolveHelpersForDelete.mockImplementation(async (projectPath: string, _id: string, _c: string, opts: { dryRun?: boolean } = {}) => {
      if (opts.dryRun) return { ok: true, message: 'Would delete' };
      if (++passes === 1) {
        agentsOf(projectPath).push(agent('late', { parentAgentId: 'orch' }));
        return { ok: true, message: 'Deleted', helperIds: ['h1'], disposedAgents: [first] };
      }
      return { ok, message: 'second pass', helperIds: ['late'], disposedAgents: [second] };
    });
    const result = await turnOffOrchestration(PROJECT, 'orch', 'dispose');
    expect(passes).toBe(2);
    expect(result).toMatchObject({ ok, helperIds: ok ? ['h1', 'late'] : ['late'], disposedAgents: [first, second] });
  });

  it('does not write orchestrate: false for an agent already off', async () => {
    find('orch').orchestration = { maxHelpers: 3 };
    mocks.resolveHelpersForDelete.mockImplementation(async (projectPath: string, agentId: string) => {
      releaseHelpers(projectPath, agentId);
      return { ok: true, message: 'Kept', helperIds: ['h1', 'h2'] };
    });
    expect((await turnOffOrchestration(PROJECT, 'orch', 'keep')).ok).toBe(true);
    expect(agentConfig.setOrchestrationConfig).not.toHaveBeenCalled();
    expect(find('orch').orchestration).toEqual({ maxHelpers: 3 });
  });

  it('runs after a policy change in flight, not alongside it', async () => {
    const order: string[] = [];
    const realSet = vi.mocked(agentConfig.setOrchestrationConfig).getMockImplementation()!;
    const firstSetStarted = deferred<void>();
    const releaseFirstSet = deferred<void>();
    let setCalls = 0;
    vi.mocked(agentConfig.setOrchestrationConfig).mockImplementation(async (...args) => {
      if (++setCalls === 1) {
        firstSetStarted.resolve();
        await releaseFirstSet.promise;
      }
      order.push(`set:${JSON.stringify(args[2])}`);
      return realSet(...args);
    });
    mocks.resolveHelpersForDelete.mockImplementation(async (projectPath: string, agentId: string) => {
      order.push('cascade');
      releaseHelpers(projectPath, agentId);
      return { ok: true, message: 'Kept', helperIds: [] };
    });
    try {
      const policyChange = setOrchestrationPolicy(PROJECT, 'orch', { control: 'ask-everything' });
      const turnOff = turnOffOrchestration(PROJECT, 'orch', 'keep');
      try {
        await Promise.race([firstSetStarted.promise, policyChange]);
        expect(setCalls).toBe(1);
        await flushMicrotasks();
        expect(order).toEqual([]);
      } finally {
        releaseFirstSet.resolve();
      }
      await Promise.all([policyChange, turnOff]);
    } finally {
      vi.mocked(agentConfig.setOrchestrationConfig).mockImplementation(realSet);
    }
    expect(order[0]).toContain('ask-everything');
    expect(order[1]).toBe('cascade');
    expect(find('orch').orchestration).toEqual({ orchestrate: false, maxHelpers: 3, control: 'ask-everything' });
  });

  it('a forced turn-off stops at a helper that couldn\'t be checked', async () => {
    state.running.add('h1');
    const unchecked = { ok: false, message: "h1 couldn't be checked (couldn't check, EIO), so it can't be disposed, even with force", blocked: [{ agentId: 'h1', name: 'h1', checks: { dirty: 0, unpushed: 0, unmerged: null, error: "couldn't check, EIO" } }] };
    mocks.resolveHelpersForDelete.mockResolvedValue(unchecked);
    const result = await turnOffOrchestration(PROJECT, 'orch', 'dispose', { force: true });
    expect(result).toMatchObject({ ok: false, blocked: unchecked.blocked });
    expect(mocks.resolveHelpersForDelete).toHaveBeenCalledWith(PROJECT, 'orch', 'dispose', { dryRun: true, force: true });
    expect(mocks.killAgent).not.toHaveBeenCalled();
    expect(agentConfig.setOrchestrationConfig).not.toHaveBeenCalled();
    expect(isOrchestrationEnabled('orch')).toBe(true);
  });

  it('passes force through', async () => {
    mocks.resolveHelpersForDelete.mockImplementation(async (projectPath: string, agentId: string) => {
      releaseHelpers(projectPath, agentId);
      return { ok: true, message: 'Disposed', helperIds: [] };
    });
    await turnOffOrchestration(PROJECT, 'orch', 'dispose', { force: true });
    expect(mocks.resolveHelpersForDelete).toHaveBeenLastCalledWith(PROJECT, 'orch', 'dispose', { force: true });
  });

  it('rejects an unknown choice and reports an unknown agent', async () => {
    await expect(turnOffOrchestration(PROJECT, 'orch', 'maybe' as never)).rejects.toThrow(/Unknown choice/);
    expect(await turnOffOrchestration(PROJECT, 'nobody', 'keep')).toEqual({ ok: false, message: 'Agent not found' });
  });

  it('dispose stops running nested grandchild helpers and notifies delete review effect', async () => {
    agentsOf(PROJECT).push(agent('grandchild', { parentAgentId: 'h1' }));
    state.running.add('grandchild');
    mocks.resolveHelpersForDelete.mockImplementation(async (projectPath: string, agentId: string, _c: string, opts: { dryRun?: boolean } = {}) => {
      if (!opts.dryRun) releaseHelpers(projectPath, agentId);
      return { ok: true, message: 'Disposed', helperIds: ['h1', 'h2', 'grandchild'] };
    });
    const onEffect = vi.fn();
    const result = await withDeleteReview(async () => {}, () => turnOffOrchestration(PROJECT, 'orch', 'dispose'), onEffect);
    expect(result.ok).toBe(true);
    expect(mocks.killAgent).toHaveBeenCalledWith('grandchild', PROJECT, undefined, 'user', {
      waitForExit: true, throwOnFailure: true, beforeStop: expect.any(Function), recheckBeforeEscalation: true,
    });
    expect(onEffect).toHaveBeenCalledTimes(1);
  });

  describe('helper stops under a delete review', () => {
    /** What the person saw. A helper that appeared since is not on it. */
    const reviewed = new Set(['h1', 'h2']);
    let steps: string[];
    let lapsed: string | undefined;
    const progress = new Set<DeleteReviewProgress>();
    const guard = async (_project: string, id: string) => {
      steps.push(`review:${id}`);
      if (!reviewed.has(id)) throw new Error('This target was not in the approved review.');
    };
    const checkCurrent = () => { if (lapsed) throw new Error(lapsed); };
    const settle = () => withDeleteReview(guard, () => settleHelpers(PROJECT, 'orch', 'dispose', undefined),
      () => { steps.push('effect'); }, checkCurrent, { force: false, progress });
    /** As killAgent does: asks `beforeStop`, waits, then asks again right before the stop. */
    const stopAfter = (wait: (id: string) => void) => {
      mocks.killAgent.mockImplementation(async (id: string, _p: string, _o: unknown, _t: unknown, opts: { beforeStop?: () => void }) => {
        opts.beforeStop?.();
        await Promise.resolve();
        wait(id);
        opts.beforeStop?.();
        steps.push(`stop:${id}`);
        state.running.delete(id);
      });
    };
    const disposed = () => mocks.resolveHelpersForDelete.mock.calls.filter((call) => !call[3]?.dryRun);

    beforeEach(() => {
      steps = [];
      progress.clear();
      lapsed = undefined;
      state.running.add('h1');
      state.running.add('h2');
      mocks.resolveHelpersForDelete.mockResolvedValue({ ok: true, message: 'Disposed', helperIds: ['h1', 'h2'] });
      stopAfter(() => {});
    });

    it('matches each helper to the review before stopping it', async () => {
      await expect(settle()).resolves.toMatchObject({ ok: true });
      expect(steps).toEqual(['review:h1', 'effect', 'stop:h1', 'review:h2', 'effect', 'stop:h2']);
      expect(disposed()).toHaveLength(1);
    });

    it('neither stops nor disposes a helper added since the review', async () => {
      agentsOf(PROJECT).push(agent('late', { parentAgentId: 'orch' }));
      state.running.add('late');
      await expect(settle()).rejects.toThrow('This target was not in the approved review.');
      expect(steps).toEqual(['review:h1', 'effect', 'stop:h1', 'review:h2', 'effect', 'stop:h2', 'review:late']);
      expect(state.running.has('late')).toBe(true);
      expect(disposed()).toHaveLength(0);
    });

    it('refuses a stop whose approval lapsed while the stop waited', async () => {
      stopAfter((id) => { if (id === 'h2') lapsed = 'This batch approval expired.'; });
      await expect(settle()).rejects.toThrow('This batch approval expired.');
      expect(steps).toEqual(['review:h1', 'effect', 'stop:h1', 'review:h2', 'effect']);
      expect([...progress]).toEqual(['helperStopped']);
      expect(state.running.has('h2')).toBe(true);
      expect(disposed()).toHaveLength(0);
    });

    it('passes a remote authority refusal through unchanged', async () => {
      const refusal = new RemoteManagementAuthorityError();
      mocks.killAgent.mockRejectedValueOnce(refusal);
      await expect(settle()).rejects.toBe(refusal);
      expect(disposed()).toHaveLength(0);
    });

    it('ends at a stop that fails, without repeating its error text', async () => {
      mocks.killAgent.mockRejectedValueOnce(new Error('EACCES: /private/folder'));
      await expect(settle()).rejects.toThrow(new Error("h1 couldn't be stopped, so nothing more was deleted."));
      expect(mocks.killAgent).toHaveBeenCalledTimes(1);
      expect(disposed()).toHaveLength(0);
    });

    it('stops nothing and records nothing for a helper that exited while it was checked', async () => {
      const exiting = async (_project: string, id: string) => { state.running.delete(id); };
      const onEffect = vi.fn();
      await withDeleteReview(exiting, () => settleHelpers(PROJECT, 'orch', 'dispose', undefined), onEffect);
      expect(mocks.killAgent).not.toHaveBeenCalled();
      expect(onEffect).not.toHaveBeenCalled();
      expect(disposed()).toHaveLength(1);
    });

    it('adds no stop options without a review', async () => {
      await settleHelpers(PROJECT, 'orch', 'dispose', undefined);
      expect(mocks.killAgent.mock.calls.map((call) => call[4])).toStrictEqual([{ waitForExit: true }, { waitForExit: true }]);
    });
  });

  it('never opens a gate that was already closed when settleHelpers fails or throws', async () => {
    setOrchestrationEnabled('orch', false);
    mocks.resolveHelpersForDelete.mockResolvedValueOnce({ ok: false, message: 'blocked' });
    expect((await turnOffOrchestration(PROJECT, 'orch', 'keep')).ok).toBe(false);
    expect(isOrchestrationEnabled('orch')).toBe(false);

    mocks.resolveHelpersForDelete.mockRejectedValueOnce(new Error('cascade boom'));
    await expect(turnOffOrchestration(PROJECT, 'orch', 'keep')).rejects.toThrow('cascade boom');
    expect(isOrchestrationEnabled('orch')).toBe(false);
  });

  it('re-closes the gate after writing orchestrate: false even if reopened during the write', async () => {
    const realSet = vi.mocked(agentConfig.setOrchestrationConfig).getMockImplementation()!;
    mocks.resolveHelpersForDelete.mockImplementation(async (projectPath: string, agentId: string) => {
      releaseHelpers(projectPath, agentId);
      return { ok: true, message: 'Kept', helperIds: ['h1', 'h2'] };
    });
    vi.mocked(agentConfig.setOrchestrationConfig).mockImplementationOnce(async (...args) => {
      setOrchestrationEnabled('orch', true);
      return realSet(...args);
    });
    const result = await turnOffOrchestration(PROJECT, 'orch', 'keep');
    expect(result.ok).toBe(true);
    expect(isOrchestrationEnabled('orch')).toBe(false);
  });

  it('preserves first-pass disposedAgents when the late helper pass fails without disposing anything', async () => {
    const first = { projectPath: PROJECT, agentId: 'h1' };
    let passes = 0;
    mocks.resolveHelpersForDelete.mockImplementation(async (projectPath: string, _id: string, _c: string, opts: { dryRun?: boolean } = {}) => {
      if (opts.dryRun) return { ok: true, message: 'Would delete' };
      if (++passes === 1) {
        agentsOf(projectPath).push(agent('late', { parentAgentId: 'orch' }));
        return { ok: true, message: 'Deleted', helperIds: ['h1'], disposedAgents: [first] };
      }
      return { ok: false, message: 'late blocked' };
    });
    const result = await turnOffOrchestration(PROJECT, 'orch', 'dispose');
    expect(result).toMatchObject({ ok: false, disposedAgents: [first] });
  });
});

describe('cross-project helpers (#2512)', () => {
  it('opens the crossProject gate only when orchestration and cross-project helpers are both on', async () => {
    setAgents(PROJECT, [agent('orch')]);
    live('orch');
    await setOrchestrationPolicy(PROJECT, 'orch', { crossProjectHelpers: true });
    expect(isOrchestrationEnabled('orch')).toBe(false);
    expect(isCrossProjectEnabled('orch')).toBe(false);

    await setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: true });
    expect(isOrchestrationEnabled('orch')).toBe(true);
    expect(isCrossProjectEnabled('orch')).toBe(true);
    expect(await isCrossProjectAllowed(PROJECT, 'orch')).toBe(true);

    await setOrchestrationPolicy(PROJECT, 'orch', { orchestrate: false });
    expect(isCrossProjectEnabled('orch')).toBe(false);
    expect(await isCrossProjectAllowed(PROJECT, 'orch')).toBe(false);
  });

  it('opens it at spawn from the saved policy', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true, crossProjectHelpers: true } }), agent('plain', { orchestration: { orchestrate: true } })]);
    live('orch');
    live('plain');
    await syncOrchestrationGate(PROJECT, 'orch');
    await syncOrchestrationGate(PROJECT, 'plain');
    expect(isCrossProjectEnabled('orch')).toBe(true);
    expect(isOrchestrationEnabled('plain')).toBe(true);
    expect(isCrossProjectEnabled('plain')).toBe(false);
  });

  it('turning only cross-project helpers off closes that gate and keeps orchestration', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true, crossProjectHelpers: true } })]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');
    const result = await setOrchestrationPolicy(PROJECT, 'orch', { crossProjectHelpers: false });
    expect(result.ok).toBe(true);
    expect(result.crossProjectHelpersKept).toBeUndefined();
    expect(isOrchestrationEnabled('orch')).toBe(true);
    expect(isCrossProjectEnabled('orch')).toBe(false);
  });

  it('turning cross-project helpers off settles nothing and reports the helpers that keep running, and omits the count otherwise', async () => {
    setAgents(PROJECT, [
      agent('orch', { orchestration: { orchestrate: true, crossProjectHelpers: true } }),
      agent('h1', { parentAgentId: 'orch' }),
    ]);
    setAgents(OTHER_PROJECT, [
      agent('x1', { parentAgentId: 'orch', parentProjectPath: PROJECT }),
      agent('x2', { parentAgentId: 'orch', parentProjectPath: PROJECT }),
    ]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');

    // Unrelated patch while crossProjectHelpers stays true must not report crossProjectHelpersKept.
    const unrelated = await setOrchestrationPolicy(PROJECT, 'orch', { maxHelpers: 8 });
    expect(unrelated.ok).toBe(true);
    expect(unrelated.crossProjectHelpersKept).toBeUndefined();

    // Turning crossProjectHelpers off with 2 cross-project helpers and 1 home helper counts only the 2 elsewhere.
    const result = await setOrchestrationPolicy(PROJECT, 'orch', { crossProjectHelpers: false });
    expect(result).toMatchObject({ ok: true, crossProjectHelpersKept: 2 });
    expect(mocks.resolveHelpersForDelete).not.toHaveBeenCalled();
    expect(find('x1', OTHER_PROJECT).parentAgentId).toBe('orch');

    // Boundary count of 1 cross-project helper (kept > 0) is also reported.
    setAgents(PROJECT, [agent('single', { orchestration: { orchestrate: true, crossProjectHelpers: true } })]);
    setAgents(OTHER_PROJECT, [agent('s1', { parentAgentId: 'single', parentProjectPath: PROJECT })]);
    expect(await setOrchestrationPolicy(PROJECT, 'single', { crossProjectHelpers: false }))
      .toMatchObject({ ok: true, crossProjectHelpersKept: 1 });

    // Turning crossProjectHelpers off while orchestrate is already false does not report kept helpers.
    setAgents(PROJECT, [agent('dormant', { orchestration: { orchestrate: false, crossProjectHelpers: true } })]);
    setAgents(OTHER_PROJECT, [agent('x2', { parentAgentId: 'dormant', parentProjectPath: PROJECT })]);
    const dormantResult = await setOrchestrationPolicy(PROJECT, 'dormant', { crossProjectHelpers: false });
    expect(dormantResult.ok).toBe(true);
    expect(dormantResult.crossProjectHelpersKept).toBeUndefined();
  });

  it('isCrossProjectAllowed delegates to isDispatcherAgent for the Dispatcher coordinator path', async () => {
    const enabledSpy = vi.spyOn(dispatcherSettings, 'isDispatcherEnabled').mockReturnValue(true);
    try {
      const dispatcherPath = getDispatcherPath();
      expect(await isCrossProjectAllowed(dispatcherPath, 'disp-1')).toBe(false);
      setDispatcherAgent('disp-1', true);
      expect(await isCrossProjectAllowed(dispatcherPath, 'disp-1')).toBe(true);
    } finally {
      enabledSpy.mockRestore();
    }
  });

  it('a read closes the crossProject gate when the setting is now off on disk, never opens it', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true, crossProjectHelpers: true } })]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');
    find('orch').orchestration = { orchestrate: true };
    await getOrchestrationPolicy(PROJECT, 'orch');
    expect(isOrchestrationEnabled('orch')).toBe(true);
    expect(isCrossProjectEnabled('orch')).toBe(false);
    find('orch').orchestration = { orchestrate: true, crossProjectHelpers: true };
    await getOrchestrationPolicy(PROJECT, 'orch');
    expect(isCrossProjectEnabled('orch')).toBe(false);
  });

  it('isCrossProjectAllowed is false for an unknown agent or a closed gate', async () => {
    expect(await isCrossProjectAllowed(PROJECT, 'nobody')).toBe(false);
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true, crossProjectHelpers: true } })]);
    expect(await isCrossProjectAllowed(PROJECT, 'orch')).toBe(false);
  });

  it('turn-off dispose stops each running helper in its own project', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true } }), agent('h1', { parentAgentId: 'orch' })]);
    setAgents(OTHER_PROJECT, [agent('x1', { parentAgentId: 'orch', parentProjectPath: PROJECT })]);
    state.running.add('h1');
    state.running.add('x1');
    mocks.resolveHelpersForDelete.mockImplementation(async (_p: string, _id: string, _c: string, opts: { dryRun?: boolean } = {}) => {
      if (!opts.dryRun) {
        delete find('h1').parentAgentId;
        delete find('x1', OTHER_PROJECT).parentAgentId;
      }
      return { ok: true, message: 'Disposed', helperIds: ['h1', 'x1'] };
    });
    const result = await turnOffOrchestration(PROJECT, 'orch', 'dispose');
    expect(result).toMatchObject({ ok: true, helperIds: ['h1', 'x1'] });
    expect(mocks.killAgent).toHaveBeenCalledWith('h1', PROJECT, undefined, 'user', { waitForExit: true });
    expect(mocks.killAgent).toHaveBeenCalledWith('x1', OTHER_PROJECT, undefined, 'user', { waitForExit: true });
  });

  it('turn-off keep settles a helper that appeared in another project meanwhile', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { orchestrate: true } }), agent('h1', { parentAgentId: 'orch' })]);
    setAgents(OTHER_PROJECT, []);
    let calls = 0;
    mocks.resolveHelpersForDelete.mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        delete find('h1').parentAgentId;
        agentsOf(OTHER_PROJECT).push(agent('late', { parentAgentId: 'orch', parentProjectPath: PROJECT }));
        return { ok: true, message: 'Kept', helperIds: ['h1'] };
      }
      delete find('late', OTHER_PROJECT).parentAgentId;
      return { ok: true, message: 'Kept', helperIds: ['late'] };
    });
    const result = await turnOffOrchestration(PROJECT, 'orch', 'keep');
    expect(calls).toBe(2);
    expect(result).toMatchObject({ ok: true, helperIds: ['h1', 'late'] });
  });

  it('the helper limit counts helpers in other projects', async () => {
    setAgents(PROJECT, [
      agent('orch', { orchestration: { orchestrate: true, maxHelpers: 2 } }),
      agent('h1', { parentAgentId: 'orch' }),
    ]);
    setAgents(OTHER_PROJECT, [agent('x1', { parentAgentId: 'orch', parentProjectPath: PROJECT })]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');
    expect(await checkHelperLimitFor(PROJECT, 'orch')).toMatchObject({ ok: false, reason: 'agent-limit', helperCount: 2 });
  });
});

describe('withAgentLock', () => {
  it('keys on the agent id alone, so two project paths for one agent share the lock', async () => {
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const first = withAgentLock(PROJECT, 'orch', async () => { order.push('first start'); await held; order.push('first end'); });
    const second = withAgentLock(OTHER_PROJECT, 'orch', async () => { order.push('second'); });
    const other = withAgentLock(PROJECT, 'someone-else', async () => { order.push('other agent'); });
    await other;
    expect(order).toEqual(['first start', 'other agent']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first start', 'other agent', 'first end', 'second']);
  });
});

describe('resolveHelperLaunchSettings', () => {
  it('gives bypass helpers to a running bypass orchestrator with same', async () => {
    setAgents(PROJECT, [agent('orch', { freeAgentMode: true })]);
    live('orch', { freeAgentMode: true, permissionMode: 'skip-all' });
    expect(await resolveHelperLaunchSettings(PROJECT, 'orch')).toMatchObject({
      freeAgentMode: true, permissionMode: 'skip-all', level: 'bypass', clamped: false, helperProvider: 'claude-code',
    });
  });

  it('follows the live level, not the saved Free Agent Mode', async () => {
    setAgents(PROJECT, [agent('orch', { freeAgentMode: true })]);
    // Lowered to auto in chat since it started.
    live('orch', { freeAgentMode: true, permissionMode: 'auto' });
    expect((await resolveHelperLaunchSettings(PROJECT, 'orch')).level).toBe('auto');
  });

  it('clamps to standard when the orchestrator isn\'t running, runs elsewhere, or its mode is unknown', async () => {
    setAgents(PROJECT, [agent('orch', { freeAgentMode: true })]);
    expect(await resolveHelperLaunchSettings(PROJECT, 'orch')).toMatchObject({ freeAgentMode: false, permissionMode: 'auto', level: 'standard' });
    live('orch', { freeAgentMode: true, permissionMode: 'skip-all' }, OTHER_PROJECT);
    expect((await resolveHelperLaunchSettings(PROJECT, 'orch')).level).toBe('standard');
    live('orch', { freeAgentMode: true });
    expect((await resolveHelperLaunchSettings(PROJECT, 'orch')).level).toBe('standard');
    live('orch');
    expect((await resolveHelperLaunchSettings(PROJECT, 'orch')).level).toBe('standard');
  });

  it('never exceeds a standard orchestrator, whatever the policy asks', async () => {
    for (const access of ['same', 'standard', 'auto', 'bypass'] as const) {
      setAgents(PROJECT, [agent('orch', { orchestration: { access } })]);
      live('orch', { freeAgentMode: false, permissionMode: 'skip-all' });
      expect(await resolveHelperLaunchSettings(PROJECT, 'orch')).toMatchObject({ freeAgentMode: false, permissionMode: 'auto', level: 'standard' });
    }
  });

  it('ranks for the helper\'s provider', async () => {
    setAgents(PROJECT, [agent('orch')]);
    live('orch', { freeAgentMode: true, permissionMode: 'auto' });
    expect((await resolveHelperLaunchSettings(PROJECT, 'orch')).level).toBe('auto');
    expect(await resolveHelperLaunchSettings(PROJECT, 'orch', { helperProvider: 'copilot-cli' })).toMatchObject({ level: 'standard', clamped: true });
  });

  it('uses a fixed lower level', async () => {
    setAgents(PROJECT, [agent('orch', { orchestration: { access: 'standard' } })]);
    live('orch', { freeAgentMode: true, permissionMode: 'skip-all' });
    expect(await resolveHelperLaunchSettings(PROJECT, 'orch')).toMatchObject({ freeAgentMode: false, level: 'standard' });
  });

  it('throws for an unknown orchestrator', async () => {
    await expect(resolveHelperLaunchSettings(PROJECT, 'nope')).rejects.toThrow(/not found/);
  });
});

describe('checkHelperLimitFor', () => {
  async function orchestrating(id: string, extra: Partial<DurableAgentConfig> = {}): Promise<DurableAgentConfig> {
    return agent(id, { ...extra, orchestration: { orchestrate: true, ...extra.orchestration } });
  }

  it('refuses when orchestration is off', async () => {
    setAgents(PROJECT, [agent('orch')]);
    live('orch');
    expect(await checkHelperLimitFor(PROJECT, 'orch')).toMatchObject({ ok: false, reason: 'orchestration-off', message: 'Orchestration is turned off for this agent.' });
  });

  it('refuses when the policy is on but the gate is closed (not running)', async () => {
    setAgents(PROJECT, [await orchestrating('orch')]);
    expect(await checkHelperLimitFor(PROJECT, 'orch')).toMatchObject({ ok: false, reason: 'orchestration-off' });
  });

  it('counts the orchestrator\'s live helpers against its limit', async () => {
    setAgents(PROJECT, [
      await orchestrating('orch', { orchestration: { maxHelpers: 2 } }),
      agent('h1', { parentAgentId: 'orch', orchestrator: 'antigravity-cli' }),
      agent('h2', { parentAgentId: 'orch' }),
      agent('gone', { parentAgentId: 'orch', disposedAt: '2026-10-18T00:00:00Z' }),
    ]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');
    expect(await checkHelperLimitFor(PROJECT, 'orch')).toMatchObject({ ok: false, reason: 'agent-limit', helperCount: 2, maxHelpers: 2 });
  });

  it('counts live helpers in every project, each once, against the global cap', async () => {
    state.globalCap = 4;
    mocks.projectList.mockResolvedValue([
      { id: 'p1', name: 'app', path: PROJECT },
      { id: 'p1b', name: 'app again', path: path.join(PROJECT, '.') },
      { id: 'p2', name: 'other', path: OTHER_PROJECT },
    ]);
    setAgents(PROJECT, [await orchestrating('orch'), agent('h1', { parentAgentId: 'orch', orchestrator: 'antigravity-cli' })]);
    setAgents(path.join(PROJECT, '.'), agentsOf(PROJECT));
    setAgents(OTHER_PROJECT, [agent('o2'), agent('x1', { parentAgentId: 'o2', orchestrator: 'antigravity-cli' }), agent('x2', { parentAgentId: 'o2' })]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');
    expect(await checkHelperLimitFor(PROJECT, 'orch')).toMatchObject({ ok: true, totalHelperCount: 3, globalCap: 4 });
    state.globalCap = 3;
    expect(await checkHelperLimitFor(PROJECT, 'orch')).toMatchObject({ ok: false, reason: 'global-cap', totalHelperCount: 3 });
  });

  it('skips a project it can\'t read', async () => {
    mocks.projectList.mockResolvedValue([{ id: 'p2', name: 'other', path: OTHER_PROJECT }]);
    setAgents(PROJECT, [await orchestrating('orch'), agent('h1', { parentAgentId: 'orch', orchestrator: 'antigravity-cli' })]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');
    vi.mocked(agentConfig.listDurable).mockImplementation(async (p: string) => {
      if (p === OTHER_PROJECT) throw new Error('unreadable');
      return agentsOf(p);
    });
    expect(await checkHelperLimitFor(PROJECT, 'orch')).toMatchObject({ ok: true, helperCount: 1, totalHelperCount: 1 });
  });

  it('uses the given project paths instead of the store', async () => {
    setAgents(PROJECT, [await orchestrating('orch')]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');
    await checkHelperLimitFor(PROJECT, 'orch', { projectPaths: [] });
    expect(mocks.projectList).not.toHaveBeenCalled();
  });

  it('throws OrchestratorNotFoundError for an unknown orchestrator', async () => {
    await expect(checkHelperLimitFor(PROJECT, 'ghost')).rejects.toBeInstanceOf(OrchestratorNotFoundError);
  });

  it('delegates Dispatcher coordinator path to checkControllerHelperLimitFor and enforces controllerCap and gate checks', async () => {
    const enabledSpy = vi.spyOn(dispatcherSettings, 'isDispatcherEnabled').mockReturnValue(true);
    try {
      const dispatcherPath = getDispatcherPath();
      state.controllerCap = 2;
      setAgents(dispatcherPath, [agent('ctrl')]);

      // Neither Dispatcher agent nor orchestration-enabled -> refuses with orchestration-off.
      expect(await checkHelperLimitFor(dispatcherPath, 'ctrl')).toMatchObject({
        ok: false, reason: 'orchestration-off', maxHelpers: 2, globalCap: 2,
      });

      // Open as Dispatcher agent (orchestration gate stays closed) -> allowed under cap, refused at cap.
      setDispatcherAgent('ctrl', true);
      expect(await checkHelperLimitFor(dispatcherPath, 'ctrl')).toMatchObject({
        ok: true, helperCount: 0, maxHelpers: 2, globalCap: 2,
      });
      setAgents(OTHER_PROJECT, [
        agent('c1', { parentAgentId: 'ctrl', parentProjectPath: dispatcherPath }),
        agent('c2', { parentAgentId: 'ctrl', parentProjectPath: dispatcherPath }),
      ]);
      expect(await checkControllerHelperLimitFor('ctrl', dispatcherPath)).toMatchObject({
        ok: false, reason: 'controller-cap', helperCount: 2, maxHelpers: 2, globalCap: 2,
      });

      // Not a Dispatcher agent, but orchestration gate is open -> still allowed under controllerCap.
      setDispatcherAgent('ctrl', false);
      setAgents(OTHER_PROJECT, []);
      setOrchestrationEnabled('ctrl', true);
      expect(await checkControllerHelperLimitFor('ctrl', dispatcherPath)).toMatchObject({
        ok: true, helperCount: 0, maxHelpers: 2,
      });
    } finally {
      enabledSpy.mockRestore();
    }
  });
});

describe('dispose_helper and turn-off share the orchestrator lock (#2229)', () => {
  const clean = { dirty: 0, unpushed: 0, unmerged: 0 };

  beforeEach(async () => {
    setAgents(PROJECT, [
      agent('orch', { orchestration: { orchestrate: true } }),
      agent('h1', { parentAgentId: 'orch', orchestrator: 'antigravity-cli' }),
    ]);
    live('orch');
    await syncOrchestrationGate(PROJECT, 'orch');
    mocks.resolveHelpersForDelete.mockImplementation(async (projectPath: string, agentId: string) => {
      for (const a of agentsOf(projectPath)) if (a.parentAgentId === agentId && !a.disposedAt) delete a.parentAgentId;
      return { ok: true, message: 'Kept', helperIds: [] } satisfies HelperCascadeResult;
    });
    // Like agent-config's disposeHelper: refuses a helper that changed parent.
    mocks.disposeHelper.mockImplementation(async (projectPath: string, id: string, opts: { expectedParentId?: string } = {}) => {
      const row = agentsOf(projectPath).find((a) => a.id === id)!;
      if (opts.expectedParentId !== undefined && row.parentAgentId !== opts.expectedParentId) {
        return { ok: false, message: `${id} is no longer a helper of this agent` };
      }
      row.disposedAt = '2026-10-18T03:00:00Z';
      return { ok: true, message: 'Disposed', checks: clean };
    });
  });

  it('a turn-off "keep" that arrives mid-dispose waits until the dispose is done', async () => {
    const checks = deferred<typeof clean>();
    mocks.getDisposeChecks.mockReturnValue(checks.promise);

    const dispose = disposeHelperTool('orch', { helper: 'h1' });
    let turnOff: ReturnType<typeof turnOffOrchestration>;
    try {
      await vi.waitFor(() => expect(mocks.getDisposeChecks).toHaveBeenCalled());
      turnOff = turnOffOrchestration(PROJECT, 'orch', 'keep');
      await flushMicrotasks();
      // The keep can't release h1 while its dispose holds the lock.
      expect(mocks.resolveHelpersForDelete).not.toHaveBeenCalled();
      expect(find('h1').parentAgentId).toBe('orch');
    } finally {
      checks.resolve(clean);
    }

    const result = await dispose;
    expect(JSON.parse(result.content[0].text!)).toMatchObject({ status: 'disposed' });
    expect(mocks.disposeHelper).toHaveBeenCalledWith(PROJECT, 'h1', { force: false, expectedParentId: 'orch' });
    expect(await turnOff).toMatchObject({ ok: true });
    expect(find('h1')).toMatchObject({ parentAgentId: 'orch', disposedAt: expect.any(String) });
  });

  it('a dispose that arrives during a turn-off "keep" finds the helper released and refuses', async () => {
    mocks.getDisposeChecks.mockResolvedValue(clean);
    const release = deferred<void>();
    mocks.resolveHelpersForDelete.mockImplementation(async (projectPath: string, agentId: string) => {
      await release.promise;
      for (const a of agentsOf(projectPath)) if (a.parentAgentId === agentId) delete a.parentAgentId;
      return { ok: true, message: 'Kept', helperIds: ['h1'] } satisfies HelperCascadeResult;
    });

    const turnOff = turnOffOrchestration(PROJECT, 'orch', 'keep');
    let dispose: ReturnType<typeof disposeHelperTool>;
    try {
      await vi.waitFor(() => expect(mocks.resolveHelpersForDelete).toHaveBeenCalled());
      dispose = disposeHelperTool('orch', { helper: 'h1', force: true });
      await flushMicrotasks();
      expect(mocks.getDisposeChecks).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }

    await turnOff;
    const result = await dispose;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/not one of your helpers/);
    expect(mocks.disposeHelper).not.toHaveBeenCalled();
    expect(mocks.killAgent).not.toHaveBeenCalled();
    expect(find('h1').disposedAt).toBeUndefined();
  });
});

describe('the Clubhouse MCP always runs', () => {
  it('never reads orchestration off for want of MCP, for an agent or a helper in any project', async () => {
    setAgents(OTHER_PROJECT, [
      agent('cross', { parentAgentId: 'orch', parentProjectPath: PROJECT }),
      agent('plain', { orchestration: { orchestrate: true, crossProjectHelpers: true } }),
    ]);
    const policies = await resolveOrchestrationPolicies(OTHER_PROJECT, agentsOf(OTHER_PROJECT));
    expect(policies.get('cross')).not.toHaveProperty('mcpOff');
    expect(policies.get('plain')).not.toHaveProperty('mcpOff');
    expect(policies.get('plain')).toMatchObject({ orchestrate: true, crossProjectHelpers: true });
    // A helper is still never connected to the Dispatcher: it talks only to its parent.
    expect(policies.get('cross')?.connectToDispatcher).toBe(false);
  });
});

describe('an agent whose config couldn\'t be read at start', () => {
  it('stays closed while the read fails, and opens when a refresh reads it', async () => {
    const agentId = 'unreadable-agent';
    live(agentId);
    setMcpCallerUnreadable(agentId, PROJECT);
    const read = vi.mocked(agentConfig.getDurableConfig);
    const stop = watchMcpCallers();
    try {
      read.mockRejectedValueOnce(new Error('still unreadable'));
      for (const listener of configListeners) listener(PROJECT);
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      await flushMicrotasks();
      expect(mcpCallAccess(agentId, PROJECT)).toBe('closed');

      read.mockResolvedValueOnce({ id: agentId, name: 'found', color: 'indigo', createdAt: 'now' } as never);
      for (const listener of configListeners) listener(PROJECT);
      await vi.waitFor(() => expect(mcpCallerKind(agentId)).toBe('durable'));
      expect(mcpCallAccess(agentId, PROJECT)).toBe('open');

      // Config changes in unrelated projects do not refresh callers in PROJECT.
      read.mockClear();
      for (const listener of configListeners) listener(OTHER_PROJECT);
      await flushMicrotasks();
      expect(read).not.toHaveBeenCalled();
    } finally {
      stop();
      registry.delete(agentId);
    }
  });
});

it.each(['durable', 'helper'] as const)('closes a running %s MCP caller when its saved authority cannot be strictly verified (#3686)', async (kind) => {
  const agentId = `unverified-running-${kind}`;
  live(agentId);
  setMcpCaller(agentId, PROJECT, kind === 'helper' ? { parentAgentId: 'parent' } : {});
  expect(mcpCallAccess(agentId, PROJECT)).toBe('open');
  const stop = watchMcpCallers();
  try {
    vi.mocked(agentConfig.getDurableConfig).mockRejectedValueOnce(new Error('Cannot verify the saved execution policy'));
    for (const listener of configListeners) listener(PROJECT);
    await vi.waitFor(() => expect(mcpCallAccess(agentId, PROJECT)).toBe('closed'));
    expect(agentConfig.getDurableConfig).toHaveBeenCalledWith(PROJECT, agentId, { forLaunch: true });
  } finally { stop(); registry.delete(agentId); }
});


it('keeps a quick caller’s scope through storage failure and recovery without durable verification (#3686)', async () => {
  const { mcpCallerParent, setMcpCallerQuick } = await import('./clubhouse-mcp/mcp-call-gate');
  const agentId = 'quick_refresh_scope';
  live(agentId);
  setMcpCallerQuick(agentId, PROJECT);
  const read = vi.mocked(agentConfig.getDurableConfig);
  const stop = watchMcpCallers();
  try {
    expect(configListeners.size).toBe(1);
    for (const result of [null, new Error('Cannot verify corrupt storage'), agent(agentId, { parentAgentId: 'unrelated-parent' })]) {
      read.mockReset();
      if (result instanceof Error) read.mockRejectedValue(result);
      else read.mockResolvedValue(result);
      for (const listener of configListeners) listener(PROJECT);
      expect(read).not.toHaveBeenCalled();
      expect(mcpCallerKind(agentId)).toBe('quick');
      expect(mcpCallAccess(agentId, PROJECT)).toBe('open');
      expect(mcpCallerParent(agentId)).toBeUndefined();
      expect(mcpCallAccess(agentId, undefined)).toBe('closed');
    }
  } finally {
    read.mockReset().mockImplementation(async (projectPath, id) => agentsOf(projectPath).find((a) => a.id === id) ?? null);
    stop(); registry.delete(agentId);
  }
});

it('saveWireRemoval fences connectToDispatcher write through setOrchestrationPolicy commitPrecondition during resolveFor (#4664)', async () => {
  const { saveWireRemoval } = await import('./dispatcher-wire-source');
  const { readProjectAgentDefaults } = await import('./agent-settings-service');
  const { ConnectionsAuthorizationRevokedError } = await import('./connection-auth-fence');
  setAgents(PROJECT, [agent('target', { orchestration: { connectToDispatcher: true } })]);
  mocks.projectList.mockResolvedValue([{ id: 'p1', name: 'App', path: PROJECT }]);
  let authorized = true;
  let committed = false;
  const precondition = {
    prepare: async () => { if (!authorized) throw new ConnectionsAuthorizationRevokedError(); },
    check: () => { if (!authorized) throw new ConnectionsAuthorizationRevokedError(); },
    atomicCommitted: () => { committed = true; },
  };
  const readDefaults = vi.mocked(readProjectAgentDefaults).mockImplementationOnce(async () => {
    authorized = false;
    return {};
  });
  await expect(saveWireRemoval('target', precondition)).rejects.toThrow(ConnectionsAuthorizationRevokedError);
  expect(readDefaults).toHaveBeenCalled();
  expect(committed).toBe(false);
  expect(agentConfig.setOrchestrationConfig).not.toHaveBeenCalled();
  expect(find('target').orchestration).toEqual({ connectToDispatcher: true });
});
