import { AgentResumeError, AgentTransitionError } from '../services/agent-transition';
import { runtimeSwitchErrorDetails } from '../services/agent-runtime-switch-errors';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setProducingRuntime } from '../telemetry/__test-utils__/producing-runtime';
import { errorTypeOf, type Classification, type TelemetryRuntime } from '../telemetry/types';

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp/clubhouse-test') },
  ipcMain: { handle: vi.fn() },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    showSaveDialog: vi.fn(async () => ({ canceled: true })),
  },
  BrowserWindow: {
    getFocusedWindow: vi.fn(() => ({ id: 1 })),
    getAllWindows: vi.fn(() => []),
    fromWebContents: vi.fn(() => ({ isDestroyed: () => false })),
  },
}));

const configChange = vi.hoisted(() => ({ listener: null as ((projectPath: string) => void) | null }));

vi.mock('../services/free-agent-settings');
vi.mock('../services/agent-runtime-switch', () => ({ switchDurableAgentRuntime: vi.fn() }));
vi.mock('../services/disposed-helper-cleanup', () => ({ removeDisposedHelpersOf: vi.fn(async () => 0) }));
vi.mock('./legacy-patch-preview-handlers', () => ({ saveLegacyPatchFromPreview: vi.fn(async (_event, _project, _agent, _reference, save) => save('/tmp/agent.patch')) }));

vi.mock('../services/agent-config', () => ({
  onAgentConfigChanged: (listener: (projectPath: string) => void) => { configChange.listener = listener; return () => {}; },
  listDurable: vi.fn(() => [{ id: 'a1', name: 'Bot' }]),
  createDurable: vi.fn(async () => ({ id: 'agent-1', name: 'Test' })),
  deleteDurable: vi.fn(),
  renameDurable: vi.fn(),
  updateDurable: vi.fn(),
  saveAgentIcon: vi.fn(() => 'icon-filename.png'),
  readAgentIconData: vi.fn(() => 'data:image/png;base64,abc'),
  removeAgentIcon: vi.fn(),
  getDurableConfig: vi.fn(() => ({ id: 'agent-1', model: 'default' })),
  updateDurableConfig: vi.fn(),
  updateDurableConfigResult: vi.fn(async () => ({ ok: true, persistence: 'cached' })),
  reorderDurable: vi.fn(),
  getWorktreeStatus: vi.fn(() => ({ clean: true, branch: 'main' })),
  deleteCommitAndPush: vi.fn(() => ({ ok: true })),
  deleteWithCleanupBranch: vi.fn(() => ({ ok: true })),
  deleteSaveAsPatch: vi.fn(() => ({ ok: true, filePath: '/tmp/agent.patch' })),
  deleteForce: vi.fn(() => ({ ok: true })),
  deleteUnregister: vi.fn(() => ({ ok: true })),
  getDisposeChecks: vi.fn(async () => ({ dirty: 0, unpushed: 0, unmerged: 0 })),
  disposeHelper: vi.fn(async () => ({ ok: true, message: 'Deleted' })),
  getBackupInfo: vi.fn(),
  updateSessionName: vi.fn(),
}));

vi.mock('../services/agent-creation', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/agent-creation')>(),
  onDurableCreationEvent: vi.fn(() => () => {}),
}));

vi.mock('../services/annex-server', () => ({
  broadcastSnapshotRefresh: vi.fn(),
}));

vi.mock('../services/agent-system', () => ({
  spawnAgent: vi.fn(async () => {}),
  killAgent: vi.fn(async () => {}),
  resolveOrchestrator: vi.fn(async () => ({
    getModelOptions: vi.fn(() => [{ id: 'default', label: 'Default' }]),
  })),
  checkAvailability: vi.fn(async () => ({ available: true })),
  getAvailableOrchestrators: vi.fn(() => ['claude-code', 'aider']),
  getRunningAgentIds: vi.fn((ids: string[]) => ids.filter((id) => id === 'running_one')),
  isAgentRunning: vi.fn(() => false),
  listSessions: vi.fn(),
}));

vi.mock('../services/agent-runtime', () => ({
  getAgentRuntime: vi.fn(() => undefined),
}));

vi.mock('../services/headless-manager', () => ({
  readTranscript: vi.fn(() => 'transcript text'),
  getTranscriptInfo: vi.fn(async () => ({ totalEvents: 10, fileSizeBytes: 1024 })),
  readTranscriptPage: vi.fn(async () => ({ events: [{ type: 'result' }], totalEvents: 10 })),
  readTranscriptFrom: vi.fn(async () => ({ events: [], cursor: 42, skipped: 0, more: false, reset: false })),
}));

const remoteRuns = vi.hoisted(() => ({
  full: vi.fn(async () => 'remote transcript'),
  info: vi.fn(async () => ({ totalEvents: 3, fileSizeBytes: 90 })),
  page: vi.fn(async () => ({ events: [{ type: 'remote' }], totalEvents: 3 })),
  from: vi.fn(async () => ({ events: [], cursor: 7, skipped: 0, more: false, reset: false })),
}));
const remoteDurable = vi.hoisted(() => ({
  get: vi.fn(async () => ({ id: 'agent-1', name: 'Remote', color: 'indigo', createdAt: '2026-12-01', effort: 'high' })),
  update: vi.fn(async () => undefined),
}));
vi.mock('../services/annex-client', () => ({ remoteRunTranscript: remoteRuns, remoteDurableConfig: remoteDurable }));

vi.mock('../orchestrators/shared', () => ({
  buildSummaryInstruction: vi.fn(() => 'Summarize the work done.'),
  readQuickSummary: vi.fn(async () => 'Quick summary'),
}));

vi.mock('../services/log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('../services/orchestration-policy', () => ({
  getOrchestrationPolicy: vi.fn(async () => ({ orchestrate: true })),
  setOrchestrationPolicy: vi.fn(async () => ({ ok: true, message: 'Saved' })),
  turnOffOrchestration: vi.fn(async () => ({ ok: true, message: 'Kept 1 helper(s)', helperIds: ['h1'] })),
  resolveHelperLaunchSettings: vi.fn(async () => ({ freeAgentMode: false, level: 'standard', ceiling: 'standard', clamped: false })),
  checkHelperLimitFor: vi.fn(async () => ({ ok: true })),
  withAgentLock: vi.fn(async (_p: string, _id: string, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../services/helper-ownership/owner-delivery', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/helper-ownership/owner-delivery')>(),
  keepForOwner: vi.fn(),
}));

vi.mock('../services/helper-index', () => ({
  listHelpersEverywhere: vi.fn(async () => []),
}));

vi.mock('../services/project-store', () => ({
  projectRegistryMutationState: vi.fn(() => ({ pending: false, generation: 0 })),
  list: vi.fn(async () => []),
}));

vi.mock('../services/finished-quick-agents-store', () => ({
  hydrateFinishedQuickAgents: vi.fn(() => ({ p: [] })),
  applyFinishedQuickAgentChange: vi.fn(() => true),
  onFinishedQuickAgentsChange: vi.fn(),
}));

vi.mock('../services/agent-delete', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/agent-delete')>()),
  deleteAgent: vi.fn(async () => ({ ok: true, message: 'Deleted the agent and its worktree', deleted: true })),
}));

vi.mock('../services/dispatcher/dispatcher-service', () => ({
  isDispatcherEnabled: vi.fn(() => true),
  getDispatcherChatPath: vi.fn(() => '/dispatcher/chat'),
  isDispatcherPath: (p: string) => p === 'dispatcher-folder',
  isDispatcherHelpersPath: (p: string) => p === 'dispatcher-helpers-folder',
  isDispatcherAgentId: (id: string) => id === 'disp',
  isDispatcherIdentityAgentId: (id: string) => id === 'disp',
}));

import { ipcMain, dialog, BrowserWindow } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { CONFIG_CHANGE_DEBOUNCE_MS, registerAgentHandlers } from './agent-handlers';
import { installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';
import { recordStartRequest, _resetStartRequestsForTesting } from '../services/helper-start-requests';
import { removeDisposedHelpersOf } from '../services/disposed-helper-cleanup';
import * as agentConfig from '../services/agent-config';
import * as agentDelete from '../services/agent-delete';
import * as agentSystem from '../services/agent-system';
import * as headlessManager from '../services/headless-manager';
import { buildSummaryInstruction, readQuickSummary } from '../orchestrators/shared';
import { appLog } from '../services/log-service';
import * as orchestrationPolicy from '../services/orchestration-policy';
import { getAgentRuntime } from '../services/agent-runtime';
import { AgentStoppingError } from '../services/agent-runtime/agent-stopping';
import { _resetDisposeRequestsForTesting, recordDisposeRequest } from '../services/helper-dispose-requests';
import { broadcastSnapshotRefresh } from '../services/annex-server';
import { agentRegistry } from '../services/agent-registry';
import * as permissionQueue from '../services/annex-permission-queue';
import * as finishedQuickStore from '../services/finished-quick-agents-store';
import * as helperIndex from '../services/helper-index';
import { keepForOwner } from '../services/helper-ownership/owner-delivery';
import * as projectStore from '../services/project-store';
import { switchDurableAgentRuntime } from '../services/agent-runtime-switch';
import * as dispatcherService from '../services/dispatcher/dispatcher-service';
import * as os from 'os';
import * as nodePath from 'path';

/** The pending entry a surface would show for this request, if there is one. */
const pendingById = (requestId: string) => permissionQueue.listPending().find((entry) => entry.requestId === requestId);

describe('agent-handlers', () => {
  let handlers: Map<string, (...args: any[]) => any>;

  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    handlers = new Map();
    vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: any) => {
      handlers.set(channel, wrapTestHostHandler(handler));
    });
    registerAgentHandlers();
  });

  it('registers all agent IPC handlers', () => {
    const expectedChannels = [
      IPC.AGENT.LIST_DURABLE, IPC.AGENT.CREATE_DURABLE, IPC.AGENT.DELETE_DURABLE,
      IPC.AGENT.RENAME_DURABLE, IPC.AGENT.UPDATE_DURABLE,
      IPC.AGENT.PICK_ICON, IPC.AGENT.SAVE_ICON, IPC.AGENT.READ_ICON, IPC.AGENT.REMOVE_ICON,
      IPC.AGENT.GET_DURABLE_CONFIG, IPC.AGENT.UPDATE_DURABLE_CONFIG,
      IPC.AGENT.REORDER_DURABLE, IPC.AGENT.GET_WORKTREE_STATUS,
      IPC.AGENT.DELETE_AGENT,
      IPC.AGENT.SPAWN_AGENT, IPC.AGENT.KILL_AGENT,
      IPC.AGENT.READ_QUICK_SUMMARY, IPC.AGENT.GET_MODEL_OPTIONS,
      IPC.AGENT.CHECK_ORCHESTRATOR, IPC.AGENT.GET_ORCHESTRATORS,
      IPC.AGENT.GET_SUMMARY_INSTRUCTION,
      IPC.AGENT.READ_TRANSCRIPT, IPC.AGENT.GET_TRANSCRIPT_INFO,
      IPC.AGENT.READ_TRANSCRIPT_PAGE, IPC.AGENT.READ_TRANSCRIPT_FROM,
      IPC.AGENT.GET_RUNNING_STATUSES,
      IPC.AGENT.FINISHED_QUICK_HYDRATE, IPC.AGENT.FINISHED_QUICK_APPLY,
    ];
    for (const channel of expectedChannels) {
      expect(handlers.has(channel)).toBe(true);
    }
  });

  it('SWITCH_RUNTIME returns the shared host receipt and refreshes only after success', async () => {
    const project = { id: 'p', name: 'Project', path: '/project' };
    vi.mocked(projectStore.list).mockResolvedValueOnce([project]);
    const result = { version: 1 as const, agentId: 'a', runtime: 'chat' as const, sessionId: 'session', resumed: true };
    vi.mocked(switchDurableAgentRuntime).mockResolvedValueOnce(result);
    expect(await handlers.get(IPC.AGENT.SWITCH_RUNTIME)!({}, 'p', 'a', 'chat')).toEqual(result);
    expect(switchDurableAgentRuntime).toHaveBeenCalledWith(project, 'a', 'chat', expect.any(Function));
    expect(broadcastSnapshotRefresh).toHaveBeenCalledOnce();
  });

  it('SWITCH_RUNTIME resolves the local Dispatcher synthetic project to its chat folder', async () => {
    const result = { version: 1 as const, agentId: 'disp', runtime: 'terminal' as const, sessionId: null, resumed: true };
    vi.mocked(switchDurableAgentRuntime).mockResolvedValueOnce(result);
    expect(await handlers.get(IPC.AGENT.SWITCH_RUNTIME)!({}, '__dispatcher__', 'disp', 'terminal')).toEqual(result);
    expect(switchDurableAgentRuntime).toHaveBeenCalledWith({ id: '__dispatcher__', name: 'Dispatcher', path: '/dispatcher/chat' }, 'disp', 'terminal', expect.any(Function));
    expect(projectStore.list).not.toHaveBeenCalled();
  });

  it('SWITCH_RUNTIME refuses a disabled Dispatcher before any transition', async () => {
    vi.mocked(dispatcherService.isDispatcherEnabled).mockReturnValueOnce(false);
    await expect(handlers.get(IPC.AGENT.SWITCH_RUNTIME)!({}, '__dispatcher__', 'disp', 'terminal')).rejects.toThrow('Project not found');
    expect(switchDurableAgentRuntime).not.toHaveBeenCalled();
    expect(broadcastSnapshotRefresh).not.toHaveBeenCalled();
  });

  it('SWITCH_RUNTIME propagates host failure without a success refresh', async () => {
    vi.mocked(projectStore.list).mockResolvedValueOnce([{ id: 'p', name: 'Project', path: '/project' }]);
    vi.mocked(switchDurableAgentRuntime).mockRejectedValueOnce(new Error('Stop refused'));
    await expect(handlers.get(IPC.AGENT.SWITCH_RUNTIME)!({}, 'p', 'a', 'chat')).rejects.toThrow('Stop refused');
    expect(broadcastSnapshotRefresh).not.toHaveBeenCalled();
  });

  it.each([new AgentTransitionError(), new AgentResumeError('resume_unverified'), new AgentResumeError('resume_failed')])('SWITCH_RUNTIME preserves the translated $code message without a success refresh', async (cause) => {
    vi.mocked(projectStore.list).mockResolvedValueOnce([{ id: 'p', name: 'Project', path: '/project' }]);
    const detail = runtimeSwitchErrorDetails(cause)!;
    vi.mocked(switchDurableAgentRuntime).mockRejectedValueOnce(Object.assign(new Error(detail.message), { code: detail.code }));
    await expect(handlers.get(IPC.AGENT.SWITCH_RUNTIME)!({}, 'p', 'a', 'chat')).rejects.toThrow(detail.message);
    expect(broadcastSnapshotRefresh).not.toHaveBeenCalled();
  });

  // --- CRUD ---

  it('LIST_DURABLE delegates to agentConfig.listDurable', async () => {
    const handler = handlers.get(IPC.AGENT.LIST_DURABLE)!;
    const result = await handler({}, '/project');
    expect(agentConfig.listDurable).toHaveBeenCalledWith('/project');
    // Access (#2761) is filled in for agents saved before it.
    expect(result).toEqual([{ id: 'a1', name: 'Bot', access: 'ask' }]);
  });

  it.each(['Name', null])('UPDATE_SESSION_NAME sets or clears the name (%j)', async (name) => {
    await handlers.get(IPC.AGENT.UPDATE_SESSION_NAME)!({}, '/project', 'a1', 'sess-1', name);
    expect(agentConfig.updateSessionName).toHaveBeenLastCalledWith('/project', 'a1', 'sess-1', name);
  });

  it('LIST_DURABLE cuts disposed helpers down only when asked, and never a live agent', async () => {
    const live = { id: 'a1', name: 'Bot', color: 'indigo', createdAt: 'x', access: 'ask', lastSessionId: 's1' };
    const gone = { id: 'h1', name: 'helper', color: 'rose', createdAt: 'y', access: 'plan', parentAgentId: 'a1', disposedAt: 'z', sessionHistory: [{ sessionId: 's2' }] };
    for (let i = 0; i < 3; i++) vi.mocked(agentConfig.listDurable).mockResolvedValueOnce([live, gone] as never);
    const handler = handlers.get(IPC.AGENT.LIST_DURABLE)!;
    expect(await handler({}, '/project')).toEqual([live, gone]);
    expect(await handler({}, '/project', false)).toEqual([live, gone]);
    expect(await handler({}, '/project', true)).toEqual([live, { id: 'h1', name: 'helper', color: 'rose', createdAt: 'y', disposedAt: 'z' }]);
  });

  it('GET_RUNNING_STATUSES delegates to agentSystem.getRunningAgentIds', async () => {
    const handler = handlers.get(IPC.AGENT.GET_RUNNING_STATUSES)!;
    const result = await handler({}, ['running_one', 'sleeping_two']);
    expect(agentSystem.getRunningAgentIds).toHaveBeenCalledWith(['running_one', 'sleeping_two']);
    expect(result).toEqual(['running_one']);
  });

  it('CREATE_DURABLE delegates to agentConfig.createDurable', async () => {
    const handler = handlers.get(IPC.AGENT.CREATE_DURABLE)!;
    const result = await handler({}, '/project', 'Bot', '#ff0000', 'gpt-5', true, 'claude-code', false, undefined, undefined);
    expect(agentConfig.createDurable).toHaveBeenCalledWith('/project', 'Bot', '#ff0000', 'gpt-5', true, 'claude-code', false, undefined, undefined, undefined, {});
    expect(result).toEqual({ id: 'agent-1', name: 'Test' });
  });

  it('CREATE_DURABLE refuses a worktree agent name that is not a safe folder/branch name (#2221)', async () => {
    vi.mocked(agentConfig.createDurable).mockClear();
    const handler = handlers.get(IPC.AGENT.CREATE_DURABLE)!;
    await expect(handler({}, '/project', 'x;rm -rf ~', '#ff0000', undefined, true)).rejects.toThrow('Use only letters, digits, - and _ in the agent name.');
    await expect(handler({}, '/project', '-x', '#ff0000')).rejects.toThrow('Start the agent name with a letter, digit or _.');
    expect(agentConfig.createDurable).not.toHaveBeenCalled();
  });

  it('CREATE_DURABLE lets a non-worktree agent keep a free-form display name', async () => {
    const handler = handlers.get(IPC.AGENT.CREATE_DURABLE)!;
    await handler({}, '/project', 'My Bot', '#ff0000', undefined, false);
    expect(agentConfig.createDurable).toHaveBeenCalledWith('/project', 'My Bot', '#ff0000', undefined, false, undefined, undefined, undefined, undefined, undefined, {});
  });

  it('CREATE_DURABLE passes folder, branch and branch-from options through (#2226)', async () => {
    const handler = handlers.get(IPC.AGENT.CREATE_DURABLE)!;
    await handler({}, '/project', 'Helper one', '#ff0000', undefined, true, undefined, undefined, undefined, undefined,
      { folderName: 'helper-1', branchName: 'helper-1/work', branchFrom: 'orch/standby', extra: 'ignored' });
    expect(agentConfig.createDurable).toHaveBeenCalledWith('/project', 'Helper one', '#ff0000', undefined, true, undefined, undefined, undefined, undefined,
      { folderName: 'helper-1', branchName: 'helper-1/work', branchFrom: 'orch/standby' }, {});
  });

  describe('Dispatcher singleton guards (#2535)', () => {
    it('DELETE_DURABLE refuses the Dispatcher by id or by folder', async () => {
      await expect(handlers.get(IPC.AGENT.DELETE_DURABLE)!({}, 'dispatcher-folder', 'any')).rejects.toThrow("The Dispatcher can't be deleted.");
      await expect(handlers.get(IPC.AGENT.DELETE_DURABLE)!({}, 'project', 'disp')).rejects.toThrow("The Dispatcher can't be deleted.");
      expect(agentConfig.deleteDurable).not.toHaveBeenCalled();
    });

    it('DELETE_AGENT refuses the Dispatcher by id or by folder', async () => {
      await expect(handlers.get(IPC.AGENT.DELETE_AGENT)!({}, 'dispatcher-folder', 'any', 'force')).rejects.toThrow("The Dispatcher can't be deleted.");
      await expect(handlers.get(IPC.AGENT.DELETE_AGENT)!({}, 'project', 'disp', 'force')).rejects.toThrow("The Dispatcher can't be deleted.");
      expect(agentDelete.deleteAgent).not.toHaveBeenCalled();
    });

    it('refuses orchestration changes', async () => {
      await expect(handlers.get(IPC.AGENT.SET_ORCHESTRATION_POLICY)!({}, 'dispatcher-folder', 'disp', { orchestrate: true })).rejects.toThrow(/orchestration/);
      await expect(handlers.get(IPC.AGENT.TURN_OFF_ORCHESTRATION)!({}, 'dispatcher-folder', 'disp', 'keep')).rejects.toThrow(/orchestration/);
      expect(orchestrationPolicy.setOrchestrationPolicy).not.toHaveBeenCalled();
      expect(orchestrationPolicy.turnOffOrchestration).not.toHaveBeenCalled();
    });

    it('refuses a duplicate in its folder', async () => {
      const create = handlers.get(IPC.AGENT.CREATE_DURABLE)!;
      await expect(create({}, 'dispatcher-folder', 'copy', 'indigo')).rejects.toThrow(/duplicated/);
      expect(agentConfig.createDurable).not.toHaveBeenCalled();
    });

    it('allows CLI, model, runtime, auto-sleep and access', async () => {
      const update = handlers.get(IPC.AGENT.UPDATE_DURABLE_CONFIG)!;
      const allowed = { orchestrator: 'codex-cli', model: 'gpt-5', runtimeMode: 'terminal', idleSleep: 30, freeAgentMode: false };
      await update({}, 'dispatcher-folder', 'disp', allowed);
      expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith('dispatcher-folder', 'disp', allowed);
    });
  });

  it('DELETE_DURABLE delegates to agentConfig.deleteDurable', async () => {
    const handler = handlers.get(IPC.AGENT.DELETE_DURABLE)!;
    await handler({}, '/project', 'agent-1');
    expect(agentConfig.deleteDurable).toHaveBeenCalledWith('/project', 'agent-1');
  });

  describe('create and delete telemetry', () => {
    type Flow = { name: string; attrs: unknown[]; outcome?: Classification; thrown?: unknown };
    let flows: Flow[];
    beforeEach(() => {
      flows = [];
      setProducingRuntime({
        level: 'standard',
        flow: (name: string, opts: { attrs?: unknown[] }, fn: () => unknown, extras?: { classify?: (r: unknown) => Classification }) => {
          const f: Flow = { name, attrs: [...(opts.attrs ?? [])] };
          flows.push(f);
          return Promise.resolve(fn()).then(
            (r) => { f.outcome = extras?.classify ? extras.classify(r) : 'ok'; return r; },
            (err) => { f.thrown = err; throw err; },
          );
        },
        step: (_n: string, fn: (s: unknown) => unknown) => fn({ set: () => {} }),
        count: vi.fn(),
      } as unknown as TelemetryRuntime);
    });
    afterEach(() => setProducingRuntime(null));

    it('leaves the DELETE_AGENT flow to the delete service, which records MCP deletes too (#3182)', async () => {
      await handlers.get(IPC.AGENT.DELETE_AGENT)!({}, '/project', 'agent-1', 'force');
      expect(flows).toEqual([]);
    });

    it('rethrows the identical error from create and delete, typed for telemetry', async () => {
      const createErr = new Error('disk full');
      const deleteErr = new Error('locked');
      vi.mocked(agentConfig.createDurable).mockRejectedValueOnce(createErr);
      vi.mocked(agentConfig.deleteDurable).mockRejectedValueOnce(deleteErr);
      await expect(handlers.get(IPC.AGENT.CREATE_DURABLE)!({}, '/project', 'Bot', '#fff')).rejects.toBe(createErr);
      await expect(handlers.get(IPC.AGENT.DELETE_DURABLE)!({}, '/project', 'agent-1')).rejects.toBe(deleteErr);
      expect(flows.map((f) => f.name)).toEqual(['clubhouse.agent.create', 'clubhouse.agent.delete']);
      expect(errorTypeOf(createErr)).toBe('write_failed');
      expect(errorTypeOf(deleteErr)).toBe('delete_failed');
    });
  });

  it('RENAME_DURABLE delegates to agentConfig.renameDurable', async () => {
    const handler = handlers.get(IPC.AGENT.RENAME_DURABLE)!;
    await handler({}, '/project', 'agent-1', 'NewName');
    expect(agentConfig.renameDurable).toHaveBeenCalledWith('/project', 'agent-1', 'NewName');
  });

  it('UPDATE_DURABLE delegates to agentConfig.updateDurable', async () => {
    const handler = handlers.get(IPC.AGENT.UPDATE_DURABLE)!;
    await handler({}, '/project', 'agent-1', { name: 'Updated', color: '#00ff00' });
    expect(agentConfig.updateDurable).toHaveBeenCalledWith('/project', 'agent-1', { name: 'Updated', color: '#00ff00' });
  });

  it('GET_DURABLE_CONFIG can require a strict launch read before wake preparation (#3686)', async () => {
    const handler = handlers.get(IPC.AGENT.GET_DURABLE_CONFIG)!;
    await handler({}, '/project', 'agent-1', true);
    expect(agentConfig.getDurableConfig).toHaveBeenCalledWith('/project', 'agent-1', { forLaunch: true });
  });

  it('GET_DURABLE_CONFIG delegates to agentConfig.getDurableConfig', async () => {
    const handler = handlers.get(IPC.AGENT.GET_DURABLE_CONFIG)!;
    const result = await handler({}, '/project', 'agent-1');
    expect(agentConfig.getDurableConfig).toHaveBeenCalledWith('/project', 'agent-1');
    expect(result).toEqual({ id: 'agent-1', model: 'default', access: 'ask' });
  });

  it('saves an existing sleeping agent Context to disk without lifecycle effects, and prepares that tier for its next wake (#4297)', async () => {
    const fs = await import('fs/promises');
    const native = await vi.importActual<typeof import('../services/agent-config')>('../services/agent-config');
    const { contextWindowForLaunch } = await import('../services/context-window');
    const root = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'context-ipc-'));
    const primary = nodePath.join(root, '.clubhouse', 'agents.json');
    const offered = { configurable: true, kind: 'tier', label: 'Context', description: 'Tier', defaultLabel: 'CLI default', choices: [{ id: 'long_context', label: 'Long context' }], defaultTokens: null, maxTokens: null, costNote: '', applies: ['launch', 'resume'] };
    const previousProvider = vi.mocked(agentSystem.resolveOrchestrator).getMockImplementation()!;
    vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValue({ id: 'copilot-cli', getContextWindowOptions: async () => offered } as never);
    await fs.mkdir(nodePath.dirname(primary), { recursive: true });
    await fs.writeFile(primary, JSON.stringify([{ id: 'sleeper', name: 'Sleeper', color: 'indigo', createdAt: '2026-12-03', orchestrator: 'copilot-cli', model: 'exact' }]));
    vi.mocked(agentConfig.updateDurableConfig).mockImplementationOnce(native.updateDurableConfig);
    try {
      await handlers.get(IPC.AGENT.UPDATE_DURABLE_CONFIG)!({}, root, 'sleeper', { contextWindow: 'long_context' });
      const saved = JSON.parse(await fs.readFile(primary, 'utf8'))[0];
      expect(saved.contextWindow).toBe('long_context');
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
      expect(agentSystem.killAgent).not.toHaveBeenCalled();
      expect(await contextWindowForLaunch(root, saved.orchestrator, saved.id, saved.model, saved.contextWindow)).toEqual({ value: 'long_context' });
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
    } finally { vi.mocked(agentSystem.resolveOrchestrator).mockImplementation(previousProvider); native.clearAgentConfigCache(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it('UPDATE_DURABLE_CONFIG delegates to agentConfig.updateDurableConfig', async () => {
    const handler = handlers.get(IPC.AGENT.UPDATE_DURABLE_CONFIG)!;
    await handler({}, '/project', 'agent-1', { model: 'opus' });
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith('/project', 'agent-1', { model: 'opus' });
  });

  describe('typed UPDATE_DURABLE_CONFIG results (#5335)', () => {
    it('keeps the plain save as it was: resolves with nothing, rejects its failures', async () => {
      const handler = handlers.get(IPC.AGENT.UPDATE_DURABLE_CONFIG)!;
      vi.mocked(agentConfig.updateDurableConfig).mockResolvedValueOnce(undefined);
      expect(await handler({}, '/project', 'agent-1', { access: 'auto' })).toBeUndefined();
      vi.mocked(agentConfig.updateDurableConfig).mockRejectedValueOnce(new Error('synthetic disk full'));
      await expect(handler({}, '/project', 'agent-1', { access: 'auto' })).rejects.toThrow('synthetic disk full');
      expect(agentConfig.updateDurableConfigResult).not.toHaveBeenCalled();
    });

    it('returns the write path\'s typed result when asked', async () => {
      const handler = handlers.get(IPC.AGENT.UPDATE_DURABLE_CONFIG)!;
      const failure = { ok: false, kind: 'operational', cause: 'lock', code: 'EBUSY', stage: 'flush', message: 'busy' };
      vi.mocked(agentConfig.updateDurableConfigResult).mockResolvedValueOnce(failure as never);
      expect(await handler({}, '/project', 'agent-1', { access: 'auto' }, true)).toEqual(failure);
      expect(agentConfig.updateDurableConfigResult).toHaveBeenCalledWith('/project', 'agent-1', { access: 'auto' });
      expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
    });

    it('says unknown for a remote save and leaves a remote failure unclassified', async () => {
      const handler = handlers.get(IPC.AGENT.UPDATE_DURABLE_CONFIG)!;
      const target = ['remote||aa:bb||proj-1', 'remote||aa:bb||agent-1'] as const;
      expect(await handler({}, ...target, { effort: 'high' }, true)).toEqual({ ok: true, persistence: 'unknown' });
      expect(await handler({}, ...target, { effort: 'high' })).toBeUndefined();
      remoteDurable.update.mockRejectedValueOnce(new Error('host offline'));
      expect(await handler({}, ...target, { effort: 'high' }, true)).toEqual({ ok: false, kind: 'unclassified', message: 'host offline' });
      remoteDurable.update.mockRejectedValueOnce(new Error('host offline'));
      await expect(handler({}, ...target, { effort: 'high' })).rejects.toThrow('host offline');
      expect(await handler({}, '/local-project', 'remote||aa:bb||agent-1', { effort: 'low' }, true)).toEqual({ ok: false, kind: 'unclassified', message: 'Invalid remote agent' });
      expect(agentConfig.updateDurableConfigResult).not.toHaveBeenCalled();
    });

    it('refuses a non-boolean typed flag before saving', async () => {
      const handler = handlers.get(IPC.AGENT.UPDATE_DURABLE_CONFIG)!;
      await expect(Promise.resolve().then(() => handler({}, '/project', 'agent-1', { model: 'opus' }, 'yes'))).rejects.toThrow('arg4 must be a boolean');
      expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
      expect(agentConfig.updateDurableConfigResult).not.toHaveBeenCalled();
    });
  });

  it('forwards remote GET_DURABLE_CONFIG and UPDATE_DURABLE_CONFIG to the paired host and refuses malformed remote targets (#4667)', async () => {
    const getHandler = handlers.get(IPC.AGENT.GET_DURABLE_CONFIG)!;
    const updateHandler = handlers.get(IPC.AGENT.UPDATE_DURABLE_CONFIG)!;

    const remoteConfig = await getHandler({}, 'remote||aa:bb||proj-1', 'remote||aa:bb||agent-1', true);
    expect(remoteDurable.get).toHaveBeenCalledWith('aa:bb', 'proj-1', 'agent-1', true);
    expect(remoteConfig).toMatchObject({ id: 'agent-1', effort: 'high' });
    expect(agentConfig.getDurableConfig).not.toHaveBeenCalled();

    await updateHandler({}, 'remote||aa:bb||proj-1', 'remote||aa:bb||agent-1', { effort: 'high', buildCommand: 'npm run build' });
    expect(remoteDurable.update).toHaveBeenCalledWith('aa:bb', 'proj-1', 'agent-1', { effort: 'high', buildCommand: 'npm run build' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();

    await expect(getHandler({}, 'remote||aa:bb||proj-1', 'remote||cc:dd||agent-1')).rejects.toThrow('Invalid remote agent');
    await expect(getHandler({}, 'remote||aa:bb||../bad', 'remote||aa:bb||agent-1')).rejects.toThrow('Invalid remote agent');
    await expect(updateHandler({}, '/local-project', 'remote||aa:bb||agent-1', { effort: 'low' })).rejects.toThrow('Invalid remote agent');
    expect(agentConfig.getDurableConfig).not.toHaveBeenCalled();
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
  });

  describe('LIST_HELPERS across projects (#2514)', () => {
    const home = nodePath.join(os.tmpdir(), 'home');
    const other = nodePath.join(os.tmpdir(), 'annex');
    const removed = nodePath.join(os.tmpdir(), 'removed');
    const helper = (id: string) => ({ id, name: id, color: 'teal', createdAt: 'x', parentAgentId: 'lead' });

    it('returns helpers from every project through the helper index, each with its project id', async () => {
      vi.mocked(helperIndex.listHelpersEverywhere).mockResolvedValueOnce([
        { projectPath: home, config: helper('h1') },
        { projectPath: other, config: { ...helper('x1'), parentProjectPath: home } },
        { projectPath: removed, config: helper('x2') },
      ]);
      vi.mocked(projectStore.list).mockResolvedValueOnce([
        { id: 'p-home', name: 'home', path: home }, { id: 'p-annex', name: 'annex', path: other },
      ]);
      const result = await handlers.get(IPC.AGENT.LIST_HELPERS)!({}, home, 'lead', true, false);
      expect(helperIndex.listHelpersEverywhere).toHaveBeenCalledWith(home, 'lead', { recursive: true, includeDisposed: false });
      expect(result).toEqual([
        { projectId: 'p-home', projectPath: home, config: helper('h1') },
        { projectId: 'p-annex', projectPath: other, config: { ...helper('x1'), parentProjectPath: home } },
        { projectId: undefined, projectPath: removed, config: helper('x2') },
      ]);
    });

    it('passes includeDisposed through and skips the project list when there are none', async () => {
      const result = await handlers.get(IPC.AGENT.LIST_HELPERS)!({}, home, 'lead', undefined, true);
      expect(result).toEqual([]);
      expect(helperIndex.listHelpersEverywhere).toHaveBeenCalledWith(home, 'lead', { recursive: undefined, includeDisposed: true });
      expect(projectStore.list).not.toHaveBeenCalled();
    });

    it('filters out controller helpers from LIST_HELPERS and LIST_DURABLE (#4749)', async () => {
      vi.mocked(helperIndex.listHelpersEverywhere).mockResolvedValueOnce([
        { projectPath: home, config: helper('h1') },
        { projectPath: 'dispatcher-helpers-folder', config: { ...helper('ctrl_h1'), controllerHelper: true }, controllerHelper: true },
      ]);
      vi.mocked(projectStore.list).mockResolvedValueOnce([{ id: 'p-home', name: 'home', path: home }]);
      const listed = await handlers.get(IPC.AGENT.LIST_HELPERS)!({}, home, 'lead', false, false);
      expect(listed).toEqual([{ projectId: 'p-home', projectPath: home, config: helper('h1') }]);

      // LIST_DURABLE returns [] for the controller-helper store and filters controllerHelper rows in any project
      expect(await handlers.get(IPC.AGENT.LIST_DURABLE)!({}, 'dispatcher-helpers-folder')).toEqual([]);
      vi.mocked(agentConfig.listDurable).mockResolvedValueOnce([
        { id: 'reg_1', name: 'reg', color: 'indigo', createdAt: 'x' },
        { id: 'ctrl_h1', name: 'ctrl', color: 'cyan', createdAt: 'x', parentAgentId: 'disp', controllerHelper: true },
      ] as never);
      const durables = await handlers.get(IPC.AGENT.LIST_DURABLE)!({}, home) as Array<{ id: string }>;
      expect(durables.map((d) => d.id)).toEqual(['reg_1']);
    });
  });

  describe('deleting helpers from the UI (#2232)', () => {
    const helper = { id: 'h1', name: 'impl-ipc', parentAgentId: 'agent-1' };
    const clean = { dirty: 0, unpushed: 0, unmerged: 0 };
    let order: string[];

    beforeEach(() => {
      order = [];
      vi.mocked(agentConfig.getDurableConfig).mockResolvedValue(helper as never);
      vi.mocked(agentConfig.getDisposeChecks).mockImplementation(async () => { order.push('check'); return clean; });
      vi.mocked(agentSystem.killAgent).mockImplementation(async () => { order.push('kill'); });
      vi.mocked(agentConfig.disposeHelper).mockImplementation(async () => { order.push('dispose'); return { ok: true, message: 'Deleted', checks: clean }; });
      vi.mocked(agentSystem.isAgentRunning).mockReturnValue(false);
    });

    const dispose = (...args: unknown[]) => handlers.get(IPC.AGENT.DISPOSE_HELPER)!({}, '/project', 'h1', ...args);

    it('returns the delete checks', async () => {
      const result = await handlers.get(IPC.AGENT.GET_DISPOSE_CHECKS)!({}, '/project', 'h1');
      expect(agentConfig.getDisposeChecks).toHaveBeenCalledWith('/project', 'h1');
      expect(result).toEqual(clean);
    });

    it('checks, then deletes a helper main has asleep, under the orchestrator\'s lock', async () => {
      const result = await dispose();
      expect(order).toEqual(['check', 'dispose']);
      expect(orchestrationPolicy.withAgentLock).toHaveBeenCalledWith('/project', 'agent-1', expect.any(Function));
      expect(agentConfig.disposeHelper).toHaveBeenCalledWith('/project', 'h1', { force: false, expectedParentId: 'agent-1' });
      expect(agentSystem.killAgent).not.toHaveBeenCalled();
      expect(result.ok).toBe(true);
      expect(broadcastSnapshotRefresh).toHaveBeenCalled();
    });

    it('stops a helper main has running and waits for the exit, then checks again before deleting', async () => {
      vi.mocked(agentSystem.isAgentRunning).mockReturnValue(true);
      const result = await dispose();
      expect(order).toEqual(['check', 'kill', 'check', 'dispose']);
      expect(agentSystem.killAgent).toHaveBeenCalledWith('h1', '/project', undefined, 'user', { waitForExit: true });
      expect(result).toMatchObject({ ok: true, stopped: true });
    });

    it('refuses a check that couldn\'t run, even with force, without stopping anything', async () => {
      vi.mocked(agentSystem.isAgentRunning).mockReturnValue(true);
      vi.mocked(agentConfig.getDisposeChecks).mockResolvedValue({ dirty: 0, unpushed: 0, unmerged: null, error: 'its remote has never been fetched' });
      const result = await dispose(true);
      expect(result.ok).toBe(false);
      expect(result.message).toContain('its remote has never been fetched');
      expect(agentSystem.killAgent).not.toHaveBeenCalled();
      expect(agentConfig.disposeHelper).not.toHaveBeenCalled();
    });

    it('refuses work at risk without force, without stopping anything', async () => {
      vi.mocked(agentSystem.isAgentRunning).mockReturnValue(true);
      vi.mocked(agentConfig.getDisposeChecks).mockResolvedValue({ dirty: 2, unpushed: 0, unmerged: 0 });
      const result = await dispose();
      expect(result).toMatchObject({ ok: false, checks: { dirty: 2 } });
      expect(result.changed).toBeUndefined();
      expect(agentSystem.killAgent).not.toHaveBeenCalled();
      expect(agentConfig.disposeHelper).not.toHaveBeenCalled();
    });

    it('forces past the work the user saw', async () => {
      vi.mocked(agentConfig.getDisposeChecks).mockResolvedValue({ dirty: 2, unpushed: 1, unmerged: 0 });
      const result = await dispose(true, { dirty: 2, unpushed: 1, unmerged: 0 });
      expect(result.ok).toBe(true);
      expect(agentConfig.disposeHelper).toHaveBeenCalledWith('/project', 'h1', { force: true, expectedParentId: 'agent-1' });
    });

    it('asks again when there is more at risk than the user saw, before stopping', async () => {
      vi.mocked(agentSystem.isAgentRunning).mockReturnValue(true);
      vi.mocked(agentConfig.getDisposeChecks).mockResolvedValue({ dirty: 4, unpushed: 1, unmerged: 0 });
      const result = await dispose(true, { dirty: 2, unpushed: 1, unmerged: 0 });
      expect(result).toMatchObject({ ok: false, changed: true, checks: { dirty: 4 } });
      expect(agentSystem.killAgent).not.toHaveBeenCalled();
      expect(agentConfig.disposeHelper).not.toHaveBeenCalled();
    });

    it('asks again when the helper saved more work while it stopped', async () => {
      vi.mocked(agentSystem.isAgentRunning).mockReturnValue(true);
      let calls = 0;
      vi.mocked(agentConfig.getDisposeChecks).mockImplementation(async () => (++calls === 1
        ? { dirty: 1, unpushed: 0, unmerged: 0 }
        : { dirty: 1, unpushed: 3, unmerged: 3 }));
      const result = await dispose(true, { dirty: 1, unpushed: 0, unmerged: 0 });
      expect(result).toMatchObject({ ok: false, changed: true, stopped: true, checks: { unpushed: 3 } });
      expect(agentConfig.disposeHelper).not.toHaveBeenCalled();
      expect(broadcastSnapshotRefresh).not.toHaveBeenCalled();
    });

    it('rejects a malformed seen argument', async () => {
      await expect(async () => dispose(true, { dirty: 'lots' })).rejects.toThrow(/whole-number/);
    });

    it('refuses an agent that isn\'t a helper', async () => {
      vi.mocked(agentConfig.getDurableConfig).mockResolvedValue({ id: 'a1', name: 'lead' } as never);
      const result = await dispose();
      expect(result).toEqual({ ok: false, message: 'lead isn\'t a helper' });
      expect(agentConfig.getDisposeChecks).not.toHaveBeenCalled();
    });

    it('removes a deleted row and refuses a live one', async () => {
      vi.mocked(agentConfig.getDurableConfig).mockResolvedValueOnce({ ...helper, disposedAt: '2026-10-18T10:00:00Z' } as never);
      const removed = await handlers.get(IPC.AGENT.REMOVE_DISPOSED)!({}, '/project', 'h1');
      expect(agentConfig.deleteUnregister).toHaveBeenCalledWith('/project', 'h1');
      expect(removed.ok).toBe(true);

      vi.mocked(agentConfig.deleteUnregister).mockClear();
      const refused = await handlers.get(IPC.AGENT.REMOVE_DISPOSED)!({}, '/project', 'h1');
      expect(refused).toEqual({ ok: false, message: 'impl-ipc isn\'t deleted' });
      expect(agentConfig.deleteUnregister).not.toHaveBeenCalled();
    });

    it('removes a deleted row\'s own deleted helpers too (#3186)', async () => {
      vi.mocked(agentConfig.getDurableConfig).mockResolvedValueOnce({ ...helper, disposedAt: '2026-10-18T10:00:00Z' } as never);
      vi.mocked(removeDisposedHelpersOf).mockClear();
      await handlers.get(IPC.AGENT.REMOVE_DISPOSED)!({}, '/project', 'h1');
      expect(removeDisposedHelpersOf).toHaveBeenCalledWith('/project', 'h1');
    });

    it('clears many deleted rows, skipping gone ones and refusing live ones (#3186)', async () => {
      const disposed = { ...helper, disposedAt: '2026-10-18T10:00:00Z' };
      vi.mocked(agentConfig.getDurableConfig).mockImplementation(async (_p: string, id: string) => (
        id === 'live' ? helper : id === 'gone' ? undefined : { ...disposed, id }
      ) as never);
      vi.mocked(agentConfig.deleteUnregister).mockClear();
      vi.mocked(removeDisposedHelpersOf).mockClear();
      const result = await handlers.get(IPC.AGENT.REMOVE_DISPOSED_MANY)!({}, [
        { projectPath: '/a', agentId: 'd1' }, { projectPath: '/b', agentId: 'gone' }, { projectPath: '/b', agentId: 'live' }, { projectPath: '/b', agentId: 'd2' },
      ]);
      expect(result).toEqual({ removed: 2, failed: [{ agentId: 'live', message: 'impl-ipc isn\'t deleted' }] });
      expect(vi.mocked(agentConfig.deleteUnregister).mock.calls).toEqual([['/a', 'd1'], ['/b', 'd2']]);
      expect(vi.mocked(removeDisposedHelpersOf).mock.calls).toEqual([['/a', 'd1'], ['/b', 'd2']]);
      await expect(Promise.resolve().then(() => handlers.get(IPC.AGENT.REMOVE_DISPOSED_MANY)!({}, [{ projectPath: '/a' }]))).rejects.toThrow('needs a projectPath and an agentId');
    });

    describe('answering a held helper start (#2234)', () => {
      const approve = (...args: unknown[]) => handlers.get(IPC.AGENT.APPROVE_HELPER_START)!({}, ...args);
      const decline = (...args: unknown[]) => handlers.get(IPC.AGENT.DECLINE_HELPER_START)!({}, ...args);
      let sendMessage: ReturnType<typeof vi.fn>;

      beforeEach(() => {
        _resetStartRequestsForTesting();
        sendMessage = vi.fn(async () => ({ delivery: 'prompt', messageId: 'm1' }));
        vi.mocked(getAgentRuntime).mockReturnValue({ kind: 'chat', isRunning: () => true, getState: () => 'idle', sendMessage } as never);
      });

      it('validates the arguments in main', async () => {
        await expect(async () => approve('/project', 42)).rejects.toThrow();
        await expect(async () => decline(undefined, 'hstart_1')).rejects.toThrow();
      });

      it('refuses an unknown request', async () => {
        expect(await approve('/project', 'hstart_nope')).toMatchObject({ ok: false });
        expect(sendMessage).not.toHaveBeenCalled();
      });

      it('declines once, telling the orchestrator from main\'s stored data', async () => {
        const recorded = recordStartRequest('/project', 'agent-1', 'lead', { name: 'impl-api', task: 'Build it' });
        if (!recorded.ok) throw new Error('unexpected refusal');
        const id = recorded.request.requestId;
        expect(await decline('/project', id)).toEqual({ ok: true, message: 'Declined' });
        expect(sendMessage).toHaveBeenCalledWith(
          `[Clubhouse] The user declined your request to start helper "impl-api" (request ${id}). Nothing was created.`,
          expect.objectContaining({ source: 'mcp' }),
        );
        expect(await decline('/project', id)).toMatchObject({ ok: false });
        expect(await approve('/project', id)).toMatchObject({ ok: false });
      });

      it('lists the waiting requests', async () => {
        recordStartRequest('/project', 'agent-1', 'lead', { name: 'impl-api', task: 'Build it' });
        const list = await handlers.get(IPC.AGENT.LIST_HELPER_START_REQUESTS)!({});
        expect(list).toEqual([expect.objectContaining({ orchestratorId: 'agent-1', args: { name: 'impl-api', task: 'Build it' } })]);
      });
    });

    describe('reporting the user\'s delete decision', () => {
      const report = (...args: unknown[]) => handlers.get(IPC.AGENT.REPORT_DISPOSE_DECISION)!({}, ...args);
      let sendMessage: ReturnType<typeof vi.fn>;

      beforeEach(() => {
        _resetDisposeRequestsForTesting();
        sendMessage = vi.fn(async () => ({ delivery: 'prompt', messageId: 'm1' }));
        vi.mocked(getAgentRuntime).mockReturnValue({ kind: 'chat', isRunning: () => true, getState: () => 'idle', sendMessage } as never);
      });

      it('reports once to the parent main sent the request for, using the stored name', async () => {
        recordDisposeRequest('/project', 'h1', 'agent-1');
        const first = await report('/project', 'h1', 'declined');
        expect(first).toEqual({ ok: true, delivered: true, message: 'Reported' });
        expect(getAgentRuntime).toHaveBeenCalledWith('agent-1');
        expect(sendMessage).toHaveBeenCalledWith(
          '[Clubhouse] The user declined your request to dispose of impl-ipc. Nothing was changed.',
          expect.objectContaining({ source: 'mcp' }),
        );
        // Used up: a second report for the same request is refused.
        const second = await report('/project', 'h1', 'disposed');
        expect(second).toMatchObject({ ok: false, delivered: false });
        expect(sendMessage).toHaveBeenCalledTimes(1);
      });

      it('refuses without a pending request', async () => {
        const result = await report('/project', 'h1', 'disposed');
        expect(result).toEqual({ ok: false, delivered: false, message: 'No dispose request for impl-ipc is waiting on the user' });
        expect(sendMessage).not.toHaveBeenCalled();
      });

      it('refuses a request recorded for another orchestrator', async () => {
        recordDisposeRequest('/project', 'h1', 'someone-else');
        expect(await report('/project', 'h1', 'declined')).toMatchObject({ ok: false });
        expect(sendMessage).not.toHaveBeenCalled();
      });

      it('refuses a non-helper', async () => {
        vi.mocked(agentConfig.getDurableConfig).mockResolvedValue({ id: 'a1', name: 'lead' } as never);
        recordDisposeRequest('/project', 'a1', 'agent-1');
        expect(await report('/project', 'a1', 'declined')).toEqual({ ok: false, delivered: false, message: 'lead isn\'t a helper' });
        expect(sendMessage).not.toHaveBeenCalled();
      });

      it('uses up the request even when the orchestrator isn\'t running', async () => {
        vi.mocked(getAgentRuntime).mockReturnValue(undefined);
        recordDisposeRequest('/project', 'h1', 'agent-1');
        expect(await report('/project', 'h1', 'disposed')).toMatchObject({ ok: true, delivered: false });
        expect(keepForOwner).toHaveBeenCalledTimes(1);
        expect(await report('/project', 'h1', 'disposed')).toMatchObject({ ok: false });
        expect(keepForOwner).toHaveBeenCalledTimes(1);
      });

      it('keeps the decision for later when the orchestrator is shutting down', async () => {
        sendMessage.mockRejectedValue(new AgentStoppingError('agent-1'));
        recordDisposeRequest('/project', 'h1', 'agent-1');
        expect(await report('/project', 'h1', 'disposed')).toEqual({
          ok: true, delivered: false, message: 'The orchestrator is shutting down. It is told when it next wakes.',
        });
        expect(keepForOwner).toHaveBeenCalledWith('agent-1', expect.objectContaining({ helperId: 'h1' }), false);
      });

      it('rejects an unknown decision', async () => {
        await expect(report('/project', 'h1', 'maybe')).rejects.toThrow(/Unknown decision/);
      });
    });
  });

  describe('orchestration policy (#2228)', () => {
    it('reads, sets and queries through the policy service', async () => {
      await handlers.get(IPC.AGENT.GET_ORCHESTRATION_POLICY)!({}, '/project', 'agent-1');
      expect(orchestrationPolicy.getOrchestrationPolicy).toHaveBeenCalledWith('/project', 'agent-1');
      await handlers.get(IPC.AGENT.SET_ORCHESTRATION_POLICY)!({}, '/project', 'agent-1', { orchestrate: true });
      expect(orchestrationPolicy.setOrchestrationPolicy).toHaveBeenCalledWith('/project', 'agent-1', { orchestrate: true });
      expect(broadcastSnapshotRefresh).toHaveBeenCalled();
      await handlers.get(IPC.AGENT.RESOLVE_HELPER_ACCESS)!({}, '/project', 'agent-1', 'copilot-cli');
      expect(orchestrationPolicy.resolveHelperLaunchSettings).toHaveBeenCalledWith('/project', 'agent-1', { helperProvider: 'copilot-cli' });
    });

    it('turns orchestration off with a helper choice', async () => {
      const result = await handlers.get(IPC.AGENT.TURN_OFF_ORCHESTRATION)!({}, '/project', 'agent-1', 'dispose', true);
      expect(orchestrationPolicy.turnOffOrchestration).toHaveBeenCalledWith('/project', 'agent-1', 'dispose', { force: true });
      expect(result.ok).toBe(true);
      expect(broadcastSnapshotRefresh).toHaveBeenCalled();
    });

    it('rejects an unknown turn-off choice', async () => {
      await expect(handlers.get(IPC.AGENT.TURN_OFF_ORCHESTRATION)!({}, '/project', 'agent-1', 'maybe')).rejects.toThrow(/Unknown choice/);
      expect(orchestrationPolicy.turnOffOrchestration).not.toHaveBeenCalled();
    });
  });

  it('REORDER_DURABLE delegates to agentConfig.reorderDurable and broadcasts snapshot', async () => {
    const handler = handlers.get(IPC.AGENT.REORDER_DURABLE)!;
    await handler({}, '/project', ['a2', 'a1', 'a3']);
    expect(agentConfig.reorderDurable).toHaveBeenCalledWith('/project', ['a2', 'a1', 'a3']);
    const { broadcastSnapshotRefresh } = await import('../services/annex-server');
    expect(broadcastSnapshotRefresh).toHaveBeenCalled();
  });

  // --- Icons ---

  it('PICK_ICON returns null when no focused window', async () => {
    vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValueOnce(null);
    const handler = handlers.get(IPC.AGENT.PICK_ICON)!;
    const result = await handler({});
    expect(result).toBeNull();
  });

  it('PICK_ICON returns null when dialog is canceled', async () => {
    const handler = handlers.get(IPC.AGENT.PICK_ICON)!;
    const result = await handler({});
    expect(result).toBeNull();
  });

  it('SAVE_ICON delegates to agentConfig.saveAgentIcon', async () => {
    const handler = handlers.get(IPC.AGENT.SAVE_ICON)!;
    const result = await handler({}, '/project', 'agent-1', 'data:image/png;base64,abc');
    expect(agentConfig.saveAgentIcon).toHaveBeenCalledWith('/project', 'agent-1', 'data:image/png;base64,abc');
    expect(result).toBe('icon-filename.png');
    expect(broadcastSnapshotRefresh).toHaveBeenCalled();
  });

  it('READ_ICON delegates to agentConfig.readAgentIconData', async () => {
    const handler = handlers.get(IPC.AGENT.READ_ICON)!;
    const result = await handler({}, 'icon.png');
    expect(agentConfig.readAgentIconData).toHaveBeenCalledWith('icon.png');
    expect(result).toBe('data:image/png;base64,abc');
  });

  it('REMOVE_ICON delegates to agentConfig.removeAgentIcon', async () => {
    const handler = handlers.get(IPC.AGENT.REMOVE_ICON)!;
    await handler({}, '/project', 'agent-1');
    expect(agentConfig.removeAgentIcon).toHaveBeenCalledWith('/project', 'agent-1');
  });

  // --- Worktree & Delete variants ---

  it('GET_WORKTREE_STATUS delegates to agentConfig.getWorktreeStatus', async () => {
    const handler = handlers.get(IPC.AGENT.GET_WORKTREE_STATUS)!;
    const result = await handler({}, '/project', 'agent-1');
    expect(agentConfig.getWorktreeStatus).toHaveBeenCalledWith('/project', 'agent-1');
    expect(result).toEqual({ clean: true, branch: 'main' });
  });

  it.each(['commit-push', 'cleanup-branch', 'force', 'unregister'] as const)('DELETE_AGENT %s goes to the delete service with the helper choice', async (mode) => {
    const handler = handlers.get(IPC.AGENT.DELETE_AGENT)!;
    const result = await handler({}, '/project', 'agent-1', mode, 'dispose');
    expect(agentDelete.deleteAgent).toHaveBeenCalledWith('/project', 'agent-1', { mode, savePath: undefined, helpers: 'dispose' });
    expect(result).toEqual({ ok: true, message: 'Deleted the agent and its worktree', deleted: true });
  });

  it('DELETE_AGENT refuses an unknown mode or helper choice', async () => {
    const handler = handlers.get(IPC.AGENT.DELETE_AGENT)!;
    await expect(handler({}, '/project', 'agent-1', 'shred')).rejects.toThrow(/Unknown delete mode/);
    await expect(handler({}, '/project', 'agent-1', 'force', 'abandon')).rejects.toThrow(/Unknown helper choice/);
    expect(agentDelete.deleteAgent).not.toHaveBeenCalled();
  });

  it('DELETE_AGENT refreshes windows when helpers were deleted though the agent stayed', async () => {
    vi.mocked(agentDelete.deleteAgent).mockResolvedValueOnce({
      ok: false, message: 'locked', helpers: { ok: true, message: 'Deleted 1 helper(s)', helperIds: ['h1'] },
    });
    await handlers.get(IPC.AGENT.DELETE_AGENT)!({}, '/project', 'agent-1', 'force', 'dispose');
    expect(broadcastSnapshotRefresh).toHaveBeenCalled();
  });

  it('DELETE_AGENT save-patch cannot bypass the original preview with the old wire shape', async () => {
    const result = await handlers.get(IPC.AGENT.DELETE_AGENT)!({}, '/project', 'agent-1', 'save-patch', 'dispose');
    expect(result).toEqual({ ok: false, message: 'Refresh the original export preview before saving. Nothing was stopped or deleted.' });
    expect(dialog.showSaveDialog).not.toHaveBeenCalled(); expect(agentDelete.deleteAgent).not.toHaveBeenCalled();
  });

  it('DELETE_AGENT save-patch passes only the main-owned chosen file through the preview adapter', async () => {
    await handlers.get(IPC.AGENT.DELETE_AGENT)!({}, '/project', 'agent-1', 'save-patch', undefined, 'opaque-reference');
    expect(agentDelete.deleteAgent).toHaveBeenCalledWith('/project', 'agent-1', { mode: 'save-patch', savePath: '/tmp/agent.patch', helpers: undefined });
  });

  // --- Orchestrator-based ---

  it('SPAWN_AGENT delegates to agentSystem.spawnAgent', async () => {
    const params = { agentId: 'a1', projectPath: '/p', cwd: '/p', kind: 'durable' as const };
    const handler = handlers.get(IPC.AGENT.SPAWN_AGENT)!;
    await handler({}, params);
    expect(agentSystem.spawnAgent).toHaveBeenCalledWith({ ...params, unattended: false });
  });

  it("SPAWN_AGENT is always a person's start, whatever the renderer sends", async () => {
    await handlers.get(IPC.AGENT.SPAWN_AGENT)!({}, { agentId: 'helper-1', projectPath: '/p', cwd: '/p', kind: 'durable', unattended: true });
    expect(vi.mocked(agentSystem.spawnAgent).mock.calls.at(-1)![0].unattended).toBe(false);
  });

  it('SPAWN_AGENT takes a quick launch\'s part changes as a bounded list of ids (#2928)', async () => {
    const handler = handlers.get(IPC.AGENT.SPAWN_AGENT)!;
    const quick = (managedTemplate: unknown) => ({ agentId: 'q1', projectPath: '/p', cwd: '/p', kind: 'quick', managedTemplate });
    const ok = quick({ id: 't', agentName: 'q', addParts: ['a'], removeParts: ['b'] });
    await handler({}, ok);
    expect(agentSystem.spawnAgent).toHaveBeenCalledWith({ ...ok, unattended: false, quickOwner: { kind: 'user' }, chain: [] });
    vi.mocked(agentSystem.spawnAgent).mockClear();
    for (const bad of [
      { id: 't', agentName: 'q', addParts: 'a' },
      { id: 't', agentName: 'q', removeParts: [1] },
      { id: 't', agentName: 'q', addParts: [''] },
      { id: 't', agentName: 'q', addParts: Array.from({ length: 51 }, (_, i) => `p${i}`) },
    ]) {
      await expect(Promise.resolve().then(() => handler({}, quick(bad)))).rejects.toThrow();
    }
    expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
  });

  it('SPAWN_AGENT forwards quick identity but owns its provenance and validates identity fields', async () => {
    const handler = handlers.get(IPC.AGENT.SPAWN_AGENT)!;
    const quick = { agentId: 'q1', projectPath: '/p', cwd: '/p', kind: 'quick', name: 'Review', parentAgentId: 'lead' };
    await handler({}, { ...quick, quickOwner: { kind: 'action', actionId: 'spoofed' }, chain: ['spoofed'] });
    expect(agentSystem.spawnAgent).toHaveBeenCalledWith({ ...quick, unattended: false, quickOwner: { kind: 'user' }, chain: [] });
    for (const bad of [{ name: '' }, { name: 7 }, { parentAgentId: '' }, { parentAgentId: [] }]) {
      await expect(Promise.resolve().then(() => handler({}, { ...quick, ...bad }))).rejects.toThrow();
    }
  });
  it('SPAWN_AGENT scrubs a planted mission in both message and stack without changing the thrown error (#1919 QA)', async () => {
    const mission = 'IPC-SPAWN-PRIVATE-MISSION-1919';
    const error = new Error(`EACCES: ${mission}`);
    vi.mocked(agentSystem.spawnAgent).mockRejectedValueOnce(error);
    const handler = handlers.get(IPC.AGENT.SPAWN_AGENT)!;
    await expect(handler({}, { agentId: 'a1', projectPath: '/p', cwd: '/p', kind: 'quick', mission })).rejects.toBe(error);
    const log = vi.mocked(appLog).mock.calls.find((c) => c[2] === 'Agent spawn failed');
    expect(log?.[3]?.meta?.error).toBe(`EACCES: <redacted: ${mission.length} chars>`);
    expect(log?.[3]?.meta?.stack).toContain(`<redacted: ${mission.length} chars>`);
    expect(JSON.stringify(log)).not.toContain(mission);
    expect(error.stack).toContain(mission);
  });

  it('SPAWN_AGENT logs and rethrows on error', async () => {
    vi.mocked(agentSystem.spawnAgent).mockRejectedValueOnce(new Error('spawn failed'));
    const handler = handlers.get(IPC.AGENT.SPAWN_AGENT)!;
    await expect(handler({}, { agentId: 'a1', projectPath: '/p', cwd: '/p', kind: 'durable', orchestrator: 'claude-code' })).rejects.toThrow('spawn failed');
    expect(appLog).toHaveBeenCalledWith('core:ipc', 'error', 'Agent spawn failed', expect.objectContaining({
      meta: expect.objectContaining({ agentId: 'a1', error: 'spawn failed' }),
    }));
  });

  it('KILL_AGENT delegates to agentSystem.killAgent', async () => {
    const handler = handlers.get(IPC.AGENT.KILL_AGENT)!;
    await handler({}, 'a1', '/project');
    expect(agentSystem.killAgent).toHaveBeenCalledWith('a1', '/project', undefined, 'user', { waitForExit: undefined });
  });

  it('KILL_AGENT passes waitForExit through for restarts that resume', async () => {
    const handler = handlers.get(IPC.AGENT.KILL_AGENT)!;
    await handler({}, 'a1', '/project', true);
    expect(agentSystem.killAgent).toHaveBeenCalledWith('a1', '/project', undefined, 'user', { waitForExit: true });
  });

  it('KILL_AGENT passes the quick auto-exit through, and only when set', async () => {
    const handler = handlers.get(IPC.AGENT.KILL_AGENT)!;
    await handler({}, 'q1', '/project', undefined, true);
    expect(agentSystem.killAgent).toHaveBeenLastCalledWith('q1', '/project', undefined, 'user', { waitForExit: undefined, quickAutoExit: true });
    await handler({}, 'q1', '/project', undefined, false);
    expect(vi.mocked(agentSystem.killAgent).mock.lastCall![4]).not.toHaveProperty('quickAutoExit');
  });

  it('READ_QUICK_SUMMARY delegates to readQuickSummary', async () => {
    const handler = handlers.get(IPC.AGENT.READ_QUICK_SUMMARY)!;
    const result = await handler({}, 'a1');
    expect(readQuickSummary).toHaveBeenCalledWith('a1');
    expect(result).toBe('Quick summary');
  });

  it('GET_MODEL_OPTIONS delegates to provider.getModelOptions', async () => {
    const handler = handlers.get(IPC.AGENT.GET_MODEL_OPTIONS)!;
    const result = await handler({}, '/project', 'claude-code');
    expect(agentSystem.resolveOrchestrator).toHaveBeenCalledWith('/project', 'claude-code');
    expect(result).toEqual([{ id: 'default', label: 'Default' }]);
  });

  it('GET_MODEL_OPTIONS lists models for the CLI\'s local login, with no env override', async () => {
    const getModelOptions = vi.fn(async () => [{ id: 'default', label: 'Default' }]);
    vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValueOnce({ id: 'codex-cli', getModelOptions } as never);
    await handlers.get(IPC.AGENT.GET_MODEL_OPTIONS)!({}, '/project', 'codex-cli');
    expect(getModelOptions).toHaveBeenCalledWith();
  });

  it('CHECK_ORCHESTRATOR delegates to agentSystem.checkAvailability', async () => {
    const handler = handlers.get(IPC.AGENT.CHECK_ORCHESTRATOR)!;
    const result = await handler({}, '/project', 'claude-code');
    expect(agentSystem.checkAvailability).toHaveBeenCalledWith('/project', 'claude-code');
    expect(result).toEqual({ available: true });
  });

  it('GET_ORCHESTRATORS delegates to agentSystem.getAvailableOrchestrators', async () => {
    const handler = handlers.get(IPC.AGENT.GET_ORCHESTRATORS)!;
    const result = await handler({});
    expect(agentSystem.getAvailableOrchestrators).toHaveBeenCalled();
    expect(result).toEqual(['claude-code', 'aider']);
  });

  it('GET_SUMMARY_INSTRUCTION delegates to buildSummaryInstruction', async () => {
    const handler = handlers.get(IPC.AGENT.GET_SUMMARY_INSTRUCTION)!;
    const result = await handler({}, 'a1');
    expect(buildSummaryInstruction).toHaveBeenCalledWith('a1');
    expect(result).toBe('Summarize the work done.');
  });

  it('READ_TRANSCRIPT delegates to headlessManager.readTranscript', async () => {
    const handler = handlers.get(IPC.AGENT.READ_TRANSCRIPT)!;
    const result = await handler({}, 'a1');
    expect(headlessManager.readTranscript).toHaveBeenCalledWith('a1');
    expect(result).toBe('transcript text');
  });

  it('GET_TRANSCRIPT_INFO delegates to headlessManager.getTranscriptInfo', async () => {
    const handler = handlers.get(IPC.AGENT.GET_TRANSCRIPT_INFO)!;
    const result = await handler({}, 'a1');
    expect(headlessManager.getTranscriptInfo).toHaveBeenCalledWith('a1');
    expect(result).toEqual({ totalEvents: 10, fileSizeBytes: 1024 });
  });

  it('READ_TRANSCRIPT_PAGE delegates to headlessManager.readTranscriptPage', async () => {
    const handler = handlers.get(IPC.AGENT.READ_TRANSCRIPT_PAGE)!;
    const result = await handler({}, 'a1', 0, 50);
    expect(headlessManager.readTranscriptPage).toHaveBeenCalledWith('a1', 0, 50);
    expect(result).toEqual({ events: [{ type: 'result' }], totalEvents: 10 });
  });

  it('READ_TRANSCRIPT_FROM delegates to headlessManager.readTranscriptFrom with the cursor', async () => {
    const handler = handlers.get(IPC.AGENT.READ_TRANSCRIPT_FROM)!;
    const result = await handler({}, 'a1', 1024);
    expect(headlessManager.readTranscriptFrom).toHaveBeenCalledWith('a1', 1024);
    expect(result).toMatchObject({ cursor: 42 });
  });

  it('reads a remote run\'s transcript from its host, never from this computer\'s run records (#4668)', async () => {
    const id = 'remote||sat-fp||quick_run_1';
    expect(await handlers.get(IPC.AGENT.READ_TRANSCRIPT)!({}, id)).toBe('remote transcript');
    expect(await handlers.get(IPC.AGENT.GET_TRANSCRIPT_INFO)!({}, id)).toEqual({ totalEvents: 3, fileSizeBytes: 90 });
    expect(await handlers.get(IPC.AGENT.READ_TRANSCRIPT_PAGE)!({}, id, 0, 100)).toEqual({ events: [{ type: 'remote' }], totalEvents: 3 });
    expect(await handlers.get(IPC.AGENT.READ_TRANSCRIPT_FROM)!({}, id, 64)).toMatchObject({ cursor: 7 });
    expect(remoteRuns.full).toHaveBeenCalledWith('sat-fp', 'quick_run_1');
    expect(remoteRuns.info).toHaveBeenCalledWith('sat-fp', 'quick_run_1');
    expect(remoteRuns.page).toHaveBeenCalledWith('sat-fp', 'quick_run_1', 0, 100);
    expect(remoteRuns.from).toHaveBeenCalledWith('sat-fp', 'quick_run_1', 64);
    expect(headlessManager.readTranscript).not.toHaveBeenCalled();
    expect(headlessManager.getTranscriptInfo).not.toHaveBeenCalled();
    expect(headlessManager.readTranscriptPage).not.toHaveBeenCalled();
    expect(headlessManager.readTranscriptFrom).not.toHaveBeenCalled();
  });

  it('refuses a malformed remote run id instead of reading it locally', async () => {
    await expect(handlers.get(IPC.AGENT.READ_TRANSCRIPT)!({}, 'remote||')).rejects.toThrow('Invalid remote run');
    expect(headlessManager.readTranscript).not.toHaveBeenCalled();
    expect(remoteRuns.full).not.toHaveBeenCalled();
  });

  // --- Input validation ---

  it('rejects non-string projectPath for LIST_DURABLE', () => {
    const handler = handlers.get(IPC.AGENT.LIST_DURABLE)!;
    expect(() => handler({}, 123)).toThrow('must be a string');
  });

  it('rejects non-string agentId for DELETE_DURABLE', () => {
    const handler = handlers.get(IPC.AGENT.DELETE_DURABLE)!;
    expect(() => handler({}, '/project', null)).toThrow('must be a string');
  });

  it('rejects non-object updates for UPDATE_DURABLE', () => {
    const handler = handlers.get(IPC.AGENT.UPDATE_DURABLE)!;
    expect(() => handler({}, '/project', 'a1', 'not-an-object')).toThrow('must be an object');
  });

  it('rejects SPAWN_AGENT with missing required fields', () => {
    const handler = handlers.get(IPC.AGENT.SPAWN_AGENT)!;
    expect(() => handler({}, { agentId: 'a1' })).toThrow('projectPath must be a non-empty string');
  });

  it('rejects SPAWN_AGENT with non-object param', () => {
    const handler = handlers.get(IPC.AGENT.SPAWN_AGENT)!;
    expect(() => handler({}, 'not-an-object')).toThrow('must be an object');
  });

  it('rejects non-integer offset for READ_TRANSCRIPT_PAGE', () => {
    const handler = handlers.get(IPC.AGENT.READ_TRANSCRIPT_PAGE)!;
    expect(() => handler({}, 'a1', 1.5, 10)).toThrow('must be an integer');
  });

  // ── Durable permission queue (issue #1553) ─────────────────────────
  // These run against the real queue and agent registry: the point of the
  // channel is the authorization it enforces, which a mock would erase.
  describe('durable agent permissions', () => {
    beforeEach(() => {
      permissionQueue.reset();
      agentRegistry.untrack('agent-1');
      agentRegistry.untrack('agent-2');
      agentRegistry.register('agent-1', {
        projectPath: '/project', orchestrator: 'claude-code', runtime: 'pty',
      });
      agentRegistry.register('agent-2', {
        projectPath: '/project', orchestrator: 'claude-code', runtime: 'pty',
      });
    });

    it('registers the durable permission channels', () => {
      expect(handlers.has(IPC.AGENT.LIST_PENDING_PERMISSIONS)).toBe(true);
      expect(handlers.has(IPC.AGENT.RESOLVE_PENDING_PERMISSION)).toBe(true);
    });

    it('LIST_PENDING_PERMISSIONS returns everything when no agent is given', async () => {
      permissionQueue.createPermission('agent-1', 'Skill');
      permissionQueue.createPermission('agent-2', 'AskUserQuestion');

      const result = await handlers.get(IPC.AGENT.LIST_PENDING_PERMISSIONS)!({});

      expect(result).toHaveLength(2);
    });

    it('LIST_PENDING_PERMISSIONS filters by agent', async () => {
      permissionQueue.createPermission('agent-1', 'Skill');
      permissionQueue.createPermission('agent-2', 'AskUserQuestion');

      const result = await handlers.get(IPC.AGENT.LIST_PENDING_PERMISSIONS)!({}, 'agent-2');

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ agentId: 'agent-2', toolName: 'AskUserQuestion' });
    });

    it('RESOLVE_PENDING_PERMISSION applies an allow decision', async () => {
      const { requestId, decision } = permissionQueue.createPermission('agent-1', 'Skill');

      const result = await handlers.get(IPC.AGENT.RESOLVE_PENDING_PERMISSION)!(
        {}, 'agent-1', requestId, 'allow',
      );

      expect(result).toEqual({ status: 'resolved' });
      await expect(decision).resolves.toBe('allow');
    });

    it('RESOLVE_PENDING_PERMISSION applies a deny decision', async () => {
      const { requestId, decision } = permissionQueue.createPermission('agent-1', 'Skill');

      const result = await handlers.get(IPC.AGENT.RESOLVE_PENDING_PERMISSION)!(
        {}, 'agent-1', requestId, 'deny',
      );

      expect(result).toEqual({ status: 'resolved' });
      await expect(decision).resolves.toBe('deny');
    });

    it('rejects a decision value that is not allow/deny', async () => {
      const { requestId } = permissionQueue.createPermission('agent-1', 'Skill');

      for (const bad of ['ask', 'ALLOW', 'allow ', 'yes']) {
        const result = await handlers.get(IPC.AGENT.RESOLVE_PENDING_PERMISSION)!(
          {}, 'agent-1', requestId, bad,
        );
        expect(result).toEqual({ status: 'rejected', reason: 'invalid_decision' });
      }
      // Still pending — nothing was applied.
      expect(pendingById(requestId)).toBeDefined();
    });

    it('rejects non-string arguments before they reach the queue', async () => {
      const { requestId } = permissionQueue.createPermission('agent-1', 'Skill');
      const handler = handlers.get(IPC.AGENT.RESOLVE_PENDING_PERMISSION)!;

      // withValidatedArgs rejects the call before the handler body runs, so
      // these throw synchronously rather than returning a rejected promise.
      expect(() => handler({}, 'agent-1', requestId, { toString: () => 'allow' })).toThrow(/must be a string/);
      expect(() => handler({}, 'agent-1', requestId, null)).toThrow(/must be a string/);
      expect(() => handler({}, 42, requestId, 'allow')).toThrow(/must be a string/);
      expect(() => handler({}, 'agent-1', '', 'allow')).toThrow(/at least 1 character/);
      expect(() => handler({}, 'agent-1', requestId)).toThrow(/must be a string/);

      expect(pendingById(requestId)).toBeDefined();
    });

    it('refuses to resolve a request belonging to another agent', async () => {
      const { requestId, decision } = permissionQueue.createPermission('agent-1', 'Skill');

      // agent-2 is a legitimate registered agent — it still must not be able
      // to answer agent-1's permission request.
      const result = await handlers.get(IPC.AGENT.RESOLVE_PENDING_PERMISSION)!(
        {}, 'agent-2', requestId, 'allow',
      );

      expect(result).toEqual({ status: 'rejected', reason: 'agent_mismatch' });
      expect(pendingById(requestId)).toBeDefined();
      permissionQueue.resolvePermission(requestId, 'deny');
      await expect(decision).resolves.toBe('deny');
    });

    it('refuses when the agent is not registered', async () => {
      const { requestId } = permissionQueue.createPermission('ghost', 'Skill');

      const result = await handlers.get(IPC.AGENT.RESOLVE_PENDING_PERMISSION)!(
        {}, 'ghost', requestId, 'allow',
      );

      expect(result).toEqual({ status: 'rejected', reason: 'unknown_agent' });
      expect(pendingById(requestId)).toBeDefined();
    });

    it('refuses an unknown request id', async () => {
      const result = await handlers.get(IPC.AGENT.RESOLVE_PENDING_PERMISSION)!(
        {}, 'agent-1', 'not-a-real-request', 'allow',
      );

      expect(result).toEqual({ status: 'rejected', reason: 'not_found' });
    });

    it('refuses a request whose deadline has passed', async () => {
      vi.useFakeTimers();
      const { requestId } = permissionQueue.createPermission('agent-1', 'Skill', undefined, undefined, 1_000);
      vi.setSystemTime(Date.now() + 1_001);

      const result = await handlers.get(IPC.AGENT.RESOLVE_PENDING_PERMISSION)!(
        {}, 'agent-1', requestId, 'allow',
      );

      expect(result).toEqual({ status: 'rejected', reason: 'expired' });
      vi.useRealTimers();
    });

    it('a second decision on the same request is refused', async () => {
      const { requestId, decision } = permissionQueue.createPermission('agent-1', 'Skill');
      const handler = handlers.get(IPC.AGENT.RESOLVE_PENDING_PERMISSION)!;

      expect(await handler({}, 'agent-1', requestId, 'deny')).toEqual({ status: 'resolved' });
      expect(await handler({}, 'agent-1', requestId, 'allow')).toEqual({ status: 'rejected', reason: 'not_found' });

      await expect(decision).resolves.toBe('deny');
    });
  });

  describe('config change events', () => {
    it('tells the windows once per burst of config writes to a project', async () => {
      vi.useFakeTimers();
      try {
        const send = vi.fn();
        vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([{ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }] as never);
        expect(configChange.listener).toBeTypeOf('function');
        configChange.listener!('/project');
        configChange.listener!('/project');
        configChange.listener!('/other');
        expect(send).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(CONFIG_CHANGE_DEBOUNCE_MS);
        const sent = send.mock.calls.filter(([channel]) => channel === IPC.AGENT.CONFIGS_CHANGED);
        expect(sent).toEqual([[IPC.AGENT.CONFIGS_CHANGED, '/project'], [IPC.AGENT.CONFIGS_CHANGED, '/other']]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('refreshes the Annex snapshot only when an agent\'s name or look changed', async () => {
      vi.useFakeTimers();
      try {
        const write = async (agents: object[]) => {
          vi.mocked(agentConfig.listDurable).mockResolvedValue(agents as never);
          vi.mocked(broadcastSnapshotRefresh).mockClear();
          configChange.listener!('/phones');
          await vi.advanceTimersByTimeAsync(CONFIG_CHANGE_DEBOUNCE_MS);
          return vi.mocked(broadcastSnapshotRefresh).mock.calls.length;
        };
        const agent = { id: 'a1', name: 'Bot', color: 'rose' };
        expect(await write([agent])).toBe(1);
        expect(await write([{ ...agent, lastSessionId: 'new' }])).toBe(0);
        expect(await write([{ ...agent, color: 'teal' }])).toBe(1);
        expect(await write([{ ...agent, color: 'teal', emoji: '🦊' }])).toBe(1);
        expect(await write([{ ...agent, color: 'teal', icon: 'a1.png' }])).toBe(1);
        expect(await write([{ ...agent, name: 'Renamed', color: 'teal', icon: 'a1.png' }])).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('names the agents changed when phones can take them one by one, and otherwise asks for a whole snapshot', async () => {
      vi.useFakeTimers();
      try {
        const write = async (...agents: object[]) => {
          vi.mocked(agentConfig.listDurable).mockResolvedValue(agents as never);
          vi.mocked(broadcastSnapshotRefresh).mockClear();
          configChange.listener!('/patches');
          await vi.advanceTimersByTimeAsync(CONFIG_CHANGE_DEBOUNCE_MS);
          return vi.mocked(broadcastSnapshotRefresh).mock.calls;
        };
        const changed = (...agentIds: string[]) => [[{ projectPath: '/patches', agentIds }]];
        const one = { id: 'a1', name: 'One', color: 'rose' };
        const two = { id: 'a2', name: 'Two', color: 'teal' };
        // Nothing to compare with yet.
        expect(await write(one)).toEqual([[undefined]]);
        expect(await write({ ...one, name: 'Renamed' })).toEqual(changed('a1'));
        expect(await write(one, two)).toEqual(changed('a1', 'a2'));
        for (const agents of [[two, one], [{ ...two, icon: 'a2.png' }, one], [one]]) expect(await write(...agents)).toEqual([[undefined]]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('GET_SESSION_SUMMARY (#2277)', () => {
    const SECRET = 'TOP-SECRET-SESSION-CONTENT';
    const provider = {
      id: 'copilot-cli',
      getCapabilities: () => ({ sessionResume: true }),
      listSessions: vi.fn(async () => []),
      extractSessionId: vi.fn(() => null),
      readSessionTranscript: vi.fn(async (_id: string, _cwd: string, opts?: { stats?: Record<string, unknown> }) => {
        Object.assign(opts!.stats!, { lookupMs: 1.4, readMs: 2.6, probes: 2, found: true, fileBytes: 10, bytesRead: 10 });
        return [{ type: 'result', result: SECRET, timestamp: Date.now() }];
      }),
    };

    it('caps the transcript read and logs per-stage timing at debug, without content', async () => {
      vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValueOnce(provider as never);
      const summary = await handlers.get(IPC.AGENT.GET_SESSION_SUMMARY)!({}, '/project', 'agent-1', 'sess-uuid-1', 'copilot-cli');
      expect(summary.summary).toBe(SECRET);

      const opts = provider.readSessionTranscript.mock.calls[0][2];
      expect(opts?.stats).toBeDefined();
      expect((opts as { maxBytes?: number }).maxBytes).toBeGreaterThan(0);

      const call = vi.mocked(appLog).mock.calls.find((c) => c[2] === 'Session summary timing');
      expect(call?.[1]).toBe('debug');
      const meta = call![3]!.meta!;
      expect(meta).toMatchObject({ provider: 'copilot-cli', probes: 2, lookupMs: 1, readMs: 3, rawEvents: 1 });
      for (const k of ['resolveMs', 'transcriptMs', 'summarizeMs', 'totalMs']) expect(typeof meta[k]).toBe('number');
      const logged = JSON.stringify(meta);
      expect(logged).not.toContain(SECRET);
      expect(logged).not.toContain('sess-uuid-1');
      expect(logged).not.toContain('/project');
    });

    it('still logs timing when the session is missing', async () => {
      vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValueOnce({ ...provider, readSessionTranscript: vi.fn(async () => null) } as never);
      expect(await handlers.get(IPC.AGENT.GET_SESSION_SUMMARY)!({}, '/project', 'agent-1', 'sess-uuid-1')).toBeNull();
      const call = vi.mocked(appLog).mock.calls.find((c) => c[2] === 'Session summary timing');
      expect(call?.[3]?.meta).toMatchObject({ provider: 'copilot-cli' });
    });
  });
});

describe('agent-handlers: finished quick agents (#2467)', () => {
  let handlers: Map<string, (...args: any[]) => any>;

  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    handlers = new Map();
    vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: any) => {
      handlers.set(channel, wrapTestHostHandler(handler));
    });
    registerAgentHandlers();
  });

  it('hands the window\'s localStorage lists to the store and returns the stored lists', async () => {
    const legacy = { p: [] };
    expect(await handlers.get(IPC.AGENT.FINISHED_QUICK_HYDRATE)!({}, legacy)).toEqual({ p: [] });
    expect(finishedQuickStore.hydrateFinishedQuickAgents).toHaveBeenCalledWith(legacy);
  });

  it('applies a valid op with its window and sequence, and refuses anything else', async () => {
    const op = { type: 'dismiss', projectId: 'p', agentId: 'quick_1' };
    await handlers.get(IPC.AGENT.FINISHED_QUICK_APPLY)!({}, 'window-1', 3, op);
    expect(finishedQuickStore.applyFinishedQuickAgentChange).toHaveBeenCalledWith(op, { clientId: 'window-1', seq: 3 });
    await expect(async () => handlers.get(IPC.AGENT.FINISHED_QUICK_APPLY)!({}, 'window-1', 4, { type: 'dismiss', projectId: 'p' })).rejects.toThrow();
    await expect(async () => handlers.get(IPC.AGENT.FINISHED_QUICK_APPLY)!({}, 'window-1', 4, { type: 'add', record: { id: 'x' } })).rejects.toThrow();
    await expect(async () => handlers.get(IPC.AGENT.FINISHED_QUICK_APPLY)!({}, 'window-1', 0, op)).rejects.toThrow();
    expect(finishedQuickStore.applyFinishedQuickAgentChange).toHaveBeenCalledTimes(1);
  });

  it('broadcasts every change to the windows', () => {
    const send = vi.fn();
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([{ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }] as never);
    const listener = vi.mocked(finishedQuickStore.onFinishedQuickAgentsChange).mock.calls.at(-1)![0];
    const change = { state: { p: [] }, acked: { w: 1 } };
    listener(change);
    expect(send).toHaveBeenCalledWith(IPC.AGENT.FINISHED_QUICK_CHANGED, change);
  });
});
