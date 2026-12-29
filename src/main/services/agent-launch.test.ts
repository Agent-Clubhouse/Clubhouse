import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import { AgentLaunch } from './agent-launch';
import { agentScratchDir } from './agent-scratch';
import { AgentStart } from './agent-start';
import type { SpawnAgentParams } from './agent-spawn-request';
import { ManagedStartRefused } from './managed-agents/start-refused';
import { createGroupWakeRegistrationFence } from './group-wake-registration';

// Keep AgentStart, policy resolution, provider descriptors and launch argument construction real.
// Stop at the host boundaries so no case opens a process, writes settings or connects to MCP.
const host = vi.hoisted(() => ({
  read: vi.fn(), initialize: vi.fn(), update: vi.fn(), shell: vi.fn(), resolve: vi.fn(), available: vi.fn(),
  register: vi.fn(), get: vi.fn(), untrack: vi.fn(), cap: vi.fn(), nonce: vi.fn(), running: vi.fn(), runtime: vi.fn(),
  chat: vi.fn(), terminal: vi.fn(), headless: vi.fn(), build: vi.fn(), mode: vi.fn(), exit: vi.fn(), awake: vi.fn(),
  dispatcher: vi.fn(), tracked: vi.fn(), enabled: vi.fn(), refresh: vi.fn(), open: vi.fn(), orchestration: vi.fn(),
  dispatcherGate: vi.fn(), caller: vi.fn(), quickCaller: vi.fn(), broadcast: vi.fn(), bridge: vi.fn(), inject: vi.fn(),
  snapshot: vi.fn(), restore: vi.fn(), unbind: vi.fn(), cleanup: vi.fn(), hooks: vi.fn(), heldOff: vi.fn(),
  wrapper: vi.fn(), defaults: vi.fn(), mcpArgs: vi.fn(), deliver: vi.fn(), template: vi.fn(), guard: vi.fn(),
  readonlyLane: vi.fn(), inspect: vi.fn(), platform: vi.fn(), savedSession: vi.fn(), removed: vi.fn(), clear: vi.fn(),
  missing: vi.fn(), notice: vi.fn(), context: vi.fn(), route: vi.fn(), switched: vi.fn(), spawning: vi.fn(),
  reroute: vi.fn(), settle: vi.fn(), ceiling: vi.fn(), outcome: vi.fn(), access: vi.fn(), takeKill: vi.fn(),
  bootstrap: vi.fn(), preservedQueue: vi.fn(), removePreserved: vi.fn(),
}));

vi.mock('../telemetry/facade', () => {
  const run = (_name: string, fn: () => unknown) => fn();
  return { tel: { step: run }, withErrorType: run, tagError: (err: Error) => err };
});
vi.mock('../telemetry/agent-telemetry', () => ({ noteSpawnKind: vi.fn() }));
vi.mock('../telemetry/feature-events', () => ({ durableAgentAutoSwitched: vi.fn() }));
vi.mock('../telemetry/session-telemetry', () => ({ recordResumeOutcome: vi.fn() }));
vi.mock('../telemetry/spawn-telemetry', () => ({ recordChatStart: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: host.broadcast }));
vi.mock('../util/shell', () => ({ waitForShellEnvironment: host.shell }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./agent-config', () => ({
  getDurableConfig: host.read, initializeDurableProject: host.initialize, updateDurableConfig: host.update,
  peekCachedDurableConfig: vi.fn(),
}));
vi.mock('./agent-registry', () => ({
  resolveOrchestrator: host.resolve, untrackAgent: host.untrack, readProjectOrchestrator: vi.fn(),
  agentRegistry: {
    get: host.get, register: host.register, untrack: host.untrack, setLaunchCap: host.cap, setNonce: host.nonce,
    reportLaunchAccess: vi.fn(), setRuntime: vi.fn(),
  },
}));
vi.mock('./agent-running', () => ({ isAgentRunning: host.running }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: host.runtime }));
vi.mock('./agent-runtime/chat-spawn', () => ({ tryStartChatAgent: host.chat, announceChatStartFailure: vi.fn() }));
vi.mock('./agent-runtime/sleep-reason', () => ({ takeKillRequest: host.takeKill }));
vi.mock('./agent-runtime/stale-session', () => ({
  isSessionNotFound: host.missing, noteNextStartNotice: host.notice, takeChatStartFailure: vi.fn(),
}));
vi.mock('./provider-move-bootstrap', () => ({
  MAX_PRESERVED_FILE_BYTES: 32768, buildProviderMoveBootstrap: host.bootstrap, readPreservedQueue: host.preservedQueue, removePreservedQueueMessages: host.removePreserved,
}));
vi.mock('./agent-sessions', () => ({ inSessionStore: host.savedSession, inRemovedProfileStore: host.removed, clearResume: host.clear }));
vi.mock('./agent-exit-broadcast', () => ({ broadcastAgentExit: host.exit }));
vi.mock('./agent-terminal-start', () => ({ spawnPtyAgent: host.terminal }));
vi.mock('./agent-settings-service', () => ({
  readLaunchWrapper: host.wrapper, readProjectAgentDefaults: host.defaults,
  readDefaultMcps: async () => ['docs'], readMcpConfigs: async () => ({ docs: { '--local': 'true' } }),
}));
vi.mock('./agent-display-state', () => ({ noteAgentAwake: host.awake }));
vi.mock('./agent-runtime/last-sleep-reason', () => ({ forgetLastSleepReason: vi.fn() }));
vi.mock('./app-event-bus', () => ({ publishAppEvent: vi.fn() }));
vi.mock('./chat-runtime-settings', () => ({ isChatEnabled: () => true, getSettings: () => ({}) }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { unbindAgent: host.unbind } }));
vi.mock('./clubhouse-mcp/bridge-server', () => ({ waitReady: host.bridge }));
vi.mock('./clubhouse-mcp/dispatcher-gate', () => ({
  syncDispatcherGate: host.dispatcherGate, isTrackedDispatcherChat: host.tracked, isDispatcherAgent: () => false,
}));
vi.mock('./clubhouse-mcp/mcp-call-gate', () => ({ setMcpCaller: host.caller, setMcpCallerQuick: host.quickCaller }));
vi.mock('./clubhouse-mcp/injection', () => ({
  injectClubhouseMcp: host.inject, buildClubhouseMcpDef: (port: number) => ({ port }),
}));
vi.mock('./clubhouse-mcp/tools/helper-tools', () => ({ rerouteAutoHelperOnWake: host.reroute, settleAutoHelperWake: host.settle }));
vi.mock('./config-pipeline', () => ({ snapshotFile: host.snapshot, restoreForAgent: host.restore }));
vi.mock('./context-window', () => ({ contextWindowForLaunch: host.context }));
vi.mock('./dispatcher/dispatcher-paths', () => ({
  isDispatcherPath: host.dispatcher, isDispatcherChatPath: host.dispatcher, isDispatcherCoordinatorPath: () => false,
}));
vi.mock('./dispatcher/dispatcher-settings', () => ({ dispatcherEnablement: host.enabled }));
vi.mock('./dispatcher/dispatcher-service', () => ({ prepareDispatcherSessionStart: host.refresh }));
vi.mock('./durable-agent-auto-routing', () => ({
  resolveDurableAgentWakeProvider: host.route, noteDurableAgentAutoSwitch: host.switched,
}));
vi.mock('./free-agent-settings', () => ({ getPermissionMode: () => 'auto' }));
vi.mock('./headless-manager', () => ({ spawnHeadless: host.headless, hasPid: () => true }));
vi.mock('./headless-settings', () => ({ getSpawnMode: host.mode }));
vi.mock('./helper-activity', () => ({ isHelperSpawning: host.spawning }));
vi.mock('./helper-index', () => ({ findParent: async () => ({ projectPath: 'parent-project', config: { id: 'parent' } }) }));
vi.mock('./hook-server', () => ({ portEnv: () => ({}) }));
vi.mock('./launch-gate', () => ({ assertLaunchesOpen: host.open }));
vi.mock('./managed-agents', () => ({ deliverForSpawn: host.deliver, quickLaunchFor: host.template }));
vi.mock('./managed-agents/native-preflight', () => ({ inspectNativeInputs: host.inspect }));
vi.mock('./managed-provider-platform', () => ({ assertManagedProviderPlatform: host.platform }));
vi.mock('./managed-provider-transition', () => ({ managedProviderStartGuard: host.guard, usesReadOnlyManagedLane: host.readonlyLane }));
vi.mock('./mcp-bridge-starter', () => ({ ensureMcpBridge: vi.fn() }));
vi.mock('./mobile-control', () => ({ MobileControlError: class extends Error {} }));
vi.mock('./orchestration-policy', () => ({ syncOrchestrationGate: host.orchestration, resolveHelperLaunchSettings: host.ceiling }));
vi.mock('./orchestrator-settings', () => ({ isAntigravityHeldOff: host.heldOff }));
vi.mock('./provider-recovery', () => ({ getProviderRecovery: vi.fn(), noteProviderRecovery: vi.fn() }));
vi.mock('./pty-manager', () => ({ isRunning: () => false }));
vi.mock('./quick-agent-events', () => ({ noteQuickAgentRuntime: vi.fn() }));
vi.mock('./toml-config-cleanup', () => ({ cleanupStaleJsonInTomlConfigs: host.cleanup, stripLegacyClubhouseBridgeToml: vi.fn() }));
vi.mock('../orchestrators', () => ({ isHeadlessCapable: () => true, isHookCapable: () => false }));
vi.mock('../orchestrators/antigravity/mcp-config', () => ({ AntigravityMcpConfigError: class extends Error {} }));
vi.mock('../orchestrators/copilot-hooks-config', () => ({ readCopilotHooksConfig: host.hooks }));
vi.mock('../orchestrators/shared', async importOriginal => ({
  ...await importOriginal<typeof import('../orchestrators/shared')>(), wrapperProblem: () => undefined,
}));

const project = path.resolve('project');
const cwd = path.resolve('worktree');
const id = 'worker';
const codex = 'codex-cli';
const saved = { id, name: 'Worker', orchestrator: codex, worktreePath: cwd, access: 'ask' };
const managed = { ...saved, managed: { version: 1, blocks: [], skills: [], mcps: [] }, model: 'saved', effort: 'high' };
const session = { lastSessionId: 's', sessionHistory: [{ sessionId: 's', orchestrator: codex }] };
const resume = { resume: true, sessionId: 's' };
const strict = { strictManagedDelivery: true };
const transition = { ...managed, providerTransition: { provider: codex } };
const helper = { ...saved, parentAgentId: 'parent' };
const quick = { kind: 'quick' } as const;

function provider(cli: string) {
  return {
    id: cli, displayName: cli, checkAvailability: host.available,
    conventions: { settingsFormat: cli === codex ? 'toml' : 'json', mcpConfigFile: '.mcp.json' },
    getCapabilities: () => ({}), getDefaultPermissions: () => ['Read', 'Edit', 'Bash'],
    buildHeadlessCommand: host.build, buildMcpArgs: host.mcpArgs,
    nativeSubagentsOffArgs: () => ['--no-children'], desktopControlOffArgs: () => ['--no-desktop'],
  };
}

function launch(overrides: Partial<SpawnAgentParams> = {}) {
  const start = new AgentStart({
    projectPath: project, cwd, agentId: id, kind: 'durable', orchestrator: codex,
    onOutcome: host.outcome, onLaunchAccess: host.access, ...overrides,
  }, Promise.resolve());
  return new AgentLaunch(start, {}).run();
}

beforeEach(() => {
  host.read.mockResolvedValue(saved);
  host.resolve.mockImplementation(async (_project, cli) => provider(cli));
  host.available.mockResolvedValue({ available: true });
  host.get.mockReturnValue({ cwd });
  host.chat.mockResolvedValue('chat');
  host.bridge.mockResolvedValue(9123);
  host.inject.mockResolvedValue(undefined);
  host.savedSession.mockResolvedValue(true);
  host.context.mockResolvedValue({ value: '1m' });
  host.enabled.mockReturnValue({ enabled: true });
  host.inspect.mockResolvedValue({ findings: [] });
  host.guard.mockResolvedValue(vi.fn());
  host.ceiling.mockResolvedValue({ level: 'standard', ceilingAccess: 'ask' });
  host.route.mockResolvedValue({ action: 'keep' });
  host.build.mockResolvedValue({ binary: 'cli', args: ['run'], env: { BASE: 'yes', MODE: 'base' } });
  host.mcpArgs.mockReturnValue(['--bridge']);
});

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

function expectNoRuntime() {
  expect(host.chat).not.toHaveBeenCalled();
  expect(host.terminal).not.toHaveBeenCalled();
  expect(host.headless).not.toHaveBeenCalled();
  expect(host.awake).not.toHaveBeenCalled();
}

describe('first wake after a quota Action or failed Auto switch', () => {
  const move = { reason: 'quota_failover_action', previousProvider: 'claude-code', targetProvider: 'codex-cli', bootstrapPending: true };
  const queue = [{ messageId: 'q1', text: 'Finish the review' }];

  beforeEach(() => {
    host.read.mockResolvedValue({ ...saved, orchestrator: 'codex-cli', providerMove: move });
    host.preservedQueue.mockResolvedValue(queue);
    host.bootstrap.mockResolvedValue({ text: 'Lossy summary handoff', routedSummary: 'Fresh native session', deliveredQueuedIds: ['q1'] });
  });

  it('defers to a wired wake that owns the pending Auto queue before spawn (#6790)', async () => {
    const { wakeClaims } = await import('./provider-move-wake');
    host.read.mockResolvedValue({ ...saved, providerMove: { ...move, reason: 'auto_failover:current_quota_exhausted' } });
    wakeClaims.add(id);
    try {
      await expect(launch()).rejects.toThrow('already starting');
      expect(host.preservedQueue).not.toHaveBeenCalled();
      expectNoRuntime();
    } finally {
      wakeClaims.delete(id);
    }
  });

  it('retries a proven pre-write refusal after session start without retiring the input (#6790)', async () => {
    host.read.mockResolvedValue({ ...saved, providerMove: { ...move, reason: 'auto_failover:current_quota_exhausted' } });
    host.chat.mockImplementationOnce(async (_params, _provider, _prefix, _config, _observe, facts) => {
      facts.attempts.push({ reason: 'failed_after_session_start', missionNotAdmitted: true });
      return 'failed';
    });
    await launch();
    expect(host.removePreserved).not.toHaveBeenCalled();
    await launch();
    expect(host.chat.mock.calls.map(([params]) => params.mission)).toEqual(['Lossy summary handoff', 'Lossy summary handoff']);
    expect(host.removePreserved).toHaveBeenCalledTimes(1);
  });

  it.each([{ autoFailoverSwitch: true }, { providerMoveBootstrapHandled: true }])('leaves refused caller-owned input to retry under %j (#6790)', async caller => {
    host.chat.mockImplementationOnce(async (_params, _provider, _prefix, _config, _observe, facts) => {
      facts.attempts.push({ reason: 'failed_after_session_start', missionNotAdmitted: true });
      return 'failed';
    });
    await launch({ ...caller, mission: 'queued' });
    expect(host.outcome).toHaveBeenCalledWith(expect.objectContaining({ runtime: 'not_started' }));
    expect(host.removePreserved).not.toHaveBeenCalled();
  });

  it('reports a post-start failure to the original Auto coordinator as uncertain (#6790)', async () => {
    host.chat.mockImplementationOnce(async (_params, _provider, _prefix, _config, _observe, facts) => {
      facts.attempts.push({ reason: 'failed_after_session_start' });
      return 'failed';
    });
    await expect(launch({ autoFailoverSwitch: true, mission: 'queued' })).rejects.toMatchObject({ code: 'chat_input_outcome_unknown' });
    expect(host.removePreserved).not.toHaveBeenCalled();
  });

  it('retries confirmed cleanup before another app wake builds the pending handoff (#6790)', async () => {
    host.read.mockResolvedValue({ ...saved, providerMove: { ...move, reason: 'auto_failover:current_quota_exhausted' } });
    let stored = [...queue];
    host.preservedQueue.mockImplementation(async () => stored);
    host.bootstrap.mockImplementation(async (_id, _move, items: typeof queue) => ({
      text: items[0]?.text ?? 'context', deliveredQueuedIds: items.map(item => item.messageId),
    }));
    host.removePreserved.mockRejectedValueOnce(new Error('EBUSY')).mockImplementation(async () => { stored = []; });
    await launch();
    expect(host.outcome).toHaveBeenCalledWith(expect.objectContaining({ runtime: 'chat' }));
    await launch();
    expect(host.chat.mock.calls.map(([params]) => params.mission)).toEqual(['Finish the review', 'context']);
  });

  it.each(['chat_input_outcome_unknown', 'failed', 'terminal'])('does not resend uncertain Auto input after %s (#6790)', async (outcome) => {
    host.read.mockResolvedValue({ ...saved, providerMove: { ...move, reason: 'auto_failover:current_quota_exhausted' } });
    let stored = [...queue, { messageId: 'q2', text: 'Unsent tail' }];
    host.preservedQueue.mockImplementation(async () => stored);
    host.bootstrap.mockImplementation(async (_id, _move, items: typeof queue) => ({
      text: items[0].text, routedSummary: 'handoff', deliveredQueuedIds: [items[0].messageId],
    }));
    host.removePreserved.mockImplementation(async (_id, ids) => {
      stored = stored.filter(item => !ids.includes(item.messageId));
      return stored.length;
    });
    host.chat.mockImplementationOnce(async (_params, _provider, _prefix, _config, _observe, facts) => {
      if (outcome === 'chat_input_outcome_unknown') throw Object.assign(new Error('Delivery unknown'), { code: outcome });
      facts.attempts.push({ reason: 'failed_after_session_start' });
      return outcome;
    });
    await expect(launch()).rejects.toMatchObject({ code: 'chat_input_outcome_unknown' });
    expect(host.terminal).not.toHaveBeenCalled();
    expect(stored.map(item => item.messageId)).toEqual(['q2']);
    expect(host.update.mock.calls.some(([, , update]) => update?.providerMove)).toBe(false);
    await launch();
    expect(host.chat.mock.calls.map(([params]) => params.mission)).toEqual(['Finish the review', 'Unsent tail']);
    expect(stored).toEqual([]);
  });

  it('warns when an uncertain input could not be retired from disk (#6790)', async () => {
    host.read.mockResolvedValue({ ...saved, providerMove: { ...move, reason: 'auto_failover:current_quota_exhausted' } });
    host.chat.mockRejectedValueOnce(Object.assign(new Error('unknown'), { code: 'chat_input_outcome_unknown' }));
    let stored = [...queue];
    host.preservedQueue.mockImplementation(async () => stored);
    host.removePreserved.mockRejectedValueOnce(new Error('disk full')).mockImplementation(async () => { stored = []; });
    await expect(launch()).rejects.toMatchObject({
      code: 'chat_input_outcome_unknown', preservedQueueRemovalFailed: true, message: expect.stringContaining('storage error'),
    });
    expect(host.update.mock.calls.some(([, , update]) => update?.providerMove)).toBe(false);
    await launch();
    expect(host.bootstrap.mock.calls[1][2]).toEqual([]);
  });

  it('refuses to settle an unreadable Auto queue and delivers it on the next wake (#6790)', async () => {
    host.read.mockResolvedValue({ ...saved, providerMove: { ...move, reason: 'auto_failover:current_quota_exhausted' } });
    host.preservedQueue.mockImplementationOnce(async (_id, options) => {
      if (options?.strict) throw new Error('Cannot read saved queue');
      return [];
    });
    await expect(launch()).rejects.toThrow('Cannot read saved queue');
    expectNoRuntime();
    expect(host.update.mock.calls.some(([, , update]) => update?.providerMove)).toBe(false);
    await launch();
    expect(host.bootstrap.mock.calls[0][2]).toEqual(queue);
    expect(host.removePreserved).toHaveBeenCalledExactlyOnceWith(id, ['q1'], { strict: true });
  });

  it('keeps the Auto queue pending if the CLI falls back to terminal (#6790)', async () => {
    host.read.mockResolvedValue({ ...saved, providerMove: { ...move, reason: 'auto_failover:current_quota_exhausted' } });
    host.chat.mockResolvedValue('terminal');
    await expect(launch()).rejects.toThrow('Auto handoff');
    expect(host.terminal).not.toHaveBeenCalled();
    expect(host.removePreserved).not.toHaveBeenCalled();
    expect(host.update.mock.calls.some(([, , update]) => update?.providerMove)).toBe(false);
  });

  it('retries a failed Auto pool switch until chat starts and consumes the queue once (#6790)', async () => {
    const pending = { ...move, reason: 'auto_failover:current_quota_exhausted', previousProvider: codex, targetModel: 'healthy' };
    const config = { ...saved, model: 'exhausted', autoRouting: { enabled: true }, providerMove: pending };
    host.read.mockResolvedValue(config);
    host.chat.mockResolvedValueOnce('failed');
    const wake = () => launch({ ...resume, model: config.model });
    await wake();
    expect(host.removePreserved).not.toHaveBeenCalled();
    expect(host.update.mock.calls.some(([, , update]) => update?.providerMove)).toBe(false);
    await wake();
    for (const [params] of host.chat.mock.calls) {
      expect(params).toMatchObject({ model: 'healthy', resume: false, sessionId: undefined, mission: 'Lossy summary handoff' });
    }
    const settled = { ...pending, bootstrapPending: false };
    expect(host.update).toHaveBeenCalledWith(project, id, { providerMove: settled });
    host.read.mockResolvedValue({ ...config, providerMove: settled });
    expect(host.route).not.toHaveBeenCalled();
    await launch();
    expect(host.route).toHaveBeenCalledTimes(1);
    expect(host.chat.mock.calls[2][0].mission).toBeUndefined();
    expect(host.bootstrap).toHaveBeenCalledTimes(2);
    expect(host.removePreserved).toHaveBeenCalledExactlyOnceWith(id, ['q1'], { strict: true });
  });

  it('starts a fresh chat with the summary and clears the delivered queue after success', async () => {
    await launch({ unattended: false, orchestrator: 'codex-cli', resume: true, sessionId: 'previous' });
    expect(host.bootstrap).toHaveBeenCalledExactlyOnceWith(id, move, queue, { maxQueueChars: 32768 });
    expect(host.chat.mock.calls[0][0]).toMatchObject({
      resume: false, mission: 'Lossy summary handoff', missionRouted: [{ fromClubhouse: true, text: 'Fresh native session' }],
    });
    expect(host.removePreserved).toHaveBeenCalledExactlyOnceWith(id, ['q1'], { strict: true });
    expect(host.update).toHaveBeenCalledWith(project, id, { providerMove: { ...move, bootstrapPending: false } });
  });

  // Dispatcher chat and Annex leave `unattended` out; a group wake sets it.
  it.each([{}, { unattended: true }, { unattended: false }])('delivers the summary and queue ahead of the mission for a wake with %j', async (caller) => {
    const missionRouted = [{ sender: { name: 'Reviewer' }, text: 'Ship it' }];
    await launch({ ...caller, resume: true, sessionId: 'previous', mission: 'Please ship it', missionRouted });
    expect(host.chat.mock.calls[0][0]).toMatchObject({
      resume: false, sessionId: undefined, mission: 'Lossy summary handoff\n\n---\n\nPlease ship it',
      missionRouted: [{ fromClubhouse: true, text: 'Fresh native session' }, ...missionRouted],
    });
    expect(host.removePreserved).toHaveBeenCalledExactlyOnceWith(id, ['q1'], { strict: true });
    expect(host.update).toHaveBeenCalledWith(project, id, { providerMove: { ...move, bootstrapPending: false } });
  });

  it('still shows a mission that came without parts of its own', async () => {
    await launch({ unattended: true, mission: 'Please ship it' });
    expect(host.chat.mock.calls[0][0].missionRouted).toEqual([{ fromClubhouse: true, text: 'Fresh native session' }, { text: 'Please ship it' }]);
  });

  it.each([{ providerMoveBootstrapHandled: true }, { autoFailoverSwitch: true }])('leaves the handoff to a caller that built it: %j', async (caller) => {
    await launch({ ...caller, unattended: true, mission: 'Summary already here' });
    expect(host.bootstrap).not.toHaveBeenCalled();
    expect(host.chat.mock.calls[0][0].mission).toBe('Summary already here');
    expect(host.removePreserved).not.toHaveBeenCalled();
    expect(host.update.mock.calls.some(([, , update]) => update?.providerMove)).toBe(false);
  });

  it('keeps the running agent when recording the delivered handoff fails', async () => {
    host.removePreserved.mockRejectedValueOnce(new Error('disk full'));
    await expect(launch({ unattended: true })).resolves.toBeUndefined();
    expect(host.outcome).toHaveBeenCalledWith(expect.objectContaining({ runtime: 'chat' }));
    const { retryQueueRemoval } = await import('./provider-move-wake');
    await retryQueueRemoval(id);
    expect(host.removePreserved).toHaveBeenCalledTimes(2);
  });

  it('keeps the bootstrap and preserved queue when chat fails to start', async () => {
    host.chat.mockResolvedValue('failed');
    await launch({ unattended: false, orchestrator: 'codex-cli' });
    expect(host.bootstrap).toHaveBeenCalled();
    expect(host.removePreserved).not.toHaveBeenCalled();
    expect(host.update.mock.calls.some(([, , update]) => update?.providerMove)).toBe(false);
    expect(host.terminal).not.toHaveBeenCalled();
  });
});

describe('saved execution settings', () => {
  it.each([
    { sandbox: null }, { approvalPolicy: null }, { sandbox: 'unknown' }, { approvalPolicy: 'ask' },
  ])('refuses corrupt %j before initialization or materialization', async (bad) => {
    host.read.mockResolvedValue({ ...managed, ...bad });
    await expect(launch()).rejects.toThrow('Cannot verify the saved execution policy');
    expect(host.initialize).not.toHaveBeenCalled();
    expect(host.deliver).not.toHaveBeenCalled();
    expect(host.resolve).not.toHaveBeenCalled();
    expectNoRuntime();
  });

  it.each(['initial read', 'initialization', 'missing identity', 'final read', 'final validation'])('fails closed at %s', async (stage) => {
    const failure = new Error('storage unavailable');
    if (stage === 'initial read') host.read.mockRejectedValue(failure);
    if (stage === 'initialization') host.initialize.mockRejectedValue(failure);
    if (stage === 'missing identity') host.read.mockResolvedValueOnce(saved).mockResolvedValueOnce(null);
    if (stage.startsWith('final')) {
      host.read.mockResolvedValueOnce(saved).mockResolvedValueOnce(saved);
      if (stage === 'final read') host.read.mockRejectedValue(failure);
      else host.read.mockResolvedValue({ ...saved, approvalPolicy: null });
    }
    await expect(launch({ approvalPolicy: 'never' })).rejects.toThrow('Cannot verify the saved execution policy');
    if (stage.startsWith('final')) expect(host.untrack).toHaveBeenCalledWith(id);
    else expect(host.register).not.toHaveBeenCalled();
    expect(host.cap).not.toHaveBeenCalled();
    expectNoRuntime();
  });

  it.each([
    [{ creation: { state: 'creating' } }, 'still being created'],
    [{ creation: { state: 'failed', reason: 'checkout failed' } }, 'checkout failed'],
    [{ disposedAt: 'yesterday' }, 'was deleted'],
  ] as const)('does not start %j', async (change, message) => {
    host.read.mockResolvedValue({ ...saved, ...change });
    await expect(launch()).rejects.toThrow(message);
    if ('creation' in change) expect(host.cleanup).not.toHaveBeenCalled();
    expectNoRuntime();
  });

  it('re-reads both restrictions on resume, publishing the actual cap before either gate or runtime', async () => {
    const policy = { sandbox: 'read-only', approvalPolicy: 'untrusted' };
    const final = { ...saved, ...session, ...policy, access: 'full_access', freeAgentMode: true, model: 'gpt', effort: 'high', contextWindow: '1m' };
    host.read.mockResolvedValueOnce(saved).mockResolvedValueOnce(saved).mockResolvedValue(final);
    await launch({ ...resume, sandbox: 'danger-full-access', approvalPolicy: 'never' });
    expect(host.read.mock.calls).toEqual(Array(3).fill([project, id, { forLaunch: true }]));
    expect(host.register).toHaveBeenCalledWith(id, { projectPath: project, cwd, runtime: 'pty', orchestrator: codex });
    expect(host.cleanup).toHaveBeenCalledWith(cwd, expect.objectContaining({ settingsFormat: 'toml' }));
    const access = { access: 'full_access', freeAgentMode: true, permissionMode: 'skip-all' };
    expect(host.cap).toHaveBeenCalledWith(id, { ...access, ...policy });
    expect(host.cap).toHaveBeenCalledBefore(host.orchestration);
    expect(host.orchestration).toHaveBeenCalledWith(project, id);
    expect(host.orchestration).toHaveBeenCalledBefore(host.dispatcherGate);
    expect(host.dispatcherGate).toHaveBeenCalledWith(project, id);
    expect(host.dispatcherGate).toHaveBeenCalledBefore(host.caller);
    expect(host.caller).toHaveBeenCalledWith(id, project, final);
    expect(host.caller).toHaveBeenCalledBefore(host.chat);
    expect(host.chat.mock.calls[0][0]).toMatchObject({ ...resume, ...policy, ...access, model: 'gpt', effort: 'high', contextWindow: '1m' });
    expect(host.access).toHaveBeenCalledWith(access);
    expect(host.outcome).toHaveBeenCalledWith({ runtime: 'chat', resumed: true });
  });

  it('keeps explicit fresh choices and ignores malformed saved effort', async () => {
    host.read.mockResolvedValue({ ...saved, sandbox: 'workspace-write', approvalPolicy: 'never', model: 'old', effort: '--bad', agentFile: 'old' });
    const request = { sandbox: 'read-only', approvalPolicy: 'on-request', model: 'new', effort: 'low', agentFile: 'chosen' } as const;
    host.chat.mockResolvedValue('terminal');
    await launch(request);
    expect(host.terminal.mock.calls[0][0]).toMatchObject(request);
  });

  it('resolves each axis independently, including removal of stale overrides on resume', async () => {
    host.read.mockResolvedValue({ ...saved, ...session, sandbox: 'read-only' });
    await launch({ approvalPolicy: 'on-request' });
    expect(host.chat.mock.calls[0][0]).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'on-request' });
    await launch({ ...resume, approvalPolicy: 'never' });
    expect(host.chat.mock.calls[1][0].approvalPolicy).toBeUndefined();
    expect(host.cap.mock.calls[1][1]).not.toHaveProperty('approvalPolicy');
  });

  it('rejects a saved restriction the selected CLI cannot enforce', async () => {
    host.read.mockResolvedValue({ ...saved, sandbox: 'read-only' });
    await expect(launch({ orchestrator: 'claude-code' })).rejects.toThrow('No verified mapping');
    expectNoRuntime();
  });
});

describe('managed delivery and strict resume', () => {
  it.each([
    { lastSessionId: 'other' }, { quarantinedSessionIds: ['s'] },
    { sessionHistory: [{ sessionId: 's', orchestrator: 'other' }] },
  ])('rejects an unverified session before touching files (%j)', async (change) => {
    host.read.mockResolvedValue({ ...managed, ...session, ...change });
    await expect(launch({ ...resume, strictResume: true })).rejects.toThrow('resume_unverified');
    expect(host.initialize).not.toHaveBeenCalled();
    expect(host.deliver).not.toHaveBeenCalled();
    expect(host.clear).not.toHaveBeenCalled();
  });

  it('requires positive native store evidence on a provider transition', async () => {
    host.read.mockResolvedValue({ ...transition, ...session });
    host.savedSession.mockResolvedValue(undefined);
    await expect(launch(resume)).rejects.toThrow('resume_unverified');
    expect(host.initialize).not.toHaveBeenCalled();
    expect(host.guard).not.toHaveBeenCalled();
  });

  it.each([
    [{ model: 'other' }, 'managed_transition_stale'],
    [{ effort: 'low' }, 'managed_transition_stale'],
    [{ agentSource: 'external' }, 'managed_delivery_unsupported'],
    [{ systemPrompt: 'external' }, 'managed_delivery_unsupported'],
    [{ cwd: project }, 'managed_delivery_unsupported'],
  ] as const)('rejects a strict start with %j', async (change, reason) => {
    host.read.mockResolvedValue(managed);
    await expect(launch({ ...strict, ...change })).rejects.toThrow(reason);
    expect(host.platform).toHaveBeenCalledOnce();
    expect(host.initialize).not.toHaveBeenCalled();
    expect(host.deliver).not.toHaveBeenCalled();
  });

  it.each(['project root', 'read-only lane', 'prefix', 'wrapper', 'changed provider'])('blocks strict delivery on %s', async (scenario) => {
    const root = scenario === 'project root';
    host.read.mockResolvedValue(root ? { ...managed, worktreePath: project } : managed);
    if (scenario === 'read-only lane') host.readonlyLane.mockReturnValue(true);
    if (scenario === 'prefix') host.defaults.mockResolvedValue({ commandPrefix: 'prefix' });
    if (scenario === 'wrapper') host.wrapper.mockResolvedValueOnce({ binary: 'wrapper' });
    if (scenario === 'changed provider') host.resolve.mockResolvedValueOnce(provider(codex)).mockResolvedValue(provider('claude-code'));
    await expect(launch({ ...strict, cwd: root ? project : cwd })).rejects.toThrow(
      scenario === 'changed provider' ? 'managed_transition_stale' : 'managed_delivery_unsupported',
    );
    expect(host.deliver).not.toHaveBeenCalled();
    expectNoRuntime();
  });

  it('rechecks the read-only guard before the caller fence, with no folder writes', async () => {
    host.read.mockResolvedValue(transition);
    const check = vi.fn();
    host.guard.mockResolvedValue(check);
    const beforeCreate = vi.fn();
    await launch({ beforeCreate });
    expect(host.inspect).toHaveBeenCalledWith(cwd, codex);
    expect(host.cleanup).not.toHaveBeenCalled();
    expect(host.deliver).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledBefore(host.register);
    const create = host.chat.mock.calls[0][0].beforeCreate;
    const candidate = {};
    create(candidate);
    expect(beforeCreate).toHaveBeenCalledWith(candidate);
    check.mockImplementation(() => { throw new Error('authority changed'); });
    expect(() => create(candidate)).toThrow('authority changed');
    expect(beforeCreate).toHaveBeenCalledOnce();
  });

  it('refuses a single unisolated native input even on a read-only start', async () => {
    host.read.mockResolvedValue(transition);
    host.inspect.mockResolvedValue({ findings: [{}], refusalMessage: 'unsafe hook' });
    await expect(launch()).rejects.toMatchObject({ code: 'native_input_unisolated' });
    expect(host.broadcast).toHaveBeenCalledWith(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, id, 'unsafe hook');
    expect(host.untrack).toHaveBeenCalledWith(id);
    expectNoRuntime();
  });

  it.each(['ordinary', 'strict', 'refusal'])('handles %s delivery errors without hiding them', async (scenario) => {
    host.read.mockResolvedValue(managed);
    const error = scenario === 'refusal' ? new ManagedStartRefused('skills_path_unsafe', 'link') : new Error('write failed');
    host.deliver.mockRejectedValue(error);
    if (scenario === 'ordinary') {
      await launch();
      expect(host.chat).toHaveBeenCalledOnce();
    } else {
      await expect(launch({ strictManagedDelivery: scenario === 'strict' })).rejects.toBe(error);
      expect(host.untrack).toHaveBeenCalledWith(id);
      expectNoRuntime();
    }
    expect(host.broadcast).toHaveBeenCalledWith(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, id, error.message);
  });

  it('passes strict MCP admission into chat and refuses a fallback to terminal', async () => {
    host.read.mockResolvedValue({ ...managed, runtimeMode: 'chat' });
    host.chat.mockResolvedValue('terminal');
    await expect(launch(strict)).rejects.toThrow('managed_delivery_unsupported');
    expect(host.wrapper).toHaveBeenNthCalledWith(1, project, { strict: true });
    expect(host.chat.mock.calls[0][0]).toMatchObject({ strictManagedMcp: true });
    expect(host.terminal).not.toHaveBeenCalled();
  });
});

describe('routing and helper ceilings', () => {
  const auto = { ...saved, autoRouting: { enabled: true }, model: 'previous', effort: 'high', contextWindow: '1m' };
  const autoHelper = { ...helper, routing: { mode: 'auto' }, contextWindow: '1m' };

  it.each(['bootstrap', 'resume', 'paused'])('leaves routing alone for %s', async (why) => {
    host.read.mockResolvedValue({
      ...auto, ...session, autoRouting: { enabled: true, paused: why === 'paused' },
      providerMove: { bootstrapPending: why === 'bootstrap' },
    });
    await launch(why === 'resume' ? resume : {});
    expect(host.route).not.toHaveBeenCalled();
    expect(host.chat.mock.calls[0][0]).toMatchObject({ model: 'previous', effort: 'high', contextWindow: '1m' });
  });

  it('starts a fresh Auto choice without the previous CLI settings and records only a successful switch', async () => {
    host.read.mockResolvedValue(auto);
    host.route.mockResolvedValue({ action: 'switch', provider: 'claude-code', model: 'default', reason: 'current_quota_exhausted' });
    await launch({ mission: 'review', model: 'stale' });
    expect(host.route).toHaveBeenCalledWith(expect.objectContaining({
      agentId: id,
      projectPath: project,
      runningModel: 'stale',
    }));
    const [input, cli] = host.chat.mock.calls[0];
    expect(cli.id).toBe('claude-code');
    expect(input.mission).toBe('review');
    expect(input.model).toBeUndefined();
    expect(input.effort).toBeUndefined();
    expect(host.context).not.toHaveBeenCalled();
    expect(host.switched).toHaveBeenCalledWith(id);
    expect(host.chat).toHaveBeenCalledBefore(host.switched);
    expect(host.update).not.toHaveBeenCalled();
  });

  it('starts a fresh same-CLI sibling pool switch cleanly without bleeding saved model/context or mutating saved config', async () => {
    const agyAuto = { ...saved, orchestrator: 'antigravity-cli', model: 'claude-sonnet-4-6', effort: 'high', contextWindow: '1m', autoRouting: { enabled: true } };
    host.read.mockResolvedValue(agyAuto);
    host.route.mockResolvedValue({
      action: 'switch',
      provider: 'antigravity-cli',
      model: 'gemini-3-pro',
      effort: null,
      level: 'hard',
      presetSource: 'builtin_mapping',
      verified: true,
      reason: 'current_quota_exhausted',
      pool: 'Gemini Models',
      policyVersion: 1,
      evaluations: [],
    });
    await launch({ orchestrator: 'antigravity-cli', model: 'claude-sonnet-4-6', mission: 'continue', resume: true });
    const [input, cli] = host.chat.mock.calls[0];
    expect(cli.id).toBe('antigravity-cli');
    expect(input.model).toBe('gemini-3-pro');
    expect(input.effort).toBeUndefined();
    expect(input.resume).toBe(false);
    expect(input.sessionId).toBeUndefined();
    expect(input.mission).toBe('continue');
    expect(host.context).not.toHaveBeenCalled();
    expect(host.notice).toHaveBeenCalledWith(id, expect.objectContaining({
      code: 'auto_provider_switched',
      level: 'info',
      message: expect.stringMatching(/Antigravity.*Gemini Models/i),
    }));
    expect(host.switched).toHaveBeenCalledWith(id);
    expect(host.update).not.toHaveBeenCalled();
  });

  it.each(['already routed', 'spawning'])('skips a second helper selection when %s', async (state) => {
    host.read.mockResolvedValue(autoHelper);
    host.spawning.mockReturnValue(state === 'spawning');
    await launch({ helperRoutingResolved: state === 'already routed' });
    expect(host.reroute).not.toHaveBeenCalled();
    expect(host.context).toHaveBeenCalledOnce();
  });

  it.each(['started', 'spawn_failed', 'cancelled'])('settles a rerouted helper once as %s', async (result) => {
    host.read.mockResolvedValue({ ...autoHelper, ...session });
    host.reroute.mockResolvedValue({ rerouted: true, cliChanged: true, provider: 'claude-code', model: 'new', decisionId: 'decision' });
    if (result === 'spawn_failed') {
      host.available.mockResolvedValue({ available: false, error: 'sign in' });
      await expect(launch(resume)).rejects.toThrow('sign in');
      expect(host.register).not.toHaveBeenCalled();
      expectNoRuntime();
    } else {
      host.chat.mockResolvedValue(result === 'started' ? 'chat' : 'cancelled');
      await launch(resume);
      expect(host.chat.mock.calls[0][0]).toMatchObject({ model: 'new', resume: false, extraArgs: ['--no-children'] });
      expect(host.context).not.toHaveBeenCalled();
      expect(host.savedSession).not.toHaveBeenCalled();
    }
    expect(host.settle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      helperId: id, decisionId: 'decision', provider: 'claude-code', result,
    }));
  });

  it('inherits the live parent policy, caps access even within a legacy level and waits for the bridge', async () => {
    const policy = { sandbox: 'read-only', approvalPolicy: 'untrusted' };
    host.read.mockResolvedValue(helper);
    host.running.mockImplementation(key => key === 'parent');
    host.get.mockImplementation(key => key === 'parent' ? { launchCap: policy } : {});
    await launch({ access: 'auto_edit' });
    expect(host.bridge).toHaveBeenCalledBefore(host.cap);
    expect(host.cap).toHaveBeenCalledWith(id, { access: 'ask', freeAgentMode: false, permissionMode: 'auto', ...policy });
    expect(host.chat.mock.calls[0][0]).toMatchObject({ access: 'ask', ...policy });
  });

  it.each([
    [{ sandbox: 'workspace-write' }, 'sandbox exceeds'],
    [{ approvalPolicy: 'never' }, 'approval policy exceeds'],
    [{ orchestrator: 'claude-code' }, 'No verified mapping'],
  ] as const)('refuses a helper outside the parent policy (%j)', async (change, message) => {
    host.read.mockResolvedValue(helper);
    host.running.mockImplementation(key => key === 'parent');
    host.get.mockReturnValue({ launchCap: { sandbox: 'read-only', approvalPolicy: 'untrusted' } });
    await expect(launch(change)).rejects.toThrow(message);
    expect(host.cap).not.toHaveBeenCalled();
    expectNoRuntime();
  });

  it('does not run a helper without the bridge to its parent', async () => {
    host.read.mockResolvedValue(helper);
    host.bridge.mockRejectedValue(new Error('offline'));
    await expect(launch()).rejects.toThrow('needs Clubhouse MCP');
    expect(host.caller).not.toHaveBeenCalled();
    expectNoRuntime();
  });

  it('refuses to round a Plan helper up to Ask on a Codex terminal', async () => {
    host.read.mockResolvedValue({ ...helper, access: 'plan' });
    host.chat.mockResolvedValue('terminal');
    await expect(launch()).rejects.toThrow("helper can't go higher");
    expect(host.terminal).not.toHaveBeenCalled();
  });
});

describe('runtime ownership and recovery', () => {
  it('waits for the shell before reading settings and checks Dispatcher enablement again after preparation', async () => {
    host.dispatcher.mockReturnValue(true);
    host.enabled.mockReturnValueOnce({ enabled: true }).mockReturnValue({ enabled: false });
    let ready!: () => void;
    host.shell.mockReturnValue(new Promise<void>(resolve => { ready = resolve; }));
    const pending = launch();
    expect(host.read).not.toHaveBeenCalled();
    ready();
    await expect(pending).rejects.toThrow('Dispatcher is turned off');
    expect(host.refresh).toHaveBeenCalledWith(project, id);
    expect(host.untrack).toHaveBeenCalledWith(id);
    expectNoRuntime();
  });

  it.each([true, false])('confines Dispatcher preapprovals to the tracked chat (tracked=%s)', async (tracked) => {
    host.dispatcher.mockReturnValue(true);
    host.tracked.mockReturnValue(tracked);
    host.refresh.mockResolvedValue({ orchestrator: 'claude-code', model: 'current' });
    await launch(resume);
    const [input, cli] = host.chat.mock.calls[0];
    expect(cli.id).toBe('claude-code');
    expect(input).toMatchObject({ model: 'current', resume: false, loadAllTools: true, extraArgs: ['--no-desktop', '--no-children'] });
    expect(input.preapprovedClubhouseTools).toEqual(tracked ? ['start_work', 'tell_user', 'voice_call_context'] : undefined);
  });

  it('rejects a disabled experimental provider before CLI checks', async () => {
    host.heldOff.mockReturnValue(true);
    await expect(launch({ orchestrator: 'antigravity-cli' })).rejects.toThrow('Antigravity CLI is off');
    expect(host.available).not.toHaveBeenCalled();
    expect(host.register).not.toHaveBeenCalled();
  });

  it.each(['quarantined', 'removed profile', 'different CLI'])('starts fresh for %s, preserving recoverable history', async (why) => {
    host.read.mockResolvedValue({
      ...saved, ...session, quarantinedSessionIds: why === 'quarantined' ? ['s'] : [],
      sessionHistory: [{ sessionId: 's', orchestrator: why === 'different CLI' ? 'claude-code' : codex }],
    });
    host.savedSession.mockResolvedValue(undefined);
    host.removed.mockResolvedValue(true);
    await launch(resume);
    const input = host.chat.mock.calls[0][0];
    expect(input.resume).toBe(false);
    expect(input.sessionId).toBeUndefined();
    if (why === 'different CLI') expect(host.clear).toHaveBeenCalledWith(project, codex, id, 's', 'store_missing');
    else expect(host.clear).not.toHaveBeenCalled();
    if (why === 'quarantined') expect(host.notice).toHaveBeenCalledWith(id, expect.objectContaining({ code: 'resume_blocked' }));
    expect(host.outcome).toHaveBeenCalledWith({
      runtime: 'chat', resumed: false, freshReason: why === 'quarantined' ? 'session_quarantined'
        : why === 'removed profile' ? 'session_in_removed_profile' : 'session_not_found',
    });
  });

  it('retries missing chat sessions only after clearing the stale id and rechecking shutdown', async () => {
    host.chat.mockResolvedValueOnce('failed').mockResolvedValue('chat');
    host.missing.mockReturnValue(true);
    await launch(resume);
    expect(host.clear).toHaveBeenCalledWith(project, codex, id, 's', 'chat_not_found');
    expect(host.open).toHaveBeenCalledTimes(2);
    expect(host.chat.mock.calls.map(([p]) => p.sessionId)).toEqual(['s', undefined]);
    expect(host.outcome).toHaveBeenCalledWith({ runtime: 'chat', resumed: false, freshReason: 'session_not_found' });
    expect(host.terminal).not.toHaveBeenCalled();
  });

  it('does not silently substitute a fresh chat for a strict resume', async () => {
    host.read.mockResolvedValue({ ...saved, ...session, runtimeMode: 'chat' });
    host.chat.mockResolvedValue('failed');
    host.missing.mockReturnValue(true);
    await expect(launch({ ...resume, strictResume: true })).rejects.toThrow('resume_failed');
    expect(host.chat).toHaveBeenCalledOnce();
    expect(host.clear).not.toHaveBeenCalled();
    expect(host.terminal).not.toHaveBeenCalled();
  });

  it('reports a driver declining resume even if the outcome listener throws', async () => {
    host.chat.mockImplementation(async (...args) => { args[5].resumeHonored = false; return 'chat'; });
    host.outcome.mockImplementation(() => { throw new Error('observer'); });
    await launch(resume);
    expect(host.outcome).toHaveBeenCalledWith({ runtime: 'chat', resumed: false });
    expect(host.access).toHaveBeenCalledOnce();
    expect(host.untrack).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'failed'])('never falls through to a terminal when chat is %s', async (result) => {
    host.chat.mockResolvedValue(result);
    await launch();
    expect(host.outcome).toHaveBeenCalledWith(expect.objectContaining({
      runtime: 'not_started', resumed: false, notStarted: result === 'failed' ? 'start_failed' : 'cancelled',
    }));
    expect(host.access).not.toHaveBeenCalled();
    expect(host.terminal).not.toHaveBeenCalled();
    expect(host.untrack).toHaveBeenCalledTimes(result === 'failed' ? 1 : 0);
    expect(host.exit).toHaveBeenCalledTimes(result === 'failed' ? 1 : 0);
  });

  it.each(['running', 'replaced', 'stopped'])('on ambiguous input untracks only its own stopped chat (%s)', async (state) => {
    const candidate = { isRunning: () => state === 'running' };
    host.runtime.mockReturnValue(state === 'replaced' ? {} : candidate);
    const error = Object.assign(new Error('uncertain'), { code: 'chat_input_outcome_unknown' });
    host.chat.mockImplementation(async input => { input.observeCandidate(candidate); throw error; });
    await expect(launch()).rejects.toBe(error);
    expect(host.untrack).toHaveBeenCalledTimes(state === 'stopped' ? 1 : 0);
    expect(host.terminal).not.toHaveBeenCalled();
  });

  it('keeps a newer registration when the fenced launch loses authority', async () => {
    host.orchestration.mockImplementation(async () => {
      host.get.mockReturnValue({ cwd: 'replacement' });
      throw new Error('revoked');
    });
    await expect(launch({ beforeCreate: vi.fn() })).rejects.toThrow('revoked');
    expect(host.untrack).not.toHaveBeenCalled();
    expect(host.caller).not.toHaveBeenCalled();
    expectNoRuntime();
  });

  it('rolls back a rejected group registration before folder preparation', async () => {
    const fence = createGroupWakeRegistrationFence(vi.fn(), () => { throw new Error('expired'); });
    await expect(launch({ groupWakeRegistration: fence })).rejects.toThrow('expired');
    expect(host.untrack).toHaveBeenCalledWith(id);
    expect(host.cleanup).not.toHaveBeenCalled();
    expectNoRuntime();
  });
});

describe('quick runtime boundaries', () => {
  beforeEach(() => { host.chat.mockResolvedValue('terminal'); });

  it('routes template instructions, servers, wrapper settings and a fresh nonce to the headless process', async () => {
    const managedTemplate = { id: 'template', agentName: 'Quick' };
    const servers = { search: { command: 'search' } };
    const beforeCreate = vi.fn();
    host.template.mockResolvedValue({ instructions: 'template text', servers });
    host.wrapper.mockResolvedValue({
      binary: 'wrapper', orchestratorMap: { [codex]: { subcommand: 'codex' } }, separator: '--', env: { MODE: 'wrapped', clubhouse_scratch_dir: 'parent' },
    });
    host.defaults.mockResolvedValue({ commandPrefix: 'setup' });
    await launch({
      ...quick, headless: true, managedTemplate, systemPrompt: 'caller', beforeCreate,
      access: 'auto', sandbox: 'read-only', approvalPolicy: 'never', model: 'model', effort: 'medium',
    });
    expect(host.read).not.toHaveBeenCalled();
    expect(host.orchestration).not.toHaveBeenCalled();
    expect(host.quickCaller).toHaveBeenCalledWith(id, project);
    expect(host.quickCaller).toHaveBeenCalledBefore(host.nonce);
    expect(host.template).toHaveBeenCalledWith(project, cwd, id, managedTemplate, expect.objectContaining({ id: codex }));
    expect(host.build).toHaveBeenCalledWith(expect.objectContaining({
      cwd, agentId: id, systemPrompt: 'template text\n\ncaller', sandbox: 'read-only', approvalPolicy: 'never',
      permissionMode: 'auto', access: 'auto', noSessionPersistence: true,
    }));
    expect(host.snapshot).not.toHaveBeenCalled();
    expect(host.inject).not.toHaveBeenCalled();
    expect(host.mcpArgs.mock.calls[0][0]).toEqual({ ...servers, clubhouse: { port: 9123 } });
    expect(host.nonce).toHaveBeenCalledWith(id, expect.any(String));
    const nonce = host.nonce.mock.calls[0][1];
    expect(host.headless).toHaveBeenCalledExactlyOnceWith(id, cwd, 'wrapper',
      ['codex', '--mcp', 'docs --local', '--', 'run', '--bridge'],
      { BASE: 'yes', MODE: 'wrapped', CLUBHOUSE_AGENT_ID: id, CLUBHOUSE_SCRATCH_DIR: agentScratchDir(id), CLUBHOUSE_HOOK_NONCE: nonce, CLUBHOUSE_MCP_PORT: '9123' },
      'stream-json', expect.any(Function), 'setup', undefined, beforeCreate, undefined,
      { provider: codex, model: 'model', effort: 'medium' });
    expect(host.outcome).toHaveBeenCalledWith({ runtime: 'headless', resumed: false });
    expect(host.terminal).not.toHaveBeenCalled();
  });

  it('snapshots JSON before MCP injection and releases bindings and files only at exit', async () => {
    await launch({ ...quick, headless: true, orchestrator: 'claude-code' });
    expect(host.snapshot).toHaveBeenCalledWith(id, path.join(cwd, '.mcp.json'));
    expect(host.snapshot).toHaveBeenCalledBefore(host.inject);
    expect(host.inject).toHaveBeenCalledBefore(host.headless);
    expect(host.restore).not.toHaveBeenCalled();
    expect(host.unbind).not.toHaveBeenCalled();
    host.headless.mock.calls[0][6](id);
    expect(host.restore).toHaveBeenCalledWith(id);
    expect(host.unbind).toHaveBeenCalledWith(id);
    expect(host.untrack).toHaveBeenCalledWith(id);
    expect(host.takeKill).toHaveBeenCalledTimes(2);
  });

  it('rechecks shutdown after command preparation', async () => {
    host.build.mockImplementation(async () => {
      host.open.mockImplementation(() => { throw new Error('closing'); });
      return { binary: 'cli', args: [] };
    });
    await expect(launch({ ...quick, headless: true })).rejects.toThrow('closing');
    expect(host.headless).not.toHaveBeenCalled();
    expect(host.untrack).toHaveBeenCalledWith(id);
  });

  it('does not open a window for an unattended request without a headless command', async () => {
    host.build.mockResolvedValue(null);
    await expect(launch({ ...quick, headless: true })).rejects.toThrow('unattended');
    expect(host.terminal).not.toHaveBeenCalled();
    expect(host.headless).not.toHaveBeenCalled();
  });

  it.each([{ allowedTools: undefined }, { allowedTools: ['Bash'] }])('keeps interactive runs in the terminal and filters only default tools (%j)', async ({ allowedTools }) => {
    host.mode.mockReturnValue('headless');
    await launch({ ...quick, interactive: true, allowedTools, orchestrator: 'claude-code' });
    expect(host.build).not.toHaveBeenCalled();
    expect(host.terminal.mock.calls[0][2]).toEqual(allowedTools ?? ['Read']);
  });

  it('checks repository hooks and keeps Copilot one-shot defaults', async () => {
    await launch({ ...quick, orchestrator: 'copilot-cli' });
    expect(host.hooks).toHaveBeenCalledWith(cwd);
    expect(host.hooks).toHaveBeenCalledBefore(host.register);
    expect(host.terminal.mock.calls[0][2]).toEqual(['Read', 'Edit', 'Bash']);
  });
});
