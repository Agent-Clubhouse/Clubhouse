import * as path from 'path';
import { agentScratchDir } from '../../agent-scratch';
import * as fs from 'fs';
import * as os from 'os';
import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest';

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
import { flushOwnerInbox, listPending, _reloadOwnerInboxForTesting, _setOwnerInboxDepsForTesting } from '../../helper-ownership/owner-inbox';
import { startOwnerDelivery, stopOwnerDelivery } from '../../helper-ownership/owner-delivery';
import { SubmitUnconfirmedError } from '../../agent-runtime/submit-unconfirmed';
import { guardTerminalInput } from '../../agent-runtime/terminal-input-guard';
import { terminalPromptState } from '../../terminal-prompt-state';
import { rerouteOnWake } from '../../helper-ownership/reroute-wake-notes';

// What the gate decides is covered in mcp-call-gate.test.ts and test/mcp-off.
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
import type { DurableAgentConfig, HelperStartArgs } from '../../../../shared/types';
import type { ModelList } from '../../../orchestrators/types';
import type { McpToolResult } from '../types';
import { IPC } from '../../../../shared/ipc-channels';
import { resolveHelperAccess, type AgentLaunchAccess } from '../../../../shared/orchestration-policy';
import type { FederatedRequest } from '../../../../shared/dispatcher-federation-requests';
import * as remoteProjectReads from '../../annex-agent-calls';
import * as remoteSnapshots from './remote-snapshots';
import { setDispatcherAgent as markDispatcher } from '../dispatcher-gate';
import * as recipientGrantStore from '../../agent-grants-store';
import { dropCallApprovalsFor, dropGrantRequestsFor } from '../../grant-requests';
import { normalizeTemplateGrants } from '../../../../shared/agent-grant-changes';
import { captureFederationInputs, prepareFederationInput, startFederationTurnTracking } from '../../dispatcher-federation-context';
import { _setLocalWorkStoreForTesting, type LocalWorkFile } from '../../dispatcher-federation-local-work';
import { publishFromHookEvent, forgetHookTurn } from '../../app-event-bus';

/** A readable in-memory local work store with the full store shape, so every caller path finds its method. */
function memoryLocalWork(read: () => LocalWorkFile, write: (file: LocalWorkFile) => void, options?: unknown[]): Parameters<typeof _setLocalWorkStoreForTesting>[0] {
  let enqueued = 0;
  return {
    get: () => structuredClone(read()),
    settled: async () => {},
    readable: () => true,
    enqueued: () => enqueued,
    savedThrough: () => enqueued,
    flush: async () => {},
    update: async (change, option) => { enqueued += 1; options?.push(option); const next = structuredClone(read()); change(next); write(next); },
  };
}

// ── Mocks: no CLI, git or disk is touched ──────────────────────────────────

const agents = new Map<string, DurableAgentConfig>();
/** What the native agent cache holds for an orchestrator, for the start admission fence; unset reads as not loaded. */
const cachedPeek = new Map<string, DurableAgentConfig>();
/**
 * The project an agent's row is in, for agents in another project (#2515).
 * Reads and writes for those agents only find them at that path.
 */
const where = new Map<string, string>();
const isAt = (projectPath: string, id: string) => !where.has(id) || where.get(id) === projectPath;
const configListeners = new Set<(projectPath: string) => void>();
const permissionLookups = vi.hoisted(() => ({ enabled: false }));

const mockRecordDecision = vi.fn();
const mockRecordSpawnResult = vi.fn();
const mockRecordReuse = vi.fn();
vi.mock('../../../telemetry/helper-usage', () => ({
  recordHelperDecision: (...args: unknown[]) => mockRecordDecision(...args),
  recordHelperSpawnResult: (...args: unknown[]) => mockRecordSpawnResult(...args),
  recordHelperReuse: (...args: unknown[]) => mockRecordReuse(...args),
  recordHelperDisposed: (): void => undefined,
  recordQuotaSample: (): void => undefined,
}));

const mockCheckDurableCreation = vi.fn(async (_projectPath: string, _params: Record<string, unknown>) => {});
vi.mock('../../agent-config', () => ({
  peekCachedDurableConfig: (_project: string, id: string) => cachedPeek.get(id) ?? null,
  updateDurableConfig: vi.fn(async (_project: string, id: string, patch: object) => {
    const agent = agents.get(id);
    if (agent) agents.set(id, { ...agent, ...patch });
  }),
  checkDurableCreation: (projectPath: string, params: Record<string, unknown>) => mockCheckDurableCreation(projectPath, params),
  onAgentConfigChanged: vi.fn((listener: (projectPath: string) => void) => {
    configListeners.add(listener);
    return () => { configListeners.delete(listener); };
  }),
  getDurableConfig: vi.fn(async (projectPath: string, id: string) => (isAt(projectPath, id) ? agents.get(id) ?? null : null)),
  peekDurableConfigs: vi.fn(async (projectPath: string) => permissionLookups.enabled ? [...agents.values()].filter(agent => isAt(projectPath, agent.id)) : []),
  isSameProject: vi.fn(async (a: string, b: string) => path.resolve(a) === path.resolve(b)),
  setHelperStartFields: vi.fn(async (projectPath: string, id: string, fields: {
    pendingTask?: string | null;
    requestedAccess?: string | null;
    reroute?: { orchestrator: string; model: string | null; effort: string | null; routing: unknown };
    guard?: {
      parentAgentId?: string;
      expectedPendingTask?: string | null;
      match?: (agent: Readonly<DurableAgentConfig>) => boolean;
    };
  }) => {
    const agent = agents.get(id);
    if (!agent || !isAt(projectPath, id)) return false;
    if (fields.guard) {
      if (fields.guard.parentAgentId !== undefined && (agent.parentAgentId !== fields.guard.parentAgentId || Boolean(agent.disposedAt))) {
        return false;
      }
      if (fields.guard.expectedPendingTask !== undefined && (agent.pendingTask ?? null) !== fields.guard.expectedPendingTask) {
        return false;
      }
      if (fields.guard.match && !fields.guard.match(agent)) {
        return false;
      }
    }
    const next: Record<string, unknown> = { ...agent };
    for (const key of ['pendingTask', 'requestedAccess'] as const) {
      if (fields[key] === undefined) continue;
      if (fields[key]) next[key] = fields[key];
      else delete next[key];
    }
    if (fields.reroute) {
      const cliChanged = fields.reroute.orchestrator !== next.orchestrator;
      next.orchestrator = fields.reroute.orchestrator;
      if (fields.reroute.model && fields.reroute.model !== 'default') next.model = fields.reroute.model;
      else delete next.model;
      if (fields.reroute.effort) next.effort = fields.reroute.effort;
      else delete next.effort;
      next.routing = structuredClone(fields.reroute.routing);
      if (cliChanged) {
        delete next.lastSessionId;
        delete next.contextWindow;
      }
    }
    agents.set(id, next as unknown as DurableAgentConfig);
    return true;
  }),
}));

// Clubhouse-managed helpers (#2899): a real managed-agents service on a temp folder.
vi.mock('../../managed-agents', async (original) => {
  const actual = await original<typeof import('../../managed-agents')>();
  const fs = await import('fs');
  const os = await import('os');
  const nodePath = await import('path');
  const { createManagedAgentsService } = await import('../../managed-agents/service');
  const { createAssetCatalogStore } = await import('../../asset-catalog/store');
  const { createManagedStateStore } = await import('../../managed-agents/state-store');
  let svc: ReturnType<typeof createManagedAgentsService> | null = null;
  return {
    ...actual,
    managedAgents: () => {
      if (!svc) {
        const base = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'helper-managed-'));
        svc = createManagedAgentsService({
          catalog: createAssetCatalogStore({ dir: nodePath.join(base, 'catalog') }),
          state: createManagedStateStore(nodePath.join(base, 'managed')),
          listProjects: async () => [],
          listAgents: async () => [...agents.values()],
          getAgent: async (_p, id) => agents.get(id) ?? null,
          setManagedSetup: async (_p, id, setup) => {
            const a = agents.get(id);
            if (!a) throw new Error('missing');
            if (setup) a.managed = setup; else delete a.managed;
          },
          isRunning: () => false,
        });
      }
      return svc;
    },
  };
});

const mockStartDurableCreation = vi.fn();

vi.mock('../../agent-creation', () => ({
  startDurableCreation: (...args: unknown[]) => mockStartDurableCreation(...args),
}));

const helperPathOf = (id: string) => where.get(id) ?? PROJECT;
vi.mock('../../helper-index', () => ({
  listAllHelpers: vi.fn(async () => [...agents.values()]
    .filter((a) => a.parentAgentId && !a.disposedAt)
    .map((config) => ({ projectPath: helperPathOf(config.id), config }))),
  // A helper's parent is in its parentProjectPath, else in the helper's own project.
  listHelpersEverywhere: vi.fn(async (home: string, id: string) => [...agents.values()]
    .filter((a) => a.parentAgentId === id && !a.disposedAt && (a.parentProjectPath ?? helperPathOf(a.id)) === home)
    .map((config) => ({ projectPath: helperPathOf(config.id), config }))),
  findParent: vi.fn(async (helperPath: string, config: DurableAgentConfig) => {
    const parentPath = config.parentProjectPath ?? helperPath;
    const parent = config.parentAgentId ? agents.get(config.parentAgentId) : undefined;
    return parent && isAt(parentPath, parent.id) ? { projectPath: parentPath, config: parent } : null;
  }),
}));

/** Registered local projects (#2515), and the git common dir of each path (null: not a repository). */
const projects: Array<{ id: string; name: string; path: string; displayName?: string }> = [];
const gitDirs = new Map<string, string | null>();
vi.mock('../../project-store', () => ({ list: async () => [...projects], peekProjects: async () => permissionLookups.enabled ? [...projects] : [] }));
vi.mock('../../orchestrator-settings', () => ({ getSettings: () => ({ enabled: ['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli'] }) }));
const mockContextCheck = vi.fn();
vi.mock('../../context-window', () => ({ contextWindowCheck: (...args: unknown[]) => mockContextCheck(...args) }));

const running = new Set<string>();
/** Helpers told to stop whose process has not exited: id → the exit the test triggers. */
const stopping = new Map<string, { exited: Promise<void>; exit: () => void }>();
const mockSpawnAgent = vi.fn();
const mockKillAgent = vi.fn();
vi.mock('../../agent-system', () => ({
  spawnAgent: (...args: unknown[]) => mockSpawnAgent(...args),
  killAgent: (...args: unknown[]) => mockKillAgent(...args),
  isAgentRunning: (id: string) => running.has(id),
  isAgentStopping: (id: string) => stopping.has(id),
  waitForAgentStopped: async (id: string) => {
    await stopping.get(id)?.exited;
    return !running.has(id);
  },
}));

/** Begin a stop the way gracefulKill does: still running until `exit()`. */
function beginStop(id: string, onExit?: () => void) {
  let exit!: () => void;
  const exited = new Promise<void>((resolve) => {
    exit = () => {
      stopping.delete(id);
      running.delete(id);
      onExit?.();
      resolve();
    };
  });
  stopping.set(id, { exited, exit });
  return stopping.get(id)!;
}

const sent = new Map<string, string[]>();
/** Terminal agents whose runtime refuses input because they are shutting down. */
const refusing = new Set<string>();
/** Terminal agents whose CLI doesn't confirm what it is sent. */
const unconfirmed = new Set<string>();
/** Agents whose send fails before anything reaches them. */
const failing = new Set<string>();
vi.mock('../../agent-runtime/registry', () => import('../../agent-runtime'));
vi.mock('../../agent-runtime', () => ({
  getAgentRuntime: (id: string) => (running.has(id)
    ? {
      kind: 'chat',
      agentId: id,
      isRunning: () => true,
      getState: () => 'idle',
      sendMessage: async (text: string) => {
        if (refusing.has(id)) throw new AgentStoppingError(id);
        guardTerminalInput(id)();
        if (failing.has(id)) throw new Error('write failed');
        if (unconfirmed.has(id)) throw new SubmitUnconfirmedError(id);
        sent.set(id, [...(sent.get(id) ?? []), text]);
        return { delivered: true };
      },
    }
    : undefined),
}));

/** Targets whose Git probe fails; the real lookup is covered in agent-git-claims.git.test.ts. */
const failingGit = new Set<string>();
vi.mock('../../agent-git', async (original) => ({
  ...await original<typeof import('../../agent-git')>(),
  gitCommonDirOrNone: async (dir: string) => {
    if (failingGit.has(dir)) throw new Error('Git reported invalid repository configuration or metadata.');
    return gitDirs.has(dir) ? gitDirs.get(dir) : path.join(dir, '.git');
  },
}));

const mockGetGitInfo = vi.fn();
vi.mock('../../git-service', () => ({
  getGitInfo: (...args: unknown[]) => mockGetGitInfo(...args),
  findGitCommonDir: async (dir: string) => (gitDirs.has(dir) ? gitDirs.get(dir) : path.join(dir, '.git')),
  getDefaultBranch: async (dir: string) => (gitDirs.get(dir) === null ? null : 'main'),
}));


const mockCheckLimit = vi.fn();
const mockGetPolicy = vi.fn();
const mockResolveLaunch = vi.fn();
const mockCrossAllowed = vi.fn();
vi.mock('../../orchestration-policy', async (original) => ({
  isCrossProjectAllowed: (...args: unknown[]) => mockCrossAllowed(...args),
  checkHelperLimitFor: (...args: unknown[]) => mockCheckLimit(...args),
  getOrchestrationPolicy: (...args: unknown[]) => mockGetPolicy(...args),
  resolveHelperLaunchSettings: (...args: unknown[]) => mockResolveLaunch(...args),
  // The real per-agent policy lock, which setOrchestrationPolicy takes.
  withAgentLock: (await original<typeof import('../../orchestration-policy')>()).withAgentLock,
}));

/** Model lists per provider id (#2569); a provider without one can't list models. */
const modelLists = new Map<string, ModelList>();
let agyQuota: unknown = null;
/** Claude Code's real alias rules, loaded in beforeAll. */
let claudeAcceptsModel: (model: string, list: ModelList) => boolean;
vi.mock('../../../orchestrators', () => ({
  getProvider: (id: string) => (['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli'].includes(id)
    ? {
      id,
      getCapabilities: () => ({}),
      checkAvailability: async () => ({ available: true }),
      ...(id !== 'copilot-cli' && { readPlanQuota: async () => id === 'antigravity-cli' ? agyQuota : null }),
      ...(modelLists.has(id) && { listModels: async () => modelLists.get(id) }),
      ...(id === 'claude-code' && { acceptsModel: (m: string, l: ModelList) => claudeAcceptsModel(m, l) }),
    }
    : undefined),
  getAllProviders: () => [{ id: 'claude-code' }, { id: 'codex-cli' }, { id: 'copilot-cli' }],
}));

// What makes a started helper a Scribe is covered in scribe-service.test.ts.
const mockArmScribe = vi.fn(async (_id: string): Promise<string[]> => []);
const mockAbandonScribe = vi.fn(async (_id: string) => {});
vi.mock('../../scribe/scribe-service', () => ({
  armScribe: (id: string) => mockArmScribe(id),
  abandonScribe: (id: string) => mockAbandonScribe(id),
}));

const mockBroadcast = vi.fn();
vi.mock('../../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: (...args: unknown[]) => mockBroadcast(...args) }));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
const mockBridgeReady = vi.fn(async () => 23456);
const mockEnsureBridge = vi.fn();
vi.mock('../bridge-server', async (importOriginal) => ({
  ...await importOriginal<typeof import('../bridge-server')>(),
  waitReady: () => mockBridgeReady(),
}));
vi.mock('../../mcp-bridge-starter', () => ({ ensureMcpBridge: () => mockEnsureBridge() }));

import { AgentStoppingError } from '../../agent-runtime/agent-stopping';
import {
  approveHelperStart,
  currentHelperLoad,
  declineHelperStart,
  HELPER_PERSONA_IGNORED,
  registerHelperTools,
  rerouteAutoHelperOnWake,
  startHelperWith,
  watchHelperStartRequests,
  _resetHelperToolsForTesting,
  _settleHelperStartsForTesting,
} from './helper-tools';
import { listStartRequests, START_REQUEST_TTL_MS, _resetStartRequestsForTesting } from '../../helper-start-requests';
import { callTool, getScopedToolList, refusalReasonOf, _resetForTesting } from '../tool-registry';
import { agentRegistry } from '../../agent-registry';
import { hasActiveHelpers } from '../../helper-activity';
import { setHelperStartFields as agentConfigSetStartFields, updateDurableConfig as agentConfigUpdate } from '../../agent-config';
import { _resetProviderQuotaForTesting, noteProviderFailure, readProviderQuota } from '../../provider-quota';
import { _resetHelperRoutingForTesting } from '../../helper-routing';
import { commitAutoDecision, reservationSummary, reserveAutoDecision, settleAutoDecision } from '../../helper-auto-state';
import { setOrchestrationEnabled, _resetOrchestrationGateForTesting } from '../orchestration-gate';
import { forgetMcpCaller, setMcpCaller } from '../mcp-call-gate';
import { managedAgents } from '../../managed-agents';
import { HELPER_KEEPS_CLUBHOUSE_PART, HELPER_TEMPLATE_CHOICE_OFF } from '../../managed-agents/helpers';
import { withSettingsSurface } from '../../settings-audit';
import { CLUBHOUSE_MCP_PART_ID } from '../../../../shared/managed-agents-types';

// ── Fixtures ───────────────────────────────────────────────────────────────

/** The orchestrator's live launch access, the ceiling the policy mock ranks against. */
let live: AgentLaunchAccess;
const setLiveAccess = (value: AgentLaunchAccess) => { live = value; };
const getLiveAccess = () => live;

const PROJECT = path.join(path.sep, 'tmp', 'project');
/** Another registered project, in another repository (#2515). */
const FAR = path.join(path.sep, 'tmp', 'far-project');
const worktreeOf = (folder: string) => path.join(PROJECT, '.clubhouse', 'agents', folder);

function addAgent(config: Partial<DurableAgentConfig> & { id: string }): DurableAgentConfig {
  const full: DurableAgentConfig = {
    name: config.id,
    color: 'indigo',
    createdAt: '2026-10-18T10:00:00.000Z',
    orchestrator: 'claude-code',
    ...config,
  };
  agents.set(full.id, full);
  return full;
}

/** A running agent the MCP knows, optionally with orchestration on. */
function runAgent(id: string, orchestrate = false): void {
  running.add(id);
  agentRegistry.register(id, { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
  // It runs at Auto, as `live` starts (the level D126 compares a requested Access with).
  agentRegistry.setLaunchCap(id, { freeAgentMode: true, permissionMode: 'auto' });
  // As spawnAgent does: the gate learns whether it's a helper, and whose (the grant check's parent, #2968).
  setMcpCaller(id, PROJECT, agents.get(id));
  setOrchestrationEnabled(id, orchestrate);
}

/** A tool's JSON reply. A first block that isn't text fails the test instead of being parsed as nothing. */
function parse(result: McpToolResult): Record<string, unknown> {
  const [first] = result.content;
  if (first?.type !== 'text' || typeof first.text !== 'string') throw new Error(`expected a text result, got ${JSON.stringify(result)}`);
  return JSON.parse(first.text);
}

/** A creation the test finishes by hand. */
/**
 * A mocked creation shaped like beginDurableCreation: `preflight` stands for
 * its awaited reads and directories, then the writePrecondition is checked
 * synchronously right before the first record is added.
 */
function controllableCreation(options: { preflight?: () => Promise<void> } = {}) {
  let finish!: (outcome: 'ready' | 'failed' | 'cancelled') => void;
  const done = new Promise<'ready' | 'failed' | 'cancelled'>((resolve) => { finish = resolve; });
  mockStartDurableCreation.mockImplementation(async (projectPath: string, params: { name: string; folderName?: string; parentAgentId: string; parentProjectPath?: string }, creation?: { writePrecondition?: { check(): void } }) => {
    if (options.preflight) await options.preflight();
    creation?.writePrecondition?.check();
    const folder = params.folderName ?? params.name;
    if (projectPath !== PROJECT) where.set(`helper_${params.name}`, projectPath);
    const config = addAgent({
      id: `helper_${params.name}`,
      name: params.name,
      parentAgentId: params.parentAgentId,
      ...((params as { orchestrator?: DurableAgentConfig['orchestrator'] }).orchestrator && { orchestrator: (params as { orchestrator?: DurableAgentConfig['orchestrator'] }).orchestrator }),
      ...((params as { model?: string }).model && { model: (params as { model?: string }).model }),
      ...((params as { effort?: string }).effort && { effort: (params as { effort?: string }).effort }),
      ...((params as { routing?: DurableAgentConfig['routing'] }).routing && { routing: (params as { routing?: DurableAgentConfig['routing'] }).routing }),
      ...(params.parentProjectPath && { parentProjectPath: params.parentProjectPath }),
      disposable: true,
      branch: `${folder}/standby`,
      worktreePath: path.join(projectPath, '.clubhouse', 'agents', folder),
      creation: { state: 'creating', startedAt: '2026-10-18T10:00:00.000Z' },
    });
    return { agentId: config.id, config, done };
  });
  return {
    ready(id: string) {
      const { creation: _c, ...rest } = agents.get(id)!;
      agents.set(id, rest);
      finish('ready');
    },
    fail(id: string, reason: string) {
      agents.set(id, { ...agents.get(id)!, creation: { state: 'failed', startedAt: '2026-10-18T10:00:00.000Z', reason } });
      finish('failed');
    },
  };
}

beforeAll(async () => {
  const { ClaudeCodeProvider } = await vi.importActual<typeof import('../../../orchestrators/claude-code-provider')>(
    '../../../orchestrators/claude-code-provider',
  );
  claudeAcceptsModel = (m, l) => ClaudeCodeProvider.prototype.acceptsModel.call(null, m, l);
  // Every helper is built from a template (#2899): the default helper template must exist.
  await managedAgents().ensureBuiltins();
});

beforeEach(() => {
  for (const method of Object.values(evalStore)) method.mockReset().mockResolvedValue(undefined);
  _setHelperEvalsStoreForTesting(evalStore as unknown as HelperEvalsStore);
  vi.clearAllMocks();
  modelLists.clear();
  agents.clear();
  cachedPeek.clear();
  where.clear();
  gitDirs.clear();
  projects.splice(0, projects.length,
    { id: 'proj_home', name: 'home', path: PROJECT },
    { id: 'proj_far', name: 'far', displayName: 'Far Away', path: FAR });
  running.clear();
  stopping.clear();
  refusing.clear();
  unconfirmed.clear();
  failing.clear();
  sent.clear();
  for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
  _resetForTesting();
  _resetOrchestrationGateForTesting();
  _resetHelperToolsForTesting();
  _resetStartRequestsForTesting();
  configListeners.clear();
  registerHelperTools();

  mockCrossAllowed.mockResolvedValue(true);
  mockCheckLimit.mockResolvedValue({ ok: true, helperCount: 0, totalHelperCount: 0, maxHelpers: 5, globalCap: 20 });
  mockGetPolicy.mockResolvedValue({ orchestrate: true, access: 'same', control: 'hands-off', maxHelpers: 5 });
  live = { freeAgentMode: true, permissionMode: 'auto' };
  // The real ranking, against the orchestrator's live level in `live`.
  mockResolveLaunch.mockImplementation(async (_p: string, _o: string, options: { helperProvider?: string } = {}) =>
    resolveHelperAccess(live, 'same', options.helperProvider));
  mockSpawnAgent.mockImplementation(async (params: {
    agentId: string;
    resume?: boolean;
    freeAgentMode?: boolean;
    permissionMode?: 'auto' | 'skip-all';
    access?: 'plan' | 'ask' | 'auto_edit' | 'auto' | 'full_access';
    onOutcome?: (outcome: { runtime: 'chat'; resumed: boolean }) => void;
    onLaunchAccess?: (launchAccess: { freeAgentMode: boolean; permissionMode?: 'auto' | 'skip-all'; access?: 'plan' | 'ask' | 'auto_edit' | 'auto' | 'full_access' }) => void;
  }) => {
    running.add(params.agentId);
    if (params.freeAgentMode !== undefined) {
      params.onLaunchAccess?.({
        freeAgentMode: params.freeAgentMode,
        ...(params.permissionMode !== undefined && { permissionMode: params.permissionMode }),
        ...(params.access !== undefined && { access: params.access }),
      });
    }
    params.onOutcome?.({
      runtime: 'chat',
      resumed: !!params.resume,
    });
  });
  // With waitForExit, killAgent resolves once the process is gone.
  mockKillAgent.mockImplementation(async (id: string) => { running.delete(id); });
  mockGetGitInfo.mockResolvedValue({
    hasGit: true, branch: 'x/standby', ahead: 2, behind: 1,
    status: [{ path: 'a.ts', status: 'M', staged: false }],
    log: [{ hash: 'h', shortHash: 'h', subject: 'wip', author: 'a', date: '2 minutes ago' }],
  });

  addAgent({ id: 'orch', name: 'Orch' });
  runAgent('orch', true);
});

describe('parse, the test helper', () => {
  it('reads the JSON in a text first block', () => {
    expect(parse({ content: [{ type: 'text', text: '{"state":"starting","n":1}' }] })).toEqual({ state: 'starting', n: 1 });
  });

  it.each<[string, McpToolResult]>([
    ['no blocks', { content: [] }],
    ['an image first block', { content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'text', text: '{}' }] }],
    ['a text block with no text', { content: [{ type: 'text' }] }],
  ])('fails on %s instead of parsing nothing', (_name, result) => {
    expect(() => parse(result)).toThrow(/expected a text result/);
  });
});

// ── Gating ─────────────────────────────────────────────────────────────────

describe('gating', () => {
  it('lists the orchestration tools only while orchestration is on; message_parent only for a helper (#2968)', () => {
    addAgent({ id: 'plain' });
    runAgent('plain', false);
    const plain = getScopedToolList('plain').map((t) => t.name);
    expect(plain).not.toContain('message_parent');
    expect(plain).not.toContain('start_helper');
    expect(plain).not.toContain('list_helpers');

    const orch = getScopedToolList('orch').map((t) => t.name);
    expect(orch).toEqual(expect.arrayContaining(['start_helper', 'list_helpers', 'sleep_helper', 'wake_helper']));
    addAgent({ id: 'kid', parentAgentId: 'orch' });
    runAgent('kid', false);
    expect(getScopedToolList('kid').map((t) => t.name)).toContain('message_parent');
  });

  it('reminds start_helper callers to hand off and dispose finished helpers while respecting preservation exceptions (#4723)', () => {
    const startTool = getScopedToolList('orch').find((t) => t.name === 'start_helper');
    expect(startTool?.description).toContain('hand_off');
    expect(startTool?.description).toContain('dispose_helper');
    expect(startTool?.description).toContain('one-and-done');
    expect(startTool?.description).toContain('unrelated tasks');
    expect(startTool?.description).toContain('idle helpers');
    expect(startTool?.description).toContain('unique work in progress');
    expect(startTool?.description).toContain('unlanded completed source');
  });

  it('refuses start_helper for an agent with orchestration off', async () => {
    addAgent({ id: 'plain' });
    runAgent('plain', false);
    const result = await callTool('plain', 'start_helper', { name: 'h', task: 't' });
    expect(result.isError).toBe(true);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });
});

// ── start_helper ───────────────────────────────────────────────────────────

describe('start_helper', () => {
  it('binds causation before a delayed background creation and retains it for its eventual mission', async () => {
    let file: LocalWorkFile = { version: 1, records: [], current: {} };
    _setLocalWorkStoreForTesting(memoryLocalWork(() => file, (next) => { file = next; }));
    const stop = startFederationTurnTracking('orch');
    const request = { id: 'remote-start', cause: { rootId: 'root', depth: 5 }, expiresAt: Date.now() + 60_000, targetId: 'orch' } as FederatedRequest;
    const creation = controllableCreation();
    try {
      prepareFederationInput('orch', request)?.accepted('prompt');
      publishFromHookEvent('orch', { kind: 'pre_tool', rawName: 'UserPromptSubmit' });
      expect(parse(await callTool('orch', 'start_helper', { name: 'causal', task: 'Remote subtask' }))).toMatchObject({ state: 'starting' });
      publishFromHookEvent('orch', { kind: 'stop', rawName: 'Stop' });
      publishFromHookEvent('orch', { kind: 'pre_tool', rawName: 'UserPromptSubmit' });
      mockSpawnAgent.mockImplementationOnce(async () => {
        expect(captureFederationInputs()).toEqual([expect.objectContaining({ id: 'remote-start', targetId: 'helper_causal', cause: { rootId: 'root', depth: 5 } })]);
      });
      creation.ready('helper_causal'); await _settleHelperStartsForTesting();
      expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
      expect(file.records).toEqual([expect.objectContaining({ sender: 'orch', receiver: 'helper_causal', taskId: 'helper_causal' })]);
    } finally { stop(); forgetHookTurn('orch'); _setLocalWorkStoreForTesting(); }
  });
  it('writes the helper\'s causal record before acknowledging, since no checkpoint precedes the acknowledgement', async () => {
    let file: LocalWorkFile = { version: 1, records: [], current: {} }; const options: unknown[] = [];
    _setLocalWorkStoreForTesting(memoryLocalWork(() => file, (next) => { file = next; }, options));
    const stop = startFederationTurnTracking('orch');
    const request = { id: 'remote-durable', cause: { rootId: 'root', depth: 4 }, expiresAt: Date.now() + 60_000, targetId: 'orch' } as FederatedRequest;
    controllableCreation();
    try {
      prepareFederationInput('orch', request)?.accepted('prompt');
      publishFromHookEvent('orch', { kind: 'pre_tool', rawName: 'UserPromptSubmit' });
      expect(parse(await callTool('orch', 'start_helper', { name: 'durable', task: 'Remote subtask' }))).toMatchObject({ state: 'starting' });
      expect(file.records).toHaveLength(1);
      expect(options.length).toBeGreaterThan(0);
      expect(options.every((option) => (option as { durable?: boolean } | undefined)?.durable !== false)).toBe(true);
    } finally { stop(); forgetHookTurn('orch'); _setLocalWorkStoreForTesting(); }
  });
  it('returns "starting" before the creation completes, then spawns with the task and tells the orchestrator', async () => {
    const creation = controllableCreation();
    const result = await callTool('orch', 'start_helper', { name: 'fixer', task: 'Fix the bug', folder: 'fixer-1', branchFrom: 'main' });

    expect(result.isError).toBeFalsy();
    const body = parse(result);
    expect(body).toMatchObject({ helperId: 'helper_fixer', state: 'starting' });
    expect(mockSpawnAgent).not.toHaveBeenCalled();

    const [projectPath, params] = mockStartDurableCreation.mock.calls[0];
    expect(projectPath).toBe(PROJECT);
    expect(params).toMatchObject({ name: 'fixer', parentAgentId: 'orch', disposable: true, folderName: 'fixer-1', branchFrom: 'main', freeAgentMode: true });

    creation.ready('helper_fixer');
    await _settleHelperStartsForTesting();

    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    const spawn = mockSpawnAgent.mock.calls[0][0];
    expect(spawn).toMatchObject({ agentId: 'helper_fixer', projectPath: PROJECT, cwd: worktreeOf('fixer-1'), kind: 'durable', unattended: true });
    expect(spawn.mission).toContain('Fix the bug');
    expect(spawn.mission).toContain('message_parent');
    expect(spawn.missionRouted).toEqual([{ sender: { agentId: 'orch', name: expect.any(String) }, text: 'Fix the bug' }]);
    expect(sent.get('orch')?.[0]).toMatch(/fixer.*is ready on branch fixer-1\/standby/);
  });

  it('passes an explicit freeAgentMode and permissionMode to spawn', async () => {
    mockResolveLaunch.mockResolvedValue({ freeAgentMode: false, permissionMode: 'auto', level: 'standard', ceiling: 'standard', clamped: false });
    const creation = controllableCreation();
    await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();

    const spawn = mockSpawnAgent.mock.calls[0][0];
    expect(spawn).toHaveProperty('freeAgentMode', false);
    expect(spawn).toHaveProperty('permissionMode', 'auto');
  });

  it.each(['low', 'medium', 'high', 'xhigh', 'max'])('passes Antigravity helper effort %s without changing the model id', async (effort) => {
    modelLists.set('antigravity-cli', { source: 'live', via: 'command', fetchedAt: Date.now(),
      models: [{ id: 'gemini-test-high', label: 'Gemini Test (High)' }] });
    const creation = controllableCreation();
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't', provider: 'antigravity-cli', model: 'gemini-test-high', effort });
    expect(result.isError).toBeFalsy();
    expect(mockStartDurableCreation.mock.calls[0][1]).toMatchObject({ model: 'gemini-test-high', effort });
    expect(parse(result).effortWarning).toBeUndefined();
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
  });

  it.each(['minimal', 'turbo'])('refuses effort %s outside the Antigravity flag values before creation', async (effort) => {
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't', provider: 'antigravity-cli', effort });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Antigravity effort must be one of: low, medium, high, xhigh, max');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });

  it.each([{ efforts: ['low', 'high'] }, { efforts: [] as string[] }])('respects an advertised Antigravity model effort set $efforts', async ({ efforts }) => {
    modelLists.set('antigravity-cli', { source: 'live', via: 'command', fetchedAt: Date.now(),
      models: [{ id: 'exact-model', label: 'Exact Model', efforts }] });
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't', provider: 'antigravity-cli', model: 'exact-model', effort: 'max' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('selected Antigravity model');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('refuses an unlisted Antigravity variant without synthesizing a model id', async () => {
    modelLists.set('antigravity-cli', { source: 'live', via: 'command', fetchedAt: 0,
      models: [{ id: 'gemini-test-high', label: 'Gemini Test (High)' }] });
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't', provider: 'antigravity-cli', model: 'gemini-test-low' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Valid ids: gemini-test-high');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('passes an exact listed Antigravity variant unchanged when effort is omitted', async () => {
    modelLists.set('antigravity-cli', { source: 'live', via: 'command', fetchedAt: 0,
      models: [{ id: 'gemini-test-high', label: 'Gemini Test (High)' }] });
    const creation = controllableCreation();
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't', provider: 'antigravity-cli', model: 'gemini-test-high' });
    expect(result.isError).toBeFalsy();
    expect(mockStartDurableCreation.mock.calls[0][1]).toMatchObject({ orchestrator: 'antigravity-cli', model: 'gemini-test-high' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
  });

  it('refuses a requested access above the orchestrator\'s own, naming both, and lowers it when asked (D126)', async () => {
    controllableCreation();
    const higher = await callTool('orch', 'start_helper', { name: 'a', task: 't', access: 'bypass' });
    expect(higher.isError).toBe(true);
    expect(higher.content[0].text).toBe('You run at Auto, so you can\'t start a helper at Full access: an agent never sets Access above its own. Leave access out (or use same) for your own level, or ask the user.');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect((await callTool('orch', 'start_helper', { name: 'a3', task: 't', access: 'auto' })).isError).toBeFalsy();

    const lower = parse(await callTool('orch', 'start_helper', { name: 'b', task: 't', access: 'standard' }));
    expect(lower.access).toBe('standard');
    expect(mockStartDurableCreation.mock.calls[1][1]).toMatchObject({ freeAgentMode: false });
  });

  it('resolves the launch settings for the requested cli', async () => {
    controllableCreation();
    await callTool('orch', 'start_helper', { name: 'h', task: 't', cli: 'copilot-cli' });
    expect(mockResolveLaunch).toHaveBeenCalledWith(PROJECT, 'orch', { helperProvider: 'copilot-cli' });
    expect(mockStartDurableCreation.mock.calls[0][1]).toMatchObject({ orchestrator: 'copilot-cli' });
  });

  it('takes the provider as provider, or as cli, its older name (#2776)', async () => {
    controllableCreation();
    for (const [name, args] of [['p', { provider: 'copilot-cli' }], ['c', { cli: 'copilot-cli' }], ['pc', { provider: 'copilot-cli', cli: 'copilot-cli' }]] as const) {
      const result = await callTool('orch', 'start_helper', { name, task: 't', ...args });
      expect(result.isError, name).toBeFalsy();
    }
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(3);
    for (const call of mockStartDurableCreation.mock.calls) expect(call[1]).toMatchObject({ orchestrator: 'copilot-cli' });
    expect(mockResolveLaunch).toHaveBeenCalledWith(PROJECT, 'orch', { helperProvider: 'copilot-cli' });
  });

  it('refuses provider and cli that disagree, creating nothing (#2776)', async () => {
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't', provider: 'codex-cli', cli: 'copilot-cli' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('provider "codex-cli" and cli "copilot-cli" name different CLIs. Pass only provider.');
    const auto = await callTool('orch', 'start_helper', { name: 'h', task: 't', provider: 'auto', cli: 'codex-cli', difficulty: 'easy' });
    expect(auto.isError).toBe(true);
    expect(auto.content[0].text).toContain('name different CLIs');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('rejects an unknown provider by either name', async () => {
    for (const args of [{ provider: 'nope' }, { cli: 'nope' }]) {
      const result = await callTool('orch', 'start_helper', { name: 'h', task: 't', ...args });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/^Unknown CLI "nope"\. Available: auto, /);
    }
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('rejects an unknown cli and a bad access level', async () => {
    expect((await callTool('orch', 'start_helper', { name: 'h', task: 't', cli: 'nope' })).isError).toBe(true);
    expect((await callTool('orch', 'start_helper', { name: 'h', task: 't', access: 'root' })).isError).toBe(true);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('refuses with the reason, creating nothing, when the bridge can\'t run (#2610)', async () => {
    mockBridgeReady.mockRejectedValueOnce(new Error('port in use'));
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('the Clubhouse MCP bridge isn\'t running, so the helper couldn\'t report to you (port in use)');
    expect(mockEnsureBridge).toHaveBeenCalled();
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('refuses when the helper limit is reached', async () => {
    mockCheckLimit.mockResolvedValue({
      ok: false, reason: 'agent-limit', message: 'This agent already has 5 of 5 helpers.',
      helperCount: 5, totalHelperCount: 5, maxHelpers: 5, globalCap: 20,
    });
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('5 of 5');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('asks the user under "ask before starting" instead of creating', async () => {
    mockGetPolicy.mockResolvedValue({ orchestrate: true, access: 'same', control: 'ask-before-start', maxHelpers: 5 });
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    expect(parse(result)).toMatchObject({ state: 'needs_approval', control: 'ask-before-start' });
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(mockBroadcast).toHaveBeenCalledWith(IPC.APP.AGENT_ATTENTION, 'orch', expect.objectContaining({ title: expect.stringContaining('Orch') }));
  });

  it('reports a refused creation as an error', async () => {
    mockStartDurableCreation.mockRejectedValue(new Error('An agent named "h" already exists'));
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('already exists');
  });

  it('tells the orchestrator why a creation failed, and does not spawn', async () => {
    const creation = controllableCreation();
    await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    creation.fail('helper_h', 'git worktree add failed.');
    await _settleHelperStartsForTesting();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(sent.get('orch')?.[0]).toContain('failed to start: git worktree add failed.');
  });

  it('tells the orchestrator when the spawn fails, and lists the helper as failed', async () => {
    mockSpawnAgent.mockRejectedValue(new Error('claude CLI is not available'));
    const creation = controllableCreation();
    await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    expect(sent.get('orch')?.[0]).toContain('claude CLI is not available');
    const list = parse(await callTool('orch', 'list_helpers', {}));
    expect(list.helpers).toEqual([expect.objectContaining({ helperId: 'helper_h', status: 'failed', reason: 'claude CLI is not available' })]);
  });

});

describe('start_helper with Clubhouse-managed agents (#2899)', () => {
  // The template arguments below need "Let orchestrators choose helper templates" (D31); off is tested on its own.
  beforeEach(async () => {
    await withSettingsSurface('ui', undefined, () => managedAgents().setHelperTemplateChoice(true));
  });
  afterEach(async () => {
    await withSettingsSurface('ui', undefined, () => managedAgents().setHelperTemplateChoice(false));
  });

  it('holds the template’s isolation opt-out for review and refuses a changed isolation setting at approval', async () => {
    mockGetPolicy.mockResolvedValue({ orchestrate: true, access: 'same', control: 'ask-before-start', maxHelpers: 5 });
    const service = managedAgents();
    const template = await withSettingsSurface('ui', undefined, () => service.saveTemplate({
      name: 'Reviewed helper MCP isolation', description: '', setup: { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] },
      settings: { isolateMcps: false },
    }));
    expect(parse(await callTool('orch', 'start_helper', { name: 'isolation-helper', task: 'Fixture task', template: template.id })))
      .toMatchObject({ state: 'needs_approval' });
    const request = listStartRequests()[0];
    expect(request.isolateMcps).toBe(false);
    await withSettingsSurface('ui', undefined, () => service.saveTemplate({ ...template, settings: { isolateMcps: true } }));
    expect(await approveHelperStart(PROJECT, request.requestId)).toMatchObject({ ok: false, message: expect.stringContaining('Isolate MCPs') });
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('requires human approval for an opted-out helper even with hands-off orchestration', async () => {
    mockGetPolicy.mockResolvedValue({ orchestrate: true, access: 'same', control: 'hands-off', maxHelpers: 5 });
    const template = await withSettingsSurface('ui', undefined, () => managedAgents().saveTemplate({
      name: 'Hands-off helper isolation review', description: '', setup: { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] },
      settings: { isolateMcps: false },
    }));
    const creation = controllableCreation();
    const result = await callTool('orch', 'start_helper', { name: 'personal', task: 'Fixture task', template: template.id });
    expect(parse(result)).toMatchObject({ state: 'needs_approval' });
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    const [request] = listStartRequests();
    expect(request.isolateMcps).toBe(false);
    const approval = await approveHelperStart(PROJECT, request.requestId);
    expect(approval).toMatchObject({ ok: true, helperId: 'helper_personal' });
    const [, , options] = mockStartDurableCreation.mock.calls[0];
    await options.inject(agents.get('helper_personal'));
    expect(agents.get('helper_personal')!.isolateMcps).toBe(false);
    creation.ready('helper_personal');
    await _settleHelperStartsForTesting();
  });

  it('with the choice off, refuses another template or part changes and points to Settings, creating nothing', async () => {
    await withSettingsSurface('ui', undefined, () => managedAgents().setHelperTemplateChoice(false));
    for (const args of [{ template: 'builtin-template-quality-assurance' }, { addParts: [CLUBHOUSE_MCP_PART_ID] }, { removeParts: ['builtin-block-clubhouse-basics'] }]) {
      const result = await callTool('orch', 'start_helper', { name: 'off', task: 't', ...args });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(`Could not start helper "off": ${HELPER_TEMPLATE_CHOICE_OFF}`);
    }
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('with the choice off, still starts a helper from the default template', async () => {
    await withSettingsSurface('ui', undefined, () => managedAgents().setHelperTemplateChoice(false));
    controllableCreation();
    const result = await callTool('orch', 'start_helper', { name: 'plain', task: 't' });
    expect(result.isError).toBeFalsy();
    expect(parse(result)).not.toHaveProperty('personaNote');
    const [, , options] = mockStartDurableCreation.mock.calls[0];
    await options.inject(agents.get('helper_plain'));
    expect(agents.get('helper_plain')!.managed).toMatchObject({ templateId: 'builtin-template-helper' });
  });

  it.each(['ask', 'off'] as const)('keeps viewing following capped management through a later template push: %s', async mode => {
    fs.mkdirSync((await import('electron')).app.getPath('userData'), { recursive: true });
    const holderBefore = recipientGrantStore.getAgentGrantChanges('orch');
    const name = `view-ceiling-${mode}`;
    const helperId = `helper_${name}`;
    const helperBefore = recipientGrantStore.getAgentGrantChanges(helperId);
    const creation = controllableCreation();
    let finished = false;
    const previousLookups = permissionLookups.enabled;
    permissionLookups.enabled = true;
    try {
      await recipientGrantStore.updateAgentGrantChanges('orch', () => ({ changes: [
        { action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' },
        { action: 'connection.read', target: { kind: 'any' }, mode },
      ] }));
      const template = await withSettingsSurface('ui', undefined, () => managedAgents().saveTemplate({
        name: `Management with a view ceiling ${mode}`, description: '', setup: { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] },
        settings: { grants: [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }] },
      }));
      const result = await callTool('orch', 'start_helper', { name, task: 'Check the saved connections.', template: template.id });
      expect(result.isError).toBeFalsy();
      expect(parse(result)).toMatchObject({ helperId, state: 'starting' });
      const [, , options] = mockStartDurableCreation.mock.calls[0];
      await options.inject(agents.get(helperId));
      expect(recipientGrantStore.getAgentGrantChanges(helperId)?.template).toEqual([
        { action: 'connection.manage', target: { kind: 'any' }, mode },
      ]);
      creation.ready(helperId); finished = true;
      await _settleHelperStartsForTesting();
      runAgent(helperId);
      const { registerConnectionTools } = await import('./connection-tools');
      registerConnectionTools();
      const read = await callTool(helperId, 'list_connections', { agent: 'orch' });
      expect(refusalReasonOf(read)).toBe(mode === 'ask' ? 'ask_first' : 'no_grant');
      const readText = read.content.map(block => block.text ?? '').join('\n');
      expect(readText).toContain(mode === 'ask' ? 'View connections (connection.read) on your orchestrator'
        : "You don't have the Clubhouse permission connection.read on your orchestrator.");
      expect(readText).not.toContain('"connections"');
      dropGrantRequestsFor(helperId);
      const { applyTemplateGrants } = await import('../../agent-grants-service');
      const off = { action: 'connection.manage', target: { kind: 'any' }, mode: 'off' } as const;
      const [pushed] = await withSettingsSurface('ui', undefined, () => managedAgents().pushTemplate(template.id,
        { setup: template.setup, settings: { ...template.settings, grants: [off] } }, [{ projectPath: PROJECT, agentId: helperId }]));
      expect(pushed.failed).toBeUndefined();
      expect(pushed.changed).toBe(mode === 'ask');
      if (pushed.settings.grants) await applyTemplateGrants(helperId, pushed.settings.grants);
      expect(recipientGrantStore.getAgentGrantChanges(helperId)?.template).toEqual([off]);
      const afterPush = await callTool(helperId, 'list_connections', { agent: 'orch' });
      expect(refusalReasonOf(afterPush)).toBe('no_grant');
      const afterPushText = afterPush.content.map(block => block.text ?? '').join('\n');
      expect(afterPushText).toContain("You don't have the Clubhouse permission connection.read on your orchestrator.");
      expect(afterPushText).not.toContain('"connections"');
    } finally {
      permissionLookups.enabled = previousLookups;
      if (!finished && agents.has(helperId)) creation.fail(helperId, 'fixture cleanup');
      try { await _settleHelperStartsForTesting(); }
      finally {
        try { await recipientGrantStore.updateAgentGrantChanges('orch', () => holderBefore); }
        finally {
          try { await recipientGrantStore.updateAgentGrantChanges(helperId, () => helperBefore); }
          finally { dropGrantRequestsFor(helperId); forgetMcpCaller(helperId); running.delete(helperId); agentRegistry.untrack(helperId); }
        }
      }
    }
  });

  it.each([
    ['lowered while the helper is made', 'before', 'off'],
    ['lowered by a change already queued ahead of the save', 'queued', 'off'],
    ['unchanged', 'never', 'allow'],
  ] as const)('limits a template\'s permissions to what the orchestrator holds as they are saved: %s', async (_name, when, mode) => {
    fs.mkdirSync((await import('electron')).app.getPath('userData'), { recursive: true });
    const view = { action: 'connection.read', target: { kind: 'any' } } as const;
    const name = `late-${when}`;
    const helperId = `helper_${name}`;
    const before = recipientGrantStore.getAgentGrantChanges('orch');
    const creation = controllableCreation();
    let lowering: Promise<unknown> | undefined;
    let finished = false;
    try {
      await recipientGrantStore.updateAgentGrantChanges('orch', () => ({ changes: [{ ...view, mode: 'allow' }] }));
      const template = await withSettingsSurface('ui', undefined, () => managedAgents().saveTemplate({
        name: `Late ${when}`, description: '', setup: { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] },
        settings: { grants: [{ ...view, mode: 'allow' }] },
      }));
      const result = await callTool('orch', 'start_helper', { name, task: 'Check the saved connections.', template: template.id });
      expect(result.isError).toBeFalsy();
      const [, , options] = mockStartDurableCreation.mock.calls[0];
      const service = managedAgents();
      const saveSetup = service.saveSetup.bind(service);
      const spy = vi.spyOn(service, 'saveSetup').mockImplementation(async (...args: Parameters<typeof saveSetup>) => {
        const saved = await saveSetup(...args);
        if (when !== 'never') lowering = recipientGrantStore.updateAgentGrantChanges('orch', () => ({ changes: [{ ...view, mode: 'off' }] }));
        if (when === 'before') await lowering;
        return saved;
      });
      try { await options.inject(agents.get(helperId)); } finally { spy.mockRestore(); }
      expect(recipientGrantStore.getAgentGrantChanges(helperId)?.template).toEqual([{ ...view, mode }]);
      creation.ready(helperId); finished = true;
      await _settleHelperStartsForTesting();
    } finally {
      if (!finished && agents.has(helperId)) creation.fail(helperId, 'fixture cleanup');
      await _settleHelperStartsForTesting();
      await lowering;
      await recipientGrantStore.updateAgentGrantChanges('orch', () => before);
      await recipientGrantStore.updateAgentGrantChanges(helperId, () => undefined);
      forgetMcpCaller(helperId); running.delete(helperId); agentRegistry.untrack(helperId);
    }
  });

  it('persists an explicit Codex policy from the helper template and refuses unsupported or higher choices (#3686)', async () => {
    const t = await withSettingsSurface('ui', undefined, () => managedAgents().saveTemplate({
      name: 'Codex helper policy', description: '', setup: { blocks: [], skills: [], mcps: [] },
      settings: { sandbox: 'read-only', approvalPolicy: 'never' },
    }));
    const creation = controllableCreation();
    const result = await callTool('orch', 'start_helper', { name: 'policy', task: 'fixture task', template: t.id, cli: 'codex-cli' });
    expect(result.isError).toBeFalsy();
    const [, , options] = mockStartDurableCreation.mock.calls[0];
    await options.inject(agents.get('helper_policy'));
    expect(agents.get('helper_policy')).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never' });
    creation.ready('helper_policy');
    await _settleHelperStartsForTesting();
    mockStartDurableCreation.mockClear();
    const unsupported = await callTool('orch', 'start_helper', { name: 'unsupported', task: 't', template: t.id, cli: 'claude-code' });
    expect(unsupported.isError).toBe(true);
    expect(unsupported.content[0].text).toContain('No verified mapping');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    const higher = await withSettingsSurface('ui', undefined, () => managedAgents().saveTemplate({ ...t, settings: { sandbox: 'danger-full-access' } }));
    const refused = await callTool('orch', 'start_helper', { name: 'higher', task: 't', template: higher.id, cli: 'codex-cli' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('exceeds its orchestrator');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('with no template named, uses the orchestrator\'s own helper template, even with the choice off (#2895)', async () => {
    await withSettingsSurface('ui', undefined, () => managedAgents().setHelperTemplateChoice(false));
    agents.set('orch', { ...agents.get('orch')!, helperTemplateId: 'builtin-template-quality-assurance' });
    controllableCreation();
    const result = await callTool('orch', 'start_helper', { name: 'own', task: 't' });
    expect(result.isError).toBeFalsy();
    const [, , options] = mockStartDurableCreation.mock.calls[0];
    await options.inject(agents.get('helper_own'));
    expect(agents.get('helper_own')!.managed).toMatchObject({ templateId: 'builtin-template-quality-assurance' });
  });

  it('falls back to the app\'s default helper template when the orchestrator\'s is gone (#2895)', async () => {
    agents.set('orch', { ...agents.get('orch')!, helperTemplateId: 'template-deleted' });
    controllableCreation();
    const result = await callTool('orch', 'start_helper', { name: 'fallback', task: 't' });
    expect(result.isError).toBeFalsy();
    const [, , options] = mockStartDurableCreation.mock.calls[0];
    await options.inject(agents.get('helper_fallback'));
    expect(agents.get('helper_fallback')!.managed).toMatchObject({ templateId: 'builtin-template-helper' });
  });

  it('a template start_helper names wins over the orchestrator\'s own (#2895)', async () => {
    agents.set('orch', { ...agents.get('orch')!, helperTemplateId: 'builtin-template-quality-assurance' });
    controllableCreation();
    const result = await callTool('orch', 'start_helper', { name: 'named', task: 't', template: 'builtin-template-developer-no-merge' });
    expect(result.isError).toBeFalsy();
    const [, , options] = mockStartDurableCreation.mock.calls[0];
    await options.inject(agents.get('helper_named'));
    expect(agents.get('helper_named')!.managed).toMatchObject({ templateId: 'builtin-template-developer-no-merge' });
  });

  it('builds the helper from the default template in a required inject step, with no persona anywhere', async () => {
    controllableCreation();
    const result = await callTool('orch', 'start_helper', { name: 'm', task: 't', persona: 'workhorse' });
    expect(result.isError).toBeFalsy();
    // The orchestrator is told its persona was ignored, not left to guess.
    expect(parse(result).personaNote).toBe(HELPER_PERSONA_IGNORED);
    const [, params, options] = mockStartDurableCreation.mock.calls[0];
    expect(params.persona).toBeUndefined();
    expect(options.injectRequired).toBe(true);
    await options.inject(agents.get('helper_m'));
    expect(agents.get('helper_m')!.managed).toMatchObject({ templateId: 'builtin-template-helper', mcps: [CLUBHOUSE_MCP_PART_ID] });
  });

  it('checks and holds a start for approval without its persona', async () => {
    mockGetPolicy.mockResolvedValue({ orchestrate: true, access: 'same', control: 'ask-before-start', maxHelpers: 5 });
    const held = parse(await callTool('orch', 'start_helper', { name: 'held', task: 't', persona: 'workhorse' }));
    expect(held.state).toBe('needs_approval');
    expect(held.personaNote).toBe(HELPER_PERSONA_IGNORED);
    expect(mockCheckDurableCreation).toHaveBeenCalledTimes(1);
    expect(mockCheckDurableCreation.mock.calls[0][1]).not.toHaveProperty('persona');
    expect(listStartRequests()[0].args).not.toHaveProperty('persona');
  });

  it('refuses removing the Clubhouse MCP part, creating nothing', async () => {
    const result = await callTool('orch', 'start_helper', { name: 'cut', task: 't', removeParts: [CLUBHOUSE_MCP_PART_ID] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(`Could not start helper "cut": ${HELPER_KEEPS_CLUBHOUSE_PART}`);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('refuses an unknown part id to add or remove, creating nothing', async () => {
    for (const args of [{ addParts: ['no-such-part'] }, { removeParts: ['no-such-part'] }]) {
      const result = await callTool('orch', 'start_helper', { name: 'x', task: 't', ...args });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/no agent part "no-such-part"/);
    }
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('refuses two skills with one folder name before anything is created', async () => {
    const svc = managedAgents();
    const make = (name: string) => withSettingsSurface('ui', undefined, () => svc.createPart({ name, content: { kind: 'skill', skillName: 'release', files: [{ path: 'SKILL.md', content: `# ${name}` }] } }));
    const one = await make('Release one');
    const two = await make('Release two');
    const result = await callTool('orch', 'start_helper', { name: 'dup', task: 't', addParts: [one.id, two.id] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Release one and Release two both install to release\/\. Pick one\./);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('starts on the helper template\'s model when start_helper leaves model out (D52)', async () => {
    controllableCreation();
    const svc = managedAgents();
    const t = await withSettingsSurface('ui', undefined, () => svc.saveTemplate({ name: 'Haiku helper', description: '', setup: { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }, settings: { model: 'haiku' } }));
    const result = await callTool('orch', 'start_helper', { name: 'quick', task: 't', template: t.id });
    expect(result.isError).toBeFalsy();
    expect(mockStartDurableCreation.mock.calls[0][1]).toMatchObject({ model: 'haiku' });
    // The start's own model wins.
    await callTool('orch', 'start_helper', { name: 'quick2', task: 't', template: t.id, model: 'opus' });
    expect(mockStartDurableCreation.mock.calls[1][1]).toMatchObject({ model: 'opus' });
  });

  it('lets a difficulty pick the model over the helper template\'s (D52)', async () => {
    controllableCreation();
    modelLists.set('claude-code', {
      source: 'live', via: 'handshake', fetchedAt: 0,
      models: [{ id: 'haiku', label: 'Haiku', efforts: ['low'] }, { id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }, { id: 'opus', label: 'Opus', efforts: ['low', 'high'] }],
    });
    const svc = managedAgents();
    const t = await withSettingsSurface('ui', undefined, () => svc.saveTemplate({ name: 'Haiku preset helper', description: '', setup: { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }, settings: { model: 'haiku' } }));
    const result = await callTool('orch', 'start_helper', { name: 'hard', task: 't', template: t.id, difficulty: 'hard' });
    expect(result.isError).toBeFalsy();
    expect(mockStartDurableCreation.mock.calls[0][1]).toMatchObject({ model: 'opus' });
  });

  it('gives a template with no CLI its model only when the helper\'s CLI takes it (D52)', async () => {
    controllableCreation();
    modelLists.set('claude-code', { source: 'live', via: 'handshake', fetchedAt: 0, models: [{ id: 'haiku', label: 'Haiku' }, { id: 'opus', label: 'Opus' }] });
    modelLists.set('codex-cli', { source: 'live', via: 'handshake', fetchedAt: 0, models: [{ id: 'gpt-6-luna', label: 'Luna' }] });
    const svc = managedAgents();
    const t = await withSettingsSurface('ui', undefined, () => svc.saveTemplate({ name: 'Luna helper', description: '', setup: { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }, settings: { model: 'gpt-6-luna' } }));
    // On the orchestrator's CLI (Claude Code) the model doesn't fit: left out, and the start isn't refused.
    const onClaude = await callTool('orch', 'start_helper', { name: 'luna1', task: 't', template: t.id });
    expect(onClaude.isError).toBeFalsy();
    expect(mockStartDurableCreation.mock.calls[0][1]).not.toHaveProperty('model');
    // On Codex, asked for by name, it does.
    const onCodex = await callTool('orch', 'start_helper', { name: 'luna2', task: 't', template: t.id, cli: 'codex-cli' });
    expect(onCodex.isError).toBeFalsy();
    expect(mockStartDurableCreation.mock.calls[1][1]).toMatchObject({ orchestrator: 'codex-cli', model: 'gpt-6-luna' });
  });

});

// ── start_helper: what changes during creation ─────────────────────────────

describe('start_helper model check (#2569)', () => {
  const claudeLive: ModelList = {
    source: 'live', via: 'handshake', fetchedAt: 0,
    models: [
      { id: 'default', label: 'Default', isDefault: true, resolvedId: 'claude-opus-5-5' },
      { id: 'opus', label: 'Opus 5.5', resolvedId: 'claude-opus-5-5' },
      { id: 'haiku', label: 'Haiku 5.5', resolvedId: 'claude-haiku-5-5' },
    ],
  };
  const codexFallback: ModelList = {
    source: 'fallback', via: 'static', fetchedAt: 0, liveError: 'model handshake timed out after 10000ms',
    models: [{ id: 'default', label: 'Default' }, { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol' }],
  };

  it('starts a helper with a model the CLI\'s live list has', async () => {
    controllableCreation();
    modelLists.set('claude-code', claudeLive);
    const body = parse(await callTool('orch', 'start_helper', { name: 'h', task: 't', model: 'haiku' }));
    expect(body).toMatchObject({ state: 'starting' });
    expect(body.modelWarning).toBeUndefined();
    expect(mockStartDurableCreation.mock.calls[0][1]).toMatchObject({ model: 'haiku' });
  });

  it('refuses a model missing from a live list, naming the valid ids, and creates nothing', async () => {
    modelLists.set('claude-code', claudeLive);
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't', model: 'gpt-5.6-sol' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'Model "gpt-5.6-sol" is not one claude-code accepts. Valid ids: default, opus, haiku. Call list_models for details.',
    );
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('only warns for a model missing from a fallback list', async () => {
    controllableCreation();
    modelLists.set('codex-cli', codexFallback);
    const body = parse(await callTool('orch', 'start_helper', { name: 'h', task: 't', cli: 'codex-cli', model: 'gpt-7' }));
    expect(body).toMatchObject({ state: 'starting' });
    expect(body.modelWarning).toContain('Model "gpt-7" is not in codex-cli\'s fallback model list (default, gpt-5.6-sol)');
    expect(body.modelWarning).toContain('model handshake timed out');
    expect(mockStartDurableCreation.mock.calls[0][1]).toMatchObject({ model: 'gpt-7', orchestrator: 'codex-cli' });
  });

  it('accepts an alias the CLI resolves itself', async () => {
    controllableCreation();
    modelLists.set('claude-code', claudeLive);
    for (const model of ['opus[1m]', 'sonnet', 'claude-opus-5-5']) {
      const result = await callTool('orch', 'start_helper', { name: `h-${model.replace(/\W/g, '')}`, task: 't', model });
      expect(result.isError, model).toBeFalsy();
    }
  });

  it('checks against the helper\'s CLI, not the orchestrator\'s', async () => {
    modelLists.set('claude-code', claudeLive);
    modelLists.set('codex-cli', { ...codexFallback, source: 'live', via: 'handshake' });
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't', cli: 'codex-cli', model: 'opus' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not one codex-cli accepts');
  });

  it('refuses before holding a start for approval', async () => {
    mockGetPolicy.mockResolvedValue({ orchestrate: true, access: 'same', control: 'ask-before-start', maxHelpers: 5 });
    modelLists.set('claude-code', claudeLive);
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't', model: 'nope' });
    expect(result.isError).toBe(true);
    expect(listStartRequests()).toEqual([]);
  });

  it('skips the check for a CLI that can\'t list models', async () => {
    controllableCreation();
    const body = parse(await callTool('orch', 'start_helper', { name: 'h', task: 't', model: 'anything' }));
    expect(body).toMatchObject({ state: 'starting' });
    expect(body.modelWarning).toBeUndefined();
  });
});

describe('start_helper effort (#2671)', () => {
  const claudeLive: ModelList = {
    source: 'live', via: 'handshake', fetchedAt: 0,
    models: [
      { id: 'default', label: 'Default', isDefault: true, efforts: ['low', 'medium'] },
      { id: 'opus', label: 'Opus', resolvedId: 'claude-opus-5-5', efforts: ['low', 'high'] },
      { id: 'old', label: 'Old' },
    ],
  };
  const claudeFallback: ModelList = { ...claudeLive, source: 'fallback', via: 'static', liveError: 'timed out' };
  const start = (args: Record<string, unknown>) => callTool('orch', 'start_helper', { name: 'h', task: 't', ...args });

  it('asks for nothing and writes nothing without the argument', async () => {
    controllableCreation();
    modelLists.set('claude-code', claudeLive);
    const body = parse(await start({}));
    expect(body.effort).toBeUndefined();
    expect(body.effortWarning).toBeUndefined();
    expect(mockStartDurableCreation.mock.calls[0][1]).not.toHaveProperty('effort');
  });

  it('saves a level the model takes on the helper and reports it', async () => {
    controllableCreation();
    modelLists.set('claude-code', claudeLive);
    const body = parse(await start({ model: 'opus', effort: 'high' }));
    expect(body).toMatchObject({ state: 'starting', effort: 'high' });
    expect(body.effortWarning).toBeUndefined();
    expect(mockStartDurableCreation.mock.calls[0][1]).toMatchObject({ model: 'opus', effort: 'high' });
  });

  it('finds the model by its resolved id or a [1m] suffix', async () => {
    controllableCreation();
    modelLists.set('claude-code', claudeLive);
    for (const [i, model] of ['claude-opus-5-5', 'opus[1m]'].entries()) {
      const body = parse(await start({ name: `h${i}`, model, effort: 'high' }));
      expect(body.effortWarning, model).toBeUndefined();
    }
  });

  it('checks against the CLI\'s default model when none is named', async () => {
    controllableCreation();
    modelLists.set('claude-code', claudeLive);
    expect((await start({ effort: 'medium' })).isError).toBeFalsy();
    const refused = await start({ name: 'h2', effort: 'high' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('claude-code\'s default model doesn\'t take effort "high". Its levels: low, medium.');
  });

  it('refuses a level a live list doesn\'t give the model, and creates nothing', async () => {
    modelLists.set('claude-code', claudeLive);
    const result = await start({ model: 'opus', effort: 'max' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Model "opus" doesn\'t take effort "max". Its levels: low, high.');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('refuses a level for a model that takes none', async () => {
    modelLists.set('claude-code', claudeLive);
    const result = await start({ model: 'old', effort: 'high' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Model "old" takes no effort level.');
  });

  it('only warns when the list is a fallback', async () => {
    controllableCreation();
    modelLists.set('claude-code', claudeFallback);
    const body = parse(await start({ model: 'opus', effort: 'max' }));
    expect(body).toMatchObject({ state: 'starting', effort: 'max' });
    expect(body.effortWarning).toContain('fallback model list');
  });

  it('warns and starts when the list has no levels at all', async () => {
    controllableCreation();
    modelLists.set('claude-code', { source: 'live', via: 'handshake', fetchedAt: 0, models: [{ id: 'gpt', label: 'GPT' }] });
    const body = parse(await start({ model: 'gpt', effort: 'high' }));
    expect(body.state).toBe('starting');
    expect(body.effortWarning).toContain('doesn\'t report effort levels');
  });

  it('checks Copilot levels from its SDK model list: a listed one starts, any other is refused (#2868)', async () => {
    controllableCreation();
    // As probeCopilotModels reports models.list: Clubhouse's Default, then models with their reasoning efforts.
    modelLists.set('copilot-cli', { source: 'live', via: 'handshake', fetchedAt: 0, models: [
      { id: 'default', label: 'Default' },
      { id: 'claude-sonnet-5.5', label: 'Claude Sonnet 5.5', costHint: '1x', efforts: ['low', 'medium', 'high'] },
      { id: 'claude-opus-5.5', label: 'Claude Opus 5.5', costHint: '15x' },
    ] });
    const ok = parse(await start({ cli: 'copilot-cli', model: 'claude-sonnet-5.5', effort: 'high' }));
    expect(ok).toMatchObject({ state: 'starting', effort: 'high' });
    expect(ok.effortWarning).toBeUndefined();
    const refused = await start({ name: 'h2', cli: 'copilot-cli', model: 'claude-sonnet-5.5', effort: 'auto' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('Model "claude-sonnet-5.5" doesn\'t take effort "auto". Its levels: low, medium, high.');
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
  });

  it('warns and starts when the list doesn\'t have a model the CLI accepts', async ({ onTestFinished }) => {
    controllableCreation();
    modelLists.set('claude-code', claudeLive);
    const accepts = claudeAcceptsModel;
    onTestFinished(() => { claudeAcceptsModel = accepts; });
    claudeAcceptsModel = () => true;
    const body = parse(await start({ model: 'opusplan', effort: 'high' }));
    expect(body.state).toBe('starting');
    expect(body.effortWarning).toContain('doesn\'t have "opusplan"');
  });

  it('warns for a CLI that can\'t list models', async () => {
    controllableCreation();
    const body = parse(await start({ effort: 'high' }));
    expect(body.effortWarning).toContain('it has no model list');
  });

  it.each(['HIGH', 'high; rm -rf /', 'high"', '-c', 'a'.repeat(33)])('refuses %s, which can\'t be a level', async (effort) => {
    const result = await start({ effort });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('is not a level');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('refuses before holding a start, and a held start keeps its level', async () => {
    mockGetPolicy.mockResolvedValue({ orchestrate: true, access: 'same', control: 'ask-before-start', maxHelpers: 5 });
    modelLists.set('claude-code', claudeLive);
    expect((await start({ model: 'opus', effort: 'max' })).isError).toBe(true);
    expect(listStartRequests()).toEqual([]);

    expect(parse(await start({ model: 'opus', effort: 'high' })).state).toBe('needs_approval');
    expect(listStartRequests()[0].args.effort).toBe('high');
    // Another level is another request, not the same one again.
    expect(parse(await start({ model: 'opus', effort: 'low' })).reused).toBeUndefined();
    expect(listStartRequests()).toHaveLength(2);
    expect(parse(await start({ model: 'opus', effort: 'low' })).reused).toBe(true);
  });

  it('says so when the model changed during creation and the level was cleared', async () => {
    const creation = controllableCreation();
    modelLists.set('claude-code', claudeLive);
    await start({ model: 'opus', effort: 'high' });
    const { effort: _cleared, ...rest } = agents.get('helper_h')!;
    agents.set('helper_h', { ...rest, model: 'haiku' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    expect(sent.get('orch')?.[0]).toContain('the effort you asked for (high) was not used');
  });

  it('list_helpers shows the helper\'s model and effort, and neither when unset', async () => {
    addAgent({ id: 'set', parentAgentId: 'orch', model: 'opus', effort: 'high' });
    addAgent({ id: 'unset', parentAgentId: 'orch' });
    const { helpers } = parse(await callTool('orch', 'list_helpers', {})) as { helpers: Array<Record<string, unknown>> };
    expect(helpers.find((h) => h.helperId === 'set')).toMatchObject({ model: 'opus', effort: 'high' });
    const unset = helpers.find((h) => h.helperId === 'unset')!;
    expect(unset).not.toHaveProperty('model');
    expect(unset).not.toHaveProperty('effort');
  });
});

describe('start_helper difficulty (#2671)', () => {
  const claudeLive: ModelList = {
    source: 'live', via: 'handshake', fetchedAt: 0,
    models: [{ id: 'haiku', label: 'Haiku', efforts: ['low'] }, { id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }, { id: 'opus', label: 'Opus', efforts: ['low', 'high'] }],
  };
  const codexLive: ModelList = {
    source: 'live', via: 'handshake', fetchedAt: 0,
    models: [{ id: 'gpt-6-luna', label: 'Luna', efforts: ['low'] }, { id: 'gpt-6.1-sol', label: 'Sol', efforts: ['high'] }],
  };
  const start = (args: Record<string, unknown>) => callTool('orch', 'start_helper', { name: 'h', task: 't', ...args });
  beforeEach(() => {
    modelLists.set('claude-code', claudeLive);
    modelLists.set('codex-cli', codexLive);
  });

  it('a start that names nothing is today\'s path: no routing, no fields, and an ignored persona changes nothing', async () => {
    controllableCreation();
    const body = parse(await start({ persona: 'pinned' }));
    expect(body).not.toHaveProperty('routing');
    const params = mockStartDurableCreation.mock.calls[0][1];
    expect(params).not.toHaveProperty('routing');
    expect(params).not.toHaveProperty('model');
    expect(params).not.toHaveProperty('effort');
  });

  it('takes model and effort from the preset, stays on the helper\'s CLI, and reports the decision', async () => {
    controllableCreation();
    const body = parse(await start({ difficulty: 'hard' }));
    expect(body).toMatchObject({
      effort: 'high',
      routing: {
        mode: 'preset', balanced: false, reason: 'preset_on_cli', fallback: 'none',
        requested: { provider: null, model: null, effort: null, difficulty: 'hard' },
        resolved: { provider: 'claude-code', model: 'opus', effort: 'high', difficulty: 'hard' },
      },
    });
    expect(mockStartDurableCreation.mock.calls[0][1]).toMatchObject({ orchestrator: 'claude-code', model: 'opus', effort: 'high', routing: { reason: 'preset_on_cli' } });
  });

  it('refuses a bad difficulty before anything is created', async () => {
    const result = await start({ difficulty: 'extreme' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('difficulty must be one of: easy, medium, hard');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });


  it('a difficulty on Copilot picks its preset (#3085); a CLI with no presets is refused in helper-routing.test', async () => {
    modelLists.set('copilot-cli', { source: 'live', via: 'handshake', fetchedAt: 0, models: [
      { id: 'claude-haiku-5.5', label: 'Claude Haiku 5.5', efforts: ['low', 'medium', 'high'] },
    ] });
    controllableCreation();
    const body = parse(await start({ cli: 'copilot-cli', difficulty: 'easy' }));
    expect(body).toMatchObject({ effort: 'low', routing: { mode: 'preset', reason: 'preset_on_cli', resolved: { provider: 'copilot-cli', model: 'claude-haiku-5.5', effort: 'low', difficulty: 'easy' } } });
    expect(mockStartDurableCreation.mock.calls[0][1]).toMatchObject({ orchestrator: 'copilot-cli', model: 'claude-haiku-5.5', effort: 'low' });
  });

  it('an explicit model wins, is checked, and has no preset effort applied', async () => {
    controllableCreation();
    const body = parse(await start({ difficulty: 'hard', model: 'sonnet' }));
    expect(body.effort).toBeUndefined();
    expect(body.routing).toMatchObject({ reason: 'explicit_request', source: { model: 'request' }, resolved: { model: 'sonnet', effort: null } });
    expect((await start({ name: 'h2', cli: 'codex-cli', difficulty: 'hard', model: 'nope' })).isError).toBe(true);
  });

  it('an explicit effort is checked against the preset\'s model', async () => {
    controllableCreation();
    expect(parse(await start({ difficulty: 'hard', effort: 'low' })).routing).toMatchObject({ resolved: { model: 'opus', effort: 'low' }, source: { effort: 'request' } });
    const refused = await start({ name: 'h2', difficulty: 'easy', effort: 'high' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('Model "haiku" doesn\'t take effort "high"');
  });

  it('refuses with no_valid_mapping and creates nothing, with no CLI default as a substitute', async () => {
    modelLists.set('codex-cli', { ...codexLive, models: [{ id: 'gpt-6-luna', label: 'Luna', efforts: ['low'] }] });
    const result = await start({ cli: 'codex-cli', difficulty: 'hard' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('No hard preset for codex-cli is offered now');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('refuses before holding a start, so the user is never asked about one that can\'t run', async () => {
    mockGetPolicy.mockResolvedValue({ orchestrate: true, access: 'same', control: 'ask-before-start', maxHelpers: 5 });
    modelLists.set('codex-cli', { ...codexLive, models: [{ id: 'gpt-6-luna', label: 'Luna', efforts: ['low'] }] });
    expect((await start({ cli: 'codex-cli', difficulty: 'hard' })).isError).toBe(true);
    expect(listStartRequests()).toEqual([]);
  });

  it('a held start keeps the difficulty, decides at approval, and a failed approval gives the code and no routing', async () => {
    mockGetPolicy.mockResolvedValue({ orchestrate: true, access: 'same', control: 'ask-before-start', maxHelpers: 5 });
    const held = parse(await start({ cli: 'codex-cli', difficulty: 'hard' }));
    expect(held.state).toBe('needs_approval');
    expect(held).not.toHaveProperty('routing');
    const [request] = listStartRequests();
    expect(request.args.difficulty).toBe('hard');

    modelLists.set('codex-cli', { ...codexLive, models: [{ id: 'gpt-6-luna', label: 'Luna', efforts: ['low'] }] });
    const decision = await approveHelperStart(PROJECT, request.requestId);
    expect(decision).toMatchObject({ ok: false, code: 'no_valid_mapping' });
    // What a person reads names no agent tool. The orchestrator is told the details.
    expect(decision.message).toBe('Couldn’t start h because no hard preset for codex-cli is offered now. Change it in Settings > Smart routing.');
    expect(sent.get('orch')?.at(-1)).toContain('Name a model with list_models');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(listStartRequests()).toEqual([]);
  });

  it('list_helpers shows a helper\'s routing', async () => {
    const routing = { mode: 'preset', reason: 'preset_on_cli' };
    addAgent({ id: 'routed', parentAgentId: 'orch', routing: routing as never });
    const { helpers } = parse(await callTool('orch', 'list_helpers', {})) as { helpers: Array<Record<string, unknown>> };
    expect(helpers.find((h) => h.helperId === 'routed')).toMatchObject({ routing });
  });

  it('records what became of a context choice made during creation, using #2660\'s check', async () => {
    const creation = controllableCreation();
    await start({ difficulty: 'easy' });
    agents.set('helper_h', { ...agents.get('helper_h')!, contextWindow: '500000', routing: { context: { status: 'none' } } as never });
    mockContextCheck.mockResolvedValue({ state: 'unknown', message: 'no catalog' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    expect(vi.mocked(agentConfigSetStartFields)).toHaveBeenCalledWith(PROJECT, 'helper_h', { routingContext: 'not_applied' });
  });
});

describe('start_helper cli "auto" (#2671)', () => {
  const live = (models: Array<[string, string[]]>): ModelList => ({ source: 'live', via: 'handshake', fetchedAt: 0, models: models.map(([id, efforts]) => ({ id, label: id, efforts })) });
  const start = (args: Record<string, unknown>) => callTool('orch', 'start_helper', { name: 'h', task: 't', cli: 'auto', difficulty: 'hard', ...args });
  const policy = { orchestrate: true, access: 'same', control: 'hands-off', maxHelpers: 5, autoHelpers: true, sources: { autoHelpers: 'agent' } };

  beforeEach(() => {
    _resetProviderQuotaForTesting();
    _resetHelperRoutingForTesting();
    modelLists.set('claude-code', live([['opus', ['high']], ['sonnet', ['medium']], ['haiku', ['low']]]));
    modelLists.set('codex-cli', live([['gpt-6.1-sol', ['high']], ['gpt-6.1-terra', ['medium']], ['gpt-6-luna', ['low']]]));
    mockGetPolicy.mockResolvedValue(policy);
    agents.set('orch', { ...agents.get('orch')!, orchestration: { orchestrate: true, autoHelpers: true } } as never);
    mockRecordDecision.mockClear();
    mockRecordSpawnResult.mockClear();
    mockRecordReuse.mockClear();
  });

  it('keeps Full access and its ceiling when Auto resolves to Antigravity', async () => {
    const now = Date.now();
    modelLists.set('antigravity-cli', live([['default', []]]));
    agyQuota = { kind: 'windows', windows: [{ name: 'agy_bucket', group: 'Models', bucket: 'Weekly', window: 'weekly', usedPercent: 20, resetsAt: now + 86400_000, asOf: now }] };
    const full = { freeAgentMode: true, permissionMode: 'skip-all' as const, level: 'bypass', ceiling: 'bypass', access: 'full_access', ceilingAccess: 'full_access', clamped: false };
    mockResolveLaunch.mockResolvedValue(full);
    setLiveAccess({ freeAgentMode: true, permissionMode: 'skip-all' });
    // Simulate the human choosing Full access for the orchestrator.
    agentRegistry.setUserLaunchAccess('orch', { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' });
    const creation = controllableCreation();
    try {
      const body = parse(await start({ access: 'full_access' }));
      expect(body.routing).toMatchObject({ resolved: { provider: 'antigravity-cli' } });
      expect(mockCheckLimit).toHaveBeenCalledWith(PROJECT, 'orch');
      expect((await currentHelperLoad(PROJECT))['antigravity-cli']).toMatchObject({ live: 1 });
      creation.ready('helper_h');
      await _settleHelperStartsForTesting();
      expect(mockSpawnAgent).toHaveBeenLastCalledWith(expect.objectContaining({ orchestrator: 'antigravity-cli', access: 'full_access', permissionMode: 'skip-all', freeAgentMode: true }));
      expect(mockResolveLaunch).toHaveBeenLastCalledWith(PROJECT, 'orch', { helperProvider: 'antigravity-cli' });
      expect((await currentHelperLoad(PROJECT))['antigravity-cli']).toMatchObject({ live: 1 });
      expect(mockStartDurableCreation.mock.calls.at(-1)?.[1]).toMatchObject({ access: 'full_access' });
    } finally { agyQuota = null; }
  });

  it('counts live quick agents from every project but not sleeping, stopping or ordinary agents', async () => {
    for (const id of ['quick_live', 'quick_sleeping', 'quick_stopping', 'ordinary']) {
      agentRegistry.register(id, { projectPath: FAR, orchestrator: 'claude-code', runtime: 'pty' });
      if (id !== 'quick_sleeping') running.add(id);
    }
    const stop = beginStop('quick_stopping');
    const creation = controllableCreation();
    try {
      expect(await currentHelperLoad(PROJECT)).toEqual({ 'claude-code': { live: 1, reserved: 0 } });
      const body = parse(await start({}));
      expect(body.routing).toMatchObject({ resolved: { provider: 'codex-cli' }, load: { 'claude-code': 1, 'codex-cli': 0 } });
    } finally {
      stop.exit();
      if (agents.get('helper_h')?.creation?.state === 'creating') creation.ready('helper_h');
      await _settleHelperStartsForTesting();
    }
  });

  it('counts a quick start exactly once as its reservation becomes a live registration', async () => {
    reserveAutoDecision('action-decision', { provider: 'claude-code', key: 'claude-code' });
    expect(await currentHelperLoad(PROJECT)).toEqual({ 'claude-code': { live: 0, reserved: 1 } });
    agentRegistry.register('quick_action', { projectPath: FAR, orchestrator: 'claude-code', runtime: 'pty' });
    running.add('quick_action');
    commitAutoDecision('action-decision', 'quick_action');
    expect(await currentHelperLoad(PROJECT)).toEqual({ 'claude-code': { live: 1, reserved: 0 } });
    expect(reservationSummary().held).toBe(1);
    settleAutoDecision('action-decision', 'started');
    expect(await currentHelperLoad(PROJECT)).toEqual({ 'claude-code': { live: 1, reserved: 0 } });
    expect(reservationSummary().held).toBe(0);
    running.delete('quick_action');
    agentRegistry.untrack('quick_action');
    expect(await currentHelperLoad(PROJECT)).toEqual({});
  });

  it('records the decision with its helper, holds the provider through the start, and records it started', async () => {
    const first = controllableCreation();
    let second: ReturnType<typeof controllableCreation> | undefined;
    try {
      const body = parse(await start({}));
      const decisionId = (body.routing as { decisionId: string }).decisionId;
      expect(mockRecordDecision).toHaveBeenCalledTimes(1);
      expect(mockRecordDecision.mock.calls[0][0]).toMatchObject({ decisionId, helperId: 'helper_h', outcome: 'chosen', mode: 'auto' });
      expect(reservationSummary()).toMatchObject({ held: 1, startedPending: 0 });
      first.ready('helper_h');
      await _settleHelperStartsForTesting();
      expect(mockRecordSpawnResult).toHaveBeenCalledWith({ decisionId, helperId: 'helper_h', result: 'started' });
      // Started, and kept until a count sees it: the next start's count reconciles it once.
      expect(reservationSummary()).toMatchObject({ held: 1, startedPending: 1 });
      // Its own creation, still going: the first one's has already finished.
      second = controllableCreation();
      const next = parse(await start({ name: 'h2', folder: 'h2' }));
      expect((next.routing as { load: Record<string, number> }).load).toEqual({ 'claude-code': 1, 'codex-cli': 0, 'copilot-cli': 0 });
      expect(reservationSummary()).toMatchObject({ held: 1, startedPending: 0 });
    } finally {
      // Finish every creation this test still holds open, then wait for both starts, so none outlives it.
      // Only a row still creating is finished, so cleanup can't throw over an assertion above.
      for (const [gate, id] of [[first, 'helper_h'], [second, 'helper_h2']] as const) {
        if (gate && agents.get(id)?.creation?.state === 'creating') gate.ready(id);
      }
      await _settleHelperStartsForTesting();
    }
  });

  it('a creation refused up front releases the provider and records why', async () => {
    mockStartDurableCreation.mockRejectedValueOnce(new Error('That name is taken.'));
    const result = await start({});
    expect(result.isError).toBe(true);
    expect(reservationSummary().held).toBe(0);
    expect(mockRecordDecision.mock.calls[0][0]).toMatchObject({ outcome: 'chosen' });
    expect(mockRecordDecision.mock.calls[0][0].helperId).toBeUndefined();
    expect(mockRecordSpawnResult).toHaveBeenCalledWith({ decisionId: mockRecordDecision.mock.calls[0][0].decisionId, result: 'creation_refused' });
  });

  it('a failed creation releases the provider and records it as a failed start', async () => {
    const creation = controllableCreation();
    parse(await start({}));
    creation.fail('helper_h', 'no space');
    await _settleHelperStartsForTesting();
    expect(reservationSummary().held).toBe(0);
    expect(mockRecordSpawnResult).toHaveBeenCalledWith(expect.objectContaining({ helperId: 'helper_h', result: 'spawn_failed' }));
  });

  it('a refusal records a refused decision and holds nothing', async () => {
    await noteProviderFailure('claude-code', 'auth');
    await noteProviderFailure('codex-cli', 'auth');
    await noteProviderFailure('copilot-cli', 'auth');
    const result = await start({});
    expect(result.isError).toBe(true);
    expect(mockRecordDecision).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'refused', refusalCode: 'no_candidate' }));
    expect(reservationSummary().held).toBe(0);
  });

  it('a wake that stays on the same provider is reuse, never a new decision', async () => {
    await noteProviderFailure('codex-cli', 'auth');
    await noteProviderFailure('copilot-cli', 'auth');
    const creation = controllableCreation();
    parse(await start({}));
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    running.delete('helper_h');
    mockRecordDecision.mockClear();
    await callTool('orch', 'wake_helper', { helper: 'helper_h' });
    expect(mockRecordReuse).toHaveBeenCalledWith({ helperId: 'helper_h', kind: expect.stringMatching(/^(wake|resume)$/) });
    expect(mockRecordDecision).not.toHaveBeenCalled();
  });

  it('takes "auto" as provider, as cli, or as both (#2776)', async () => {
    controllableCreation();
    const byProvider = parse(await callTool('orch', 'start_helper', { name: 'p', task: 't', provider: 'auto', difficulty: 'hard' }));
    const byCli = parse(await start({ name: 'c', folder: 'c' }));
    const byBoth = parse(await start({ name: 'pc', folder: 'pc', provider: 'auto' }));
    for (const body of [byProvider, byCli, byBoth]) {
      expect(body).toMatchObject({ routing: { mode: 'auto', requested: { provider: 'auto' } } });
    }
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(3);
  });

  it('provider "auto" needs a difficulty, by either name', async () => {
    for (const args of [{ provider: 'auto' }, { cli: 'auto' }]) {
      const result = await callTool('orch', 'start_helper', { name: 'h', task: 't', ...args });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('provider "auto" needs a difficulty: easy, medium or hard.');
    }
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('needs a difficulty, and refuses a model or effort, which belong to one CLI', async () => {
    for (const args of [{ difficulty: undefined }, { model: 'opus' }, { effort: 'high' }]) {
      const result = await start(args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('refuses while Auto is off, and creates nothing', async () => {
    mockGetPolicy.mockResolvedValue({ ...policy, autoHelpers: false, sources: { autoHelpers: 'default' } });
    agents.set('orch', { ...agents.get('orch')!, orchestration: { orchestrate: true } } as never);
    const result = await start({});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Smart routing is off');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('picks a provider, passes its model and effort, and reports the decision', async () => {
    controllableCreation();
    const body = parse(await start({}));
    expect(body).toMatchObject({ effort: 'high', routing: { mode: 'auto', balanced: true, requested: { provider: 'auto' }, resolved: { provider: 'claude-code', model: 'opus', effort: 'high' } } });
    expect(mockStartDurableCreation.mock.calls[0][1]).toMatchObject({ orchestrator: 'claude-code', model: 'opus', effort: 'high' });
  });

  it('a burst of parallel starts spreads out', async () => {
    controllableCreation();
    const bodies = await Promise.all(['a', 'b', 'c', 'd'].map((name) => start({ name, folder: name }).then(parse)));
    const providers = bodies.map((b) => (b.routing as { resolved: { provider: string } }).resolved.provider);
    // Whichever start reached the lock first: the decisions are in lock order, and the split is what counts.
    expect([...providers].sort()).toEqual(['claude-code', 'claude-code', 'codex-cli', 'codex-cli']);
  });

  it('a sleeping helper isn\'t load', async () => {
    controllableCreation();
    addAgent({ id: 's1', parentAgentId: 'orch', orchestrator: 'claude-code' });
    addAgent({ id: 's2', parentAgentId: 'orch', orchestrator: 'claude-code' });
    const body = parse(await start({}));
    expect(body.routing).toMatchObject({ resolved: { provider: 'claude-code' }, load: { 'claude-code': 0 } });
  });

  it('a running helper of another orchestrator is load', async () => {
    controllableCreation();
    addAgent({ id: 'r1', parentAgentId: 'other', orchestrator: 'claude-code' });
    addAgent({ id: 'r2', parentAgentId: 'other', orchestrator: 'claude-code' });
    running.add('r1');
    running.add('r2');
    const body = parse(await start({}));
    expect(body.routing).toMatchObject({ reason: 'lower_load', resolved: { provider: 'codex-cli' }, load: { 'claude-code': 2, 'codex-cli': 0, 'copilot-cli': 0 } });
  });

  it('checks again under the lock: turned off while it read the candidates, it refuses and creates nothing', async () => {
    controllableCreation();
    // First the check before reading, then the one under the lock.
    mockGetPolicy.mockResolvedValueOnce(policy);
    mockGetPolicy.mockResolvedValueOnce(policy);
    mockGetPolicy.mockImplementation(async () => ({ ...policy, autoHelpers: false, sources: { autoHelpers: 'agent' } }));
    const result = await start({});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Smart routing is off');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('an explicit start on a cooling provider isn\'t blocked, only told', async () => {
    controllableCreation();
    await noteProviderFailure('codex-cli', 'auth');
    const body = parse(await callTool('orch', 'start_helper', { name: 'h', task: 't', cli: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high' }));
    expect(body.state).toBe('starting');
    expect(body.quotaWarning).toContain('as asked');
    expect(body.routing).toMatchObject({ warning: { code: 'cooling_down', asOf: expect.any(String) } });
    expect(mockStartDurableCreation.mock.calls[0][1]).toMatchObject({ model: 'gpt-6.1-sol', orchestrator: 'codex-cli' });
  });

  it('a held start keeps the warning for the person, and an approval decides it again', async () => {
    mockGetPolicy.mockResolvedValue({ ...policy, control: 'ask-before-start' });
    await noteProviderFailure('codex-cli', 'auth');
    await callTool('orch', 'start_helper', { name: 'h', task: 't', cli: 'codex-cli', model: 'gpt-6.1-sol' });
    const [request] = listStartRequests();
    expect(request.warning).toMatchObject({ code: 'cooling_down' });
    controllableCreation();
    _resetProviderQuotaForTesting();
    const decision = await approveHelperStart(PROJECT, request.requestId);
    expect(decision.ok).toBe(true);
    expect(decision.warning).toBeUndefined();
  });

  it('a held start stays requested, and decides at approval', async () => {
    mockGetPolicy.mockResolvedValue({ ...policy, control: 'ask-before-start' });
    const held = parse(await start({}));
    expect(held.state).toBe('needs_approval');
    expect(held).not.toHaveProperty('routing');
    expect(listStartRequests()[0].args).toMatchObject({ cli: 'auto', difficulty: 'hard' });
  });

  it('scrubs a planted task from the background-start failure log (#1919)', async () => {
    const marker = 'HELPER-BACKGROUND-PRIVATE-TASK-1919';
    const { appLog } = await import('../../log-service');
    const creation = controllableCreation();
    mockRecordSpawnResult.mockImplementationOnce(() => { throw new Error(`background failed: ${marker}`); });
    await start({ task: marker });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    const log = vi.mocked(appLog).mock.calls.find((c) => c[2] === 'start_helper: background start failed');
    expect(log?.[3]?.meta?.error).toBe(`background failed: <redacted: ${marker.length} chars>`);
    expect(JSON.stringify(log)).not.toContain(marker);
  });

  it('scrubs a planted helper task from spawn failure logs, keeping it in the caller result (#1919)', async () => {
    const marker = 'HELPER-START-PRIVATE-TASK-1919';
    const { appLog } = await import('../../log-service');
    const creation = controllableCreation();
    mockSpawnAgent.mockRejectedValueOnce(new Error(`spawn failed: ${marker}`));
    await start({ task: marker });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    const log = vi.mocked(appLog).mock.calls.find((c) => c[2] === 'start_helper: helper spawn failed');
    expect(log?.[3]?.meta?.error).toBe(`spawn failed: <redacted: ${marker.length} chars>`);
    expect(JSON.stringify(log)).not.toContain(marker);
    expect(sent.get('orch')?.at(-1)).toContain(marker);
  });

  it('a failed spawn leaves the helper where it is, sets a cooldown, and doesn\'t move it', async () => {
    const creation = controllableCreation();
    mockSpawnAgent.mockRejectedValueOnce(new Error('spawn failed'));
    await start({ task: 'the real task' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    // The failed helper stays on its provider, and keeps its task for a wake.
    expect(agents.get('helper_h')).toMatchObject({ orchestrator: 'claude-code', pendingTask: 'the real task', routing: { resolved: { provider: 'claude-code' } } });
    expect(sent.get('orch')?.at(-1)).toContain('failed to start');
    expect(sent.get('orch')?.at(-1)).toContain('wake_helper delivers it');
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    const secondStart = await start({ name: 'h2', folder: 'h2' });
    expect(secondStart.content[0].text).toContain('"cooling_down"');
    const again = parse(secondStart);
    expect(again.routing).toMatchObject({ resolved: { provider: 'codex-cli' }, skipped: { 'claude-code': 'cooling_down' } });
  });

  it('a failed last-resort Copilot spawn is attempted once, preserves its task and cools down without a retry', async () => {
    await noteProviderFailure('claude-code', 'auth');
    await noteProviderFailure('codex-cli', 'auth');
    const creation = controllableCreation();
    mockSpawnAgent.mockRejectedValueOnce(Object.assign(new Error('Login required'), { code: 'auth_required' }));
    const started = parse(await start({ task: 'the Copilot task' }));
    expect(started.routing).toMatchObject({ reason: 'last_resort_unmeasured', quotaBasis: 'unknown_fallback', resolved: { provider: 'copilot-cli' } });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(agents.get('helper_h')).toMatchObject({ orchestrator: 'copilot-cli', pendingTask: 'the Copilot task' });
    expect(mockRecordSpawnResult).toHaveBeenCalledWith(expect.objectContaining({ helperId: 'helper_h', result: 'spawn_failed', cooldownKind: 'auth' }));
    const next = await start({ name: 'h2', folder: 'h2' });
    expect(next.isError).toBe(true);
    expect(next.content[0].text).toContain('copilot-cli: It failed to start recently');
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
  });

  it('reroutes an Auto helper on wake when its CLI is cooling down, drops stale resume id, delivers the task, and updates list_helpers', async () => {
    const creation = controllableCreation();
    const started = parse(await start({ task: 'Initial work', taskProfile: 'implementation' }));
    expect(started.routing).toMatchObject({ mode: 'auto', resolved: { provider: 'claude-code' } });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    running.delete('helper_h');
    agents.set('helper_h', {
      ...agents.get('helper_h')!,
      branch: 'helper_h/standby',
      worktreePath: worktreeOf('helper_h'),
      lastSessionId: 'claude-sess-old',
    });

    // Original CLI goes into cooldown before the helper is woken for a new task.
    await noteProviderFailure('claude-code', 'quota');
    mockSpawnAgent.mockClear();
    mockRecordDecision.mockClear();

    const woke = parse(await callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'Now handle follow-up task' }));
    expect(evalStore.wake).toHaveBeenCalledWith('helper_h');
    expect(evalStore.reroute).toHaveBeenCalledWith('helper_h', expect.objectContaining({ reason: 'rerouted_on_wake', taskProfile: 'implementation' }));
    expect(evalStore.spawn).toHaveBeenLastCalledWith('helper_h', 'started');
    expect(woke).toMatchObject({
      helperId: 'helper_h',
      status: 'running',
      resumed: false,
      rerouted: true,
      provider: 'codex-cli',
      model: 'gpt-6.1-sol',
      effort: 'high',
      routing: {
        mode: 'auto',
        reason: 'rerouted_on_wake',
        taskProfile: 'implementation',
        resolved: { provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', difficulty: 'hard' },
        skipped: { 'claude-code': 'cooling_down' },
      },
    });

    // Spawned on the new CLI with NO stale resume id, while delivering the new task and keeping worktree/identity.
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    const spawnParams = mockSpawnAgent.mock.calls[0][0] as Record<string, unknown>;
    expect(spawnParams).toMatchObject({
      agentId: 'helper_h',
      orchestrator: 'codex-cli',
      model: 'gpt-6.1-sol',
      effort: 'high',
      cwd: worktreeOf('helper_h'),
      resume: false,
      mission: expect.stringContaining('Now handle follow-up task'),
    });
    expect(spawnParams.sessionId).toBeUndefined();
    expect(mockResolveLaunch).toHaveBeenLastCalledWith(PROJECT, 'orch', { helperProvider: 'codex-cli' });

    // Stored helper keeps its worktree, branch and identity, cleared old lastSessionId, and list_helpers shows the new routing.
    expect(agents.get('helper_h')).toMatchObject({
      id: 'helper_h',
      name: 'h',
      branch: 'helper_h/standby',
      worktreePath: worktreeOf('helper_h'),
      orchestrator: 'codex-cli',
      model: 'gpt-6.1-sol',
      effort: 'high',
    });
    expect(agents.get('helper_h')?.lastSessionId).toBeUndefined();
    expect(mockRecordDecision).toHaveBeenCalledWith(expect.objectContaining({
      helperId: 'helper_h',
      reason: 'rerouted_on_wake',
      taskProfile: 'implementation',
    }));

    const listed = parse(await callTool('orch', 'list_helpers', {})).helpers as Array<Record<string, unknown>>;
    expect(listed.find((h) => h.helperId === 'helper_h')).toMatchObject({
      provider: 'codex-cli',
      model: 'gpt-6.1-sol',
      effort: 'high',
      routing: { mode: 'auto', reason: 'rerouted_on_wake', resolved: { provider: 'codex-cli', model: 'gpt-6.1-sol' } },
    });
  });

  it('never reroutes non-auto helpers (explicit CLI or bare difficulty) even when their CLI is cooling down', async () => {
    const creation = controllableCreation();
    // 1. Explicit CLI + model
    await callTool('orch', 'start_helper', { name: 'exp', task: 't', provider: 'codex-cli', model: 'gpt-6.1-sol' });
    creation.ready('helper_exp');
    // 2. Bare difficulty (preset mode, not auto)
    await callTool('orch', 'start_helper', { name: 'pre', task: 't', difficulty: 'hard' });
    creation.ready('helper_pre');
    await _settleHelperStartsForTesting();

    running.delete('helper_exp');
    running.delete('helper_pre');
    agents.set('helper_exp', { ...agents.get('helper_exp')!, lastSessionId: 'codex-sess-1' });
    agents.set('helper_pre', { ...agents.get('helper_pre')!, lastSessionId: 'claude-sess-1' });

    await noteProviderFailure('codex-cli', 'quota');
    await noteProviderFailure('claude-code', 'quota');
    mockSpawnAgent.mockClear();

    const wokeExp = parse(await callTool('orch', 'wake_helper', { helper: 'helper_exp', message: 'next' }));
    expect(wokeExp).toMatchObject({ status: 'running', resumed: true });
    expect(wokeExp.rerouted).toBeUndefined();
    expect(mockSpawnAgent.mock.calls[0][0]).toMatchObject({ orchestrator: 'codex-cli', model: 'gpt-6.1-sol', resume: true, sessionId: 'codex-sess-1' });

    const wokePre = parse(await callTool('orch', 'wake_helper', { helper: 'helper_pre', message: 'next' }));
    expect(wokePre).toMatchObject({ status: 'running', resumed: true });
    expect(wokePre.rerouted).toBeUndefined();
    expect(mockSpawnAgent.mock.calls[1][0]).toMatchObject({ orchestrator: 'claude-code', model: 'opus', resume: true, sessionId: 'claude-sess-1' });
  });

  it('falls back to the saved choice and logs why when wake re-routing is refused or fails, never failing the wake', async () => {
    const { appLog } = await import('../../log-service');
    const creation = controllableCreation();
    await start({ task: 'Initial' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    running.delete('helper_h');
    agents.set('helper_h', { ...agents.get('helper_h')!, lastSessionId: 'claude-sess-keep' });

    // All candidate CLIs cooling down -> routing refuses with no_candidate.
    await noteProviderFailure('claude-code', 'auth');
    await noteProviderFailure('codex-cli', 'auth');
    await noteProviderFailure('copilot-cli', 'auth');
    mockSpawnAgent.mockClear();
    vi.mocked(appLog).mockClear();

    const woke = parse(await callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'Keep going' }));
    expect(woke).toMatchObject({ helperId: 'helper_h', status: 'running', resumed: true });
    expect(woke.rerouted).toBeUndefined();
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent.mock.calls[0][0]).toMatchObject({
      orchestrator: 'claude-code',
      model: 'opus',
      resume: true,
      sessionId: 'claude-sess-keep',
      unattended: true,
      mission: expect.stringContaining('Keep going'),
    });
    expect(vi.mocked(appLog)).toHaveBeenCalledWith(
      'core:mcp',
      'warn',
      'Auto helper wake re-routing failed; falling back to saved choice',
      expect.objectContaining({ meta: expect.objectContaining({ helperId: 'helper_h', reason: 'no_candidate' }) }),
    );
  });

  it('does not touch a running (mid-turn) Auto helper when wake_helper sends it a message', async () => {
    const creation = controllableCreation();
    await start({ task: 'Initial' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    // Helper is still running!
    expect(running.has('helper_h')).toBe(true);
    await noteProviderFailure('claude-code', 'quota');
    mockSpawnAgent.mockClear();

    const res = parse(await callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'mid-turn note' }));
    expect(res).toMatchObject({ status: 'already_running', messageDelivered: true });
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(agents.get('helper_h')?.orchestrator).toBe('claude-code');
    expect(sent.get('helper_h')?.at(-1)).toContain('mid-turn note');
  });

  it('reroutes a sleeping Auto helper with a pendingTask when its CLI cooled down and still delivers the pending task', async () => {
    const creation = controllableCreation();
    mockSpawnAgent.mockRejectedValueOnce(new Error('rate limited'));
    await start({ task: 'Pending work' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    // Initial start failed -> claude-code is now cooling down and pendingTask is saved.
    expect(agents.get('helper_h')).toMatchObject({ orchestrator: 'claude-code', pendingTask: 'Pending work' });
    mockSpawnAgent.mockClear();

    const woke = parse(await callTool('orch', 'wake_helper', { helper: 'helper_h' }));
    expect(woke).toMatchObject({ status: 'running', taskDelivered: true, resumed: false, rerouted: true, provider: 'codex-cli' });
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent.mock.calls[0][0]).toMatchObject({
      orchestrator: 'codex-cli',
      resume: false,
      mission: expect.stringContaining('Pending work'),
    });
    expect((mockSpawnAgent.mock.calls[0][0] as Record<string, unknown>).sessionId).toBeUndefined();
  });

  it('falls back cleanly to the old CLI with unchanged config when persisting reroute rejects', async () => {
    const creation = controllableCreation();
    await start({ task: 'Initial' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    running.delete('helper_h');
    agents.set('helper_h', { ...agents.get('helper_h')!, lastSessionId: 'claude-sess-orig' });

    await noteProviderFailure('claude-code', 'quota');
    mockSpawnAgent.mockClear();
    vi.mocked(agentConfigSetStartFields).mockRejectedValueOnce(new Error('disk write failed'));

    const woke = parse(await callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'Fallback task' }));
    expect(woke).toMatchObject({ helperId: 'helper_h', status: 'running', resumed: true });
    expect(woke.rerouted).toBeUndefined();
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent.mock.calls[0][0]).toMatchObject({
      orchestrator: 'claude-code',
      model: 'opus',
      effort: 'high',
      resume: true,
      sessionId: 'claude-sess-orig',
      mission: expect.stringContaining('Fallback task'),
    });
    expect(agents.get('helper_h')).toMatchObject({
      orchestrator: 'claude-code',
      model: 'opus',
      effort: 'high',
      lastSessionId: 'claude-sess-orig',
    });
    expect(reservationSummary().held).toBe(0);
  });

  it('concurrent wake reroutes produce only one reroute and one reservation', async () => {
    const creation = controllableCreation();
    await start({ task: 'Initial' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    running.delete('helper_h');
    await noteProviderFailure('claude-code', 'quota');

    const snapshot = structuredClone(agents.get('helper_h')!);
    const parent = agents.get('orch')!;
    vi.mocked(agentConfigSetStartFields).mockClear();

    const [first, second] = await Promise.all([
      rerouteAutoHelperOnWake({ helperPath: PROJECT, helper: snapshot, parentProjectPath: PROJECT, parent }),
      rerouteAutoHelperOnWake({ helperPath: PROJECT, helper: snapshot, parentProjectPath: PROJECT, parent }),
    ]);

    const outcomes = [first, second];
    expect(outcomes.filter((o) => o.rerouted)).toHaveLength(1);
    expect(outcomes.filter((o) => !o.rerouted)).toHaveLength(1);
    expect(vi.mocked(agentConfigSetStartFields)).toHaveBeenCalledTimes(1);
    expect(reservationSummary().held).toBe(1);
    const winner = outcomes.find((o) => o.rerouted)!;
    expect(winner).toMatchObject({ provider: 'codex-cli', cliChanged: true });
    if (winner.decisionId) settleAutoDecision(winner.decisionId, 'started');
  });

  it('does not clobber a mid-probe Settings switch from Auto to explicit', async () => {
    const creation = controllableCreation();
    await start({ task: 'Initial' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    running.delete('helper_h');
    await noteProviderFailure('claude-code', 'quota');

    const snapshot = structuredClone(agents.get('helper_h')!);
    const parent = agents.get('orch')!;
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    mockGetPolicy.mockImplementationOnce(async () => {
      await probeGate;
      return policy;
    });
    vi.mocked(agentConfigSetStartFields).mockClear();

    const pending = rerouteAutoHelperOnWake({ helperPath: PROJECT, helper: snapshot, parentProjectPath: PROJECT, parent });
    await Promise.resolve();
    // Simulate a user switching this helper to explicit in Settings while wake re-routing probes candidates.
    agents.set('helper_h', {
      ...agents.get('helper_h')!,
      orchestrator: 'codex-cli',
      model: 'gpt-6.1-terra',
      effort: 'medium',
      routing: undefined,
    });
    releaseProbe();

    const outcome = await pending;
    expect(outcome).toEqual({ rerouted: false });
    expect(vi.mocked(agentConfigSetStartFields)).not.toHaveBeenCalled();
    expect(agents.get('helper_h')).toMatchObject({
      orchestrator: 'codex-cli',
      model: 'gpt-6.1-terra',
      effort: 'medium',
    });
    expect(agents.get('helper_h')?.routing).toBeUndefined();
    expect(reservationSummary().held).toBe(0);
  });

  it('preserves canonical saved Full access across Auto reroute to Antigravity and aligns launcher with wake receipt (#5260)', async () => {
    const now = Date.now();
    setLiveAccess({ freeAgentMode: true, permissionMode: 'skip-all' });
    agentRegistry.setUserLaunchAccess('orch', { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' });
    const creation = controllableCreation();
    try {
      await start({ task: 'Initial', access: 'auto' });
      creation.ready('helper_h');
      await _settleHelperStartsForTesting();
      running.delete('helper_h');
      expect(agents.get('helper_h')?.orchestrator).toBe('claude-code');

      // Synthetic pre-#5260 diverged state: person saved Full access while requestedAccess remained auto.
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        access: 'full_access',
        freeAgentMode: true,
        requestedAccess: 'auto',
      });
      _resetProviderQuotaForTesting();
      modelLists.set('antigravity-cli', live([['default', []]]));
      agyQuota = { kind: 'windows', windows: [{ name: 'agy_bucket', group: 'Models', bucket: 'Weekly', window: 'weekly', usedPercent: 10, resetsAt: now + 86400_000, asOf: now }] };
      await noteProviderFailure('claude-code', 'quota');
      await noteProviderFailure('codex-cli', 'quota');
      await noteProviderFailure('copilot-cli', 'quota');
      mockSpawnAgent.mockClear();
      mockSpawnAgent.mockImplementationOnce(async (params: {
        agentId: string;
        resume?: boolean;
        freeAgentMode?: boolean;
        permissionMode?: 'auto' | 'skip-all';
        access?: 'plan' | 'ask' | 'auto_edit' | 'auto' | 'full_access';
        onOutcome?: (outcome: { runtime: 'chat'; resumed: boolean }) => void;
        onLaunchAccess?: (launchAccess: { freeAgentMode: boolean; permissionMode?: 'auto' | 'skip-all'; access?: 'plan' | 'ask' | 'auto_edit' | 'auto' | 'full_access' }) => void;
      }) => {
        running.add(params.agentId);
        const launchAccess = {
          freeAgentMode: params.freeAgentMode === true,
          permissionMode: params.permissionMode,
          access: params.access,
        };
        agentRegistry.register(params.agentId, { projectPath: PROJECT, orchestrator: 'antigravity-cli', runtime: 'chat' });
        agentRegistry.setLaunchCap(params.agentId, launchAccess);
        params.onLaunchAccess?.(launchAccess);
        params.onOutcome?.({ runtime: 'chat', resumed: !!params.resume });
      });

      const woke = parse(await callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'Resume on Antigravity' }));
      expect(woke).toMatchObject({
        helperId: 'helper_h',
        status: 'running',
        rerouted: true,
        provider: 'antigravity-cli',
        access: 'bypass',
        accessLevel: 'full_access',
        accessProvenance: 'launched',
      });
      expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
        agentId: 'helper_h',
        orchestrator: 'antigravity-cli',
        access: 'full_access',
        freeAgentMode: true,
        permissionMode: 'skip-all',
      }));
    } finally { agyQuota = null; }
  });

  it('keeps pre-fix downgrade / creation clamp at Ask first on later Antigravity reroute and fails closed on malformed records (#5260)', async () => {
    const now = Date.now();
    setLiveAccess({ freeAgentMode: true, permissionMode: 'skip-all' });
    agentRegistry.setUserLaunchAccess('orch', { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' });
    const creation = controllableCreation();
    try {
      await start({ task: 'Initial', access: 'full_access' });
      creation.ready('helper_h');
      await _settleHelperStartsForTesting();
      running.delete('helper_h');

      // Saved ask + stale bypass (indistinguishable pre-fix human downgrade vs creation clamp): never silently restores full_access.
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        access: 'ask',
        freeAgentMode: false,
        requestedAccess: 'bypass',
      });
      _resetProviderQuotaForTesting();
      modelLists.set('antigravity-cli', live([['default', []]]));
      agyQuota = { kind: 'windows', windows: [{ name: 'agy_bucket', group: 'Models', bucket: 'Weekly', window: 'weekly', usedPercent: 10, resetsAt: now + 86400_000, asOf: now }] };
      await noteProviderFailure('claude-code', 'quota');
      await noteProviderFailure('codex-cli', 'quota');
      await noteProviderFailure('copilot-cli', 'quota');
      mockSpawnAgent.mockClear();

      const wokeDowngraded = parse(await callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'Downgraded helper' }));
      expect(wokeDowngraded).toMatchObject({
        rerouted: true,
        provider: 'antigravity-cli',
        access: 'standard',
        accessLevel: 'ask',
        accessProvenance: 'launched',
      });
      expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
        orchestrator: 'antigravity-cli',
        access: 'ask',
        freeAgentMode: false,
        permissionMode: 'auto',
      }));

      // Plan distinction stays Plan (not Ask first) and malformed records fail closed to Ask first.
      running.delete('helper_h');
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        access: 'plan',
        freeAgentMode: false,
        requestedAccess: 'bypass',
      });
      mockSpawnAgent.mockClear();
      const wokePlan = parse(await callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'Plan helper' }));
      expect(wokePlan).toMatchObject({ access: 'standard', accessLevel: 'plan', accessProvenance: 'launched' });
      expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({ access: 'plan', freeAgentMode: false }));

      running.delete('helper_h');
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        access: 'superadmin' as never,
        freeAgentMode: true,
        requestedAccess: 'bypass',
      });
      mockSpawnAgent.mockClear();
      const wokeMalformed = parse(await callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'Malformed helper' }));
      expect(wokeMalformed).toMatchObject({ access: 'standard', accessLevel: 'ask', accessProvenance: 'launched' });
      expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({ access: 'ask', freeAgentMode: false }));
    } finally { agyQuota = null; }
  });

  it('preserves concurrent human Access edits across finishHelperStart and wake_helper, refuses deleted/unreadable configs, and reports honest exit-before-receipt provenance (#5260)', async () => {
    const now = Date.now();
    setLiveAccess({ freeAgentMode: true, permissionMode: 'skip-all' });
    agentRegistry.setUserLaunchAccess('orch', { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' });

    // 1. Concurrent human edit during worktree creation is NOT clobbered by finishHelperStart.
    const creation = controllableCreation();
    try {
      await start({ task: 'Initial', access: 'auto' });
      expect(agents.get('helper_h')?.requestedAccess).toBe('auto');
      // Person edits Access to Plan while worktree creation is in flight.
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        access: 'plan',
        freeAgentMode: undefined,
        requestedAccess: 'plan',
      });
      creation.ready('helper_h');
      await _settleHelperStartsForTesting();
      expect(agents.get('helper_h')?.requestedAccess).toBe('plan');
      expect(mockSpawnAgent).toHaveBeenLastCalledWith(expect.objectContaining({ access: 'plan', freeAgentMode: false }));

      // 2. Concurrent human edit during wake_helper reroute probe aborts stale reroute and launches with edited Access.
      running.delete('helper_h');
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        access: 'auto',
        freeAgentMode: true,
        requestedAccess: 'auto',
      });
      const { appLog } = await import('../../log-service');
      _resetProviderQuotaForTesting();
      modelLists.set('antigravity-cli', live([['default', []]]));
      agyQuota = { kind: 'windows', windows: [{ name: 'agy_bucket', group: 'Models', bucket: 'Weekly', window: 'weekly', usedPercent: 10, resetsAt: now + 86400_000, asOf: now }] };
      await noteProviderFailure('claude-code', 'quota');
      await noteProviderFailure('codex-cli', 'quota');
      await noteProviderFailure('copilot-cli', 'quota');
      let enteredProbe!: () => void;
      const probeEntered = new Promise<void>((resolve) => { enteredProbe = resolve; });
      let releaseProbe!: () => void;
      const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
      mockGetPolicy.mockImplementationOnce(async () => {
        enteredProbe();
        await probeGate;
        return policy;
      });
      mockSpawnAgent.mockClear();
      vi.mocked(appLog).mockClear();
      const wakePromise = callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'Concurrent edit' });
      await probeEntered;
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        access: 'plan',
        freeAgentMode: undefined,
        requestedAccess: 'plan',
      });
      releaseProbe();
      const wokeConcurrent = parse(await wakePromise);
      expect(wokeConcurrent.rerouted).toBeUndefined();
      expect(vi.mocked(appLog)).toHaveBeenCalledWith(
        'core:mcp',
        'warn',
        'Auto helper wake re-routing failed; falling back to saved choice',
        expect.objectContaining({
          meta: expect.objectContaining({ helperId: 'helper_h', reason: 'stale_helper_state' }),
        }),
      );
      expect(wokeConcurrent).toMatchObject({ access: 'standard', accessLevel: 'plan', accessProvenance: 'launched' });
      expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({ access: 'plan', freeAgentMode: false }));

      // 3. Helper deleted during wake_helper fails closed instead of falling back to stale snapshot.
      running.delete('helper_h');
      mockResolveLaunch.mockImplementationOnce(async (_p: string, _o: string, options: { helperProvider?: string } = {}) => {
        agents.delete('helper_h');
        return resolveHelperAccess(getLiveAccess(), 'same', options.helperProvider);
      });
      mockSpawnAgent.mockClear();
      const deletedWake = await callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'After delete' });
      expect(deletedWake.isError).toBe(true);
      expect(deletedWake.content[0].text).toContain('no longer available');
      expect(mockSpawnAgent).not.toHaveBeenCalled();

      // 4. Exit-before-receipt tests:
      // (a) Helper exits immediately after spawnAgent reports clamped launchAccess via onLaunchAccess -> receipt stays exact.
      addAgent({
        id: 'helper_exit',
        name: 'exit-helper',
        parentAgentId: 'orch',
        orchestrator: 'antigravity-cli',
        access: 'full_access',
        freeAgentMode: true,
        requestedAccess: 'bypass',
        worktreePath: worktreeOf('exit-helper'),
      });
      mockSpawnAgent.mockImplementationOnce(async (params: {
        agentId: string;
        onOutcome?: (outcome: { runtime: 'chat'; resumed: boolean }) => void;
        onLaunchAccess?: (launchAccess: { freeAgentMode: boolean; permissionMode?: 'auto' | 'skip-all'; access?: 'plan' | 'ask' | 'auto_edit' | 'auto' | 'full_access' }) => void;
      }) => {
        // Spawn clamped to Ask first, then process exited and untracked before wake_helper reads agentRegistry.
        params.onLaunchAccess?.({ freeAgentMode: false, permissionMode: 'auto', access: 'ask' });
        params.onOutcome?.({ runtime: 'chat', resumed: false });
        agentRegistry.untrack(params.agentId);
      });
      const wokeExitedCaptured = parse(await callTool('orch', 'wake_helper', { helper: 'helper_exit' }));
      expect(wokeExitedCaptured).toMatchObject({
        access: 'standard',
        accessLevel: 'ask',
        accessProvenance: 'launched',
      });

      // (b) Helper exits before registry lookup without onLaunchAccess -> receipt marks unverified/unknown, never presenting pre-spawn estimate as actual.
      mockSpawnAgent.mockImplementationOnce(async (params: { agentId: string }) => {
        agentRegistry.untrack(params.agentId);
      });
      const wokeExitedUnverified = parse(await callTool('orch', 'wake_helper', { helper: 'helper_exit' }));
      expect(wokeExitedUnverified).toMatchObject({
        access: 'unknown',
        accessProvenance: 'unverified',
        estimatedAccess: 'bypass',
      });
    } finally { agyQuota = null; }
  });

  it('wake_helper keeps an Auto helper at Auto after its orchestrator is raised to Full access (#6894)', async () => {
    setLiveAccess({ freeAgentMode: true, permissionMode: 'auto' });
    const creation = controllableCreation();
    await start({ task: 'Initial' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    // The level it was created at, as the launch saved it.
    agents.set('helper_h', { ...agents.get('helper_h')!, access: 'auto', freeAgentMode: true });
    running.delete('helper_h');
    setLiveAccess({ freeAgentMode: true, permissionMode: 'skip-all' });
    mockSpawnAgent.mockClear();
    await callTool('orch', 'wake_helper', { helper: 'helper_h' });
    expect(mockSpawnAgent).toHaveBeenLastCalledWith(expect.objectContaining({ access: 'auto', freeAgentMode: true, permissionMode: 'auto' }));
  });

  it('reports actual launcher access in wake_helper receipt, lowers unsupported Auto on Antigravity, and refuses incompatible retained sandbox (#5260)', async () => {
    const now = Date.now();
    setLiveAccess({ freeAgentMode: true, permissionMode: 'skip-all' });
    agentRegistry.setUserLaunchAccess('orch', { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' });
    const creation = controllableCreation();
    try {
      await start({ task: 'Initial', access: 'auto' });
      creation.ready('helper_h');
      await _settleHelperStartsForTesting();
      running.delete('helper_h');
      expect(agents.get('helper_h')?.orchestrator).toBe('claude-code');

      // Canonical Auto (unsupported on Antigravity) lowers safely to standard / Ask first.
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        access: 'auto',
        freeAgentMode: true,
        requestedAccess: 'auto',
      });
      const { appLog } = await import('../../log-service');
      _resetProviderQuotaForTesting();
      modelLists.set('antigravity-cli', live([['default', []]]));
      agyQuota = { kind: 'windows', windows: [{ name: 'agy_bucket', group: 'Models', bucket: 'Weekly', window: 'weekly', usedPercent: 10, resetsAt: now + 86400_000, asOf: now }] };
      await noteProviderFailure('claude-code', 'quota');
      await noteProviderFailure('codex-cli', 'quota');
      await noteProviderFailure('copilot-cli', 'quota');
      mockSpawnAgent.mockClear();

      const wokeAuto = parse(await callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'Auto reroute' }));
      expect(wokeAuto).toMatchObject({ rerouted: true, provider: 'antigravity-cli', access: 'standard' });
      // The CLI move is noted for the parent's prompt notice (#5235).
      expect(rerouteOnWake('helper_h')).toMatchObject({ from: 'claude-code', to: 'antigravity-cli', decidedAt: agents.get('helper_h')?.routing?.decidedAt });
      expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
        orchestrator: 'antigravity-cli',
        access: 'ask',
        freeAgentMode: false,
        permissionMode: 'auto',
      }));

      // If spawnAgent clamps the effective launch in this attempt's outcome, wake_helper reports the actual launcher level.
      running.delete('helper_h');
      agentRegistry.untrack('helper_h');
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        access: 'full_access',
        freeAgentMode: true,
        requestedAccess: 'bypass',
      });
      mockSpawnAgent.mockClear();
      mockSpawnAgent.mockImplementationOnce(async (params: {
        agentId: string;
        onOutcome?: (outcome: { runtime: 'chat'; resumed: boolean }) => void;
        onLaunchAccess?: (launchAccess: { freeAgentMode: boolean; permissionMode?: 'auto' | 'skip-all'; access?: 'plan' | 'ask' | 'auto_edit' | 'auto' | 'full_access' }) => void;
      }) => {
        running.add(params.agentId);
        const launchAccess = { freeAgentMode: false, permissionMode: 'auto' as const, access: 'ask' as const };
        agentRegistry.register(params.agentId, { projectPath: PROJECT, orchestrator: 'antigravity-cli', runtime: 'chat' });
        agentRegistry.setLaunchCap(params.agentId, launchAccess);
        params.onLaunchAccess?.(launchAccess);
        params.onOutcome?.({ runtime: 'chat', resumed: false });
      });
      const wokeClamped = parse(await callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'Clamped at spawn' }));
      expect(wokeClamped).toMatchObject({ status: 'running', access: 'standard', accessLevel: 'ask', accessProvenance: 'launched' });

      // Retained explicit Codex sandbox blocks Auto reroute onto Antigravity (execution_policy_incompatible).
      running.delete('helper_h');
      agentRegistry.untrack('helper_h');
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        orchestrator: 'codex-cli',
        access: 'full_access',
        freeAgentMode: true,
        requestedAccess: 'bypass',
        sandbox: 'workspace-write',
      });
      vi.mocked(appLog).mockClear();
      const outcome = await rerouteAutoHelperOnWake({
        helperPath: PROJECT,
        helper: structuredClone(agents.get('helper_h')!),
        parentProjectPath: PROJECT,
        parent: agents.get('orch')!,
      });
      expect(outcome).toEqual({ rerouted: false });
      expect(vi.mocked(appLog)).toHaveBeenCalledWith(
        'core:mcp',
        'warn',
        'Auto helper wake re-routing failed; falling back to saved choice',
        expect.objectContaining({
          meta: expect.objectContaining({ helperId: 'helper_h', reason: 'execution_policy_incompatible' }),
        }),
      );
      expect(agents.get('helper_h')?.orchestrator).toBe('codex-cli');
    } finally { agyQuota = null; }
  });

  it('uses only this attempt\'s captured spawnOutcome.launchAccess for start and wake receipts, ignoring newer agentRegistry entries (#5260)', async () => {
    setLiveAccess({ freeAgentMode: true, permissionMode: 'skip-all' });
    agentRegistry.setUserLaunchAccess('orch', { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' });
    addAgent({
      id: 'helper_race',
      name: 'race-helper',
      parentAgentId: 'orch',
      orchestrator: 'antigravity-cli',
      access: 'ask',
      freeAgentMode: false,
      requestedAccess: 'standard',
      worktreePath: worktreeOf('race-helper'),
    });

    // 1. wake_helper: this attempt has no onLaunchAccess while a newer run already registered full_access in agentRegistry.
    mockSpawnAgent.mockImplementationOnce(async (params: { agentId: string }) => {
      agentRegistry.untrack(params.agentId);
      agentRegistry.register(params.agentId, { projectPath: PROJECT, orchestrator: 'antigravity-cli', runtime: 'chat' });
      agentRegistry.setLaunchCap(params.agentId, { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' });
    });
    const wokeUnverified = parse(await callTool('orch', 'wake_helper', { helper: 'helper_race' }));
    expect(wokeUnverified).toMatchObject({
      access: 'unknown',
      accessProvenance: 'unverified',
      estimatedAccess: 'standard',
    });
    expect(wokeUnverified).not.toHaveProperty('accessLevel');

    // 2. wake_helper: this attempt captured clamped ask via onLaunchAccess, then a newer run registered full_access in agentRegistry.
    mockSpawnAgent.mockImplementationOnce(async (params: {
      agentId: string;
      onOutcome?: (outcome: { runtime: 'chat'; resumed: boolean }) => void;
      onLaunchAccess?: (launchAccess: { freeAgentMode: boolean; permissionMode?: 'auto' | 'skip-all'; access?: 'plan' | 'ask' | 'auto_edit' | 'auto' | 'full_access' }) => void;
    }) => {
      params.onLaunchAccess?.({ freeAgentMode: false, permissionMode: 'auto', access: 'ask' });
      params.onOutcome?.({ runtime: 'chat', resumed: false });
      agentRegistry.untrack(params.agentId);
      agentRegistry.register(params.agentId, { projectPath: PROJECT, orchestrator: 'antigravity-cli', runtime: 'chat' });
      agentRegistry.setLaunchCap(params.agentId, { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' });
    });
    const wokeAttemptOnly = parse(await callTool('orch', 'wake_helper', { helper: 'helper_race' }));
    expect(wokeAttemptOnly).toMatchObject({
      access: 'standard',
      accessLevel: 'ask',
      accessProvenance: 'launched',
    });
    expect(wokeAttemptOnly).not.toHaveProperty('estimatedAccess');

    // 3. start_helper / finishHelperStart: no onLaunchAccess while a newer run registered full_access in agentRegistry.
    const creation = controllableCreation();
    mockSpawnAgent.mockImplementationOnce(async (params: { agentId: string }) => {
      agentRegistry.untrack(params.agentId);
      agentRegistry.register(params.agentId, { projectPath: PROJECT, orchestrator: 'antigravity-cli', runtime: 'chat' });
      agentRegistry.setLaunchCap(params.agentId, { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' });
    });
    await callTool('orch', 'start_helper', { name: 'startrace', task: 'Run once', access: 'standard' });
    creation.ready('helper_startrace');
    await _settleHelperStartsForTesting();
    const notices = sent.get('orch') ?? [];
    expect(notices[notices.length - 1]).toContain('unverified access (estimated standard)');
    expect(notices[notices.length - 1]).not.toContain('bypass access');
  });

  it('revalidates parent, sandbox, approvalPolicy, model, effort, and access across probing, reroute commit, and final launch (#5260)', async () => {
    const now = Date.now();
    setLiveAccess({ freeAgentMode: true, permissionMode: 'skip-all' });
    agentRegistry.setUserLaunchAccess('orch', { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' });
    const creation = controllableCreation();
    try {
      await start({ task: 'Initial', access: 'auto' });
      creation.ready('helper_h');
      await _settleHelperStartsForTesting();
      running.delete('helper_h');

      const { appLog } = await import('../../log-service');
      _resetProviderQuotaForTesting();
      modelLists.set('antigravity-cli', live([['default', []]]));
      agyQuota = { kind: 'windows', windows: [{ name: 'agy_bucket', group: 'Models', bucket: 'Weekly', window: 'weekly', usedPercent: 10, resetsAt: now + 86400_000, asOf: now }] };
      await noteProviderFailure('claude-code', 'quota');
      await noteProviderFailure('codex-cli', 'quota');
      await noteProviderFailure('copilot-cli', 'quota');

      // 1. Mid-probe edit to sandbox + approvalPolicy aborts stale reroute and preserves edited execution policy.
      let enteredProbe!: () => void;
      let probeEntered = new Promise<void>((resolve) => { enteredProbe = resolve; });
      let releaseProbe!: () => void;
      let probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
      mockGetPolicy.mockImplementationOnce(async () => {
        enteredProbe();
        await probeGate;
        return policy;
      });
      mockSpawnAgent.mockClear();
      vi.mocked(appLog).mockClear();
      const wakePolicyPromise = callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'Policy race' });
      await probeEntered;
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
      });
      releaseProbe();
      const wokePolicy = parse(await wakePolicyPromise);
      expect(wokePolicy.rerouted).toBeUndefined();
      expect(vi.mocked(appLog)).toHaveBeenCalledWith(
        'core:mcp',
        'warn',
        'Auto helper wake re-routing failed; falling back to saved choice',
        expect.objectContaining({
          meta: expect.objectContaining({ helperId: 'helper_h', reason: 'stale_helper_state' }),
        }),
      );
      expect(agents.get('helper_h')).toMatchObject({
        orchestrator: 'claude-code',
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
      });

      // 2. Mid-probe edit to model + effort aborts stale reroute and launches with the edited model and effort.
      running.delete('helper_h');
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        sandbox: undefined,
        approvalPolicy: undefined,
      });
      probeEntered = new Promise<void>((resolve) => { enteredProbe = resolve; });
      probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
      mockGetPolicy.mockImplementationOnce(async () => {
        enteredProbe();
        await probeGate;
        return policy;
      });
      mockSpawnAgent.mockClear();
      vi.mocked(appLog).mockClear();
      const wakeModelPromise = callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'Model race' });
      await probeEntered;
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        model: 'haiku',
        effort: 'low',
      });
      releaseProbe();
      const wokeModel = parse(await wakeModelPromise);
      expect(wokeModel.rerouted).toBeUndefined();
      expect(vi.mocked(appLog)).toHaveBeenCalledWith(
        'core:mcp',
        'warn',
        'Auto helper wake re-routing failed; falling back to saved choice',
        expect.objectContaining({
          meta: expect.objectContaining({ helperId: 'helper_h', reason: 'stale_helper_state' }),
        }),
      );
      expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
        orchestrator: 'claude-code',
        model: 'haiku',
        effort: 'low',
      }));

      // 3. Mid-resolveLaunchFor edit to model/effort/sandbox triggers pass-2 revalidation before final launch.
      running.delete('helper_h');
      mockResolveLaunch.mockImplementationOnce(async (_p: string, _o: string, options: { helperProvider?: string } = {}) => {
        agents.set('helper_h', {
          ...agents.get('helper_h')!,
          model: 'sonnet',
          effort: 'high',
          sandbox: 'read-only',
        });
        return resolveHelperAccess(getLiveAccess(), 'same', options.helperProvider);
      });
      mockSpawnAgent.mockClear();
      await callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'Resolve race' });
      expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
        model: 'sonnet',
        effort: 'high',
      }));

      // 4. Mid-probe reparenting aborts reroute commit AND blocks final launch.
      running.delete('helper_h');
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        orchestrator: 'claude-code',
        sandbox: undefined,
        approvalPolicy: undefined,
      });
      probeEntered = new Promise<void>((resolve) => { enteredProbe = resolve; });
      probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
      mockGetPolicy.mockImplementationOnce(async () => {
        enteredProbe();
        await probeGate;
        return policy;
      });
      mockSpawnAgent.mockClear();
      vi.mocked(appLog).mockClear();
      const wakeReparentPromise = callTool('orch', 'wake_helper', { helper: 'helper_h', message: 'Reparent race' });
      await probeEntered;
      agents.set('helper_h', {
        ...agents.get('helper_h')!,
        parentAgentId: 'other_orch',
      });
      releaseProbe();
      const wokeReparent = await wakeReparentPromise;
      expect(wokeReparent.isError).toBe(true);
      expect(wokeReparent.content[0].text).toContain('no longer your helper');
      expect(vi.mocked(appLog)).toHaveBeenCalledWith(
        'core:mcp',
        'warn',
        'Auto helper wake re-routing failed; falling back to saved choice',
        expect.objectContaining({
          meta: expect.objectContaining({ helperId: 'helper_h', reason: 'stale_helper_state' }),
        }),
      );
      expect(mockSpawnAgent).not.toHaveBeenCalled();
      expect(agents.get('helper_h')?.orchestrator).toBe('claude-code');
    } finally { agyQuota = null; }
  });

  it('scopes pendingTask clear and failure restore to the same owner and exact task (#5260)', async () => {
    // 1. finishHelperStart failure after helper was reparented does NOT write old pendingTask onto the reparented helper.
    const creation1 = controllableCreation();
    let fail1!: (err: Error) => void;
    mockSpawnAgent.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail1 = reject; }));
    await callTool('orch', 'start_helper', { name: 'repfail', task: 'Old parent task' });
    creation1.ready('helper_repfail');
    await vi.waitFor(() => expect(mockSpawnAgent).toHaveBeenCalledTimes(1));
    expect(agents.get('helper_repfail')?.pendingTask).toBeUndefined();
    agents.set('helper_repfail', { ...agents.get('helper_repfail')!, parentAgentId: 'other_orch' });
    fail1(new Error('spawn exploded'));
    await _settleHelperStartsForTesting();
    expect(agents.get('helper_repfail')?.parentAgentId).toBe('other_orch');
    expect(agents.get('helper_repfail')?.pendingTask).toBeUndefined();

    // 2. finishHelperStart failure after a replacement task was stored does NOT overwrite the replacement task.
    const creation2 = controllableCreation();
    let fail2!: (err: Error) => void;
    mockSpawnAgent.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail2 = reject; }));
    await callTool('orch', 'start_helper', { name: 'replfail', task: 'Task A' });
    creation2.ready('helper_replfail');
    await vi.waitFor(() => expect(mockSpawnAgent).toHaveBeenCalledTimes(2));
    agents.set('helper_replfail', { ...agents.get('helper_replfail')!, pendingTask: 'Task B' });
    fail2(new Error('spawn exploded'));
    await _settleHelperStartsForTesting();
    expect(agents.get('helper_replfail')?.pendingTask).toBe('Task B');

    // 3. wake_helper refuses to clear a replacement pendingTask written during resolveLaunchFor and does not spawn.
    addAgent({
      id: 'helper_wake_task',
      name: 'wake-task-helper',
      parentAgentId: 'orch',
      orchestrator: 'claude-code',
      pendingTask: 'Wake A',
      worktreePath: worktreeOf('wake-task-helper'),
    });
    mockResolveLaunch.mockImplementationOnce(async (_p: string, _o: string, options: { helperProvider?: string } = {}) => {
      agents.set('helper_wake_task', { ...agents.get('helper_wake_task')!, pendingTask: 'Wake B' });
      return resolveHelperAccess(getLiveAccess(), 'same', options.helperProvider);
    });
    mockSpawnAgent.mockClear();
    const wakeReplaced = await callTool('orch', 'wake_helper', { helper: 'helper_wake_task' });
    expect(wakeReplaced.isError).toBe(true);
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(agents.get('helper_wake_task')?.pendingTask).toBe('Wake B');

    // 4. wake_helper failure after release does NOT write pendingTask back onto the released agent.
    let failWake!: (err: Error) => void;
    mockSpawnAgent.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { failWake = reject; }));
    const wakeFailPromise = callTool('orch', 'wake_helper', { helper: 'helper_wake_task' });
    await vi.waitFor(() => expect(mockSpawnAgent).toHaveBeenCalledTimes(1));
    expect(agents.get('helper_wake_task')?.pendingTask).toBeUndefined();
    agents.set('helper_wake_task', { ...agents.get('helper_wake_task')!, parentAgentId: undefined });
    failWake(new Error('wake exploded'));
    const wakeFailed = await wakeFailPromise;
    expect(wakeFailed.isError).toBe(true);
    expect(agents.get('helper_wake_task')?.parentAgentId).toBeUndefined();
    expect(agents.get('helper_wake_task')?.pendingTask).toBeUndefined();
  });
});

describe('start_helper re-checks at spawn time', () => {
  it('ranks access again when the CLI changed during creation', async () => {
    // A Claude orchestrator at auto: Claude auto is --permission-mode auto,
    // but any Free Agent Mode on Copilot is --yolo.
    const creation = controllableCreation();
    const started = parse(await callTool('orch', 'start_helper', { name: 'h', task: 't' }));
    expect(started.access).toBe('auto');

    agents.set('helper_h', { ...agents.get('helper_h')!, orchestrator: 'copilot-cli' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();

    expect(mockResolveLaunch).toHaveBeenLastCalledWith(PROJECT, 'orch', { helperProvider: 'copilot-cli' });
    const spawn = mockSpawnAgent.mock.calls[0][0];
    expect(spawn).toMatchObject({ orchestrator: 'copilot-cli', freeAgentMode: false });
    expect(sent.get('orch')?.[0]).toContain('with standard access');
  });

  it('ranks a requested level for the helper CLI and reports the real level', async () => {
    setLiveAccess({ freeAgentMode: true, permissionMode: 'skip-all' });
    controllableCreation();
    const result = parse(await callTool('orch', 'start_helper', { name: 'h', task: 't', cli: 'copilot-cli', access: 'auto' }));
    // Copilot has no auto: Free Agent Mode would be --yolo, so it starts standard.
    expect(result.access).toBe('standard');
    expect(mockStartDurableCreation.mock.calls[0][1]).toMatchObject({ freeAgentMode: false });
  });

  it('uses the orchestrator\'s level at spawn time when it was lowered during creation', async () => {
    const creation = controllableCreation();
    await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    live = { freeAgentMode: false, permissionMode: 'auto' };
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    expect(mockSpawnAgent.mock.calls[0][0]).toMatchObject({ freeAgentMode: false, permissionMode: 'auto' });
  });

  it('leaves the helper asleep, with its task saved, when orchestration was turned off', async () => {
    const creation = controllableCreation();
    await callTool('orch', 'start_helper', { name: 'h', task: 'Fix it' });
    setOrchestrationEnabled('orch', false);
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(agents.get('helper_h')?.pendingTask).toBe('Fix it');
    expect(sent.get('orch')?.[0]).toContain('orchestration was turned off');
  });

  it('leaves the helper asleep when the orchestrator stopped', async () => {
    const creation = controllableCreation();
    await callTool('orch', 'start_helper', { name: 'h', task: 'Fix it' });
    running.delete('orch');
    agentRegistry.untrack('orch');
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(agents.get('helper_h')?.pendingTask).toBe('Fix it');
    expect(sent.get('orch')).toBeUndefined();
  });

  it('leaves the helper asleep when it was reparented', async () => {
    const creation = controllableCreation();
    await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    agents.set('helper_h', { ...agents.get('helper_h')!, parentAgentId: undefined });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });

  it('clears the saved task once the spawn delivered it', async () => {
    const creation = controllableCreation();
    await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(agents.get('helper_h')?.pendingTask).toBeUndefined();
  });

  it('re-reads the helper after resolving access: a reparent during resolution blocks the spawn', async () => {
    const creation = controllableCreation();
    await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    mockResolveLaunch.mockImplementation(async (_p: string, _o: string, options: { helperProvider?: string } = {}) => {
      agents.set('helper_h', { ...agents.get('helper_h')!, parentAgentId: 'someone-else' });
      return resolveHelperAccess(live, 'same', options.helperProvider);
    });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(agents.get('helper_h')?.pendingTask).toBe('t');
  });

  it('takes the task off the helper during the spawn, and puts it back if the spawn fails', async () => {
    const creation = controllableCreation();
    let fail!: (err: Error) => void;
    mockSpawnAgent.mockImplementation(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
    await callTool('orch', 'start_helper', { name: 'h', task: 'Fix it' });
    creation.ready('helper_h');
    await vi.waitFor(() => expect(mockSpawnAgent).toHaveBeenCalled());
    expect(agents.get('helper_h')?.pendingTask).toBeUndefined();
    fail(new Error('boom'));
    await _settleHelperStartsForTesting();
    expect(agents.get('helper_h')?.pendingTask).toBe('Fix it');
  });

  it('keeps the requested access on the helper, so a later wake never goes above it', async () => {
    const creation = controllableCreation();
    await callTool('orch', 'start_helper', { name: 'h', task: 't', access: 'standard' });
    creation.ready('helper_h');
    await _settleHelperStartsForTesting();
    expect(agents.get('helper_h')?.requestedAccess).toBe('standard');
    expect(mockSpawnAgent.mock.calls[0][0]).toMatchObject({ freeAgentMode: false });

    running.delete('helper_h');
    setLiveAccess({ freeAgentMode: true, permissionMode: 'skip-all' });
    await callTool('orch', 'wake_helper', { helper: 'h' });
    expect(mockSpawnAgent).toHaveBeenCalledTimes(2);
    expect(mockSpawnAgent.mock.calls[1][0]).toMatchObject({ freeAgentMode: false });
  });

  it('serializes concurrent starts so both cannot pass the limit', async () => {
    mockCheckLimit.mockImplementation(async (_p: string, id: string) => {
      const helperCount = [...agents.values()].filter((a) => a.parentAgentId === id).length;
      return helperCount >= 1
        ? { ok: false, reason: 'agent-limit', message: `This agent already has ${helperCount} of 1 helpers.`, helperCount, totalHelperCount: helperCount, maxHelpers: 1, globalCap: 20 }
        : { ok: true, helperCount, totalHelperCount: helperCount, maxHelpers: 1, globalCap: 20 };
    });
    controllableCreation();
    const [a, b] = await Promise.all([
      callTool('orch', 'start_helper', { name: 'a', task: 't' }),
      callTool('orch', 'start_helper', { name: 'b', task: 't' }),
    ]);
    expect([a.isError, b.isError].filter(Boolean)).toHaveLength(1);
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
  });

  it('notifies the user about a needed approval at most once a minute', async () => {
    mockGetPolicy.mockResolvedValue({ orchestrate: true, access: 'same', control: 'ask-everything', maxHelpers: 5 });
    await callTool('orch', 'start_helper', { name: 'a', task: 't' });
    await callTool('orch', 'start_helper', { name: 'b', task: 't' });
    const attention = mockBroadcast.mock.calls.filter((c) => c[0] === IPC.APP.AGENT_ATTENTION);
    expect(attention).toHaveLength(1);
  });
});

// ── Start approvals (#2234) ────────────────────────────────────────────────

describe('start approvals', () => {
  const OTHER_PROJECT = path.join(path.sep, 'tmp', 'other-project');

  beforeEach(() => {
    mockGetPolicy.mockResolvedValue({ orchestrate: true, access: 'same', control: 'ask-before-start', maxHelpers: 5 });
  });

  async function ask(args: Record<string, unknown> = { name: 'impl-api', task: 'Build the API' }): Promise<string> {
    const result = await callTool('orch', 'start_helper', args);
    const body = parse(result);
    expect(body.state).toBe('needs_approval');
    return body.requestId as string;
  }

  it('holds the start with a request id and says requests are kept in memory and expire', async () => {
    const result = await callTool('orch', 'start_helper', {
      name: 'impl-api', task: 'Build the API', cli: 'codex-cli', model: 'm', access: 'auto', branchFrom: 'main', folder: 'api',
    });
    const body = parse(result);
    expect(body).toMatchObject({ state: 'needs_approval', control: 'ask-before-start', requestId: expect.stringMatching(/^hstart_/) });
    expect(body.message).toContain('24 hours');
    expect(body.message).toContain('quits');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(listStartRequests()).toEqual([expect.objectContaining({
      requestId: body.requestId, projectPath: PROJECT, orchestratorId: 'orch', orchestratorName: 'Orch',
      args: { name: 'impl-api', task: 'Build the API', cli: 'codex-cli', model: 'm', access: 'auto', branchFrom: 'main', folder: 'api' },
    })]);
    // The desktop notice stays.
    expect(mockBroadcast).toHaveBeenCalledWith(IPC.APP.AGENT_ATTENTION, 'orch', expect.anything());
  });

  it('saves a held start\'s provider as cli, the name a request keeps (#2776)', async () => {
    await ask({ name: 'impl-api', task: 'Build the API', provider: 'codex-cli' });
    const [request] = listStartRequests();
    expect(request.args).toEqual({ name: 'impl-api', task: 'Build the API', cli: 'codex-cli' });
  });

  it('checks the name, folder and branch before asking, with what the start would use', async () => {
    await ask({ name: 'impl-api', task: 'Build the API', folder: 'api', branchFrom: 'main' });
    expect(mockCheckDurableCreation).toHaveBeenCalledWith(PROJECT, expect.objectContaining({
      name: 'impl-api', parentAgentId: 'orch', disposable: true, folderName: 'api', branchFrom: 'main',
    }));
  });

  it('refuses at once a start that could never run, and records no request', async () => {
    mockCheckDurableCreation.mockRejectedValueOnce(new Error('Another agent already uses .clubhouse/agents/h1. Use another folder name such as "h1-2".'));
    const result = await callTool('orch', 'start_helper', { name: 'h1', task: 'Again' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Could not start helper "h1": Another agent already uses .clubhouse/agents/h1');
    expect(listStartRequests()).toEqual([]);
    expect(mockBroadcast).not.toHaveBeenCalledWith(IPC.APP.AGENT_ATTENTION, 'orch', expect.anything());
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('reuses the waiting request for the same start, and caps how many wait', async () => {
    const first = await ask();
    const again = parse(await callTool('orch', 'start_helper', { name: 'impl-api', task: 'Build the API' }));
    expect(again).toMatchObject({ requestId: first, reused: true });
    await ask({ name: 'b', task: 't' });
    await ask({ name: 'c', task: 't' });
    const over = await callTool('orch', 'start_helper', { name: 'd', task: 't' });
    expect(over.isError).toBe(true);
    expect(over.content[0].text).toContain('3 helper starts waiting');
    expect(listStartRequests()).toHaveLength(3);
  });

  it('approving a held start checks the level again: an orchestrator now below what it asked for is refused (D126)', async () => {
    const id = await ask({ name: 'impl-api', task: 'Build the API', access: 'auto' });
    // It now runs at Ask first.
    agentRegistry.untrack('orch');
    agentRegistry.register('orch', { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
    agentRegistry.setLaunchCap('orch', { freeAgentMode: false, access: 'ask' });
    setMcpCaller('orch', PROJECT, agents.get('orch'));
    setOrchestrationEnabled('orch', true);
    const result = await approveHelperStart(PROJECT, id);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('run at Ask first');
    expect(result.message).toContain('at Auto');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('approve runs exactly one start, with the limit and access checks, and tells the orchestrator', async () => {
    const id = await ask({ name: 'impl-api', task: 'Build the API', access: 'standard' });
    const creation = controllableCreation();
    const result = await approveHelperStart(PROJECT, id);
    expect(result).toMatchObject({ ok: true, helperId: 'helper_impl-api' });
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
    expect(mockStartDurableCreation.mock.calls[0][1]).toMatchObject({ name: 'impl-api', parentAgentId: 'orch', freeAgentMode: false });
    expect(mockCheckLimit).toHaveBeenCalledWith(PROJECT, 'orch');
    expect(sent.get('orch')).toEqual([expect.stringContaining(`The user approved starting helper "impl-api" (request ${id}). It is being created as helper_impl-api with standard access.`)]);
    // The control level is not asked again: the approved start is not held a second time.
    expect(listStartRequests()).toEqual([]);

    creation.ready('helper_impl-api');
    await _settleHelperStartsForTesting();
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent.mock.calls[0][0]).toMatchObject({ agentId: 'helper_impl-api', freeAgentMode: false });
  });

  it('an approved request cannot be approved again, even twice at once', async () => {
    const id = await ask();
    controllableCreation();
    const [a, b] = await Promise.all([approveHelperStart(PROJECT, id), approveHelperStart(PROJECT, id)]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    const again = await approveHelperStart(PROJECT, id);
    expect(again.ok).toBe(false);
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
  });

  it('an approved start still respects the helper limit', async () => {
    const id = await ask();
    mockCheckLimit.mockResolvedValue({ ok: false, reason: 'agent-limit', message: 'This agent already has 5 of 5 helpers.', helperCount: 5, totalHelperCount: 5, maxHelpers: 5, globalCap: 20 });
    const result = await approveHelperStart(PROJECT, id);
    expect(result.ok).toBe(false);
    expect(result.message).toBe('Couldn’t start impl-api because this agent already has 5 of 5 helpers.');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(sent.get('orch')?.[0]).toContain('but it was not started because this agent already has 5 of 5 helpers.');
  });

  it('an approved start still applies the name and folder rules of the creation', async () => {
    const id = await ask({ name: 'bad name', task: 't' });
    mockStartDurableCreation.mockRejectedValue(new Error('Invalid folder name'));
    const result = await approveHelperStart(PROJECT, id);
    expect(result).toEqual({ ok: false, message: 'Couldn’t start bad name because invalid folder name' });
  });

  it('approve is refused once orchestration is off, and the request keeps waiting', async () => {
    const id = await ask();
    setOrchestrationEnabled('orch', false);
    const off = await approveHelperStart(PROJECT, id);
    expect(off).toEqual({ ok: false, message: 'Orchestration is off for Orch, so this start can\'t be approved.' });
    expect(listStartRequests().map((r) => r.requestId)).toEqual([id]);
    expect(sent.get('orch')).toBeUndefined();
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('approve while the orchestrator is asleep leaves the request waiting, and works once it runs again', async () => {
    const id = await ask();
    agentRegistry.untrack('orch');
    const asleep = await approveHelperStart(PROJECT, id);
    expect(asleep.ok).toBe(false);
    expect(asleep.message).toContain('Wake Orch to approve');
    expect(listStartRequests().map((r) => r.requestId)).toEqual([id]);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();

    runAgent('orch', true);
    controllableCreation();
    expect(await approveHelperStart(PROJECT, id)).toMatchObject({ ok: true, helperId: 'helper_impl-api' });
    expect(listStartRequests()).toEqual([]);
  });

  it('approve refuses an orchestrator running in another project', async () => {
    const id = await ask();
    agentRegistry.untrack('orch');
    agentRegistry.register('orch', { projectPath: OTHER_PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
    setOrchestrationEnabled('orch', true);
    expect((await approveHelperStart(PROJECT, id)).ok).toBe(false);
    expect(listStartRequests().map((r) => r.requestId)).toEqual([id]);
  });

  it('decline uses the request up and tells the orchestrator', async () => {
    const id = await ask();
    expect(await declineHelperStart(PROJECT, id)).toEqual({ ok: true, message: 'Declined' });
    expect(sent.get('orch')).toEqual([`[Clubhouse] The user declined your request to start helper "impl-api" (request ${id}). Nothing was created.`]);
    expect((await declineHelperStart(PROJECT, id)).ok).toBe(false);
    expect((await approveHelperStart(PROJECT, id)).ok).toBe(false);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('a notice for an orchestrator that waits for an answer is kept through a restart, then given once', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-inbox-'));
    _setOwnerInboxDepsForTesting({ file: () => path.join(dir, 'inbox.json'), now: () => Date.now() });
    const turnEnds = () => {
      publishFromHookEvent('orch', { kind: 'notification', rawName: 'UserPromptSubmit' });
      publishFromHookEvent('orch', { kind: 'stop', rawName: 'Stop' });
    };
    try {
      startOwnerDelivery();
      const id = await ask();
      terminalPromptState.hookTimedOut('orch');
      expect(await declineHelperStart(PROJECT, id)).toEqual({ ok: true, message: 'Declined' });
      await vi.waitFor(() => expect(listPending()).toEqual([expect.objectContaining({ ownerId: 'orch', text: expect.stringContaining('The user declined your request') })]));
      expect(sent.get('orch')).toBeUndefined();

      await flushOwnerInbox();
      _reloadOwnerInboxForTesting();
      expect(listPending()).toHaveLength(1);

      terminalPromptState.clear('orch');
      turnEnds();
      await vi.waitFor(() => expect(listPending()).toEqual([]));
      turnEnds();
      await flushOwnerInbox();
      expect(sent.get('orch')).toEqual([expect.stringContaining('The user declined your request')]);
    } finally {
      terminalPromptState.clear('orch');
      stopOwnerDelivery();
      forgetHookTurn('orch');
      await flushOwnerInbox();
      _setOwnerInboxDepsForTesting(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a notice the orchestrator may already have is kept and sent again once, saying so', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-inbox-'));
    _setOwnerInboxDepsForTesting({ file: () => path.join(dir, 'inbox.json'), now: () => Date.now() });
    const turnEnds = () => {
      publishFromHookEvent('orch', { kind: 'notification', rawName: 'UserPromptSubmit' });
      publishFromHookEvent('orch', { kind: 'stop', rawName: 'Stop' });
    };
    try {
      startOwnerDelivery();
      const id = await ask();
      unconfirmed.add('orch');
      await declineHelperStart(PROJECT, id);
      await vi.waitFor(() => expect(listPending()).toEqual([expect.objectContaining({ ownerId: 'orch', unconfirmed: 1 })]));

      unconfirmed.delete('orch');
      turnEnds();
      await vi.waitFor(() => expect(listPending()).toEqual([]));
      turnEnds();
      await flushOwnerInbox();
      expect(sent.get('orch')).toEqual([expect.stringContaining('This may repeat a message you already have.\n[Clubhouse] The user declined your request')]);
    } finally {
      stopOwnerDelivery();
      forgetHookTurn('orch');
      await flushOwnerInbox();
      _setOwnerInboxDepsForTesting(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an unknown request and one from another project', async () => {
    expect((await approveHelperStart(PROJECT, 'hstart_nope')).ok).toBe(false);
    expect((await declineHelperStart(PROJECT, 'hstart_nope')).ok).toBe(false);
    const id = await ask();
    expect((await approveHelperStart(OTHER_PROJECT, id)).ok).toBe(false);
    expect((await declineHelperStart(OTHER_PROJECT, id)).ok).toBe(false);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    // Still waiting in its own project.
    expect(listStartRequests().map((r) => r.requestId)).toEqual([id]);
  });

  it('refuses an expired request', async () => {
    const id = await ask();
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + START_REQUEST_TTL_MS + 1);
    try {
      expect((await approveHelperStart(PROJECT, id)).ok).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  describe('watching', () => {
    const send = vi.fn();
    const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
    const changeConfig = () => { for (const l of configListeners) l(PROJECT); };

    beforeEach(() => {
      send.mockReset();
      watchHelperStartRequests(send);
    });

    it('sends added and closed requests to the main window', async () => {
      const id = await ask();
      expect(send).toHaveBeenCalledWith(IPC.AGENT.HELPER_START_REQUEST, expect.objectContaining({ requestId: id }));
      await declineHelperStart(PROJECT, id);
      expect(send).toHaveBeenCalledWith(IPC.AGENT.HELPER_START_REQUESTS_CLOSED, [id]);
    });

    it('drops an orchestrator\'s requests when orchestration is turned off', async () => {
      const id = await ask();
      mockGetPolicy.mockResolvedValue({ orchestrate: false, access: 'same', control: 'ask-before-start', maxHelpers: 5 });
      changeConfig();
      await flush();
      expect(listStartRequests()).toEqual([]);
      expect(send).toHaveBeenCalledWith(IPC.AGENT.HELPER_START_REQUESTS_CLOSED, [id]);
    });

    it('drops them when the orchestrator is disposed or deleted', async () => {
      await ask();
      agents.set('orch', { ...agents.get('orch')!, disposedAt: '2026-10-18T12:00:00.000Z' });
      changeConfig();
      await flush();
      expect(listStartRequests()).toEqual([]);

      agents.set('orch', { ...agents.get('orch')!, disposedAt: undefined });
      await ask({ name: 'b', task: 't' });
      agents.delete('orch');
      changeConfig();
      await flush();
      expect(listStartRequests()).toEqual([]);
    });

    it('keeps them when the gate closes because the orchestrator went to sleep', async () => {
      await ask();
      setOrchestrationEnabled('orch', false);
      await flush();
      expect(listStartRequests()).toHaveLength(1);

      mockGetPolicy.mockResolvedValue({ orchestrate: false, access: 'same', control: 'ask-before-start', maxHelpers: 5 });
      setOrchestrationEnabled('orch', true);
      setOrchestrationEnabled('orch', false);
      await flush();
      expect(listStartRequests()).toEqual([]);
    });
  });
});

// ── list_helpers ───────────────────────────────────────────────────────────

describe('list_helpers', () => {
  it.each(['timeout', 'too_large', 'failed'])('reports a Git read error without a clean dirty count (%s)', async statusError => {
    addAgent({ id: 'mine', name: 'Mine', parentAgentId: 'orch', branch: 'mine/standby', worktreePath: worktreeOf('mine') });
    mockGetGitInfo.mockResolvedValue({ hasGit: true, branch: '', status: [], log: [], ahead: 0, behind: 0, statusError });
    const [helper] = parse(await callTool('orch', 'list_helpers', {})).helpers as Array<Record<string, unknown>>;
    expect(helper.gitError).toContain(statusError);
    expect(helper.branch).toBe('mine/standby');
    expect(helper).not.toHaveProperty('dirty');
    expect(helper).not.toHaveProperty('ahead');
  });
  it('lists only the caller\'s direct children, with status and git state', async () => {
    addAgent({ id: 'other', name: 'Other' });
    runAgent('other', true);
    addAgent({ id: 'mine', name: 'Mine', parentAgentId: 'orch', branch: 'mine/standby', worktreePath: worktreeOf('mine') });
    addAgent({ id: 'theirs', name: 'Theirs', parentAgentId: 'other', worktreePath: worktreeOf('theirs') });
    addAgent({ id: 'grandchild', name: 'Grand', parentAgentId: 'mine' });
    addAgent({ id: 'making', name: 'Making', parentAgentId: 'orch', creation: { state: 'creating', startedAt: '2026-10-18T10:05:00.000Z' } });
    addAgent({ id: 'broken', name: 'Broken', parentAgentId: 'orch', creation: { state: 'failed', startedAt: '2026-10-18T10:05:00.000Z', reason: 'no space' } });
    running.add('mine');

    const body = parse(await callTool('orch', 'list_helpers', {}));
    const helpers = body.helpers as Array<Record<string, unknown>>;
    expect(helpers.map((h) => h.helperId).sort()).toEqual(['broken', 'making', 'mine']);
    expect(helpers.find((h) => h.helperId === 'mine')).toMatchObject({ status: 'idle', scratchDir: agentScratchDir('mine'), branch: 'x/standby', ahead: 2, behind: 1, dirty: 1 });
    expect(helpers.find((h) => h.helperId === 'making')).toMatchObject({ status: 'creating' });
    expect(helpers.find((h) => h.helperId === 'broken')).toMatchObject({ status: 'failed', reason: 'no space' });
    expect(mockGetGitInfo).toHaveBeenCalledTimes(1);
    expect(mockGetGitInfo).toHaveBeenCalledWith(worktreeOf('mine'));
  });

  it('shows a helper as starting until its spawn finishes', async () => {
    let release!: () => void;
    mockSpawnAgent.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    const creation = controllableCreation();
    await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    expect(parse(await callTool('orch', 'list_helpers', {})).helpers).toEqual([expect.objectContaining({ status: 'creating' })]);
    creation.ready('helper_h');
    await vi.waitFor(() => expect(mockSpawnAgent).toHaveBeenCalled());
    expect(parse(await callTool('orch', 'list_helpers', {})).helpers).toEqual([expect.objectContaining({ status: 'starting' })]);
    release();
    await _settleHelperStartsForTesting();
  });
});

// ── sleep_helper / wake_helper ─────────────────────────────────────────────

describe('sleep_helper and wake_helper', () => {
  beforeEach(() => {
    addAgent({ id: 'other', name: 'Other' });
    runAgent('other', true);
    addAgent({ id: 'mine', name: 'Mine', parentAgentId: 'orch', worktreePath: worktreeOf('mine'), lastSessionId: 'sess-1', orchestrator: 'codex-cli' });
    addAgent({ id: 'theirs', name: 'Theirs', parentAgentId: 'other', worktreePath: worktreeOf('theirs') });
  });

  it('sleeps a running helper by id or name', async () => {
    running.add('mine');
    const result = await callTool('orch', 'sleep_helper', { helper: 'mine' });
    expect(parse(result)).toMatchObject({ helperId: 'mine', status: 'sleeping' });
    expect(mockKillAgent).toHaveBeenCalledWith('mine', PROJECT, 'codex-cli', 'agent_tool', { by: 'Orch', waitForExit: true });

    mockKillAgent.mockClear();
    running.add('mine');
    await callTool('orch', 'sleep_helper', { helper: 'MINE' });
    expect(mockKillAgent).toHaveBeenCalledTimes(1);
  });

  it('will not touch another orchestrator\'s helper', async () => {
    running.add('theirs');
    const sleep = await callTool('orch', 'sleep_helper', { helper: 'theirs' });
    expect(sleep.isError).toBe(true);
    expect(sleep.content[0].text).toContain('not one of your helpers');
    const wake = await callTool('orch', 'wake_helper', { helper: 'Theirs' });
    expect(wake.isError).toBe(true);
    expect(mockKillAgent).not.toHaveBeenCalled();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });

  it('reports an earlier failed creation without retrying or spawning, and names disposal and a fresh start', async () => {
    const creation = controllableCreation();
    await callTool('orch', 'start_helper', { name: 'failed-helper', task: 'Synthetic task' });
    creation.fail('helper_failed-helper', 'The selected base is not available locally');
    await _settleHelperStartsForTesting();
    const result = await callTool('orch', 'wake_helper', { helper: 'failed-helper', message: 'Retry' });
    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).toContain('failed to create earlier');
    expect(text).toContain('The selected base is not available locally');
    expect(text).toContain('Nothing was retried');
    expect(text).toContain('dispose_helper');
    expect(text).toContain('start_helper');
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(sent.get('helper_failed-helper')).toBeUndefined();
  });

  it('wakes a sleeping helper with the resolved launch settings, resuming its session', async () => {
    mockResolveLaunch.mockResolvedValue({ freeAgentMode: true, permissionMode: 'skip-all', level: 'bypass', ceiling: 'bypass', clamped: false });
    const result = await callTool('orch', 'wake_helper', { helper: 'mine', message: 'Rebase on main' });
    expect(parse(result)).toMatchObject({ helperId: 'mine', status: 'running', resumed: true });
    expect(mockResolveLaunch).toHaveBeenCalledWith(PROJECT, 'orch', { helperProvider: 'codex-cli' });
    expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'mine',
      cwd: worktreeOf('mine'),
      freeAgentMode: true,
      permissionMode: 'skip-all',
      resume: true,
      sessionId: 'sess-1',
      mission: expect.stringContaining('Rebase on main'),
    }));
  });

  it('spawns once for parallel wakes', async () => {
    let release!: () => void;
    mockSpawnAgent.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    const first = callTool('orch', 'wake_helper', { helper: 'mine' });
    const second = callTool('orch', 'wake_helper', { helper: 'mine', message: 'hi' });
    await vi.waitFor(() => expect(mockSpawnAgent).toHaveBeenCalled());
    release();
    const results = (await Promise.all([first, second])).map(parse);
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.status).sort()).toEqual(['running', 'starting']);
    expect(results.find((r) => r.status === 'starting')).toMatchObject({ messageDelivered: false });
  });

  it('will not wake a helper that start_helper is still spawning', async () => {
    const creation = controllableCreation();
    let release!: () => void;
    mockSpawnAgent.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    creation.ready('helper_h');
    await vi.waitFor(() => expect(mockSpawnAgent).toHaveBeenCalled());
    expect(parse(await callTool('orch', 'wake_helper', { helper: 'h', message: 'x' }))).toMatchObject({ status: 'starting', messageDelivered: false });
    // A starting helper keeps its orchestrator from idle-sleeping (#4356).
    expect(hasActiveHelpers('orch')).toBe(true);
    release();
    await _settleHelperStartsForTesting();
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(hasActiveHelpers('orch')).toBe(false);
  });

  it('delivers a pending task on wake and clears it', async () => {
    agents.set('mine', { ...agents.get('mine')!, pendingTask: 'Write the docs', lastSessionId: undefined });
    const listed = parse(await callTool('orch', 'list_helpers', {})).helpers as Array<Record<string, unknown>>;
    expect(listed.find((h) => h.helperId === 'mine')).toMatchObject({ status: 'sleeping', taskPending: true });

    const result = parse(await callTool('orch', 'wake_helper', { helper: 'mine', message: 'Also lint' }));
    expect(result).toMatchObject({ status: 'running', taskDelivered: true, resumed: false });
    const mission = mockSpawnAgent.mock.calls[0][0].mission as string;
    expect(mission).toContain('Write the docs');
    expect(mission).toContain('Also lint');
    expect(agents.get('mine')?.pendingTask).toBeUndefined();
  });

  it('delivers the message to a helper that is already running', async () => {
    running.add('mine');
    const result = await callTool('orch', 'wake_helper', { helper: 'mine', message: 'hello' });
    expect(parse(result)).toMatchObject({ status: 'already_running', messageDelivered: true });
    expect(sent.get('mine')?.[0]).toContain('hello');
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });

  it('returns from sleep only after the helper has exited, showing it stopping until then', async () => {
    running.add('mine');
    let stop!: ReturnType<typeof beginStop>;
    mockKillAgent.mockImplementation(async (id: string) => {
      stop = beginStop(id);
      await stop.exited;
    });
    const sleep = callTool('orch', 'sleep_helper', { helper: 'mine' });
    await vi.waitFor(() => expect(mockKillAgent).toHaveBeenCalled());

    const listed = parse(await callTool('orch', 'list_helpers', {})).helpers as Array<Record<string, unknown>>;
    expect(listed.find((h) => h.helperId === 'mine')).toMatchObject({ status: 'stopping' });
    let settled = false;
    void sleep.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    stop.exit();
    expect(parse(await sleep)).toMatchObject({ status: 'sleeping' });
    expect(mockBroadcast).toHaveBeenCalledWith(IPC.AGENT.AGENT_SLEEPING, 'mine');
    const after = parse(await callTool('orch', 'list_helpers', {})).helpers as Array<Record<string, unknown>>;
    expect(after.find((h) => h.helperId === 'mine')).toMatchObject({ status: 'sleeping' });
  });

  it('reports stopping, not sleeping, when the helper outlives the kill', async () => {
    running.add('mine');
    mockKillAgent.mockImplementation(async () => { /* the exit never came */ });
    expect(parse(await callTool('orch', 'sleep_helper', { helper: 'mine' }))).toMatchObject({ status: 'stopping' });
    expect(mockBroadcast).not.toHaveBeenCalledWith(IPC.AGENT.AGENT_SLEEPING, 'mine');
  });

  it('wakes for real after a sleep that is still exiting, delivering the message to the new session', async () => {
    running.add('mine');
    // The exit saves the session id the wake must resume.
    const stop = beginStop('mine', () => { agents.set('mine', { ...agents.get('mine')!, lastSessionId: 'sess-2' }); });
    const wake = callTool('orch', 'wake_helper', { helper: 'mine', message: 'welcome back' });
    await Promise.resolve();
    expect(sent.get('mine')).toBeUndefined();
    expect(mockSpawnAgent).not.toHaveBeenCalled();

    stop.exit();
    expect(parse(await wake)).toMatchObject({ status: 'running', resumed: true });
    expect(sent.get('mine')).toBeUndefined();
    expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'mine', resume: true, sessionId: 'sess-2', mission: expect.stringContaining('welcome back'),
    }));
  });

  it('never reports a delivery into a helper that is still exiting', async () => {
    running.add('mine');
    stopping.set('mine', { exited: Promise.resolve(), exit: () => {} }); // still alive after the wait
    const result = parse(await callTool('orch', 'wake_helper', { helper: 'mine', message: 'x' }));
    expect(result).toMatchObject({ status: 'stopping', messageDelivered: false });
    expect(sent.get('mine')).toBeUndefined();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });

  it('handles sleep then an immediate wake: the wake waits, then starts a session with the message', async () => {
    running.add('mine');
    let stop!: ReturnType<typeof beginStop>;
    mockKillAgent.mockImplementation(async (id: string) => {
      stop = beginStop(id);
      await stop.exited;
    });
    const sleep = callTool('orch', 'sleep_helper', { helper: 'mine' });
    await vi.waitFor(() => expect(mockKillAgent).toHaveBeenCalled());
    const wake = callTool('orch', 'wake_helper', { helper: 'mine', message: 'x' });
    for (let i = 0; i < 16; i++) await Promise.resolve();
    expect(sent.get('mine')).toBeUndefined();

    stop.exit();
    expect(parse(await sleep)).toMatchObject({ status: 'sleeping' });
    const woke = parse(await wake);
    expect(woke).toMatchObject({ status: 'running' });
    expect(woke).not.toHaveProperty('messageDelivered', true);
    expect(sent.get('mine')).toBeUndefined();
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent.mock.calls[0][0].mission).toContain('x');
    expect(running.has('mine')).toBe(true);
  });

  it('reports no delivery when the running helper\'s terminal refuses the message', async () => {
    running.add('mine');
    refusing.add('mine');
    const result = parse(await callTool('orch', 'wake_helper', { helper: 'mine', message: 'x' }));
    expect(result).toMatchObject({ status: 'stopping', messageDelivered: false });
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });

  it('reports a sleeping helper as already sleeping', async () => {
    expect(parse(await callTool('orch', 'sleep_helper', { helper: 'mine' }))).toMatchObject({ status: 'already_sleeping' });
    expect(mockKillAgent).not.toHaveBeenCalled();
  });
});

// ── message_parent ─────────────────────────────────────────────────────────

describe('message_parent', () => {
  it('delivers the text to the parent', async () => {
    addAgent({ id: 'mine', name: 'Mine', parentAgentId: 'orch' });
    runAgent('mine', false);
    const result = await callTool('mine', 'message_parent', { text: 'Done: PR #12' });
    expect(result.isError).toBeFalsy();
    expect(sent.get('orch')?.[0]).toContain('[FROM HELPER:Mine (mine)] Done: PR #12');
  });

  it('takes `message` as another name for `text` (#2366)', async () => {
    addAgent({ id: 'mine', name: 'Mine', parentAgentId: 'orch' });
    runAgent('mine', false);
    const result = await callTool('mine', 'message_parent', { message: 'PR opened' });
    expect(result.isError).toBeFalsy();
    expect(sent.get('orch')?.[0]).toContain('[FROM HELPER:Mine (mine)] PR opened');
  });

  it('names the right field when the message is missing (#2366)', async () => {
    addAgent({ id: 'mine', name: 'Mine', parentAgentId: 'orch' });
    runAgent('mine', false);
    const result = await callTool('mine', 'message_parent', { body: 'hi' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Missing required argument: text (the message for your parent).');
  });

  it('is refused for an agent with no parent', async () => {
    addAgent({ id: 'plain' });
    runAgent('plain', false);
    const result = await callTool('plain', 'message_parent', { text: 'hi' });
    expect(result.isError).toBe(true);
    // The grant check refuses it first (#2968): only a helper has a parent to message.
    expect(result.content[0].text).toContain('Clubhouse permission');
  });

  describe('to a parent that is asleep or shutting down', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-inbox-'));
      _setOwnerInboxDepsForTesting({ file: () => path.join(dir, 'inbox.json'), now: () => Date.now() });
    });
    afterEach(async () => {
      await flushOwnerInbox();
      _setOwnerInboxDepsForTesting(null);
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('keeps the message for a parent that is shutting down, for its next wake', async () => {
      addAgent({ id: 'mine', name: 'Mine', parentAgentId: 'orch' });
      runAgent('mine', false);
      refusing.add('orch');
      const result = await callTool('mine', 'message_parent', { text: 'hi' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe('Orch is asleep. Your message waits and reaches it when it wakes.');
      expect(listPending()).toEqual([expect.objectContaining({ ownerId: 'orch', kind: 'message', helperId: 'mine' })]);
    });

    it('keeps the message for a parent that waits for an answer, and says so', async () => {
      addAgent({ id: 'mine', name: 'Mine', parentAgentId: 'orch' });
      runAgent('mine', false);
      terminalPromptState.hookTimedOut('orch');
      try {
        const result = await callTool('mine', 'message_parent', { text: 'hi' });
        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toContain('Orch is waiting for an answer in its terminal. Your message is kept');
        expect(result.content[0].text).not.toContain('asleep');
        expect(sent.get('orch')).toBeUndefined();
        expect(listPending()).toEqual([expect.objectContaining({ ownerId: 'orch', text: '[FROM HELPER:Mine (mine)] hi' })]);
      } finally { terminalPromptState.clear('orch'); }
    });

    it('says a running parent did not confirm the message, not that it is asleep', async () => {
      addAgent({ id: 'mine', name: 'Mine', parentAgentId: 'orch' });
      runAgent('mine', false);
      unconfirmed.add('orch');
      const result = await callTool('mine', 'message_parent', { text: 'hi' });
      expect(result.content[0].text).toContain('Orch is running, but Clubhouse couldn\'t confirm that your message arrived. It is kept');
      expect(result.content[0].text).not.toContain('asleep');
      expect(listPending()).toEqual([expect.objectContaining({ ownerId: 'orch', unconfirmed: 1 })]);
    });

    it('says a message that failed for a running parent was not delivered, rather than unconfirmed', async () => {
      addAgent({ id: 'mine', name: 'Mine', parentAgentId: 'orch' });
      runAgent('mine', false);
      failing.add('orch');
      const result = await callTool('mine', 'message_parent', { text: 'hi' });
      expect(result.content[0].text).toContain('Orch is running, but your message wasn\'t delivered. It is kept');
      expect(result.content[0].text).not.toContain('confirm');
      expect(listPending()).toEqual([expect.not.objectContaining({ unconfirmed: 1 })]);
    });

    it('keeps the message for a sleeping parent instead of dropping it', async () => {
      addAgent({ id: 'mine', name: 'Mine', parentAgentId: 'orch' });
      runAgent('mine', false);
      running.delete('orch');
      const result = await callTool('mine', 'message_parent', { text: 'hi' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('asleep');
      expect(listPending()).toEqual([expect.objectContaining({ ownerId: 'orch', text: '[FROM HELPER:Mine (mine)] hi' })]);
    });
  });
});

// ── Helpers in another project (#2515) ─────────────────────────────────────

describe('start_helper description', () => {
  it('says how to reach the wire from a CLI with a fixed tool list (#2603)', () => {
    const start = getScopedToolList('orch').find((t) => t.name === 'start_helper');
    expect(start?.description).toContain('If you have call_wire_tool');
  });

  it('takes provider, with cli described as its older name (#2776)', () => {
    const start = getScopedToolList('orch').find((t) => t.name === 'start_helper');
    const props = (start?.inputSchema as { properties: Record<string, { description: string }> }).properties;
    expect(props.provider.description).toContain('CLI id');
    expect(props.provider.description).toContain('"auto"');
    expect(props.provider.description).toContain('eligible providers');
    expect(props.provider.description).not.toContain('Clubhouse picks Claude Code or Codex');
    expect(props.cli.description).toContain('older name for provider');
    expect(start?.description).toContain('provider "auto"');
  });

  it('aligns sleep_helper and wake_helper descriptions with one-and-done lifecycle and non-Auto pin behavior', () => {
    const tools = getScopedToolList('orch');
    const sleep = tools.find((t) => t.name === 'sleep_helper');
    const wake = tools.find((t) => t.name === 'wake_helper');
    expect(sleep?.description).toContain('unrelated tasks');
    expect(sleep?.description).toContain('dispose_helper');
    expect(wake?.description).toContain('same task');
    expect(wake?.description).toContain('unrelated tasks');
    expect(wake?.description).toContain('provider "auto"');
    expect(wake?.description).toContain('without Smart routing re-evaluation');
  });
});

describe('wake_helper non-Auto stale-pin and quota warnings', () => {
  const autoPolicy = { orchestrate: true, access: 'same', control: 'hands-off', maxHelpers: 5, autoHelpers: true, sources: { autoHelpers: 'agent' } };
  const manualPolicy = { orchestrate: true, access: 'same', control: 'hands-off', maxHelpers: 5, autoHelpers: false, sources: { autoHelpers: 'agent' } };
  const fixturePath = path.join(process.cwd(), 'specs/fixtures/helper-presets-and-auto-rules.json');
  const wakeFixtures = (JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
    wakeWarnings: Array<{
      scenario: string;
      inputs: {
        savedMode: 'explicit' | 'preset';
        provider: string;
        model: string | null;
        smartRoutingEnabled: boolean;
        providerCoolingDown: boolean;
      };
      expected: {
        resumedOnSavedChoice: boolean;
        warns: boolean;
        warningMentions: string[];
        hasQuotaWarning: boolean;
      };
    }>;
  }).wakeWarnings;

  beforeEach(() => {
    _resetProviderQuotaForTesting();
    _resetHelperRoutingForTesting();
    agyQuota = null;
    mockGetPolicy.mockResolvedValue(manualPolicy);
    agents.set('orch', { ...agents.get('orch')!, orchestration: { orchestrate: true, autoHelpers: false } } as never);
  });

  afterEach(() => {
    agyQuota = null;
  });

  function pinnedHelper(id: string, opts: {
    mode?: 'explicit' | 'preset' | 'auto';
    provider?: DurableAgentConfig['orchestrator'];
    model?: string;
    scribe?: boolean;
  } = {}) {
    const provider = opts.provider ?? 'codex-cli';
    return addAgent({
      id,
      name: id,
      parentAgentId: 'orch',
      worktreePath: worktreeOf(id),
      lastSessionId: `${id}-sess`,
      orchestrator: provider,
      ...(opts.model && { model: opts.model }),
      ...(opts.scribe && { scribe: true as const }),
      ...(opts.mode && {
        routing: {
          mode: opts.mode,
          balanced: opts.mode === 'auto',
          decidedAt: '2026-12-28T00:00:00.000Z',
          policyVersion: 1,
          requested: { provider: opts.mode === 'explicit' ? provider : null, model: opts.model ?? null, effort: null, difficulty: opts.mode === 'explicit' ? null : 'hard' },
          resolved: { provider, model: opts.model ?? null, effort: null, difficulty: opts.mode === 'explicit' ? null : 'hard' },
          source: {
            provider: opts.mode === 'explicit' ? 'request' : opts.mode === 'auto' ? 'auto' : 'orchestrator',
            model: opts.model ? 'request' : 'cli_default',
            effort: 'cli_default',
          },
          reason: opts.mode === 'explicit' ? 'explicit_request' : opts.mode === 'preset' ? 'preset_on_cli' : 'lower_pressure',
          fallback: 'none',
          context: { status: 'not_applied' },
        },
      }),
    });
  }

  it.each(wakeFixtures)('fixture: $scenario', async ({ inputs, expected }) => {
    mockGetPolicy.mockResolvedValue(inputs.smartRoutingEnabled ? autoPolicy : manualPolicy);
    agents.set('orch', { ...agents.get('orch')!, orchestration: { orchestrate: true, autoHelpers: inputs.smartRoutingEnabled } } as never);
    pinnedHelper('pinned', { mode: inputs.savedMode, provider: inputs.provider as DurableAgentConfig['orchestrator'], model: inputs.model ?? undefined });
    if (inputs.providerCoolingDown) await noteProviderFailure(inputs.provider, 'quota');

    const woke = parse(await callTool('orch', 'wake_helper', { helper: 'pinned', message: 'follow-up' }));
    expect(woke).toMatchObject({ status: 'running', resumed: expected.resumedOnSavedChoice });
    expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      orchestrator: inputs.provider,
      ...(inputs.model && { model: inputs.model }),
      resume: true,
    }));
    if (expected.warns) {
      expect(typeof woke.warning).toBe('string');
      for (const phrase of expected.warningMentions) expect(woke.warning).toContain(phrase);
    } else {
      expect(woke.warning).toBeUndefined();
    }
    if (expected.hasQuotaWarning) expect(typeof woke.quotaWarning).toBe('string');
    else expect(woke.quotaWarning).toBeUndefined();
  });

  it('warns non-blockingly for preset and unrouted helpers when Smart routing is enabled', async () => {
    mockGetPolicy.mockResolvedValue(autoPolicy);
    agents.set('orch', { ...agents.get('orch')!, orchestration: { orchestrate: true, autoHelpers: true } } as never);
    pinnedHelper('preset_h', { mode: 'preset', provider: 'claude-code', model: 'opus' });
    pinnedHelper('saved_h', { provider: 'codex-cli' });

    const wokePreset = parse(await callTool('orch', 'wake_helper', { helper: 'preset_h' }));
    expect(wokePreset).toMatchObject({ status: 'running', resumed: true });
    expect(wokePreset.warning).toContain('preset pin');
    expect(wokePreset.warning).toContain('claude-code/opus');
    expect(wokePreset.warning).toContain('provider: "auto"');
    expect(wokePreset.quotaWarning).toBeUndefined();

    const wokeSaved = parse(await callTool('orch', 'wake_helper', { helper: 'saved_h' }));
    expect(wokeSaved).toMatchObject({ status: 'running', resumed: true });
    expect(wokeSaved.warning).toContain('saved pin');
    expect(wokeSaved.warning).toContain('codex-cli');
    expect(wokeSaved.quotaWarning).toBeUndefined();
  });

  it('combines stale-pin and cooldown warnings when both apply, and warns on quota alone when Smart routing is off', async () => {
    pinnedHelper('exp_h', { mode: 'explicit', provider: 'codex-cli', model: 'gpt-6.1-sol' });
    await noteProviderFailure('codex-cli', 'quota');

    const offWoke = parse(await callTool('orch', 'wake_helper', { helper: 'exp_h' }));
    expect(offWoke).toMatchObject({ status: 'running', resumed: true });
    expect(offWoke.warning).toContain('hit its limit recently');
    expect(offWoke.warning).not.toContain('Smart routing is enabled');
    expect(offWoke.quotaWarning).toContain('hit its limit recently');

    running.delete('exp_h');
    mockGetPolicy.mockResolvedValue(autoPolicy);
    agents.set('orch', { ...agents.get('orch')!, orchestration: { orchestrate: true, autoHelpers: true } } as never);
    const onWoke = parse(await callTool('orch', 'wake_helper', { helper: 'exp_h' }));
    expect(onWoke).toMatchObject({ status: 'running', resumed: true });
    expect(onWoke.warning).toContain('explicit pin (codex-cli/gpt-6.1-sol)');
    expect(onWoke.warning).toContain('hit its limit recently');
    expect(onWoke.quotaWarning).toContain('hit its limit recently');
  });

  it('scopes quota warnings on wake to the pinned model pool', async () => {
    const now = Date.now();
    agyQuota = {
      kind: 'windows',
      windows: [
        { name: 'agy_bucket', group: 'Gemini', bucket: 'Weekly', window: 'weekly', usedPercent: 20, resetsAt: now + 86400_000, asOf: now },
        { name: 'agy_bucket', group: 'Claude', bucket: 'Weekly', window: 'weekly', usedPercent: 98, limitReached: true, resetsAt: now + 86400_000, asOf: now },
      ],
    };
    await readProviderQuota('antigravity-cli');
    pinnedHelper('gem_h', { mode: 'explicit', provider: 'antigravity-cli', model: 'gemini-4-neon-high' });
    pinnedHelper('cla_h', { mode: 'explicit', provider: 'antigravity-cli', model: 'claude-sonnet-4-6' });

    const gemWoke = parse(await callTool('orch', 'wake_helper', { helper: 'gem_h' }));
    expect(gemWoke.warning).toBeUndefined();
    expect(gemWoke.quotaWarning).toBeUndefined();

    const claWoke = parse(await callTool('orch', 'wake_helper', { helper: 'cla_h' }));
    expect(claWoke.warning).toContain('reached');
    expect(claWoke.quotaWarning).toContain('reached');
  });

  it('emits the non-blocking warning when calling wake_helper on an already-running pinned helper', async () => {
    mockGetPolicy.mockResolvedValue(autoPolicy);
    agents.set('orch', { ...agents.get('orch')!, orchestration: { orchestrate: true, autoHelpers: true } } as never);
    pinnedHelper('live_h', { mode: 'explicit', provider: 'codex-cli', model: 'gpt-6.1-sol' });
    await noteProviderFailure('codex-cli', 'quota');
    running.add('live_h');

    const res = parse(await callTool('orch', 'wake_helper', { helper: 'live_h', message: 'ping' }));
    expect(res).toMatchObject({ status: 'already_running', messageDelivered: true });
    expect(res.warning).toContain('explicit pin (codex-cli/gpt-6.1-sol)');
    expect(res.warning).toContain('hit its limit recently');
    expect(res.quotaWarning).toContain('hit its limit recently');
    expect(sent.get('live_h')?.[0]).toContain('ping');
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });

  it('emits no stale-pin warning for Auto-routed helpers or Scribes when Smart routing is on', async () => {
    mockGetPolicy.mockResolvedValue(autoPolicy);
    agents.set('orch', { ...agents.get('orch')!, orchestration: { orchestrate: true, autoHelpers: true } } as never);
    pinnedHelper('auto_h', { mode: 'auto', provider: 'codex-cli', model: 'gpt-6.1-sol' });
    pinnedHelper('scribe_h', { mode: 'explicit', provider: 'codex-cli', scribe: true });

    const autoWoke = parse(await callTool('orch', 'wake_helper', { helper: 'auto_h' }));
    expect(autoWoke).toMatchObject({ status: 'running' });
    expect(autoWoke.warning).toBeUndefined();
    expect(autoWoke.quotaWarning).toBeUndefined();

    const scribeWoke = parse(await callTool('orch', 'wake_helper', { helper: 'scribe_h' }));
    expect(scribeWoke).toMatchObject({ status: 'running' });
    expect(scribeWoke.warning).toBeUndefined();
    expect(scribeWoke.quotaWarning).toBeUndefined();
  });
});

describe('helpers in another project', () => {
  /** A ready helper of orch whose row is in FAR. */
  function farHelper(extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
    where.set('far', FAR);
    return addAgent({
      id: 'far', name: 'Far', parentAgentId: 'orch', parentProjectPath: PROJECT, disposable: true,
      branch: 'far/standby', worktreePath: path.join(FAR, '.clubhouse', 'agents', 'far'), ...extra,
    });
  }

  describe('start_helper with project', () => {
    it('refuses a helper in another project when the bridge can\'t run, creating nothing (#2610)', async () => {
      mockBridgeReady.mockRejectedValueOnce(new Error('port in use'));
      const result = await callTool('orch', 'start_helper', { name: 'api', task: 't', project: 'Far Away' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('couldn\'t report to you');
      expect(mockStartDurableCreation).not.toHaveBeenCalled();
    });

    it('creates and spawns the helper in the target project, with limits and launch from home', async () => {
      const creation = controllableCreation();
      const body = parse(await callTool('orch', 'start_helper', { name: 'api', task: 'Build it', project: 'Far Away' }));
      expect(body).toMatchObject({ state: 'starting', helperId: 'helper_api', project: 'Far Away', projectPath: FAR });
      expect(body.message).toContain('in Far Away');

      expect(mockCrossAllowed).toHaveBeenCalledWith(PROJECT, 'orch');
      expect(mockCheckLimit).toHaveBeenCalledWith(PROJECT, 'orch');
      const [createdIn, params, options] = mockStartDurableCreation.mock.calls[0];
      expect(createdIn).toBe(FAR);
      expect(params).toMatchObject({ name: 'api', parentAgentId: 'orch', parentProjectPath: PROJECT });
      expect(params).not.toHaveProperty('persona');
      expect(options).toMatchObject({ injectRequired: true });

      creation.ready('helper_api');
      await _settleHelperStartsForTesting();
      expect(mockResolveLaunch).toHaveBeenCalledWith(PROJECT, 'orch', expect.anything());
      expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
        agentId: 'helper_api', projectPath: FAR, cwd: path.join(FAR, '.clubhouse', 'agents', 'api'),
      }));
      expect(sent.get('orch')?.[0]).toContain('is ready');
    });

    it('takes the project by path, and treats the home project as same-project', async () => {
      controllableCreation();
      await callTool('orch', 'start_helper', { name: 'a', task: 't', project: FAR });
      expect(mockStartDurableCreation.mock.calls[0][0]).toBe(FAR);

      await callTool('orch', 'start_helper', { name: 'b', task: 't', project: 'home' });
      const [createdIn, params] = mockStartDurableCreation.mock.calls[1];
      expect(createdIn).toBe(PROJECT);
      expect(params.parentProjectPath).toBeUndefined();
      expect(mockCrossAllowed).toHaveBeenCalledTimes(1);
    });

    it('is refused while cross-project helpers are off', async () => {
      mockCrossAllowed.mockResolvedValue(false);
      const result = await callTool('orch', 'start_helper', { name: 'a', task: 't', project: 'far' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('Cross-project helpers are turned off for this agent.');
      expect(mockStartDurableCreation).not.toHaveBeenCalled();
    });

    it('is refused for an unknown project, a non-git target and the same repository', async () => {
      const unknown = await callTool('orch', 'start_helper', { name: 'a', task: 't', project: 'nowhere' });
      expect(unknown.content[0].text).toContain('"nowhere" is not a project in Clubhouse');

      gitDirs.set(FAR, null);
      const notGit = await callTool('orch', 'start_helper', { name: 'a', task: 't', project: 'far' });
      expect(notGit.content[0].text).toContain('Far Away is not a git repository');

      gitDirs.set(FAR, path.join(PROJECT, '.git'));
      const sameRepo = await callTool('orch', 'start_helper', { name: 'a', task: 't', project: 'far' });
      expect(sameRepo.content[0].text).toContain('same git repository');

      for (const r of [unknown, notGit, sameRepo]) expect(r.isError).toBe(true);
      expect(mockStartDurableCreation).not.toHaveBeenCalled();
    });

    it.each([['target', FAR, 'Far Away'], ['home project', PROJECT, 'your project']])(
      'is refused as unchecked, not as outside Git, when the %s Git probe fails (#6810)', async (_which, dir, name) => {
        failingGit.add(dir);
        try {
          const result = await callTool('orch', 'start_helper', { name: 'a', task: 't', project: 'far' });
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toContain(`Couldn't check ${name} with Git, so no helper was started.`);
          expect(result.content[0].text).not.toContain('not a git repository');
          expect(mockStartDurableCreation).not.toHaveBeenCalled();
        } finally {
          failingGit.clear();
        }
      });

    it('drops a persona before the creation in the other project', async () => {
      controllableCreation();
      const result = await callTool('orch', 'start_helper', { name: 'a', task: 't', project: 'far', persona: 'nope' });
      expect(result.isError).toBeFalsy();
      expect(parse(result).personaNote).toBe(HELPER_PERSONA_IGNORED);
      expect(mockStartDurableCreation.mock.calls[0][0]).toBe(FAR);
      expect(mockStartDurableCreation.mock.calls[0][1]).not.toHaveProperty('persona');
    });
  });

  describe('approvals', () => {
    beforeEach(() => {
      mockGetPolicy.mockResolvedValue({ orchestrate: true, access: 'same', control: 'ask-before-start', maxHelpers: 5 });
    });

    it('holds the start by the target\'s path, checked in the target, and starts it there on approval', async () => {
      const body = parse(await callTool('orch', 'start_helper', { name: 'api', task: 't', project: 'Far Away' }));
      expect(body.state).toBe('needs_approval');
      expect(mockCheckDurableCreation).toHaveBeenCalledWith(FAR, expect.objectContaining({ parentProjectPath: PROJECT }));
      const [request] = listStartRequests();
      expect(request).toMatchObject({ projectPath: PROJECT, args: { name: 'api', task: 't', project: FAR } });

      controllableCreation();
      expect(await approveHelperStart(PROJECT, request.requestId)).toMatchObject({ ok: true, helperId: 'helper_api' });
      expect(mockStartDurableCreation.mock.calls[0][0]).toBe(FAR);
    });

    it('re-checks the target on approval and leaves the request waiting when it is refused', async () => {
      const { requestId } = parse(await callTool('orch', 'start_helper', { name: 'api', task: 't', project: 'far' })) as { requestId: string };
      mockCrossAllowed.mockResolvedValue(false);
      const off = await approveHelperStart(PROJECT, requestId);
      expect(off.ok).toBe(false);
      expect(off.message).toContain('cross-project helpers are turned off');

      mockCrossAllowed.mockResolvedValue(true);
      projects.splice(1, 1);
      const removed = await approveHelperStart(PROJECT, requestId);
      expect(removed.ok).toBe(false);
      expect(removed.message).toContain('is not a project in Clubhouse');
      expect(listStartRequests().map((r) => r.requestId)).toEqual([requestId]);
      expect(mockStartDurableCreation).not.toHaveBeenCalled();
    });
  });

  it('lists helpers in every project with their project and worktree', async () => {
    farHelper();
    addAgent({ id: 'near', name: 'Near', parentAgentId: 'orch', worktreePath: worktreeOf('near') });
    const helpers = parse(await callTool('orch', 'list_helpers', {})).helpers as Array<Record<string, unknown>>;
    expect(helpers).toEqual(expect.arrayContaining([
      expect.objectContaining({ helperId: 'far', project: 'Far Away', worktreePath: path.join(FAR, '.clubhouse', 'agents', 'far') }),
      expect.objectContaining({ helperId: 'near', project: 'home', worktreePath: worktreeOf('near') }),
    ]));
  });

  it('sleeps and wakes a helper in its own project, with the access from home', async () => {
    farHelper({ lastSessionId: 'sess-far', pendingTask: 'Do it' });
    running.add('far');
    await callTool('orch', 'sleep_helper', { helper: 'Far' });
    expect(mockKillAgent).toHaveBeenCalledWith('far', FAR, 'claude-code', 'agent_tool', { by: 'Orch', waitForExit: true });

    const woke = parse(await callTool('orch', 'wake_helper', { helper: 'far', message: 'go' }));
    expect(woke).toMatchObject({ status: 'running', resumed: true, taskDelivered: true });
    expect(mockResolveLaunch).toHaveBeenCalledWith(PROJECT, 'orch', expect.anything());
    expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'far', projectPath: FAR, cwd: path.join(FAR, '.clubhouse', 'agents', 'far') }));
    expect(agents.get('far')?.pendingTask).toBeUndefined();
  });

  it('a helper in another project reaches its parent with message_parent', async () => {
    farHelper();
    agentRegistry.register('far', { projectPath: FAR, orchestrator: 'claude-code', runtime: 'chat' });
    setMcpCaller('far', FAR, { parentAgentId: 'orch' });
    const result = await callTool('far', 'message_parent', { text: 'done' });
    expect(result.isError).toBeFalsy();
    expect(sent.get('orch')?.[0]).toContain('[FROM HELPER:Far (far)] done');
  });

  describe('list_projects', () => {
    it('gives the Dispatcher every other computer\'s projects with their age, reachable or not; a read for another computer gets only its own (#4011)', async () => {
      markDispatcher('orch', true);
      const stale = { connection: 'disconnected', snapshot: { source: 'cached', as_of: null, age_seconds: null } };
      const computers = vi.spyOn(remoteSnapshots, 'cachedComputers').mockReturnValue([
        { machine: { fingerprint: 'aa', name: 'Mini' }, freshness: stale, data: null },
        { machine: { fingerprint: 'bb', name: 'Studio' }, freshness: { connection: 'connected', snapshot: { source: 'connected', as_of: 'then', age_seconds: 4 } },
          data: { projects: [{ id: 'p1', name: 'atlas', displayName: 'Atlas', path: '/far/atlas' }] } as never },
      ]);
      try {
        const body = parse(await callTool('orch', 'list_projects', {}));
        expect(body.other_computers).toEqual([
          { machine: { fingerprint: 'aa', name: 'Mini' }, ...stale, projects: null },
          { machine: { fingerprint: 'bb', name: 'Studio' }, connection: 'connected', snapshot: { source: 'connected', as_of: 'then', age_seconds: 4 }, projects: [{ id: 'p1', name: 'Atlas', path: '/far/atlas' }] },
        ]);
        vi.spyOn(remoteProjectReads, 'currentRemoteCaller').mockReturnValueOnce({ agentId: 'theirs', machineId: 'bb' } as never);
        expect(parse(await callTool('orch', 'list_projects', {}))).not.toHaveProperty('other_computers');
      } finally { computers.mockRestore(); markDispatcher('orch', false); }
    });

    it('is listed and callable only with the cross-project gate open', async () => {
      expect(getScopedToolList('orch').map((t) => t.name)).not.toContain('list_projects');
      const refused = await callTool('orch', 'list_projects', {});
      expect(refused.isError).toBe(true);

      setOrchestrationEnabled('orch', true, { crossProject: true });
      expect(getScopedToolList('orch').map((t) => t.name)).toContain('list_projects');
    });

    it.each(['nonce', 'group', 'grant'])('uses the normal list_projects entry and retires original sender %s authority', async change => {
      setOrchestrationEnabled('orch', true, { crossProject: true });
      const forward = vi.spyOn(remoteProjectReads, 'forwardProjectRead').mockImplementationOnce(async (callerId, machine, authorize) => {
        expect(callerId).toBe('orch'); expect(machine).toBe('Studio'); expect(authorize()).toBe(true);
        if (change === 'nonce') agentRegistry.get('orch')!.nonce = 'replacement';
        if (change === 'group') setOrchestrationEnabled('orch', false);
        if (change === 'grant') vi.spyOn(recipientGrantStore, 'getAgentGrantChanges').mockReturnValue({ changes: [{ action: 'project.read', target: { kind: 'project', project: 'any' }, mode: 'off' }] });
        expect(authorize()).toBe(false);
        return { content: [{ type: 'text', text: '{"projects":[],"hiddenCount":1}' }] };
      });
      expect(parse(await callTool('orch', 'list_projects', { machine: 'Studio' }))).toEqual({ projects: [], hiddenCount: 1 });
      expect(forward).toHaveBeenCalledOnce();
    });
    /** Actual callTool + approvedCall ALS + source handle store; only peer/transport leaves are inert. */
    async function sourceReadFixture() {
      const peers = await import('../../annex-peers'), identity = await import('../../annex-identity');
      const membership = await import('../../annex-network-membership'), grants = await import('../../grant-requests');
      grants._resetGrantRequestsForTesting();
      const machine = Array(16).fill('bb').join(':');
      let localMachine = Array(16).fill('aa').join(':');
      let aliasMode = 'original';
      let grantRevision = 'original-grant';
      let epoch = 'recipient-publication', revision = false, mode: 'ask' | 'allow' | 'off' = 'ask';
      const peer = () => ({ fingerprint: machine, publicKey: 'synthetic', alias: 'Studio', role: 'member' as const, kind: 'desktop' as const, pairingId: epoch, tlsCertificateFingerprint: 'pin', pairedAt: 'original', lastSeen: '', icon: 'computer', color: 'indigo' });
      const spies = [vi.spyOn(recipientGrantStore, 'getAgentGrantRevision').mockImplementation(() => grantRevision), vi.spyOn(peers, 'listPeers').mockImplementation(() => [ { ...peer(), alias: aliasMode === 'reassigned' ? 'Renamed' : 'Studio' }, ...(aliasMode === 'original' ? [] : [{ ...peer(), fingerprint: Array(16).fill('cc').join(':'), alias: 'Studio' }]) ]),
        vi.spyOn(identity, 'getIdentity').mockImplementation(() => ({ fingerprint: localMachine, publicKey: 'synthetic', privateKey: 'synthetic', createdAt: '' })),
        vi.spyOn(membership, 'ownPairing').mockReturnValue({ id: 'source-publication', joinedAt: '' }),
        vi.spyOn(recipientGrantStore, 'getAgentGrantChanges').mockImplementation(() => ({ changes: [
          { action: 'project.read' as const, target: { kind: 'project' as const, project: 'any' as const }, mode },
          ...(revision ? [{ action: 'agent.read' as const, target: { kind: 'any' as const }, mode: 'ask' as const }] : []),
        ] }))];
      const handle = { operationId: 'original-operation', requestId: 'recipient-approval', expiresAt: new Date(Date.now() + 60_000).toISOString() };
      const pending = { content: [{ type: 'text' as const, text: JSON.stringify({ machine: { fingerprint: machine }, projects: [], hiddenCount: 1, access: { approvals: [handle], approvalRequested: true } }) }] };
      const get = vi.fn<NonNullable<remoteProjectReads.AgentCallTransport['readProjectCatalog']>>().mockResolvedValueOnce({ status: 200, body: { result: pending } })
        .mockResolvedValue({ status: 200, body: { result: { content: [{ type: 'text', text: '{"projects":[{"name":"PRIVATE-ROW"}],"access":{"approvals":[],"followUp":{"status":"consumed"}}}' }] } } });
      const post = vi.fn(async () => { throw new Error('No synthetic mutations'); });
      let file: import('../../annex-delivery-store').DeliveryFile = { version: 1, inbox: [], outbox: [], deliveries: [] };
      const stop = remoteProjectReads.startAgentCalls({ transport: { connected: () => true, readProjectCatalog: get, post, supportsDurableDelivery: async () => false, machineName: () => 'Studio', onConnected: () => () => {} },
        runTool: async () => { throw new Error('No synthetic agent execution'); }, describeLocalAgent: async () => undefined,
        deliveryStore: { get: () => structuredClone(file), update: async mutate => { const next = structuredClone(file); mutate(next); file = next; }, clearForTesting: async () => {} } });
      setOrchestrationEnabled('orch', true, { crossProject: true });
      const initial = { machine: 'Studio' }, follow = { machine, operationId: handle.operationId, requestId: handle.requestId };
      async function admitted(args: Record<string, unknown>) {
        const before = get.mock.calls.length;
        expect((await callTool('orch', 'list_projects', args)).isError).toBe(true);
        expect(get).toHaveBeenCalledTimes(before);
        const waiting = grants.listGrantRequests().filter(request => request.agentId === 'orch'); expect(waiting).toHaveLength(1);
        expect(grants.takeGrantRequest(waiting[0].requestId, true)).not.toBeNull(); // in-memory answer only
        return callTool('orch', 'list_projects', args);
      }
      return { initial, follow, get, post, grants, admitted, alias: (next: string) => { aliasMode = next; }, mode: (next: typeof mode) => { mode = next; },
        retireGrant: () => { revision = true; }, renewGrant: () => { grantRevision = 'replacement-grant-with-equal-policy'; }, retireEpoch: () => { epoch = 'replacement'; }, retireHost: () => { localMachine = Array(16).fill('cc').join(':'); },
        close: () => { stop(); grants._resetGrantRequestsForTesting(); for (const spy of spies) spy.mockRestore(); } };
    }
    it('preserves the identical ordinary Ask record and one-shot behavior for a global tool without the hook', async () => {
      const fixture = await sourceReadFixture();
      const { registerGlobalTool } = await import('../tool-registry');
      const handler = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ordinary done' }] }));
      const args = { reason: 'ordinary reason' };
      registerGlobalTool('ordinary_ask', { description: 'Ordinary tool', inputSchema: { type: 'object' } }, handler,
        { grant: { actions: ['project.read'], target: 'all_projects' } });
      try {
        expect((await callTool('orch', 'ordinary_ask', args)).isError).toBe(true);
        const [request] = fixture.grants.listGrantRequests();
        expect(fixture.grants.listGrantRequests()).toHaveLength(1);
        expect(request).toEqual({ requestId: expect.any(String), createdAt: expect.any(String), expiresAt: expect.any(String),
          kind: 'call', agentId: 'orch', agentName: 'Orch', projectPath: PROJECT, actions: ['project.read'], where: 'projects',
          toolName: 'ordinary_ask', details: JSON.stringify(args, null, 2), argumentsText: JSON.stringify(args, null, 2), reason: args.reason });
        expect(handler).not.toHaveBeenCalled(); fixture.grants.takeGrantRequest(request.requestId, true);
        expect(await callTool('orch', 'ordinary_ask', args)).toEqual({ content: [{ type: 'text', text: 'ordinary done' }] });
        expect(handler).toHaveBeenCalledOnce(); expect(fixture.grants.listGrantRequests()).toEqual([]);
        expect(fixture.get).not.toHaveBeenCalled(); expect(fixture.post).not.toHaveBeenCalled();
      } finally { fixture.close(); }
    });
    it.each(['reassigned', 'ambiguous'])('refuses the original %s alias before Ask while the original fingerprint still works', async scenario => {
      const fixture = await sourceReadFixture();
      try {
        expect(parse(await fixture.admitted(fixture.initial))).toMatchObject({ machine: { fingerprint: fixture.follow.machine } }); fixture.alias(scenario);
        expect((await callTool('orch', 'list_projects', { ...fixture.follow, machine: 'Studio' })).isError).toBe(true);
        expect(fixture.grants.listGrantRequests()).toEqual([]); expect(fixture.get).toHaveBeenCalledOnce();
        expect(parse(await fixture.admitted(fixture.follow))).toMatchObject({ projects: [{ name: 'PRIVATE-ROW' }] });
        expect(fixture.get).toHaveBeenCalledTimes(2); expect(fixture.grants.listGrantRequests()).toEqual([]);
      } finally { fixture.close(); }
    });
    it.each(['description-retire', 'name-retire', 'description-consume', 'name-consume'])('does not enqueue after deferred %s preparation retires or spends a live handle', async scenario => {
      const fixture = await sourceReadFixture();
      const { describeCallsForAsk } = await import('../ask-first');
      const config = await import('../../agent-config'); let release!: () => void, calls = 0;
      let restoreName: (() => void) | undefined;
      try {
        await fixture.admitted(fixture.initial);
        if (scenario.startsWith('description')) describeCallsForAsk('list_projects', () => calls++ === 0 ? new Promise(resolve => { release = () => resolve(undefined); }) : undefined);
        else { const spy = vi.spyOn(config, 'getDurableConfig').mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(agents.get('orch')!); })); restoreName = () => spy.mockRestore(); }
        const waiting = callTool('orch', 'list_projects', fixture.follow);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        if (scenario.endsWith('retire')) fixture.renewGrant();
        else expect(parse(await fixture.admitted(fixture.follow))).toMatchObject({ projects: [{ name: 'PRIVATE-ROW' }] });
        const reads = fixture.get.mock.calls.length;
        expect(fixture.grants.listGrantRequests()).toEqual([]);
        release(); const result = await waiting;
        expect(result.isError).toBe(true); expect(fixture.grants.listGrantRequests()).toEqual([]);
        expect(fixture.get).toHaveBeenCalledTimes(reads); expect(fixture.post).not.toHaveBeenCalled();
      } finally { describeCallsForAsk('list_projects', () => undefined); restoreName?.(); fixture.close(); }
    });
    it('requires a newly approved local call and retains the original approved-call ALS through the recipient human wait', async () => {
      const fixture = await sourceReadFixture();
      try {
        expect(parse(await fixture.admitted(fixture.initial))).toMatchObject({ projects: [], access: { approvalRequested: true } });
        expect(parse(await fixture.admitted(fixture.follow))).toMatchObject({ projects: [{ name: 'PRIVATE-ROW' }] });
        expect(fixture.get).toHaveBeenCalledTimes(2);
        expect(fixture.get.mock.calls[1][1]).toMatchObject({ epoch: { sender: 'source-publication', receiver: 'recipient-publication' }, followUp: { operationId: fixture.follow.operationId, requestId: fixture.follow.requestId } });
        expect(fixture.grants.listGrantRequests()).toEqual([]); expect(fixture.post).not.toHaveBeenCalled();
      } finally { fixture.close(); }
    });
    it.each(['caller', 'grant', 'grant-revision', 'epoch', 'host'])('refuses before a new local prompt if original %s retires', async retirement => {
      const fixture = await sourceReadFixture();
      try {
        await fixture.admitted(fixture.initial);
        if (retirement === 'caller') agentRegistry.get('orch')!.nonce = 'new-caller';
        if (retirement === 'grant') fixture.retireGrant();
        if (retirement === 'grant-revision') fixture.renewGrant();
        if (retirement === 'epoch') fixture.retireEpoch();
        if (retirement === 'host') fixture.retireHost();
        const result = await callTool('orch', 'list_projects', fixture.follow);
        expect(fixture.grants.listGrantRequests()).toEqual([]);
        expect(result.isError).toBe(true); expect(JSON.stringify(result)).not.toContain('PRIVATE-ROW');
        expect(fixture.get).toHaveBeenCalledOnce(); expect(fixture.post).not.toHaveBeenCalled();
      } finally { fixture.close(); }
    });
    it('never creates another local approval or read after the recipient consumes a handle but its reply is lost', async () => {
      const fixture = await sourceReadFixture();
      try {
        await fixture.admitted(fixture.initial);
        fixture.get.mockRejectedValueOnce(new Error('synthetic reply lost after recipient consumption'));
        const lost = await fixture.admitted(fixture.follow);
        expect(lost.isError).toBe(true); expect(JSON.stringify(lost)).not.toContain('PRIVATE-ROW');
        expect(fixture.get).toHaveBeenCalledTimes(2); expect(fixture.grants.listGrantRequests()).toEqual([]);
        expect((await callTool('orch', 'list_projects', fixture.follow)).isError).toBe(true);
        expect(fixture.grants.listGrantRequests()).toEqual([]); expect(fixture.get).toHaveBeenCalledTimes(2);
        expect(fixture.post).not.toHaveBeenCalled();
      } finally { fixture.close(); }
    });
    it('loses an explicitly answered reply with both actual local and recipient Ask queues, then refuses the consumed handle without either queue changing', async () => {
      const fixture = await sourceReadFixture();
      const { ProjectReadApprovalStore } = await import('../../annex-project-read-approval');
      const { authorizeRemoteGrant } = await import('../../remote-grant-approval');
      const port = vi.fn(authorizeRemoteGrant), store = new ProjectReadApprovalStore(port);
      const scope = { machine: Array(16).fill('aa').join(':'), callerId: 'orch', epoch: { sender: 'source-publication', receiver: 'recipient-publication' } };
      const project = { id: 'recipient-private', path: '/recipient/private-one-project', name: 'PRIVATE-ROW' };
      fixture.get.mockReset().mockImplementationOnce(async () => {
        const handle = (await store.begin({ ...scope, project, assertAuthorized: () => {} }))!;
        Object.assign(fixture.follow, { operationId: handle.operationId, requestId: handle.requestId });
        return { status: 200, body: { result: { content: [{ type: 'text', text: JSON.stringify({ machine: { fingerprint: fixture.follow.machine }, projects: [], access: { approvals: [handle] } }) }] } } };
      }).mockImplementationOnce(async () => {
        expect((await store.resume(scope, fixture.follow, project, () => {})).allowed).toBe(true);
        throw new Error('synthetic loss after actual one-shot recipient answer consumption');
      });
      try {
        await fixture.admitted(fixture.initial);
        const pending = fixture.grants.listGrantRequests(); expect(pending).toHaveLength(1); expect(pending[0].agentId).toBe('__app__');
        fixture.grants.takeGrantRequest(pending[0].requestId, true);
        expect((await fixture.admitted(fixture.follow)).isError).toBe(true);
        expect(fixture.grants.listGrantRequests()).toEqual([]); expect(port).toHaveBeenCalledTimes(2);
        expect((await callTool('orch', 'list_projects', fixture.follow)).isError).toBe(true);
        expect(fixture.grants.listGrantRequests()).toEqual([]); expect(port).toHaveBeenCalledTimes(2);
        expect(fixture.get).toHaveBeenCalledTimes(2); expect(fixture.post).not.toHaveBeenCalled();
        expect(store.target(scope, fixture.follow)).toBeUndefined();
      } finally { fixture.close(); }
    });
    it.each(['unknown', 'wrong-owner', 'wrong-host'])('refuses an %s follow-up before either a local prompt or network probe', async invalid => {
      const fixture = await sourceReadFixture();
      try {
        await fixture.admitted(fixture.initial);
        const args = { ...fixture.follow }; let caller = 'orch';
        if (invalid === 'unknown') args.requestId = 'unknown-request';
        if (invalid === 'wrong-host') args.machine = 'another-host';
        if (invalid === 'wrong-owner') { addAgent({ id: 'other' }); runAgent('other', true); setOrchestrationEnabled('other', true, { crossProject: true }); caller = 'other'; }
        expect((await callTool(caller, 'list_projects', args)).isError).toBe(true);
        expect(fixture.grants.listGrantRequests()).toEqual([]); expect(fixture.get).toHaveBeenCalledOnce();
        expect(fixture.post).not.toHaveBeenCalled();
      } finally { fixture.close(); }
    });
    it('withholds a valid original handle when the fresh caller has no current project.read permission', async () => {
      const fixture = await sourceReadFixture();
      try {
        await fixture.admitted(fixture.initial); fixture.mode('off');
        expect((await callTool('orch', 'list_projects', fixture.follow)).isError).toBe(true);
        expect(fixture.get).toHaveBeenCalledOnce(); expect(fixture.grants.listGrantRequests()).toEqual([]);
      } finally { fixture.close(); }
    });
    it('never substitutes the local project list for an invalid remote selection', async () => {
      setOrchestrationEnabled('orch', true, { crossProject: true });
      const forward = vi.spyOn(remoteProjectReads, 'forwardProjectRead');
      const result = await callTool('orch', 'list_projects', { machine: ' ' });
      expect(result.isError).toBe(true); expect(JSON.stringify(result)).not.toContain(PROJECT);
      expect(forward).not.toHaveBeenCalled();
    });
    it('retains the source group gate before any remote read transport', async () => {
      const forward = vi.spyOn(remoteProjectReads, 'forwardProjectRead');
      expect((await callTool('orch', 'list_projects', { machine: 'Studio' })).isError).toBe(true);
      expect(forward).not.toHaveBeenCalled();
    });

    it('lists each project with its default branch, no personas, and marks the caller\'s', async () => {
      setOrchestrationEnabled('orch', true, { crossProject: true });
      const same = path.join(path.sep, 'tmp', 'project-wt');
      const plain = path.join(path.sep, 'tmp', 'plain-folder');
      projects.push({ id: 'proj_wt', name: 'wt', path: same }, { id: 'proj_plain', name: 'plain', path: plain });
      gitDirs.set(same, path.join(PROJECT, '.git'));
      gitDirs.set(plain, null);

      const body = parse(await callTool('orch', 'list_projects', {}));
      expect(body.projects).toEqual([
        { name: 'home', path: PROJECT, defaultBranch: 'main', yours: true },
        { name: 'Far Away', path: FAR, defaultBranch: 'main' },
        { name: 'wt', path: same, defaultBranch: 'main', sameRepository: true },
        { name: 'plain', path: plain, defaultBranch: null, notGit: true },
      ]);
    });
  });
});

/**
 * The approval setting can change
 * between the control decision and the creation. The start is held at its
 * first launch resolution, which runs under the start lock after the control
 * read. The setting changes there, as setControlRow would through
 * setOrchestrationPolicy, which takes withAgentLock rather than the start lock.
 */
describe('start_helper when the approval setting changes after the control decision', () => {
  const HANDS_OFF = { orchestrate: true, access: 'same', control: 'hands-off', maxHelpers: 5 } as const;

  /** Hold the first launch resolution of the start; the default implementation runs afterwards. */
  function holdLaunch() {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached: () => void = () => undefined;
    const atHold = new Promise<void>((resolve) => { reached = resolve; });
    const fallback = mockResolveLaunch.getMockImplementation()!;
    mockResolveLaunch.mockImplementationOnce(async (...args: unknown[]) => { reached(); await gate; return fallback(...(args as Parameters<typeof fallback>)); });
    return { atHold, release: () => release() };
  }

  async function changeWhileHeld(change: () => Promise<void> | void) {
    mockGetPolicy.mockResolvedValue(HANDS_OFF);
    controllableCreation();
    const hold = holdLaunch();
    const call = callTool('orch', 'start_helper', { name: 'h', task: 't' });
    await hold.atHold;
    // The control decision is already made: the policy was read, nothing was created yet.
    expect(mockGetPolicy).toHaveBeenCalled();
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    const policyReads = mockGetPolicy.mock.calls.length;
    await change();
    hold.release();
    const result = await call;
    return { result, policyReadsAfterHold: mockGetPolicy.mock.calls.length - policyReads };
  }

  it('a policy write can land while the start waits, and the start re-checks under the policy lock', async () => {
    const { withAgentLock } = await import('../../orchestration-policy');
    mockGetPolicy.mockResolvedValue(HANDS_OFF);
    controllableCreation();
    const hold = holdLaunch();
    const call = callTool('orch', 'start_helper', { name: 'h', task: 't' });
    await hold.atHold;
    // The writer's lock is free while the start waits; the write lands, as setControlRow's would.
    await withAgentLock(PROJECT, 'orch', async () => { mockGetPolicy.mockResolvedValue({ ...HANDS_OFF, control: 'ask-before-start' }); });
    hold.release();
    expect(parse(await call)).toMatchObject({ state: 'needs_approval' });
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  /** Hold the creation in its preflight (before its first record); `atPreflight` resolves once it is there. */
  function holdPreflight() {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached: () => void = () => undefined;
    const atPreflight = new Promise<void>((resolve) => { reached = resolve; });
    controllableCreation({ preflight: async () => { reached(); await gate; } });
    return { atPreflight, release: () => release() };
  }
  /** A policy write as setOrchestrationPolicy makes it: the stored policy in the agent cache, then the gate. */
  function storePolicy(policy: { orchestrate: boolean; control: 'hands-off' | 'ask-before-start' | 'ask-everything' }) {
    cachedPeek.set('orch', { ...agents.get('orch')!, orchestration: { orchestrate: policy.orchestrate, control: policy.control } });
    mockGetPolicy.mockResolvedValue({ ...HANDS_OFF, ...policy });
    setOrchestrationEnabled('orch', policy.orchestrate, { control: policy.control });
  }

  it('a policy write during a held creation preflight is not blocked, and the creation then refuses with no record', async () => {
    const { withAgentLock } = await import('../../orchestration-policy');
    mockGetPolicy.mockResolvedValue(HANDS_OFF);
    const hold = holdPreflight();
    const call = callTool('orch', 'start_helper', { name: 'h', task: 't' });
    await hold.atPreflight;
    // The creation is stalled before its first record; the writer's lock is free and the write completes.
    let written = false;
    await withAgentLock(PROJECT, 'orch', async () => { storePolicy({ orchestrate: true, control: 'ask-before-start' }); }).then(() => { written = true; });
    expect(written).toBe(true);
    hold.release();
    expect(parse(await call)).toMatchObject({ state: 'needs_approval' });
    expect(agents.has('helper_h')).toBe(false);
    expect(listStartRequests()).toHaveLength(1);
  });

  it('turning orchestration off during a held creation preflight completes, and no record is made', async () => {
    const { withAgentLock } = await import('../../orchestration-policy');
    mockGetPolicy.mockResolvedValue(HANDS_OFF);
    const hold = holdPreflight();
    const call = callTool('orch', 'start_helper', { name: 'h', task: 't' });
    await hold.atPreflight;
    await withAgentLock(PROJECT, 'orch', async () => { storePolicy({ orchestrate: false, control: 'hands-off' }); });
    hold.release();
    expect((await call).isError).toBe(true);
    expect(agents.has('helper_h')).toBe(false);
  });

  it('the orchestrator stops (untrack, no policy lock) during the creation preflight: no record', async () => {
    mockGetPolicy.mockResolvedValue(HANDS_OFF);
    const hold = holdPreflight();
    const call = callTool('orch', 'start_helper', { name: 'h', task: 't' });
    await hold.atPreflight;
    agentRegistry.untrack('orch');
    hold.release();
    expect((await call).isError).toBe(true);
    expect(agents.has('helper_h')).toBe(false);
  });

  it('approved, then the orchestrator stops during the creation preflight: no record', async () => {
    mockGetPolicy.mockResolvedValue({ ...HANDS_OFF, control: 'ask-before-start' });
    expect(parse(await callTool('orch', 'start_helper', { name: 'h', task: 't' }))).toMatchObject({ state: 'needs_approval' });
    const [request] = listStartRequests();
    const hold = holdPreflight();
    const approving = approveHelperStart(PROJECT, request.requestId);
    await hold.atPreflight;
    agentRegistry.untrack('orch');
    hold.release();
    expect((await approving).ok).toBe(false);
    expect(agents.has('helper_h')).toBe(false);
  });

  it('approved, then Ask first changes level during the preflight: the approval still answers it, one record', async () => {
    mockGetPolicy.mockResolvedValue({ ...HANDS_OFF, control: 'ask-before-start' });
    expect(parse(await callTool('orch', 'start_helper', { name: 'h', task: 't' }))).toMatchObject({ state: 'needs_approval' });
    const [request] = listStartRequests();
    const hold = holdPreflight();
    const approving = approveHelperStart(PROJECT, request.requestId);
    await hold.atPreflight;
    storePolicy({ orchestrate: true, control: 'ask-everything' });
    hold.release();
    expect((await approving).ok).toBe(true);
    expect(agents.has('helper_h')).toBe(true);
  });

  it('control: a steady hands-off start with a preflight makes exactly one record', async () => {
    mockGetPolicy.mockResolvedValue(HANDS_OFF);
    const hold = holdPreflight();
    const call = callTool('orch', 'start_helper', { name: 'h', task: 't' });
    await hold.atPreflight;
    hold.release();
    expect((await call).isError).toBeFalsy();
    expect(agents.has('helper_h')).toBe(true);
  });

  it('Allow then Ask first (ask-before-start): creates nothing and asks the user', async () => {
    const { result } = await changeWhileHeld(() => { mockGetPolicy.mockResolvedValue({ ...HANDS_OFF, control: 'ask-before-start' }); });
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(parse(result)).toMatchObject({ state: 'needs_approval' });
    expect(listStartRequests()).toHaveLength(1);
  });

  it('Allow then Ask first (ask-everything): creates nothing and asks the user', async () => {
    const { result } = await changeWhileHeld(() => { mockGetPolicy.mockResolvedValue({ ...HANDS_OFF, control: 'ask-everything' }); });
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(parse(result)).toMatchObject({ state: 'needs_approval' });
  });

  it('Allow then orchestration off (the Off/revoke of starting helpers): creates nothing', async () => {
    const { result } = await changeWhileHeld(() => {
      mockGetPolicy.mockResolvedValue({ ...HANDS_OFF, orchestrate: false });
      setOrchestrationEnabled('orch', false);
    });
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
  });

  it('the orchestration gate alone closing while the start waits: creates nothing', async () => {
    const { result } = await changeWhileHeld(() => { setOrchestrationEnabled('orch', false); });
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
  });

  /** A held start the user approves; the approved run is held at its launch resolution while the setting changes. */
  async function approvedThen(change: () => Promise<void> | void) {
    mockGetPolicy.mockResolvedValue({ ...HANDS_OFF, control: 'ask-before-start' });
    expect(parse(await callTool('orch', 'start_helper', { name: 'h', task: 't' }))).toMatchObject({ state: 'needs_approval' });
    const [request] = listStartRequests();
    controllableCreation();
    const hold = holdLaunch();
    const approving = approveHelperStart(PROJECT, request.requestId);
    await hold.atHold;
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    await change();
    hold.release();
    return approving;
  }

  it('approved, then orchestration off before creation: refused, nothing created', async () => {
    const outcome = await approvedThen(() => {
      mockGetPolicy.mockResolvedValue({ ...HANDS_OFF, control: 'ask-before-start', orchestrate: false });
      setOrchestrationEnabled('orch', false);
    });
    expect(outcome.ok).toBe(false);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(listStartRequests()).toHaveLength(0);
  });

  it('approved, then the gate revoked before creation: refused, nothing created', async () => {
    const outcome = await approvedThen(() => { setOrchestrationEnabled('orch', false); });
    expect(outcome.ok).toBe(false);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('approved, then the setting changes between Ask first levels: the approval still answers it, one creation', async () => {
    const outcome = await approvedThen(() => { mockGetPolicy.mockResolvedValue({ ...HANDS_OFF, control: 'ask-everything' }); });
    expect(outcome.ok).toBe(true);
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
  });

  // Steady settings.
  it('control: steady hands-off creates exactly one helper', async () => {
    const { result } = await changeWhileHeld(() => undefined);
    expect(result.isError).toBeFalsy();
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
  });

  it('control: ask-before-start at the decision creates nothing and records one request', async () => {
    mockGetPolicy.mockResolvedValue({ ...HANDS_OFF, control: 'ask-before-start' });
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    expect(parse(result)).toMatchObject({ state: 'needs_approval' });
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(listStartRequests()).toHaveLength(1);
  });

  it('control: orchestration off before the call creates nothing', async () => {
    setOrchestrationEnabled('orch', false);
    const result = await callTool('orch', 'start_helper', { name: 'h', task: 't' });
    expect(result.isError).toBe(true);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });
});

/**
 * The Dispatcher's own "agent.create on my helpers" permission: Ask first
 * asks in Needs you for each start, Allow starts with no prompt, Off starts
 * nothing. The permission is set through the grant store's reads (spied), as
 * a person's change through setAgentGrant would leave it.
 */
describe('start_helper and the Dispatcher\'s agent.create on my helpers', () => {
  const HANDS_OFF = { orchestrate: true, access: 'same', control: 'hands-off', maxHelpers: 5 } as const;
  type RowMode = 'absent' | 'allow' | 'ask' | 'off';
  /** `absent`: no saved change for the row (its default stands). `allow`: a saved Allow. */
  const row = { mode: 'absent' as RowMode, revision: 'rev-1', extra: [] as object[], other: [] as object[], template: [] as object[] };
  const setRow = (mode: RowMode) => { row.mode = mode; row.revision = `rev-${Math.random()}`; };
  const rowChange = (mode: 'allow' | 'ask' | 'off') => ({ action: 'agent.create', target: { kind: 'my_helpers' }, mode, by: 'user', at: 't' });
  let spies: Array<{ mockRestore: () => void }> = [];

  beforeEach(() => {
    row.mode = 'absent';
    row.revision = 'rev-1';
    row.extra = [];
    row.other = [];
    row.template = [];
    markDispatcher('orch', true);
    mockGetPolicy.mockResolvedValue(HANDS_OFF);
    spies = [
      vi.spyOn(recipientGrantStore, 'getAgentGrantChanges').mockImplementation((id: string) => {
        if (id !== 'orch') return (row.other.length ? { changes: row.other } : undefined) as never;
        const changes = [...row.extra, ...(row.mode === 'absent' ? [] : [rowChange(row.mode)])];
        return (changes.length || row.template.length ? { changes, ...(row.template.length && { template: row.template }) } : undefined) as never;
      }),
      vi.spyOn(recipientGrantStore, 'getAgentGrantRevision').mockImplementation((id: string) => (id === 'orch' ? row.revision : 'legacy')),
    ];
  });
  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    markDispatcher('orch', false);
  });

  function holdLaunch() {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached: () => void = () => undefined;
    const atHold = new Promise<void>((resolve) => { reached = resolve; });
    const fallback = mockResolveLaunch.getMockImplementation()!;
    mockResolveLaunch.mockImplementationOnce(async (...args: unknown[]) => { reached(); await gate; return fallback(...(args as Parameters<typeof fallback>)); });
    return { atHold, release: () => release() };
  }
  const start = () => callTool('orch', 'start_helper', { name: 'h', task: 't' });

  it('steady Allow: one helper, no request', async () => {
    controllableCreation();
    const result = await start();
    expect(result.isError).toBeFalsy();
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
    expect(listStartRequests()).toHaveLength(0);
  });

  it('Ask first at the decision: nothing created, one request in Needs you', async () => {
    setRow('ask');
    controllableCreation();
    expect(parse(await start())).toMatchObject({ state: 'needs_approval', control: 'ask-before-start' });
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(listStartRequests()).toHaveLength(1);
  });

  it('Off at the decision: refused, nothing created, nothing asked', async () => {
    setRow('off');
    controllableCreation();
    expect((await start()).isError).toBe(true);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(listStartRequests()).toHaveLength(0);
  });

  for (const [label, mode] of [['Allow then Ask first', 'ask'], ['Allow then Off', 'off']] as const) {
    it(`${label} between the decision and the creation: nothing created`, async () => {
      controllableCreation();
      const hold = holdLaunch();
      const call = start();
      await hold.atHold;
      expect(mockStartDurableCreation).not.toHaveBeenCalled();
      setRow(mode);
      hold.release();
      const result = await call;
      expect(mockStartDurableCreation).not.toHaveBeenCalled();
      if (mode === 'ask') {
        expect(parse(result)).toMatchObject({ state: 'needs_approval' });
        expect(listStartRequests()).toHaveLength(1);
      } else {
        expect(result.isError).toBe(true);
        expect(listStartRequests()).toHaveLength(0);
      }
    });
  }

  /** Ask first, a held start, and the person's approval held at its launch resolution while `change` runs. */
  async function approvedThen(change: () => void) {
    setRow('ask');
    expect(parse(await start())).toMatchObject({ state: 'needs_approval' });
    const [request] = listStartRequests();
    controllableCreation();
    const hold = holdLaunch();
    const approving = approveHelperStart(PROJECT, request.requestId);
    await hold.atHold;
    change();
    hold.release();
    return approving;
  }

  it('approved under a steady Ask first: exactly one helper', async () => {
    const outcome = await approvedThen(() => undefined);
    expect(outcome.ok).toBe(true);
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
  });

  it('approved, then the permission is saved again (a new grant revision): refused, nothing created', async () => {
    const outcome = await approvedThen(() => setRow('ask'));
    expect(outcome.ok).toBe(false);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('approved, then one-time approvals are dropped (a new approval version): refused, nothing created', async () => {
    const outcome = await approvedThen(() => dropCallApprovalsFor('orch'));
    expect(outcome.ok).toBe(false);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('approved, then Off: refused, nothing created', async () => {
    const outcome = await approvedThen(() => setRow('off'));
    expect(outcome.ok).toBe(false);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('the permission changed between the request and the answer: refused, nothing created', async () => {
    setRow('ask');
    expect(parse(await start())).toMatchObject({ state: 'needs_approval' });
    const [request] = listStartRequests();
    setRow('ask');
    controllableCreation();
    expect((await approveHelperStart(PROJECT, request.requestId)).ok).toBe(false);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  /** The creation held in its preflight, before its first record, while `change` runs. */
  async function changeDuringPreflight(call: () => Promise<unknown>, change: () => void) {
    let reached: () => void = () => undefined;
    const atPreflight = new Promise<void>((resolve) => { reached = resolve; });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    controllableCreation({ preflight: async () => { reached(); await gate; } });
    const pending = call();
    await atPreflight;
    change();
    release();
    return pending;
  }

  it('Allow then Off during the creation preflight: no record', async () => {
    const result = await changeDuringPreflight(start, () => setRow('off')) as Awaited<ReturnType<typeof start>>;
    expect(result.isError).toBe(true);
    expect(agents.has('helper_h')).toBe(false);
  });

  it('Allow then Ask first during the creation preflight: no record, asked in Needs you', async () => {
    const result = await changeDuringPreflight(start, () => setRow('ask')) as Awaited<ReturnType<typeof start>>;
    expect(parse(result)).toMatchObject({ state: 'needs_approval' });
    expect(agents.has('helper_h')).toBe(false);
    expect(listStartRequests()).toHaveLength(1);
  });

  it('approved, then the permission is saved again during the creation preflight: refused, no record', async () => {
    setRow('ask');
    expect(parse(await start())).toMatchObject({ state: 'needs_approval' });
    const [request] = listStartRequests();
    const outcome = await changeDuringPreflight(() => approveHelperStart(PROJECT, request.requestId), () => setRow('ask')) as { ok: boolean };
    expect(outcome.ok).toBe(false);
    expect(agents.has('helper_h')).toBe(false);
  });

  it('approved, then Off during the creation preflight: refused, no record', async () => {
    setRow('ask');
    expect(parse(await start())).toMatchObject({ state: 'needs_approval' });
    const [request] = listStartRequests();
    const outcome = await changeDuringPreflight(() => approveHelperStart(PROJECT, request.requestId), () => setRow('off')) as { ok: boolean };
    expect(outcome.ok).toBe(false);
    expect(agents.has('helper_h')).toBe(false);
  });

  it('approved under a steady Ask first, with a preflight: one record', async () => {
    setRow('ask');
    expect(parse(await start())).toMatchObject({ state: 'needs_approval' });
    const [request] = listStartRequests();
    const outcome = await changeDuringPreflight(() => approveHelperStart(PROJECT, request.requestId), () => undefined) as { ok: boolean };
    expect(outcome.ok).toBe(true);
    expect(agents.has('helper_h')).toBe(true);
  });

  // The row only ever adds a restriction to the existing decisions.
  for (const [mode, expected] of [['absent', 'created'], ['allow', 'created'], ['ask', 'asked'], ['off', 'refused']] as const) {
    it(`default any-project Allow with the row ${mode}: ${expected}`, async () => {
      setRow(mode);
      controllableCreation();
      const result = await start();
      expect(mockStartDurableCreation).toHaveBeenCalledTimes(expected === 'created' ? 1 : 0);
      expect(listStartRequests()).toHaveLength(expected === 'asked' ? 1 : 0);
      if (expected === 'asked') expect(parse(result)).toMatchObject({ state: 'needs_approval' });
      else expect(!!result.isError).toBe(expected === 'refused');
    });
  }

  it('a broader Deny (agent.create on any project Off) with the row Allow: refused, nothing created or asked', async () => {
    setRow('allow');
    row.extra = [{ action: 'agent.create', target: { kind: 'project', project: 'any' }, mode: 'off', by: 'user', at: 't' }];
    controllableCreation();
    const result = await start();
    expect(result.isError).toBe(true);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(listStartRequests()).toHaveLength(0);
  });

  it('the existing grant decision refusing still refuses with the row Allow', async () => {
    const grantCheck = await import('../grant-check');
    setRow('allow');
    const decideOriginal = grantCheck.decideGrant;
    const decide = vi.spyOn(grantCheck, 'decideGrant').mockImplementation((agentId, action, target, read) => (
      action === 'agent.create' && target.kind === 'agent' && target.relations?.includes('my_helper')
        ? { outcome: 'refuse', reason: 'no_grant' } : decideOriginal(agentId, action, target, read)));
    try {
      controllableCreation();
      const result = await start();
      expect(result.isError).toBe(true);
      expect(mockStartDurableCreation).not.toHaveBeenCalled();
    } finally { decide.mockRestore(); }
  });

  it('older defaults without the row and no saved Off: created with no request, as before', async () => {
    const grantCheck = await import('../grant-check');
    const original = grantCheck.callerGrants;
    const legacy = vi.spyOn(grantCheck, 'callerGrants').mockImplementation((id, read) =>
      original(id, read).filter((g) => !(g.action === 'agent.create' && g.target.kind === 'my_helpers')));
    try {
      controllableCreation();
      const result = await start();
      expect(result.isError).toBeFalsy();
      expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
      expect(listStartRequests()).toHaveLength(0);
    } finally { legacy.mockRestore(); }
  });

  it('a saved change unrelated to the row (another project): no new prompt, created', async () => {
    row.extra = [{ action: 'agent.create', target: { kind: 'project', project: { path: '/elsewhere/project' } }, mode: 'ask', by: 'user', at: 't' }];
    controllableCreation();
    expect((await start()).isError).toBeFalsy();
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
    expect(listStartRequests()).toHaveLength(0);
  });

  // Only the "my helpers" row governs a helper start: its default Allow still covers one under a broader Ask first.
  for (const project of ['any', 'own'] as const) {
    it(`a saved agent.create on ${project} project Ask first: no prompt, created`, async () => {
      row.extra = [{ action: 'agent.create', target: { kind: 'project', project }, mode: 'ask', by: 'user', at: 't' }];
      const { callerGrants } = await import('../grant-check');
      expect(callerGrants('orch')).toEqual(expect.arrayContaining([
        expect.objectContaining({ action: 'agent.create', target: { kind: 'project', project }, mode: 'ask' }),
        expect.objectContaining({ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'allow' }),
      ]));
      controllableCreation();
      const result = await start();
      expect(result.isError).toBeFalsy();
      expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
      expect(listStartRequests()).toHaveLength(0);
    });
  }

  for (const [mode, expected] of [['ask', 'asked'], ['off', 'refused']] as const) {
    it(`the row ${mode} from the template layer, with no saved change: ${expected}, as a saved one`, async () => {
      row.template = [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode }];
      // A state a template can really leave: the row is not one of the Helper control rows a template drops.
      expect(normalizeTemplateGrants(row.template)).toHaveLength(1);
      controllableCreation();
      const result = await start();
      expect(mockStartDurableCreation).not.toHaveBeenCalled();
      expect(listStartRequests()).toHaveLength(expected === 'asked' ? 1 : 0);
      if (expected === 'asked') expect(parse(result)).toMatchObject({ state: 'needs_approval' });
      else expect(result.isError).toBe(true);
    });
  }

  it('another agent\'s row Off does not apply to this Dispatcher', async () => {
    row.other = [rowChange('off')];
    controllableCreation();
    expect((await start()).isError).toBeFalsy();
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
  });

  it('this Dispatcher\'s row does not apply to a project orchestrator', async () => {
    setRow('off');
    markDispatcher('orch', false);
    controllableCreation();
    expect((await start()).isError).toBeFalsy();
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
  });

  it('approved, then one-time approvals dropped during the creation preflight (a concurrent new version): refused, no record', async () => {
    setRow('ask');
    expect(parse(await start())).toMatchObject({ state: 'needs_approval' });
    const [request] = listStartRequests();
    const outcome = await changeDuringPreflight(() => approveHelperStart(PROJECT, request.requestId), () => dropCallApprovalsFor('orch')) as { ok: boolean };
    expect(outcome.ok).toBe(false);
    expect(agents.has('helper_h')).toBe(false);
  });

  it('denied at the record fence: no record, no spawn, no request, nothing left half made', async () => {
    const helpersBefore = [...agents.keys()];
    const result = await changeDuringPreflight(start, () => setRow('off')) as Awaited<ReturnType<typeof start>>;
    expect(result.isError).toBe(true);
    expect([...agents.keys()]).toEqual(helpersBefore);
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(listStartRequests()).toHaveLength(0);
  });

  it('the Dispatcher stops during the creation preflight with the row Allow: no record', async () => {
    const result = await changeDuringPreflight(start, () => agentRegistry.untrack('orch')) as Awaited<ReturnType<typeof start>>;
    expect(result.isError).toBe(true);
    expect(agents.has('helper_h')).toBe(false);
  });

  it('two concurrent calls and one approval, both answers reaching the record fence: at most one record', async () => {
    setRow('ask');
    const [a, b] = await Promise.all([start(), start()]);
    expect(parse(a)).toMatchObject({ state: 'needs_approval' });
    expect(parse(b)).toMatchObject({ state: 'needs_approval' });
    expect(listStartRequests()).toHaveLength(1);
    const [request] = listStartRequests();
    controllableCreation({ preflight: async () => { await Promise.resolve(); } });
    const helpersBefore = [...agents.keys()].filter((id) => id.startsWith('helper_')).length;
    const answers = await Promise.all([approveHelperStart(PROJECT, request.requestId), approveHelperStart(PROJECT, request.requestId)]);
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    expect([...agents.keys()].filter((id) => id.startsWith('helper_')).length - helpersBefore).toBe(1);
  });
});

describe('device-local lifecycle eval hooks (#5937)', () => {
  it('records mission/routing metadata on acceptance and spawn outcome after creation', async () => {
    const creation = controllableCreation();
    const result = await callTool('orch', 'start_helper', { name: 'eval', task: 'Implement a fix', taskProfile: 'implementation' });
    expect(result.isError).toBeFalsy();
    expect(evalStore.start).toHaveBeenCalledWith(expect.objectContaining({
      helperId: 'helper_eval', parentAgentId: 'orch', projectId: 'proj_home', crossProject: false,
      task: 'Implement a fix', taskProfile: 'implementation',
      decision: expect.objectContaining({ decisionId: expect.any(String), policyVersion: expect.any(Number) }),
    }));
    creation.ready('helper_eval');
    await _settleHelperStartsForTesting();
    expect(evalStore.spawn).toHaveBeenCalledWith('helper_eval', 'started');
  });

  it('still starts when eval persistence rejects without waiting for the store', async () => {
    evalStore.start.mockRejectedValue(new Error('disk full'));
    evalStore.spawn.mockRejectedValue(new Error('disk full'));
    const creation = controllableCreation();
    expect(parse(await callTool('orch', 'start_helper', { name: 'eval', task: 'fix' }))).toMatchObject({ state: 'starting' });
    creation.ready('helper_eval');
    await _settleHelperStartsForTesting();
    expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'helper_eval' }));
  });

  it('does not wait for a pending eval write before returning the start receipt', async () => {
    let finishWrite!: () => void;
    const pendingWrite = new Promise<void>((resolve) => { finishWrite = resolve; });
    evalStore.start.mockReturnValueOnce(pendingWrite);
    const creation = controllableCreation();
    const result = await callTool('orch', 'start_helper', { name: 'eval', task: 'fix' });
    expect(parse(result)).toMatchObject({ state: 'starting' });
    finishWrite();
    creation.ready('helper_eval');
    await _settleHelperStartsForTesting();
  });

  it('keeps wake successful when eval persistence rejects', async () => {
    const creation = controllableCreation();
    await callTool('orch', 'start_helper', { name: 'eval', task: 'fix' });
    creation.ready('helper_eval');
    await _settleHelperStartsForTesting();
    running.delete('helper_eval');
    evalStore.wake.mockRejectedValue(new Error('disk full'));
    evalStore.spawn.mockRejectedValue(new Error('disk full'));
    const result = await callTool('orch', 'wake_helper', { helper: 'helper_eval', message: 'Continue' });
    expect(result.isError).toBeFalsy();
    expect(parse(result)).toMatchObject({ status: 'running' });
    expect(evalStore.wake).toHaveBeenCalledWith('helper_eval');
  });

  it('does not capture a refused start', async () => {
    const result = await callTool('plain', 'start_helper', { name: 'eval', task: 'fix' });
    expect(result.isError).toBe(true);
    expect(evalStore.start).not.toHaveBeenCalled();
  });
});

describe('starting a Scribe', () => {
  const ID = 'helper_scribe-night';
  const args = (over: Partial<HelperStartArgs> = {}): HelperStartArgs => ({
    name: 'scribe-night', task: 'Watch them', difficulty: 'easy',
    scribe: { title: 'Night', brief: 'Look for stalls', agentIds: ['a1'], projectIds: [], remoteAgents: [], wakeMinutes: 30, stallMinutes: 20, durationMinutes: 60 },
    ...over,
  });
  /** The creation parameters, once the start has reached the creation. */
  const created = () => vi.waitFor(() => {
    expect(mockStartDurableCreation).toHaveBeenCalledTimes(1);
    return mockStartDurableCreation.mock.calls[0] as [string, Record<string, unknown>, { inject: (row: { id: string }) => Promise<void> }];
  });

  beforeEach(() => {
    mockArmScribe.mockReset().mockResolvedValue([]);
    mockAbandonScribe.mockReset().mockResolvedValue(undefined);
    const live = (id: string, label: string): ModelList => ({ source: 'live', via: 'handshake', fetchedAt: 0, models: [{ id, label, efforts: ['low'] }] });
    modelLists.set('claude-code', live('haiku', 'Haiku'));
    modelLists.set('codex-cli', live('gpt-6-luna', 'Luna'));
  });

  it('goes through the helper start, saves what it watches and its end, and is armed before its agent runs', async () => {
    mockArmScribe.mockImplementation(async () => { expect(mockSpawnAgent).not.toHaveBeenCalled(); return ['No stall alert for a1: gone']; });
    const creation = controllableCreation();
    const before = Date.now();
    const starting = startHelperWith('orch', args());
    const [project, params] = await created();
    expect(project).toBe(PROJECT);
    expect(mockCheckLimit).toHaveBeenCalledWith(PROJECT, 'orch');
    expect(params).toMatchObject({ parentAgentId: 'orch', scribe: true, scribeRun: { title: 'Night', agentIds: ['a1'], stallMinutes: 20 } });
    expect(params.scribeRun).not.toHaveProperty('durationMinutes');
    const { startedAt, endsAt } = params.scribeRun as { startedAt: number; endsAt: number };
    expect(startedAt).toBeGreaterThanOrEqual(before);
    expect(endsAt - startedAt).toBe(60 * 60_000);
    expect(mockArmScribe).not.toHaveBeenCalled();
    creation.ready(ID);
    expect(parse(await starting)).toMatchObject({ state: 'starting', helperId: ID, notes: ['No stall alert for a1: gone'] });
    expect(mockArmScribe).toHaveBeenCalledWith(ID);
    await _settleHelperStartsForTesting();
    expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: ID }));
    // It has no work of its own to evaluate.
    expect(evalStore.start).not.toHaveBeenCalled();
  });

  it.each([
    ['codex-cli', { sandbox: 'read-only', approvalPolicy: 'never' }],
    ['claude-code', undefined],
  ])('on %s gets no template, and the read-only sandbox only where the CLI has one', async (cli, policy) => {
    const creation = controllableCreation();
    const starting = startHelperWith('orch', args({ cli }));
    const [, , options] = await created();
    await options.inject({ id: ID });
    if (policy) expect(agentConfigUpdate).toHaveBeenCalledWith(PROJECT, ID, policy);
    else expect(agentConfigUpdate).not.toHaveBeenCalled();
    expect(agents.get(ID)).not.toHaveProperty('managed');
    creation.ready(ID);
    await starting;
    await _settleHelperStartsForTesting();
  });

  it('is refused over the helper limit, like any helper', async () => {
    mockCheckLimit.mockResolvedValue({ ok: false, reason: 'agent-limit', message: 'This agent already has 5 of 5 helpers.', helperCount: 5, totalHelperCount: 5, maxHelpers: 5, globalCap: 20 });
    const result = await startHelperWith('orch', args());
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('5 of 5 helpers');
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    expect(mockArmScribe).not.toHaveBeenCalled();
  });

  it('is refused for an agent that may not start helpers', async () => {
    setOrchestrationEnabled('orch', false);
    expect((await startHelperWith('orch', args())).isError).toBe(true);
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
  });

  it('waits for approval where helpers do, and its time runs from the approval', async () => {
    mockGetPolicy.mockResolvedValue({ orchestrate: true, access: 'same', control: 'ask-before-start', maxHelpers: 5 });
    const first = parse(await startHelperWith('orch', args()));
    expect(first).toMatchObject({ state: 'needs_approval' });
    expect(mockStartDurableCreation).not.toHaveBeenCalled();
    // The same start is the same request; another watch list is another one.
    expect(parse(await startHelperWith('orch', args()))).toMatchObject({ requestId: first.requestId, reused: true });
    const other = parse(await startHelperWith('orch', args({ scribe: { ...args().scribe!, agentIds: ['a2'] } })));
    expect(other.requestId).not.toBe(first.requestId);

    mockArmScribe.mockResolvedValue(['No stall alert for a1: gone']);
    const approvedAt = Date.now() + 3 * 60 * 60_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(approvedAt);
    try {
      const creation = controllableCreation();
      const approving = approveHelperStart(PROJECT, first.requestId as string);
      const [, params] = await created();
      expect(params.scribeRun).toMatchObject({ startedAt: approvedAt, endsAt: approvedAt + 60 * 60_000 });
      creation.ready(ID);
      expect(await approving).toMatchObject({ ok: true, helperId: ID });
      expect(mockArmScribe).toHaveBeenCalledWith(ID);
      expect(sent.get('orch')?.[0]).toContain('No stall alert for a1: gone');
      await _settleHelperStartsForTesting();
    } finally { clock.mockRestore(); }
  });

  it('never runs its agent when it could not be scheduled', async () => {
    mockArmScribe.mockRejectedValue(new Error('it could not be woken on a schedule. Too many actions.'));
    const creation = controllableCreation();
    const starting = startHelperWith('orch', args());
    await created();
    creation.ready(ID);
    const result = await starting;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Could not start scribe-night: it could not be woken on a schedule. Too many actions.');
    expect(mockAbandonScribe).toHaveBeenCalledWith(ID);
    await _settleHelperStartsForTesting();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });

  it('is removed when its task could not be saved, once its creation is over', async () => {
    vi.mocked(agentConfigSetStartFields).mockRejectedValueOnce(new Error('disk full'));
    const creation = controllableCreation();
    const starting = startHelperWith('orch', args());
    await created();
    expect(mockAbandonScribe).not.toHaveBeenCalled();
    creation.ready(ID);
    const result = await starting;
    expect(result.content[0].text).toBe("Could not save scribe-night's task: disk full");
    expect(mockAbandonScribe).toHaveBeenCalledWith(ID);
    expect(mockArmScribe).not.toHaveBeenCalled();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });

  it('is removed when its creation or its agent\'s start fails, and nobody is told to wake it', async () => {
    mockAbandonScribe.mockImplementation(async (id) => { expect(hasActiveHelpers('orch')).toBe(false); expect(id).toBe(ID); });
    const creation = controllableCreation();
    const starting = startHelperWith('orch', args());
    await created();
    creation.fail(ID, 'no space');
    await starting;
    await _settleHelperStartsForTesting();
    expect(mockArmScribe).not.toHaveBeenCalled();
    expect(mockAbandonScribe).toHaveBeenCalledTimes(1);

    agents.delete(ID);
    mockStartDurableCreation.mockClear();
    mockSpawnAgent.mockRejectedValueOnce(new Error('no login.'));
    const second = controllableCreation();
    const again = startHelperWith('orch', args());
    await created();
    second.ready(ID);
    await again;
    await _settleHelperStartsForTesting();
    expect(mockArmScribe).toHaveBeenCalledTimes(1);
    expect(mockAbandonScribe).toHaveBeenCalledTimes(2);
    const told = sent.get('orch')?.join('\n') ?? '';
    expect(told).toContain('failed to start: no login. It was removed. Start another with start_scribe.');
    expect(told).not.toContain('wake_helper');
  });

  it('stays on its CLI when it is woken: another one may have no read-only sandbox', async () => {
    const helper = addAgent({
      id: ID, parentAgentId: 'orch', scribe: true, orchestrator: 'codex-cli',
      routing: { mode: 'auto' } as DurableAgentConfig['routing'],
    });
    expect(await rerouteAutoHelperOnWake({ helperPath: PROJECT, helper, parentProjectPath: PROJECT, parent: agents.get('orch')! })).toEqual({ rerouted: false });
  });
});
