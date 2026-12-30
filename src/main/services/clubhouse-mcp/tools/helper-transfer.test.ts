import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _setHelperEvalsStoreForTesting, type HelperEvalsStore } from '../../helper-evals-store';
const evalStore = {
  start: vi.fn(async (..._args: unknown[]) => {}),
  spawn: vi.fn(async (..._args: unknown[]) => {}),
  wake: vi.fn(async (..._args: unknown[]) => {}),
  reroute: vi.fn(async (..._args: unknown[]) => {}),
  transfer: vi.fn(async (..._args: unknown[]) => {}),
  handoff: vi.fn(async (..._args: unknown[]) => {}),
  dispose: vi.fn(async (..._args: unknown[]) => {}),
};
import type { AgentGrantChanges } from '../../../../shared/agent-grant-changes';
import type { ChatQuestion } from '../../../../shared/chat';
import { IPC } from '../../../../shared/ipc-channels';
import {
  resolveHelperAccess,
  resolveOrchestrationPolicy,
  type ResolvedOrchestrationPolicy,
} from '../../../../shared/orchestration-policy';
import type { DurableAgentConfig, Project } from '../../../../shared/types';

const PROJECT_A = path.join(os.tmpdir(), 'clubhouse-transfer-project-a');
const PROJECT_B = path.join(os.tmpdir(), 'clubhouse-transfer-project-b');
const DISPATCHER_PATH = path.join(os.tmpdir(), 'clubhouse-transfer-dispatcher');
const DISPATCHER_CHAT_PATH = path.join(os.tmpdir(), 'clubhouse-transfer-dispatcher-chat');
const DISPATCHER_HELPERS_PATH = path.join(os.tmpdir(), 'clubhouse-transfer-dispatcher-helpers');

interface FakeRuntime {
  sent: string[];
  pending: Set<string>;
  answers: Array<{ requestId: string; answers: unknown }>;
  exitListeners: Set<() => void>;
}

const mocks = vi.hoisted(() => ({
  agents: new Map<string, { projectPath: string; config: DurableAgentConfig }>(),
  grantChanges: new Map<string, AgentGrantChanges | undefined>(),
  unreadableGrants: new Set<string>(),
  running: new Set<string>(),
  stopping: new Set<string>(),
  runtimes: new Map<string, FakeRuntime>(),
  broadcast: vi.fn(),
  diffProjectAgents: vi.fn(async () => undefined),
  killAgent: vi.fn(async (id: string) => {
    mocks.running.delete(id);
  }),
  spawnAgent: vi.fn(async (opts: { agentId: string }) => {
    mocks.running.add(opts.agentId);
  }),
  findParentOverride: null as null | ((helperPath: string, helper: DurableAgentConfig) => Promise<{ projectPath: string; config: DurableAgentConfig } | null>),
  beforeTransferGuard: null as null | ((agent: DurableAgentConfig) => void),
  generation: 1,
}));

function samePath(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

const PROJECTS: Project[] = [
  { id: 'proj_a', name: 'Project A', path: PROJECT_A },
  { id: 'proj_b', name: 'Project B', path: PROJECT_B },
];

vi.mock('../../plugin-manifest-registry', () => ({
  getManifest: vi.fn(() => ({ permissions: ['mcp.tools'] })),
}));

vi.mock('../../project-store', () => ({
  list: vi.fn(async () => PROJECTS),
  peekProjects: vi.fn(() => PROJECTS),
  onProjectsChanged: vi.fn(() => () => {}),
}));

vi.mock('../../fs-utils', () => ({
  pathExists: vi.fn(async () => true),
}));

vi.mock('../../agent-config-queries', () => import('../../agent-config'));
vi.mock('../../agent-config', () => ({
  isSameProject: vi.fn(async (a: string, b: string) => samePath(a, b)),
  projectKey: vi.fn(async (p: string) => path.resolve(p)),
  agentConfigGeneration: vi.fn(() => mocks.generation),
  onAgentConfigChanged: vi.fn(() => () => {}),
  listDurable: vi.fn(async (projectPath: string) =>
    [...mocks.agents.values()]
      .filter((entry) => samePath(entry.projectPath, projectPath))
      .map((entry) => entry.config),
  ),
  peekDurableConfigs: vi.fn(async (projectPath: string) =>
    [...mocks.agents.values()]
      .filter((entry) => samePath(entry.projectPath, projectPath))
      .map((entry) => entry.config),
  ),
  getDurableConfig: vi.fn(async (projectPath: string, id: string) => {
    const entry = mocks.agents.get(id);
    if (!entry || !samePath(entry.projectPath, projectPath)) return null;
    return entry.config;
  }),
  transferHelperParent: vi.fn(async (
    projectPath: string,
    helperId: string,
    params: {
      expectedParentId: string;
      newParentId: string;
      newParentProjectPath: string;
      guard?: (agent: Readonly<DurableAgentConfig>) => string | null;
    },
  ) => {
    const entry = mocks.agents.get(helperId);
    if (!entry || !samePath(entry.projectPath, projectPath)) throw new Error('Helper not found');
    const agent = entry.config;
    if (agent.disposedAt) throw new Error('A disposed helper cannot be transferred');
    if (agent.parentAgentId !== params.expectedParentId) {
      throw new Error('Helper ownership changed while preparing the transfer');
    }
    if (mocks.beforeTransferGuard) {
      mocks.beforeTransferGuard(agent);
    }
    if (params.guard) {
      const refusal = params.guard(agent);
      if (refusal) throw new Error(refusal);
    }
    const isSame = samePath(projectPath, params.newParentProjectPath);
    const updated: DurableAgentConfig = {
      ...agent,
      parentAgentId: params.newParentId,
    };
    if (isSame) delete updated.parentProjectPath;
    else updated.parentProjectPath = params.newParentProjectPath;
    mocks.agents.set(helperId, { projectPath, config: updated });
    mocks.generation++;
    return { ...updated };
  }),
  setHelperHandoff: vi.fn(async (projectPath: string, helperId: string, parentAgentId: string, handoff: { how: string; note: string }) => {
    const entry = mocks.agents.get(helperId);
    if (!entry || !samePath(entry.projectPath, projectPath) || entry.config.parentAgentId !== parentAgentId) {
      throw new Error('Not a helper of this agent');
    }
    const record = { ...handoff, at: '2026-12-16T00:00:00.000Z' };
    entry.config.handoff = record as DurableAgentConfig['handoff'];
    return record;
  }),
  getDisposeChecks: vi.fn(async () => ({ dirty: 0, unpushed: 0, unmerged: 0 })),
  getWorktreeStatus: vi.fn(async () => ({ isValid: true, branch: 'feat/work', uncommittedFiles: [], unpushedCommits: [], hasRemote: true })),
  disposeHelper: vi.fn(async (_p: string, id: string, opts: { expectedParentId?: string } = {}) => {
    const entry = mocks.agents.get(id);
    if (!entry || (opts.expectedParentId && entry.config.parentAgentId !== opts.expectedParentId)) {
      return { ok: false, message: 'Not your helper' };
    }
    entry.config.disposedAt = '2026-12-16T01:00:00.000Z';
    return { ok: true, message: 'Disposed', checks: { dirty: 0, unpushed: 0, unmerged: 0 } };
  }),
}));

vi.mock('../../helper-index', () => ({
  listHelpersEverywhere: vi.fn(async (homePath: string, orchestratorId: string, opts: { includeDisposed?: boolean } = {}) =>
    [...mocks.agents.values()]
      .filter((entry) => {
        if (entry.config.parentAgentId !== orchestratorId) return false;
        const parentPath = entry.config.parentProjectPath || entry.projectPath;
        if (!samePath(parentPath, homePath)) return false;
        return opts.includeDisposed || !entry.config.disposedAt;
      })
      .map((entry) => ({ projectPath: entry.projectPath, config: entry.config })),
  ),
  listAllHelpers: vi.fn(async () =>
    [...mocks.agents.values()]
      .filter((entry) => !!entry.config.parentAgentId && !entry.config.disposedAt)
      .map((entry) => ({ projectPath: entry.projectPath, config: entry.config })),
  ),
  findParent: vi.fn(async (helperPath: string, helper: DurableAgentConfig) => {
    if (mocks.findParentOverride) return mocks.findParentOverride(helperPath, helper);
    if (!helper.parentAgentId) return null;
    const parentPath = helper.parentProjectPath || helperPath;
    const parent = mocks.agents.get(helper.parentAgentId);
    if (!parent || !samePath(parent.projectPath, parentPath)) return null;
    return { projectPath: parent.projectPath, config: parent.config };
  }),
}));

vi.mock('../../agent-grants-store', () => ({
  listAgentsWithGrantChanges: () => [...mocks.grantChanges.keys()],
  getAgentGrantChanges: vi.fn((agentId: string) => mocks.grantChanges.get(agentId)),
  readAgentGrantChangesForDisplay: vi.fn((agentId: string) => (
    mocks.unreadableGrants.has(agentId)
      ? { state: 'unavailable' as const, reason: 'unreadable' as const, inputs: [] }
      : {
          state: 'ok' as const,
          value: mocks.grantChanges.get(agentId),
          inputs: [],
        }
  )),
  getAgentGrantRevision: vi.fn(() => 'rev-1'),
  updateAgentGrantChanges: vi.fn(async (agentId: string, fn: (cur: AgentGrantChanges | undefined) => AgentGrantChanges | undefined) => {
    mocks.grantChanges.set(agentId, fn(mocks.grantChanges.get(agentId)));
  }),
}));

vi.mock('../../connection-grants-store', () => ({
  localConnectionWakeOn: vi.fn(() => false),
  connectionAuthority: vi.fn(() => undefined),
}));

vi.mock('../../free-agent-settings', () => ({
  agentAccess: vi.fn((record: { access?: string; freeAgentMode?: boolean } | undefined) =>
    record?.access ?? (record?.freeAgentMode ? 'auto' : 'ask'),
  ),
}));

vi.mock('../../agent-runtime/registry', () => import('../../agent-runtime'));
vi.mock('../../agent-runtime', () => ({
  getAgentRuntime: vi.fn((id: string) => {
    const rt = mocks.runtimes.get(id);
    if (!rt) return undefined;
    return {
      kind: 'chat' as const,
      isRunning: () => mocks.running.has(id),
      getState: () => 'idle' as const,
      getCapabilities: () => ({ steer: true, queue: 'server' }),
      onStateChange: () => () => {},
      sendMessage: async (text: string) => {
        rt.sent.push(text);
        return { delivery: 'prompt' };
      },
      hasPendingQuestion: (requestId: string) => rt.pending.has(requestId),
      getCurrentTurnSources: () => new Set<string>(),
      answerQuestion: async (requestId: string, answers: unknown) => {
        rt.pending.delete(requestId);
        rt.answers.push({ requestId, answers });
      },
      escalateQuestion: async () => true,
      onExit: (listener: () => void) => {
        rt.exitListeners.add(listener);
        return () => { rt.exitListeners.delete(listener); };
      },
    };
  }),
}));

vi.mock('../../agent-system', () => ({
  isAgentRunning: vi.fn((id: string) => mocks.running.has(id)),
  isAgentStopping: vi.fn((id: string) => mocks.stopping.has(id)),
  killAgent: mocks.killAgent,
  waitForAgentStopped: vi.fn(async () => true),
  spawnAgent: mocks.spawnAgent,
}));

vi.mock('../../git-service', () => ({
  findGitCommonDir: vi.fn(async (p: string) => path.join(p, '.git')),
  getDefaultBranch: vi.fn(async () => 'main'),
  getGitInfo: vi.fn(async () => ({
    hasGit: true,
    branch: 'helper/wip',
    ahead: 2,
    behind: 0,
    status: [{ path: 'src/uncommitted.ts', status: 'M' }],
    log: [{ subject: 'WIP commit', date: '2026-12-16T00:00:00.000Z' }],
  })),
}));

vi.mock('../../clubhouse-owned-files', () => ({
  withoutClubhouseOwnedChanges: vi.fn(async (_p: string, s: unknown[]) => s),
}));

vi.mock('../../app-event-sources', () => ({
  diffProjectAgents: mocks.diffProjectAgents,
  knownAgent: vi.fn((id: string) => {
    const entry = mocks.agents.get(id);
    return entry ? { projectPath: entry.projectPath, name: entry.config.name, parentAgentId: entry.config.parentAgentId } : undefined;
  }),
}));

vi.mock('../../dispatcher/dispatcher-paths', () => ({
  getDispatcherPath: () => DISPATCHER_PATH,
  getDispatcherChatPath: () => DISPATCHER_CHAT_PATH,
  getDispatcherHelpersPath: () => DISPATCHER_HELPERS_PATH,
  isDispatcherPath: (p: string | undefined | null) => !!p && (samePath(p, DISPATCHER_PATH) || samePath(p, DISPATCHER_CHAT_PATH)),
  isDispatcherCoordinatorPath: (p: string | undefined | null) => !!p && samePath(p, DISPATCHER_PATH),
  isDispatcherChatPath: (p: string | undefined | null) => !!p && samePath(p, DISPATCHER_CHAT_PATH),
  isDispatcherHelpersPath: (p: string | undefined | null) => !!p && samePath(p, DISPATCHER_HELPERS_PATH),
}));

vi.mock('../../dispatcher/dispatcher-service', () => ({
  getDispatcherAgentId: () => 'disp_1',
  isDispatcherAgentId: (id: string | null | undefined) => id === 'disp_1',
  isDispatcherEnabled: () => true,
  dispatcherDisplayName: () => 'Dispatcher',
  resolveDispatcherIdentity: (projectPath: string, agentId: string) => ({ projectPath, agentId }),
  getDispatcherState: () => ({
    enabled: true,
    config: { id: 'disp_1', name: 'Dispatcher', color: 'indigo', createdAt: '2026-12-01T00:00:00.000Z' } as DurableAgentConfig,
    path: DISPATCHER_PATH,
  }),
}));

vi.mock('../../dispatcher/dispatcher-settings', () => ({
  isDispatcherEnabled: () => true,
}));

vi.mock('../../../util/ipc-broadcast', () => ({
  broadcastToAllWindows: (...args: unknown[]) => mocks.broadcast(...args),
  onWindowBroadcast: () => () => {},
}));

vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../../telemetry/helper-usage', () => ({
  recordHelperDecision: vi.fn(),
  recordHelperReuse: vi.fn(),
  recordHelperSpawnResult: vi.fn(),
  recordHelperDisposed: vi.fn(),
}));
vi.mock('../../../telemetry/feature-events', () => ({
  helperAutoRefused: vi.fn(),
  helperRouted: vi.fn(),
}));

import { agentRegistry, type LaunchAccess } from '../../agent-registry';
import { clearHelperSpawning, markHelperSpawning, resetHelperSpawning } from '../../helper-activity';
import { _resetDisposeRequestsForTesting, recordDisposeRequest } from '../../helper-dispose-requests';
import {
  _resetHelperWireSourceForTesting,
  helperWireBindingSource,
} from '../../helper-wire-source';
import {
  _setOwnerInboxDepsForTesting,
  enqueueForOwner,
  flushOwnerInbox,
  listRoutedQuestions,
  pendingForOwner,
  putRoutedQuestion,
} from '../../helper-ownership/owner-inbox';
import {
  _resetPersistedBindingSourcesForTesting,
  rebuildPersistedBindings,
  registerPersistedBindingSource,
} from '../../persisted-bindings';
import * as projectStore from '../../project-store';
import { bindingManager } from '../binding-manager';
import {
  _resetDispatcherGateForTesting,
  setDispatcherAgent,
  setDispatcherChatAgent,
} from '../dispatcher-gate';
import {
  _resetMcpCallGateForTesting,
  mcpCallerParent,
  setMcpCaller,
  setMcpCallerQuick,
  setMcpCallerUnreadable,
} from '../mcp-call-gate';
import {
  _resetOrchestrationGateForTesting,
  isCrossProjectEnabled,
  setOrchestrationEnabled,
} from '../orchestration-gate';
import { _resetForTesting, callTool, getScopedToolList, registerGlobalTool } from '../tool-registry';
import { registerHelperDisposeTools } from './helper-dispose-tools';
import {
  _resetHelperQuestionsForTesting,
  registerHelperQuestionTools,
  routeHelperQuestion,
} from './helper-question-tools';
import { _resetHelperToolsForTesting, registerHelperTools } from './helper-tools';
import { registerHelperTransferTools, transferHelper } from './helper-transfer';

vi.mock('../../orchestration-policy', () => ({
  withAgentLock: vi.fn((_p: string, _id: string, fn: () => Promise<unknown>) => fn()),
  getOrchestrationPolicy: vi.fn(async (projectPath: string, agentId: string): Promise<ResolvedOrchestrationPolicy | null> => {
    const entry = mocks.agents.get(agentId);
    if (!entry || !samePath(entry.projectPath, projectPath)) return null;
    return resolveOrchestrationPolicy(entry.config.orchestration, { helper: !!entry.config.parentAgentId });
  }),
  resolveOrchestrationPolicies: vi.fn(async (_projectPath: string, agents: DurableAgentConfig[]) => {
    const out = new Map<string, ResolvedOrchestrationPolicy>();
    for (const a of agents) {
      out.set(a.id, resolveOrchestrationPolicy(a.orchestration, { helper: !!a.parentAgentId }));
    }
    return out;
  }),
  isCrossProjectAllowed: vi.fn(async (homePath: string, agentId: string) => {
    const entry = mocks.agents.get(agentId);
    if (!entry || !samePath(entry.projectPath, homePath)) return false;
    const policy = resolveOrchestrationPolicy(entry.config.orchestration, { helper: !!entry.config.parentAgentId });
    return policy.orchestrate && policy.crossProjectHelpers && isCrossProjectEnabled(agentId);
  }),
  resolveHelperLaunchSettings: vi.fn(async (projectPath: string, orchestratorId: string, opts: { helperProvider?: string } = {}) => {
    const entry = mocks.agents.get(orchestratorId);
    if (!entry || !samePath(entry.projectPath, projectPath)) throw new Error('Orchestrator not found');
    const policy = resolveOrchestrationPolicy(entry.config.orchestration, { helper: !!entry.config.parentAgentId });
    const reg = agentRegistry.get(orchestratorId);
    const live = reg && samePath(reg.projectPath, projectPath) ? reg : undefined;
    const helperProvider = opts.helperProvider ?? live?.orchestrator ?? entry.config.orchestrator;
    return resolveHelperAccess(live?.launchAccess, policy.access, helperProvider);
  }),
}));

function makeAgent(id: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id,
    name: extra.name ?? id,
    color: 'blue',
    createdAt: '2026-12-01T00:00:00.000Z',
    orchestrator: 'claude-code',
    ...extra,
  };
}

function addAgent(projectPath: string, config: DurableAgentConfig): DurableAgentConfig {
  mocks.agents.set(config.id, { projectPath, config });
  return config;
}

function startAgent(
  id: string,
  projectPath: string,
  opts: {
    orchestrate?: boolean;
    crossProject?: boolean;
    launchAccess?: LaunchAccess;
    launchCap?: LaunchAccess;
  } = {},
): FakeRuntime {
  const config = mocks.agents.get(id)?.config;
  agentRegistry.register(id, {
    projectPath,
    orchestrator: config?.orchestrator ?? 'claude-code',
    runtime: 'chat',
  });
  const cap = opts.launchCap ?? opts.launchAccess;
  if (cap) agentRegistry.setLaunchCap(id, cap);
  if (opts.launchAccess) agentRegistry.setUserLaunchAccess(id, opts.launchAccess);
  setMcpCaller(id, projectPath, config ?? null);
  if (opts.orchestrate) {
    setOrchestrationEnabled(id, true, {
      crossProject: !!opts.crossProject,
      ...(config?.orchestration?.control && { control: config.orchestration.control }),
    });
  }
  mocks.running.add(id);
  const rt: FakeRuntime = { sent: [], pending: new Set(), answers: [], exitListeners: new Set() };
  mocks.runtimes.set(id, rt);
  return rt;
}

function connectManagers(fromId: string, toId: string): void {
  bindingManager.bind(fromId, { targetId: toId, targetKind: 'agent', label: toId });
  bindingManager.bind(toId, { targetId: fromId, targetKind: 'agent', label: fromId });
}

async function call(tool: string, args: Record<string, unknown>, caller: string) {
  const result = await callTool(caller, tool, args);
  const text = result.content[0]?.text ?? '';
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text);
  } catch {
    // plain text refusal
  }
  return { result, text, json };
}

let tmpDir: string;

beforeEach(async () => {
  for (const method of Object.values(evalStore)) method.mockReset().mockResolvedValue(undefined);
  _setHelperEvalsStoreForTesting(evalStore as unknown as HelperEvalsStore);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-helper-transfer-'));
  _setOwnerInboxDepsForTesting({ file: () => path.join(tmpDir, 'owner-inbox.json'), now: () => 1_700_000_000_000 });
  vi.clearAllMocks();
  mocks.agents.clear();
  mocks.grantChanges.clear();
  mocks.unreadableGrants.clear();
  mocks.running.clear();
  mocks.stopping.clear();
  mocks.runtimes.clear();
  mocks.findParentOverride = null;
  mocks.beforeTransferGuard = null;
  mocks.generation = 1;

  _resetForTesting();
  _resetOrchestrationGateForTesting();
  _resetMcpCallGateForTesting();
  _resetDispatcherGateForTesting();
  _resetDisposeRequestsForTesting();
  _resetHelperQuestionsForTesting();
  _resetHelperToolsForTesting();
  _resetHelperWireSourceForTesting();
  _resetPersistedBindingSourcesForTesting();
  resetHelperSpawning();
  bindingManager._resetForTesting();
  for (const id of agentRegistry.getAllRegistrations().keys()) agentRegistry.untrack(id);

  registerPersistedBindingSource(helperWireBindingSource);
  registerHelperTools();
  registerHelperDisposeTools();
  registerHelperQuestionTools(registerGlobalTool);
  registerHelperTransferTools();

  // Default fixture: two orchestrators in Project A, one orchestrator in Project B, and a helper owned by orch_a.
  addAgent(PROJECT_A, makeAgent('orch_a', {
    name: 'Alpha Lead',
    access: 'auto',
    orchestration: { orchestrate: true, maxHelpers: 3, crossProjectHelpers: true },
  }));
  addAgent(PROJECT_A, makeAgent('orch_b', {
    name: 'Beta Lead',
    access: 'auto',
    orchestration: { orchestrate: true, maxHelpers: 3, crossProjectHelpers: false },
  }));
  addAgent(PROJECT_B, makeAgent('orch_other', {
    name: 'Other Project Lead',
    access: 'auto',
    orchestration: { orchestrate: true, maxHelpers: 3, crossProjectHelpers: true },
  }));
  addAgent(PROJECT_A, makeAgent('helper_1', {
    name: 'Fixer',
    parentAgentId: 'orch_a',
    disposable: true,
    access: 'auto',
    branch: 'helper/wip',
    worktreePath: path.join(PROJECT_A, '.clubhouse', 'agents', 'fixer'),
    lastSessionId: 'sess-123',
    pendingTask: 'Finish issue #5888',
  }));

  startAgent('orch_a', PROJECT_A, {
    orchestrate: true,
    crossProject: true,
    launchAccess: { freeAgentMode: true, permissionMode: 'auto', access: 'auto' },
  });
  startAgent('orch_b', PROJECT_A, {
    orchestrate: true,
    crossProject: false,
    launchAccess: { freeAgentMode: true, permissionMode: 'auto', access: 'auto' },
  });
  startAgent('orch_other', PROJECT_B, {
    orchestrate: true,
    crossProject: true,
    launchAccess: { freeAgentMode: true, permissionMode: 'auto', access: 'auto' },
  });

  // Connect orch_a to orch_b and orch_other, and build initial automatic helper wires.
  connectManagers('orch_a', 'orch_b');
  connectManagers('orch_a', 'orch_other');
  await rebuildPersistedBindings();
});

afterEach(async () => {
  await flushOwnerInbox();
  _setOwnerInboxDepsForTesting(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('tool listing and gating', () => {
  it('lists transfer_helper for orchestrators and Dispatcher controller, never for plain agents, helpers, scribes, or Dispatcher chat', () => {
    expect(getScopedToolList('orch_a').map((t) => t.name)).toContain('transfer_helper');

    addAgent(PROJECT_A, makeAgent('plain_1'));
    startAgent('plain_1', PROJECT_A);
    expect(getScopedToolList('plain_1').map((t) => t.name)).not.toContain('transfer_helper');

    startAgent('helper_1', PROJECT_A);
    expect(getScopedToolList('helper_1').map((t) => t.name)).not.toContain('transfer_helper');

    addAgent(PROJECT_A, makeAgent('scribe_1', { parentAgentId: 'disp_1', scribe: true }));
    startAgent('scribe_1', PROJECT_A);
    expect(getScopedToolList('scribe_1').map((t) => t.name)).not.toContain('transfer_helper');

    agentRegistry.register('disp_1', { projectPath: DISPATCHER_PATH, orchestrator: 'claude-code', runtime: 'chat' });
    setMcpCaller('disp_1', DISPATCHER_PATH, null);
    setDispatcherAgent('disp_1', true);
    expect(getScopedToolList('disp_1').map((t) => t.name)).toContain('transfer_helper');

    agentRegistry.register('disp_chat', { projectPath: DISPATCHER_CHAT_PATH, orchestrator: 'claude-code', runtime: 'chat' });
    setMcpCaller('disp_chat', DISPATCHER_CHAT_PATH, null);
    setDispatcherChatAgent('disp_chat', true);
    expect(getScopedToolList('disp_chat').map((t) => t.name)).not.toContain('transfer_helper');
  });
});

describe('idle and running helper transfers', () => {
  it('transfers a sleeping same-project helper without touching worktree, branch, session, or pendingTask', async () => {
    const before = { ...mocks.agents.get('helper_1')!.config };
    expect(bindingManager.getBindingsForAgent('orch_a').some((b) => b.targetId === 'helper_1')).toBe(true);
    expect(bindingManager.getBindingsForAgent('orch_b').some((b) => b.targetId === 'helper_1')).toBe(false);

    const { result, json } = await call('transfer_helper', {
      helper: 'helper_1',
      to: 'orch_b',
      note: 'Take over PR review',
    }, 'orch_a');

    expect(result.isError).toBeFalsy();
    expect(json).toMatchObject({
      status: 'transferred',
      helper: {
        id: 'helper_1',
        name: 'Fixer',
        branch: 'helper/wip',
        worktreePath: before.worktreePath,
        running: false,
      },
      from: { id: 'orch_a', name: 'Alpha Lead' },
      to: { id: 'orch_b', name: 'Beta Lead' },
      crossProject: false,
      questionsRerouted: 0,
      note: 'Take over PR review',
    });

    // Config updated atomically; worktree, branch, session, pendingTask untouched.
    const after = mocks.agents.get('helper_1')!.config;
    expect(after.parentAgentId).toBe('orch_b');
    expect(after.parentProjectPath).toBeUndefined();
    expect(after.worktreePath).toBe(before.worktreePath);
    expect(after.branch).toBe(before.branch);
    expect(after.lastSessionId).toBe('sess-123');
    expect(after.pendingTask).toBe('Finish issue #5888');

    // Old manager immediately loses automatic wires; new manager immediately gains them.
    expect(bindingManager.getBindingsForAgent('orch_a').some((b) => b.targetId === 'helper_1')).toBe(false);
    expect(bindingManager.getBindingsForAgent('helper_1').some((b) => b.targetId === 'orch_a')).toBe(false);
    expect(bindingManager.getBindingsForAgent('orch_b').some((b) => b.targetId === 'helper_1')).toBe(true);
    expect(bindingManager.getBindingsForAgent('helper_1').some((b) => b.targetId === 'orch_b')).toBe(true);

    // Old manager immediately loses helper control & list_helpers; new manager immediately gains it.
    const oldList = await call('list_helpers', {}, 'orch_a');
    expect(oldList.json?.helpers).toEqual([]);
    const newList = await call('list_helpers', {}, 'orch_b');
    expect((newList.json?.helpers as Array<{ helperId: string }>).map((h) => h.helperId)).toEqual(['helper_1']);

    const oldSleep = await call('sleep_helper', { helper: 'helper_1' }, 'orch_a');
    expect(oldSleep.result.isError).toBe(true);
    const oldHandOff = await call('hand_off', { helper: 'helper_1', how: 'pushed' }, 'orch_a');
    expect(oldHandOff.result.isError).toBe(true);
    const oldDispose = await call('dispose_helper', { helper: 'helper_1' }, 'orch_a');
    expect(oldDispose.result.isError).toBe(true);

    const newHandOff = await call('hand_off', { helper: 'helper_1', how: 'pushed', note: 'Merged by Beta' }, 'orch_b');
    expect(newHandOff.result.isError).toBeFalsy();

    // New manager notified (async fire-and-forget delivery); renderer reload broadcast.
    await vi.waitFor(() => {
      expect(mocks.runtimes.get('orch_b')!.sent.some((m) => m.includes('Fixer') && m.includes('Take over PR review'))).toBe(true);
    });
    expect(mocks.broadcast).toHaveBeenCalledWith(IPC.WINDOW.REQUEST_DURABLE_RELOAD, 'proj_a');
    expect(mocks.diffProjectAgents).toHaveBeenCalledWith(PROJECT_A);
  });

  it('transfers a running helper, updates mcp-call-gate parent immediately, routes message_parent to new manager, and notifies the running helper', async () => {
    const helperRt = startAgent('helper_1', PROJECT_A, {
      launchAccess: { freeAgentMode: true, permissionMode: 'auto', access: 'auto' },
    });
    expect(mcpCallerParent('helper_1')).toBe('orch_a');

    const { result, json } = await call('transfer_helper', { helper: 'Fixer', to: 'Beta Lead' }, 'orch_a');
    expect(result.isError).toBeFalsy();
    expect(json?.helper).toMatchObject({ id: 'helper_1', running: true });

    // Running helper's MCP call-gate parent updated synchronously.
    expect(mcpCallerParent('helper_1')).toBe('orch_b');
    // Running helper was notified without stopping its session.
    expect(mocks.running.has('helper_1')).toBe(true);
    await vi.waitFor(() => {
      expect(helperRt.sent.some((m) => m.includes('Beta Lead') && m.includes('message_parent'))).toBe(true);
    });

    // message_parent immediately delivers to the new manager, not the old one.
    mocks.runtimes.get('orch_a')!.sent.length = 0;
    mocks.runtimes.get('orch_b')!.sent.length = 0;
    const msg = await call('message_parent', { text: 'PR ready for Beta' }, 'helper_1');
    expect(msg.result.isError).toBeFalsy();
    expect(msg.text).toContain('Beta Lead');
    expect(mocks.runtimes.get('orch_b')!.sent.some((m) => m.includes('PR ready for Beta'))).toBe(true);
    expect(mocks.runtimes.get('orch_a')!.sent).toEqual([]);
  });

  it('supports cross-project transfer (sets parentProjectPath) and transferring back to same project (clears parentProjectPath)', async () => {
    // Move helper_1 (in PROJECT_A) from orch_a (PROJECT_A) to orch_other (PROJECT_B).
    const first = await call('transfer_helper', { helper: 'helper_1', to: 'orch_other' }, 'orch_a');
    expect(first.result.isError).toBeFalsy();
    expect(first.json?.crossProject).toBe(true);
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_other');
    expect(mocks.agents.get('helper_1')!.config.parentProjectPath).toBe(PROJECT_B);

    // New cross-project manager sees helper_1 in list_helpers.
    const otherList = await call('list_helpers', {}, 'orch_other');
    expect((otherList.json?.helpers as Array<{ helperId: string }>).map((h) => h.helperId)).toEqual(['helper_1']);

    // Connect orch_other to orch_b and transfer helper_1 back to PROJECT_A (orch_b).
    connectManagers('orch_other', 'orch_b');
    const second = await call('transfer_helper', { helper: 'helper_1', to: 'orch_b' }, 'orch_other');
    expect(second.result.isError).toBeFalsy();
    expect(second.json?.crossProject).toBe(false);
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_b');
    expect(mocks.agents.get('helper_1')!.config.parentProjectPath).toBeUndefined();
  });

  it.each([
    ['its id', 'proj_b'],
    ['its name, in any case', ' project b '],
    ['the name shown for it', 'Beta'],
    ['its path', `${PROJECT_B}${path.sep}`],
  ])('finds the new manager in a project given by %s', async (_how, project) => {
    vi.mocked(projectStore.list).mockResolvedValue([PROJECTS[0], { ...PROJECTS[1], displayName: 'Beta' }]);
    // A manager with the same name elsewhere is not the one asked for.
    addAgent(PROJECT_A, makeAgent('twin_a', { name: 'Twin', orchestration: { orchestrate: true } }));
    mocks.agents.get('orch_other')!.config.name = 'Twin';
    await transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'Twin', project });
    expect(mocks.agents.get('helper_1')!.config).toMatchObject({ parentAgentId: 'orch_other', parentProjectPath: PROJECT_B });
  });

  it('moves nothing when the project is unknown or two projects share the name', async () => {
    vi.mocked(projectStore.list).mockResolvedValue([PROJECTS[0], { ...PROJECTS[1], displayName: 'Project A' }]);
    for (const [project, pattern] of [
      ['Project A', /More than one project is named "Project A".*path/],
      ['Project Z', /"Project Z" is not a registered project/],
    ] as const) {
      await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_other', project })).rejects.toThrow(pattern);
    }
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_a');
  });

  it('allows the Dispatcher to transfer a helper between orchestrators and notifies both old and new managers', async () => {
    agentRegistry.register('disp_1', { projectPath: DISPATCHER_PATH, orchestrator: 'claude-code', runtime: 'chat' });
    setMcpCaller('disp_1', DISPATCHER_PATH, null);
    setDispatcherAgent('disp_1', true);
    // Grant Dispatcher allow on connection.manage (any) so callTool proceeds without Ask-first prompt.
    mocks.grantChanges.set('disp_1', {
      changes: [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }],
    });

    const { result, json } = await call('transfer_helper', { helper: 'helper_1', to: 'orch_b' }, 'disp_1');
    expect(result.isError).toBeFalsy();
    expect(json?.status).toBe('transferred');
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_b');
    await vi.waitFor(() => {
      expect(mocks.runtimes.get('orch_a')!.sent.some((m) => m.includes('transferred to "Beta Lead"'))).toBe(true);
      expect(mocks.runtimes.get('orch_b')!.sent.some((m) => m.includes('transferred to you from "Alpha Lead"'))).toBe(true);
    });
  });
});

describe('preconditions and fail-closed authorization', () => {
  it('enforces receiving manager helper cap', async () => {
    mocks.agents.get('orch_b')!.config.orchestration = { orchestrate: true, maxHelpers: 1 };
    addAgent(PROJECT_A, makeAgent('beta_helper', { parentAgentId: 'orch_b' }));

    const { result, text } = await call('transfer_helper', { helper: 'helper_1', to: 'orch_b' }, 'orch_a');
    expect(result.isError).toBe(true);
    expect(text).toMatch(/already has 1 of 1 helpers/);
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_a');
  });

  it('refuses non-orchestrator, helper, scribe, disposed, missing, Dispatcher, self, and same-parent targets', async () => {
    addAgent(PROJECT_A, makeAgent('plain_target'));
    addAgent(PROJECT_A, makeAgent('disposed_orch', { orchestration: { orchestrate: true }, disposedAt: '2026-12-02T00:00:00.000Z' }));
    addAgent(PROJECT_A, makeAgent('scribe_target', { parentAgentId: 'disp_1', scribe: true, orchestration: { orchestrate: true } }));
    addAgent(PROJECT_A, makeAgent('helper_target', { parentAgentId: 'orch_b' }));
    connectManagers('orch_a', 'plain_target');
    connectManagers('orch_a', 'disposed_orch');
    connectManagers('orch_a', 'scribe_target');
    connectManagers('orch_a', 'helper_target');

    for (const [to, pattern] of [
      ['plain_target', /Orchestration is turned off/],
      ['disposed_orch', /disposed/],
      ['scribe_target', /Scribe/],
      ['helper_target', /helper without orchestration enabled/],
      ['missing_agent', /not found/],
      ['disp_1', /not the Dispatcher/],
      ['helper_1', /cannot be transferred to itself/],
      ['orch_a', /already managed by/],
    ] as const) {
      await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to })).rejects.toThrow(pattern);
      expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_a');
    }
  });

  it('refuses parent cycles across nested helpers', async () => {
    addAgent(PROJECT_A, makeAgent('sub_orch', {
      parentAgentId: 'helper_1',
      orchestration: { orchestrate: true, maxHelpers: 3 },
    }));
    startAgent('sub_orch', PROJECT_A, {
      orchestrate: true,
      launchAccess: { freeAgentMode: true, permissionMode: 'auto', access: 'auto' },
    });
    connectManagers('orch_a', 'sub_orch');

    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'sub_orch' }))
      .rejects.toThrow(/cycle/);
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_a');
  });

  it('refuses cross-project transfer when receiving manager or caller lacks cross-project helpers permission', async () => {
    // Move helper_1 into PROJECT_B (owned by orch_other), then try to transfer to orch_b (PROJECT_A, crossProjectHelpers: false).
    addAgent(PROJECT_B, makeAgent('helper_b', {
      name: 'Far Helper',
      parentAgentId: 'orch_other',
      access: 'auto',
    }));
    connectManagers('orch_other', 'orch_b');

    await expect(transferHelper({ callerId: 'orch_other', helper: 'helper_b', to: 'orch_b' }))
      .rejects.toThrow(/Cross-project helpers are turned off for "Beta Lead"/);
    expect(mocks.agents.get('helper_b')!.config.parentAgentId).toBe('orch_other');

    // Caller without cross-project helpers cannot transfer to a manager in another project.
    mocks.agents.get('orch_a')!.config.orchestration = { orchestrate: true, maxHelpers: 3, crossProjectHelpers: false };
    setOrchestrationEnabled('orch_a', true, { crossProject: false });
    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_other' }))
      .rejects.toThrow(/Cross-project helpers are turned off for your agent/);
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_a');
  });

  it('refuses non-parent callers and unconnected target managers', async () => {
    // orch_b does not own helper_1.
    const steal = await call('transfer_helper', { helper: 'helper_1', to: 'orch_b' }, 'orch_b');
    expect(steal.result.isError).toBe(true);
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_a');

    // Unconnected target manager.
    addAgent(PROJECT_A, makeAgent('orch_unconnected', {
      name: 'Unconnected Lead',
      access: 'auto',
      orchestration: { orchestrate: true, maxHelpers: 3 },
    }));
    startAgent('orch_unconnected', PROJECT_A, {
      orchestrate: true,
      launchAccess: { freeAgentMode: true, permissionMode: 'auto', access: 'auto' },
    });

    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_unconnected' }))
      .rejects.toThrow(/must be connected to "Unconnected Lead"/);
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_a');

    // Quick agent caller is refused.
    agentRegistry.register('quick_1', { projectPath: PROJECT_A, orchestrator: 'claude-code', runtime: 'headless' });
    setMcpCallerQuick('quick_1', PROJECT_A);
    await expect(transferHelper({ callerId: 'quick_1', helper: 'helper_1', to: 'orch_b' }))
      .rejects.toThrow(/Quick agents cannot transfer/);
  });

  it('refuses non-helpers, disposed helpers, scribes, controller helpers, mid-creation, spawning, stopping, and pending disposal', async () => {
    addAgent(PROJECT_A, makeAgent('top_level'));
    addAgent(PROJECT_A, makeAgent('disposed_h', { parentAgentId: 'orch_a', disposedAt: '2026-12-03T00:00:00.000Z' }));
    addAgent(PROJECT_A, makeAgent('scribe_h', { parentAgentId: 'orch_a', scribe: true }));
    addAgent(DISPATCHER_HELPERS_PATH, makeAgent('ctrl_h', { parentAgentId: 'orch_a', controllerHelper: true }));
    addAgent(PROJECT_A, makeAgent('creating_h', {
      parentAgentId: 'orch_a',
      creation: { state: 'creating', owner: { pid: 1234, instanceId: 'inst-1' }, startedAt: '2026-12-16T00:00:00.000Z', heartbeatAt: '2026-12-16T00:00:00.000Z' },
    }));

    await expect(transferHelper({ callerId: 'orch_a', helper: 'top_level', to: 'orch_b' })).rejects.toThrow(/not a helper/);
    await expect(transferHelper({ callerId: 'orch_a', helper: 'disposed_h', to: 'orch_b' })).rejects.toThrow(/disposed/);
    await expect(transferHelper({ callerId: 'orch_a', helper: 'scribe_h', to: 'orch_b' })).rejects.toThrow(/Scribe/);
    await expect(transferHelper({ callerId: 'orch_a', helper: 'ctrl_h', to: 'orch_b' })).rejects.toThrow(/controller helper/);
    await expect(transferHelper({ callerId: 'orch_a', helper: 'creating_h', to: 'orch_b' })).rejects.toThrow(/still being created/);

    // Mid-spawn refusal.
    markHelperSpawning('helper_1', 'orch_a');
    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' })).rejects.toThrow(/starting or waking/);
    clearHelperSpawning('helper_1');

    // Stopping refusal.
    mocks.stopping.add('helper_1');
    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' })).rejects.toThrow(/currently stopping/);
    mocks.stopping.delete('helper_1');

    // Active disposal approval pending refusal.
    recordDisposeRequest(PROJECT_A, 'helper_1', 'orch_a', {
      projectPath: PROJECT_A,
      orchestratorId: 'orch_a',
      helperId: 'helper_1',
      helperName: 'Fixer',
      checks: { dirty: 1, unpushed: 0, unmerged: 0 },
      forceRequested: false,
    });
    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' })).rejects.toThrow(/pending disposal approval/);
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_a');
  });
});

describe('privilege-escalation prevention (access, execution policy, and grants)', () => {
  it('refuses when helper access exceeds receiving manager ceiling', async () => {
    // Helper runs at full_access; orch_b runs at auto.
    mocks.agents.get('helper_1')!.config.access = 'full_access';
    startAgent('helper_1', PROJECT_A, {
      launchAccess: { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' },
    });

    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' }))
      .rejects.toThrow(/Full access.*exceeds.*Beta Lead/);
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_a');
  });

  it('refuses when helper execution policy exceeds receiving manager sandbox or approval boundary', async () => {
    mocks.agents.get('helper_1')!.config.orchestrator = 'codex-cli';
    mocks.agents.get('helper_1')!.config.sandbox = 'workspace-write';
    mocks.agents.get('helper_1')!.config.approvalPolicy = 'never';

    // Re-register orch_b with a stricter read-only sandbox cap.
    agentRegistry.untrack('orch_b');
    startAgent('orch_b', PROJECT_A, {
      orchestrate: true,
      launchCap: { freeAgentMode: true, permissionMode: 'auto', access: 'auto', sandbox: 'read-only', approvalPolicy: 'untrusted' },
    });

    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' }))
      .rejects.toThrow(/sandbox policy exceeds/);
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_a');
  });

  it('refuses when helper holds Clubhouse grants exceeding receiving manager grants, and respects overridden off grants', async () => {
    // helper_1 has cross-project agent.create grant, but orch_b does NOT have cross-project enabled.
    mocks.grantChanges.set('helper_1', {
      template: [{ action: 'agent.create', target: { kind: 'project', project: 'any' }, mode: 'allow' }],
      changes: [],
    });

    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' }))
      .rejects.toThrow(/Clubhouse permission\(s\) \(agent\.create\) that exceed/);
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_a');

    // If the user explicitly overrode that template grant to off in changes, transfer is allowed.
    mocks.grantChanges.set('helper_1', {
      template: [{ action: 'agent.create', target: { kind: 'project', project: 'any' }, mode: 'allow' }],
      changes: [{ action: 'agent.create', target: { kind: 'project', project: 'any' }, mode: 'off' }],
    });
    const ok = await transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' });
    expect(ok.status).toBe('transferred');
  });

  it('refuses saved helper control row agent.create on project:any, sub-orchestrator default grants, sleeping targets with connection.read off, and unreadable saved grants', async () => {
    // (a) Saved agent.create on project:any in own changes (not dropped by isHelperControlRow).
    mocks.grantChanges.set('helper_1', {
      changes: [{ action: 'agent.create', target: { kind: 'project', project: 'any' }, mode: 'allow' }],
    });
    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' }))
      .rejects.toThrow(/Clubhouse permission\(s\).*agent\.create.*that exceed/);
    mocks.grantChanges.delete('helper_1');

    // (b1) Sub-orchestrator helper with crossProjectHelpers:true / hands-off refused by crossProjectHelpers:false target.
    mocks.agents.get('helper_1')!.config.orchestration = {
      orchestrate: true,
      crossProjectHelpers: true,
      control: 'hands-off',
    };
    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' }))
      .rejects.toThrow(/Clubhouse permission\(s\).*agent\.create.*that exceed/);

    // (b2) Sub-orchestrator helper with hands-off refused by crossProjectHelpers:true target whose control is ask-everything.
    addAgent(PROJECT_A, makeAgent('orch_strict', {
      name: 'Strict Lead',
      access: 'auto',
      orchestration: { orchestrate: true, maxHelpers: 3, crossProjectHelpers: true, control: 'ask-everything' },
    }));
    startAgent('orch_strict', PROJECT_A, {
      orchestrate: true,
      crossProject: true,
      launchAccess: { freeAgentMode: true, permissionMode: 'auto', access: 'auto' },
    });
    connectManagers('orch_a', 'orch_strict');
    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_strict' }))
      .rejects.toThrow(/Clubhouse permission\(s\).*agent\.create.*agent\.dispose.*that exceed/);
    delete mocks.agents.get('helper_1')!.config.orchestration;

    // (c) Sleeping target with connection.read: off refuses even a plain ask-level helper.
    mocks.agents.get('helper_1')!.config.access = 'ask';
    addAgent(PROJECT_A, makeAgent('orch_sleep', {
      name: 'Sleeping Lead',
      access: 'ask',
      orchestration: { orchestrate: true, maxHelpers: 3 },
    }));
    connectManagers('orch_a', 'orch_sleep');
    mocks.grantChanges.set('orch_sleep', {
      changes: [{ action: 'connection.read', target: { kind: 'any' }, mode: 'off' }],
    });
    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_sleep' }))
      .rejects.toThrow(/Clubhouse permission\(s\).*connection\.manage.*that exceed/);
    mocks.grantChanges.delete('orch_sleep');

    // (d) Unreadable saved grants fail closed.
    mocks.unreadableGrants.add('helper_1');
    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' }))
      .rejects.toThrow(/Saved Clubhouse permissions.*unreadable/);
    mocks.unreadableGrants.delete('helper_1');
  });

  it('validates live running helper launchCap access and execution policy even when saved config was lowered', async () => {
    // Helper saved config was lowered to auto + read-only/untrusted, but running process still has full_access launchCap.
    mocks.agents.get('helper_1')!.config.orchestrator = 'codex-cli';
    mocks.agents.get('helper_1')!.config.access = 'auto';
    mocks.agents.get('helper_1')!.config.sandbox = 'read-only';
    mocks.agents.get('helper_1')!.config.approvalPolicy = 'untrusted';
    startAgent('helper_1', PROJECT_A, {
      launchCap: { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access', sandbox: 'workspace-write', approvalPolicy: 'never' },
      launchAccess: { freeAgentMode: true, permissionMode: 'auto', access: 'auto' },
    });

    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' }))
      .rejects.toThrow(/Full access.*exceeds.*Beta Lead/);

    // Now test live sandbox bound exceeding target's read-only launchCap when access matches.
    agentRegistry.untrack('helper_1');
    startAgent('helper_1', PROJECT_A, {
      launchCap: { freeAgentMode: true, permissionMode: 'auto', access: 'auto', sandbox: 'workspace-write', approvalPolicy: 'never' },
    });
    agentRegistry.untrack('orch_b');
    startAgent('orch_b', PROJECT_A, {
      orchestrate: true,
      launchCap: { freeAgentMode: true, permissionMode: 'auto', access: 'auto', sandbox: 'read-only', approvalPolicy: 'untrusted' },
    });

    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' }))
      .rejects.toThrow(/running sandbox policy exceeds/);
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_a');
  });

  it('aborts transfer via TOCTOU guard if helper security fields mutate right before commit', async () => {
    mocks.beforeTransferGuard = (agent) => {
      agent.access = 'full_access';
    };

    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' }))
      .rejects.toThrow(/settings or ownership changed while preparing the transfer/);
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_a');
  });

  it('fails closed on cycle detection when intermediate ancestry is unreadable or unresolved', async () => {
    addAgent(PROJECT_A, makeAgent('sub_target', {
      name: 'Sub Target',
      parentAgentId: 'missing_parent',
      access: 'auto',
      orchestration: { orchestrate: true, maxHelpers: 3 },
    }));
    startAgent('sub_target', PROJECT_A, {
      orchestrate: true,
      launchAccess: { freeAgentMode: true, permissionMode: 'auto', access: 'auto' },
    });
    connectManagers('orch_a', 'sub_target');

    // Unresolved parent fails closed.
    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'sub_target' }))
      .rejects.toThrow(/parent cycle/);

    // Throwing findParent (unreadable intermediate project) fails closed.
    mocks.findParentOverride = async () => { throw new Error('EACCES project unreadable'); };
    await expect(transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'sub_target' }))
      .rejects.toThrow(/Could not verify parent ancestry.*EACCES/);
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_a');
  });
});

describe('pending helper question re-routing on transfer', () => {
  const QUESTION: ChatQuestion = {
    id: 'q1',
    prompt: 'Deploy now?',
    options: [
      { id: 'yes', label: 'Yes' },
      { id: 'no', label: 'No' },
    ],
    allowFreeText: false,
  };

  it('re-routes open helper questions from old manager to new manager and transfers answer authority immediately', async () => {
    const helperRt = startAgent('helper_1', PROJECT_A, {
      launchAccess: { freeAgentMode: true, permissionMode: 'auto', access: 'auto' },
    });
    helperRt.pending.add('req-1');

    // Route question while orch_a is parent.
    const routed = await routeHelperQuestion('helper_1', { requestId: 'req-1', questions: [QUESTION] });
    expect(routed).toEqual({ agentId: 'orch_a', name: 'Alpha Lead' });
    const [questionRecord] = listRoutedQuestions();
    expect(questionRecord.ownerId).toBe('orch_a');

    // Transfer helper_1 to orch_b while the question is open.
    const res = await transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' });
    expect(res.questionsRerouted).toBe(1);

    // Question ownership moved to orch_b and was delivered to orch_b.
    const [updatedRecord] = listRoutedQuestions();
    expect(updatedRecord.ownerId).toBe('orch_b');
    expect(pendingForOwner('orch_a')).toEqual([]);
    expect(mocks.runtimes.get('orch_b')!.sent.some((m) => m.includes('QUESTION FROM HELPER:Fixer') && m.includes(updatedRecord.id))).toBe(true);

    // Old manager can no longer answer; new manager can answer immediately.
    const oldAnswer = await call('answer_helper_question', { requestId: updatedRecord.id, answer: 'Yes' }, 'orch_a');
    expect(oldAnswer.result.isError).toBe(true);

    const newAnswer = await call('answer_helper_question', { requestId: updatedRecord.id, answer: 'Yes' }, 'orch_b');
    expect(newAnswer.result.isError).toBeFalsy();
    expect(helperRt.answers).toEqual([{ requestId: 'req-1', answers: { q1: 'yes' } }]);
  });

  it('clears stale inbox items on previously escalated prior owners and queues instead of delivering directly when new owner cannot answer yet', async () => {
    const helperRt = startAgent('helper_1', PROJECT_A, {
      launchAccess: { freeAgentMode: true, permissionMode: 'auto', access: 'auto' },
    });
    helperRt.pending.add('req-2');

    // Simulate a question that had previously been escalated to a grandparent owner with a queued inbox item.
    putRoutedQuestion({
      id: 'hq_escalated_1',
      helperId: 'helper_1',
      helperName: 'Fixer',
      ownerId: 'grandparent_1',
      requestId: 'req-2',
      questions: [QUESTION],
      at: 1_700_000_000_000,
    });
    enqueueForOwner({
      id: 'oi_stale_1',
      ownerId: 'grandparent_1',
      kind: 'question',
      helperId: 'helper_1',
      helperName: 'Fixer',
      questionId: 'hq_escalated_1',
      text: 'stale question copy',
    });

    // Mark orch_b's MCP call access unreadable so it cannot answer directly yet.
    setMcpCallerUnreadable('orch_b', PROJECT_A);
    mocks.runtimes.get('orch_b')!.sent.length = 0;

    const res = await transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' });
    expect(res.questionsRerouted).toBe(1);

    // Grandparent's stale inbox entry is gone, question owner moved to orch_b, and queued (not sent directly).
    expect(pendingForOwner('grandparent_1')).toEqual([]);
    expect(listRoutedQuestions().find((q) => q.id === 'hq_escalated_1')?.ownerId).toBe('orch_b');
    expect(mocks.runtimes.get('orch_b')!.sent.some((m) => m.includes('hq_escalated_1'))).toBe(false);
    expect(pendingForOwner('orch_b').some((i) => i.questionId === 'hq_escalated_1')).toBe(true);
  });
});

describe('device-local lifecycle eval ownership (#5937)', () => {
  it('retains helper linkage while recording the new owner and cross-project state', async () => {
    await transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_other' });
    expect(evalStore.transfer).toHaveBeenCalledWith('helper_1', 'orch_other', true);
  });

  it('keeps ownership transfer successful when the eval store cannot write', async () => {
    evalStore.transfer.mockRejectedValue(new Error('disk full'));
    const result = await transferHelper({ callerId: 'orch_a', helper: 'helper_1', to: 'orch_b' });
    expect(result.status).toBe('transferred');
    expect(mocks.agents.get('helper_1')!.config.parentAgentId).toBe('orch_b');
  });
});
