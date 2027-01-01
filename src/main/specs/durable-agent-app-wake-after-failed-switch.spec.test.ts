import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpawnAgentParams } from '../services/agent-spawn-request';
import type { DurableAgentConfig, ProviderMoveProvenance } from '../../shared/types';

// The launch, the saved agent record, the saved queue and the continuity summary are the product's own.
// Only the host boundaries (CLI processes, terminals, the MCP bridge) are stood in for.
const host = vi.hoisted(() => ({
  userData: '', scratchBase: '',
  deliverNow: vi.fn(),
  available: vi.fn(),
  mcpArgs: vi.fn(),
  outcome: vi.fn(),
  awake: vi.fn(),
  bridge: vi.fn(),
  broadcast: vi.fn(),
  caller: vi.fn(),
  cap: vi.fn(),
  ceiling: vi.fn(),
  chat: vi.fn(),
  cleanup: vi.fn(),
  clear: vi.fn(),
  context: vi.fn(),
  defaults: vi.fn(),
  deliver: vi.fn(),
  dispatcher: vi.fn(),
  dispatcherGate: vi.fn(),
  enabled: vi.fn(),
  exit: vi.fn(),
  get: vi.fn(),
  guard: vi.fn(),
  headless: vi.fn(),
  heldOff: vi.fn(),
  hooks: vi.fn(),
  inject: vi.fn(),
  inspect: vi.fn(),
  missing: vi.fn(),
  mode: vi.fn(),
  nonce: vi.fn(),
  notice: vi.fn(),
  open: vi.fn(),
  orchestration: vi.fn(),
  platform: vi.fn(),
  quickCaller: vi.fn(),
  readonlyLane: vi.fn(),
  refresh: vi.fn(),
  register: vi.fn(),
  removed: vi.fn(),
  reroute: vi.fn(),
  resolve: vi.fn(),
  restore: vi.fn(),
  route: vi.fn(),
  running: vi.fn(),
  runtime: vi.fn(),
  savedSession: vi.fn(),
  settle: vi.fn(),
  shell: vi.fn(),
  snapshot: vi.fn(),
  spawning: vi.fn(),
  switched: vi.fn(),
  takeKill: vi.fn(),
  template: vi.fn(),
  terminal: vi.fn(),
  tracked: vi.fn(),
  unbind: vi.fn(),
  untrack: vi.fn(),
  wrapper: vi.fn(),
}));

vi.mock('electron', () => ({ app: { getPath: (name: string) => (name === 'userData' ? host.userData : os.tmpdir()), isPackaged: false, getName: () => 'Clubhouse', getVersion: () => '0.0.0' } }));
vi.mock('../telemetry/facade', () => {
  const run = (_name: string, fn: () => unknown) => fn();
  return { tel: { step: run }, withErrorType: run, tagError: (err: Error) => err };
});
vi.mock('../telemetry/agent-telemetry', () => ({ noteSpawnKind: vi.fn() }));
vi.mock('../telemetry/feature-events', () => ({ durableAgentAutoSwitched: vi.fn() }));
vi.mock('../telemetry/session-telemetry', () => ({ recordResumeOutcome: vi.fn() }));
vi.mock('../telemetry/spawn-telemetry', () => ({ recordChatStart: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: host.broadcast }));
vi.mock('../util/shell', () => ({ waitForShellEnvironment: host.shell, getShellEnvironment: () => ({}) }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('../services/agent-registry', () => ({
  resolveOrchestrator: host.resolve, untrackAgent: host.untrack, readProjectOrchestrator: vi.fn(),
  agentRegistry: {
    get: host.get, register: host.register, untrack: host.untrack, setLaunchCap: host.cap, setNonce: host.nonce,
    reportLaunchAccess: vi.fn(), setRuntime: vi.fn(),
  },
}));
vi.mock('../services/agent-running', () => ({ isAgentRunning: host.running }));
vi.mock('../services/agent-runtime', () => ({ getAgentRuntime: host.runtime }));
vi.mock('../services/agent-runtime/chat-spawn', () => ({ tryStartChatAgent: host.chat, announceChatStartFailure: vi.fn() }));
vi.mock('../services/agent-runtime/sleep-reason', () => ({ takeKillRequest: host.takeKill }));
vi.mock('../services/agent-runtime/stale-session', () => ({
  isSessionNotFound: host.missing, noteNextStartNotice: host.notice, takeChatStartFailure: vi.fn(),
}));
vi.mock('../services/agent-sessions', () => ({ inSessionStore: host.savedSession, inRemovedProfileStore: host.removed, clearResume: host.clear }));
vi.mock('../services/agent-exit-broadcast', () => ({ broadcastAgentExit: host.exit }));
vi.mock('../services/agent-terminal-start', () => ({ spawnPtyAgent: host.terminal }));
vi.mock('../services/agent-settings-service', () => ({
  readLaunchWrapper: host.wrapper, readProjectAgentDefaults: host.defaults,
  readDefaultMcps: async () => ['docs'], readMcpConfigs: async () => ({ docs: { '--local': 'true' } }),
}));
vi.mock('../services/agent-display-state', () => ({ noteAgentAwake: host.awake }));
vi.mock('../services/agent-runtime/last-sleep-reason', () => ({ forgetLastSleepReason: vi.fn() }));
vi.mock('../services/app-event-bus', () => ({ publishAppEvent: vi.fn(), onAppEvent: vi.fn(() => () => {}) }));
vi.mock('../services/chat-runtime-settings', () => ({ isChatEnabled: () => true, getSettings: () => ({}) }));
vi.mock('../services/clubhouse-mcp/binding-manager', () => ({ bindingManager: { unbindAgent: host.unbind } }));
vi.mock('../services/clubhouse-mcp/bridge-server', () => ({ waitReady: host.bridge }));
vi.mock('../services/clubhouse-mcp/dispatcher-gate', () => ({
  syncDispatcherGate: host.dispatcherGate, isTrackedDispatcherChat: host.tracked, isDispatcherAgent: () => false,
}));
vi.mock('../services/clubhouse-mcp/mcp-call-gate', () => ({ setMcpCaller: host.caller, setMcpCallerQuick: host.quickCaller }));
vi.mock('../services/base-dir', () => ({ getBaseDirPath: () => host.scratchBase }));
vi.mock('../services/clubhouse-mcp/bridge-script', async (original) => ({
  ...await original<typeof import('../services/clubhouse-mcp/bridge-script')>(),
  getBridgeScriptPath: () => path.join(host.scratchBase, 'bridge.js'),
}));
vi.mock('../services/clubhouse-mcp/injection', async (original) => ({
  ...await original<typeof import('../services/clubhouse-mcp/injection')>(),
  injectClubhouseMcp: host.inject, buildClubhouseMcpDef: (port: number) => ({ port }),
}));
vi.mock('../services/clubhouse-mcp/tools/helper-tools', () => ({ rerouteAutoHelperOnWake: host.reroute, settleAutoHelperWake: host.settle }));
vi.mock('../services/config-pipeline', () => ({ snapshotFile: host.snapshot, restoreForAgent: host.restore }));
vi.mock('../services/context-window', () => ({ contextWindowForLaunch: host.context }));
vi.mock('../services/dispatcher/dispatcher-paths', () => ({
  isDispatcherPath: host.dispatcher, isDispatcherChatPath: host.dispatcher, isDispatcherCoordinatorPath: () => false,
}));
vi.mock('../services/dispatcher/dispatcher-settings', () => ({ dispatcherEnablement: host.enabled }));
vi.mock('../services/dispatcher/dispatcher-service', () => ({ prepareDispatcherSessionStart: host.refresh }));
vi.mock('../services/durable-agent-auto-routing', () => ({
  resolveDurableAgentWakeProvider: host.route, noteDurableAgentAutoSwitch: host.switched,
}));
vi.mock('../services/free-agent-settings', () => ({ getPermissionMode: () => 'auto' }));
vi.mock('../services/headless-manager', () => ({ spawnHeadless: host.headless, hasPid: () => true }));
vi.mock('../services/headless-settings', () => ({ getSpawnMode: host.mode }));
vi.mock('../services/helper-activity', () => ({ isHelperSpawning: host.spawning }));
vi.mock('../services/helper-index', () => ({ findParent: async () => ({ projectPath: 'parent-project', config: { id: 'parent' } }) }));
vi.mock('../services/hook-server', () => ({ portEnv: () => ({}) }));
vi.mock('../services/launch-gate', () => ({ assertLaunchesOpen: host.open }));
vi.mock('../services/managed-agents', () => ({ deliverForSpawn: host.deliver, quickLaunchFor: host.template }));
vi.mock('../services/managed-agents/native-preflight', () => ({ inspectNativeInputs: host.inspect }));
vi.mock('../services/managed-provider-platform', () => ({ assertManagedProviderPlatform: host.platform }));
vi.mock('../services/managed-provider-transition', () => ({ managedProviderStartGuard: host.guard, usesReadOnlyManagedLane: host.readonlyLane }));
vi.mock('../services/mcp-bridge-starter', () => ({ ensureMcpBridge: vi.fn() }));
vi.mock('../services/mobile-control', () => ({ MobileControlError: class extends Error {} }));
vi.mock('../services/orchestration-policy', () => ({ syncOrchestrationGate: host.orchestration, resolveHelperLaunchSettings: host.ceiling }));
vi.mock('../services/orchestrator-settings', () => ({ isAntigravityHeldOff: host.heldOff }));
vi.mock('../services/provider-recovery', () => ({ getProviderRecovery: vi.fn(), noteProviderRecovery: vi.fn() }));
vi.mock('../services/pty-manager', () => ({ isRunning: () => false }));
vi.mock('../services/quick-agent-events', () => ({ noteQuickAgentRuntime: vi.fn() }));
vi.mock('../services/toml-config-cleanup', () => ({ cleanupStaleJsonInTomlConfigs: host.cleanup, stripLegacyClubhouseBridgeToml: vi.fn() }));
vi.mock('../orchestrators', () => ({ isHeadlessCapable: () => true, isHookCapable: () => false }));
vi.mock('../orchestrators/antigravity/mcp-config', () => ({ AntigravityMcpConfigError: class extends Error {} }));
vi.mock('../orchestrators/copilot-hooks-config', () => ({ readCopilotHooksConfig: host.hooks }));
vi.mock('../orchestrators/shared', async importOriginal => ({
  ...await importOriginal<typeof import('../orchestrators/shared')>(), wrapperProblem: () => undefined,
}));


vi.mock('../services/clubhouse-mcp/tools/helper-delivery', () => ({ deliverNow: host.deliverNow }));

const FEATURE = 'specs/durable-agent-app-wake-after-failed-switch.feature';
const id = 'durable_app_wake';
const codex = 'codex-cli';
const claude = 'claude-code';
const move: ProviderMoveProvenance = {
  previousProvider: claude, targetProvider: codex, reason: 'auto_failover:current_quota_exhausted',
  movedAt: '2026-12-31T00:00:00.000Z', transcriptSessionId: 'session-before-switch', bootstrapPending: true,
};
const queued = { messageId: 'q-1', source: 'user' as const, queuedAt: 1, text: 'Finish the failover verification' };
let project = '';

const configFile = () => path.join(project, '.clubhouse', 'agents.json');

function seed(record: Partial<DurableAgentConfig>): void {
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify([{
    id, name: 'Lead', color: 'indigo', createdAt: '2026-12-01T00:00:00.000Z', orchestrator: claude, access: 'ask',
    lastSessionId: 'session-before-switch', sessionHistory: [{ sessionId: 'session-before-switch', orchestrator: claude, startedAt: '', lastActiveAt: '' }],
    ...record,
  }]));
}

/** The modules of the running app. */
async function modules() {
  const [config, bootstrap, launch, start] = await Promise.all([
    import('../services/agent-config'), import('../services/provider-move-bootstrap'),
    import('../services/agent-launch'), import('../services/agent-start'),
  ]);
  return { config, bootstrap, launch, start };
}

const saved = async () => (await (await modules()).config.getDurableConfig(project, id))!;
const queue = async () => (await modules()).bootstrap.readPreservedQueue(id);

/** What the app sends when someone wakes an agent: its saved provider, resuming its last session. */
async function wakeFromApp(overrides: Partial<SpawnAgentParams> = {}): Promise<void> {
  const { config, launch, start } = await modules();
  await config.flushAgentConfig(project);
  const record = await saved();
  const request = new start.AgentStart({
    projectPath: project, cwd: project, agentId: id, kind: 'durable', orchestrator: record.orchestrator,
    resume: true, sessionId: record.lastSessionId, onOutcome: host.outcome, ...overrides,
  }, Promise.resolve());
  await new launch.AgentLaunch(request, {}).run();
}

/** Quitting writes the saved agent records; a fresh module graph then starts with nothing in memory. */
async function restartApp(): Promise<void> {
  await (await modules()).config.flushAgentConfig(project);
  vi.resetModules();
}

async function failedSwitch(record: Partial<DurableAgentConfig> = {}): Promise<void> {
  seed({ providerMove: move, ...record });
  await (await modules()).bootstrap.preserveQueuedMessagesForMove(id, [queued]);
}

const delivered = () => host.chat.mock.calls.map(([params]) => String(params.mission ?? ''))
  .concat(host.terminal.mock.calls.map(([params]) => String(params.mission ?? '')))
  .filter((mission) => mission.includes(queued.text));

beforeEach(() => {
  vi.resetModules();
  host.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-app-wake-data-'));
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-app-wake-project-'));
  host.scratchBase = host.userData;
  host.resolve.mockImplementation(async (_project: string, cli: string = claude) => ({
    id: cli, displayName: cli, checkAvailability: host.available,
    conventions: { settingsFormat: 'json', configDir: '.config', localSettingsFile: 'settings', mcpConfigFile: '.mcp.json' },
    getCapabilities: () => ({}), getDefaultPermissions: () => [], buildMcpArgs: host.mcpArgs,
  }));
  host.available.mockResolvedValue({ available: true });
  host.get.mockReturnValue({ cwd: project });
  host.chat.mockResolvedValue('chat');
  host.bridge.mockResolvedValue(9123);
  host.savedSession.mockResolvedValue(true);
  host.enabled.mockReturnValue({ enabled: true });
  host.inspect.mockResolvedValue({ findings: [] });
  host.route.mockResolvedValue({ action: 'keep' });
  host.deliverNow.mockResolvedValue('delivered');
});

afterEach(() => {
  vi.resetAllMocks();
  fs.rmSync(host.userData, { recursive: true, force: true });
  fs.rmSync(project, { recursive: true, force: true });
});

const unknownOutcome = () => Object.assign(new Error('Restart interrupted the first prompt.'), { code: 'chat_input_outcome_unknown' });

/** The first prompt may have been accepted, so the next wake must not send the queued messages again. */
async function expectNoResendAfterUnknownOutcome(record: Partial<DurableAgentConfig> = {}): Promise<void> {
  await failedSwitch(record);
  host.chat.mockRejectedValueOnce(unknownOutcome());
  await expect(wakeFromApp()).rejects.toMatchObject({ code: 'chat_input_outcome_unknown' });
  expect(await queue()).toEqual([]);
  await wakeFromApp();
  expect(delivered()).toHaveLength(1);
}

/** Far more than one summary can carry. */
const longQueue = Array.from({ length: 20 }, (_, i) => ({
  messageId: `long-${i}`, source: 'user' as const, queuedAt: i + 1, text: `Task number ${i} ${'detail '.repeat(120)}`.trim(),
}));

async function failedSwitchWithLongQueue(): Promise<void> {
  seed({ providerMove: move });
  await (await modules()).bootstrap.preserveQueuedMessagesForMove(id, longQueue);
}

/** How many times each long message reached the agent, across session starts and follow-up sends. */
function timesSent(): number[] {
  const sent = [...(host.terminal.mock.calls.length ? host.terminal.mock.calls : host.chat.mock.calls).map(([params]) => String(params.mission ?? '')), ...host.deliverNow.mock.calls.map(([, text]) => String(text))].join('\n');
  return longQueue.map((_, i) => sent.split(`Task number ${i} detail`).length - 1);
}

const scenarios: Record<string, () => Promise<void>> = {
  'Waking from the app after a failed switch delivers the saved context and queue': async () => {
    await failedSwitch();
    await wakeFromApp();
    expect(delivered()).toHaveLength(1);
    expect(host.chat.mock.calls[0][0]).toMatchObject({ resume: false, sessionId: undefined });
    expect(delivered()[0]).toContain('[PROVIDER MOVE CONTINUITY BOOTSTRAP]');
    expect(await queue()).toEqual([]);
    expect((await saved()).providerMove).toEqual({ ...move, bootstrapPending: false });
    expect((await saved()).orchestrator).toBe(claude);
  },
  'A second wake does not deliver the saved work again': async () => {
    await failedSwitch();
    await wakeFromApp();
    await wakeFromApp();
    expect(host.chat).toHaveBeenCalledTimes(2);
    expect(delivered()).toHaveLength(1);
    expect(host.chat.mock.calls[1][0]).toMatchObject({ resume: true });
  },
  'A failed wake keeps the saved queue and the pending handoff': async () => {
    await failedSwitch();
    host.chat.mockResolvedValue('failed');
    await wakeFromApp();
    expect(await queue()).toEqual([queued]);
    expect((await saved()).providerMove).toEqual(move);
  },
  'Retrying after a failed wake delivers the saved work once': async () => {
    await failedSwitch();
    host.chat.mockResolvedValueOnce('failed');
    await wakeFromApp();
    await wakeFromApp();
    await wakeFromApp();
    // The first attempt never reached a session, so only the retry delivered.
    expect(delivered()).toHaveLength(2);
    expect(String(host.chat.mock.calls[2][0].mission ?? '')).not.toContain(queued.text);
    expect(await queue()).toEqual([]);
    expect((await saved()).providerMove?.bootstrapPending).toBe(false);
  },
  'A wake that starts in a terminal delivers the saved work once': async () => {
    await failedSwitch();
    host.chat.mockResolvedValue('terminal');
    await wakeFromApp();
    await wakeFromApp();
    expect(host.terminal).toHaveBeenCalledTimes(2);
    expect(host.terminal.mock.calls[0][0].mission).toContain(queued.text);
    expect(host.terminal.mock.calls[1][0].mission).toBeUndefined();
    expect((await saved()).providerMove?.bootstrapPending).toBe(false);
  },
  'A pending handoff is delivered after the app restarts': async () => {
    await failedSwitch();
    await restartApp();
    await wakeFromApp();
    expect(delivered()).toHaveLength(1);
    await restartApp();
    expect((await saved()).providerMove?.bootstrapPending).toBe(false);
    expect(await queue()).toEqual([]);
  },
  'An unknown delivery outcome does not send the queued messages again': async () => {
    await expectNoResendAfterUnknownOutcome();
  },
  'An unknown delivery outcome on a quota handoff does not send the queued messages again': async () => {
    await expectNoResendAfterUnknownOutcome({ orchestrator: codex, providerMove: { ...move, reason: 'quota_failover_action' } });
  },
  'A queue that cannot be cleared after an unknown outcome is reported': async () => {
    await failedSwitch();
    const { bootstrap } = await modules();
    vi.spyOn(bootstrap, 'removePreservedQueueMessages').mockRejectedValueOnce(new Error('disk full'));
    host.chat.mockRejectedValueOnce(unknownOutcome());
    await expect(wakeFromApp()).rejects.toMatchObject({
      code: 'chat_input_outcome_unknown', preservedQueueRemovalFailed: true, message: expect.stringContaining('do not wake this agent again'),
    });
    expect(await queue()).toEqual([queued]);
  },
  'A damaged pending record does not block waking': async () => {
    await failedSwitch({ providerMove: { ...move, reason: 7 as unknown as string } });
    await wakeFromApp();
    expect(host.chat).toHaveBeenCalledTimes(1);
    expect(delivered()).toHaveLength(0);
    expect(await queue()).toEqual([queued]);
  },
  'A queue too large for one summary is delivered in full': async () => {
    await failedSwitchWithLongQueue();
    await wakeFromApp();
    expect(host.deliverNow).toHaveBeenCalled();
    expect(timesSent()).toEqual(longQueue.map(() => 1));
    expect(await queue()).toEqual([]);
    expect((await saved()).providerMove?.bootstrapPending).toBe(false);
  },
  'Messages the new session cannot take stay pending for the next wake': async () => {
    await failedSwitchWithLongQueue();
    host.deliverNow.mockResolvedValueOnce('not_running');
    await wakeFromApp();
    expect((await queue()).length).toBeGreaterThan(0);
    expect((await saved()).providerMove?.bootstrapPending).toBe(true);
    host.deliverNow.mockClear();
    await wakeFromApp();
    expect(await queue()).toEqual([]);
    expect((await saved()).providerMove?.bootstrapPending).toBe(false);
  },
  'A later part with an unknown outcome is not sent again': async () => {
    await failedSwitchWithLongQueue();
    host.deliverNow.mockRejectedValueOnce(unknownOutcome());
    await wakeFromApp();
    await wakeFromApp();
    expect(timesSent()).toEqual(longQueue.map(() => 1));
    expect(await queue()).toEqual([]);
  },
  'A later part a terminal cannot confirm is not sent again': async () => {
    await failedSwitchWithLongQueue();
    // Chat cannot take the agent, so nothing it was handed counts as sent.
    host.chat.mockImplementation(async () => 'terminal');
    host.deliverNow.mockRejectedValueOnce(Object.assign(new Error('Submit not confirmed.'), { code: 'submit_unconfirmed' }));
    await wakeFromApp();
    await wakeFromApp();
    expect(timesSent()).toEqual(longQueue.map(() => 1));
    expect(await queue()).toEqual([]);
  },
  'A sent part that cannot be cleared is reported for the next start': async () => {
    await failedSwitchWithLongQueue();
    const { bootstrap } = await modules();
    const remove = bootstrap.removePreservedQueueMessages;
    vi.spyOn(bootstrap, 'removePreservedQueueMessages').mockImplementationOnce(remove).mockRejectedValueOnce(new Error('disk full'));
    await wakeFromApp();
    expect(host.notice).toHaveBeenCalledWith(id, expect.objectContaining({ level: 'warn', code: 'preserved_queue_not_cleared' }));
    expect((await saved()).providerMove?.bootstrapPending).toBe(true);
  },
  'The summary names the provider the new session runs on': async () => {
    await failedSwitch();
    await wakeFromApp();
    const [params] = host.chat.mock.calls[0];
    expect(params.mission).toContain(`switch from ${claude} to ${codex} did not complete`);
    expect(params.mission).toContain(`fresh native session on ${claude}`);
    expect(params.mission).not.toContain(`session on ${codex}`);
    expect(params.missionRouted[0].text).toContain(`Starting a fresh session on ${claude}`);
  },
  'A quota handoff is delivered as before': async () => {
    const quota = { ...move, reason: 'quota_failover_action' };
    await failedSwitch({ orchestrator: codex, providerMove: quota });
    await wakeFromApp();
    expect(delivered()).toHaveLength(1);
    expect(host.chat.mock.calls[0][0]).toMatchObject({ resume: false });
    expect(host.chat.mock.calls[0][1]).toMatchObject({ id: codex });
    expect((await saved()).providerMove).toEqual({ ...quota, bootstrapPending: false });
  },
};

describe('Waking from the app after a failed automatic switch (#6790)', () => {
  it('binds every scenario in the feature to a test', () => {
    const titles = Array.from(fs.readFileSync(FEATURE, 'utf8').matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title);
    expect(titles).toEqual(Object.keys(scenarios));
  });

  it.each(Object.keys(scenarios))('%s', async (title) => {
    await scenarios[title]();
  });
});
