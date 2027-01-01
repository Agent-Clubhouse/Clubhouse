/**
 * Restart with the real ChatAgentRuntime started by the real tryStartChatAgent.
 * Only the provider driver and the services around a launch are made up, so the
 * order of Restart preparation against a runtime's own opening is the shipped one.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import type { ChatDriverSession, ChatDriverStartOptions } from '../../../shared/chat';
import type { FederatedRequest } from '../../../shared/dispatcher-federation-requests';
import type { DurableAgentConfig } from '../../../shared/types';
import type { OrchestratorProvider } from '../../orchestrators';
import type { SpawnAgentParams } from '../agent-system';

const h = vi.hoisted(() => ({ base: '', configs: {} as Record<string, Record<string, unknown>> }));
vi.mock('../base-dir', () => ({ getBaseDirPath: () => h.base }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/shell', async (importActual) => ({
  ...await importActual<typeof import('../../util/shell')>(),
  getShellEnvironment: vi.fn(() => ({ PATH: '/made-up/bin', HOME: '/made-up/home' })),
}));
vi.mock('../chat-runtime-settings', () => ({ isChatEnabled: () => true, getSettings: () => ({}) }));
vi.mock('../agent-runtime/chat-transcript', () => ({
  appendChatEvent: vi.fn(async () => {}), readChatTranscript: vi.fn(async () => []), listChatSessions: vi.fn(async () => []),
}));
vi.mock('../agent-registry', () => ({
  agentRegistry: {
    setNonce: vi.fn(), setRuntime: vi.fn(), get: vi.fn(), setLaunchCap: vi.fn(), setUserLaunchAccess: vi.fn(),
    reportLaunchAccess: vi.fn(), markConversationStart: vi.fn(), onAuthChange: vi.fn(() => () => {}),
  },
  untrackAgent: vi.fn(), getAgentNonce: vi.fn(),
}));
vi.mock('../config-pipeline', () => ({ snapshotFile: vi.fn(), restoreForAgent: vi.fn() }));
vi.mock('../clubhouse-mcp/bridge-server', () => ({
  waitReady: vi.fn(async () => 4321), NONCE_HEADER: 'X-Clubhouse-Nonce',
  agentEndpointUrl: (port: number, agentId: string) => `http://127.0.0.1:${port}/mcp/${agentId}`,
  getCurrentAgentConnection: vi.fn(() => null),
}));
vi.mock('../clubhouse-mcp/injection', () => ({
  injectClubhouseMcp: vi.fn(async () => {}), buildClubhouseMcpDef: vi.fn(() => ({ command: 'made-up' })),
  CLUBHOUSE_NONCE_ENV: 'CLUBHOUSE_HOOK_NONCE', isInjectedClubhouseBridge: vi.fn(() => false), isClubhouseMcpEntry: vi.fn(() => false),
}));
vi.mock('../agent-mcp-servers', () => ({ resolveAgentMcpServers: vi.fn(async () => ({})) }));
vi.mock('../agent-config', () => ({
  getDurableConfig: vi.fn(async (_dir: string, id: string) => h.configs[id] ?? null),
  touchSessionEntry: vi.fn(async () => {}), updateDurableConfig: vi.fn(async () => {}),
  updateSessionId: vi.fn(async () => {}), quarantineSession: vi.fn(async () => true),
}));
vi.mock('../agent-exit-broadcast', () => ({ broadcastAgentExit: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
vi.mock('../pty-manager', () => ({ isRunning: () => false }));
vi.mock('../annex-permission-queue', () => ({ createPermission: vi.fn(), resolvePermission: vi.fn() }));
vi.mock('../clubhouse-mcp/tools/dispatcher-delivery', () => ({ holdDispatcherDeliveries: async (_id: string, fn: () => Promise<unknown>) => fn() }));
vi.mock('./dispatcher-service', () => ({
  getDispatcherAgentId: () => 'work', getDispatcherChatAgentId: () => 'chat', isDispatcherEnabled: () => true,
  prepareDispatcherSessionStart: vi.fn(async () => {}), defaultDispatcherOrchestrator: () => 'claude-code',
  wakeDispatcherController: vi.fn(async () => {}), dispatcherDisplayName: () => 'Dispatcher',
}));
vi.mock('../agent-system', () => ({ spawnAgent: vi.fn(), killAgent: vi.fn(), isAgentRunning: vi.fn(), isAgentStarting: () => false }));

import * as agentSystem from '../agent-system';
import { ChatAgentRuntime } from '../agent-runtime/chat-runtime';
import { cancelChatStart, hasChatStartInFlight, tryStartChatAgent } from '../agent-runtime/chat-spawn';
import { clearChatDrivers, registerChatDriver } from '../agent-runtime/chat-drivers';
import { clearDriverHealth } from '../agent-runtime/chat-driver-health';
import { FakeChatDriver, type FakeChatDriverSession } from '../agent-runtime/fake-chat-driver';
import { clearChatRuntimes, getAgentRuntime } from '../agent-runtime';
import { isChatAgent } from '../agent-runtime/registry';
import { whenSessionCapturesSettled } from '../session-capture-barrier';
import { withFederationInput } from '../dispatcher-federation-context';
import { _resetDispatcherDeliveryHoldForTesting } from '../clubhouse-mcp/tools/dispatcher-delivery-hold';
import { startDispatcherFresh } from './dispatcher-clear-chat';
import { _resetDispatcherRequestsForTesting } from './dispatcher-requests';
import { _resetDurableRestartForTesting, hasHeldDurableRestart, heldDurableRestartResult, restartDurableAgent } from './dispatcher-restart-agent';

h.base = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-restart-resume-'));
const provider = { id: 'claude-code', conventions: { mcpConfigFile: '.mcp.json' }, getBinaryPath: () => '/made-up/claude' } as unknown as OrchestratorProvider;
const remote = { id: 'made-up-remote', cause: { rootId: 'made-up-root', depth: 1 } } as FederatedRequest;
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const text = (value: string) => [{ type: 'text', text: value }];

/** Sessions confirm their exit, as the shipped drivers do; `onStart` runs as the provider process would be created. */
class RestartDriver extends FakeChatDriver {
  onStart: (opts: ChatDriverStartOptions) => void = () => {};
  override async start(opts: ChatDriverStartOptions): Promise<ChatDriverSession> {
    this.onStart(opts);
    const session = await super.start(opts) as FakeChatDriverSession;
    return Object.assign(session, {
      stopForRestart: async () => { await session.close(); return { exitConfirmed: true }; },
      hasExited: () => session.closed,
    });
  }
  sessionsOf(agentId: string): FakeChatDriverSession[] { return this.sessions.filter(session => session.startOptions?.agentId === agentId); }
}

let driver: RestartDriver;

/** What AgentLaunch does with a chat start: a strict resume that doesn't open in chat fails and never opens a terminal. */
async function launch(params: SpawnAgentParams): Promise<void> {
  const { agentId, projectPath, cwd, resume, strictResume, sessionId, beforeCreate, prepareRestartCandidate } = params;
  const result = await tryStartChatAgent({
    agentId, projectPath, cwd, kind: 'durable', permissionMode: 'auto', resume, strictResume, sessionId, beforeCreate, prepareRestartCandidate,
  }, provider, undefined, h.configs[agentId] as unknown as DurableAgentConfig);
  if (result !== 'chat') throw new Error(`Chat start ended as ${result}`);
}

beforeEach(async () => {
  clearChatDrivers(); clearChatRuntimes(); clearDriverHealth();
  _resetDurableRestartForTesting(); _resetDispatcherDeliveryHoldForTesting();
  await _resetDispatcherRequestsForTesting();
  h.configs = Object.fromEntries(['work', 'chat'].map(id => [id, { id, name: id, color: 'blue', createdAt: '', orchestrator: 'claude-code', lastSessionId: `saved-${id}` }]));
  driver = new RestartDriver();
  registerChatDriver(driver);
  vi.mocked(agentSystem.isAgentRunning).mockImplementation(isChatAgent);
  vi.mocked(agentSystem.spawnAgent).mockImplementation(launch);
  vi.mocked(agentSystem.killAgent).mockImplementation(async (agentId, _dir, _provider, _trigger, opts) => {
    opts?.beforeStop?.();
    if (!(await getAgentRuntime(agentId)?.stopForRestart?.())?.exitConfirmed) throw new Error('Exit not confirmed');
  });
});
afterEach(async () => {
  for (const id of ['work', 'chat']) await getAgentRuntime(id)?.stop();
  await whenSessionCapturesSettled();
  _resetDurableRestartForTesting();
});
afterAll(async () => { await _resetDispatcherRequestsForTesting(); removeTestTempDirSync(h.base); });

/** A chat in the middle of a turn, with two messages waiting behind it. */
async function busyChat(origin = false) {
  await launch({ agentId: 'chat', projectPath: h.base, cwd: h.base, kind: 'durable' } as SpawnAgentParams);
  const source = getAgentRuntime('chat')!;
  const running = () => source.sendMessage('already running', { source: 'mcp' });
  await (origin ? withFederationInput(remote, running) : running());
  driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
  await flush();
  const queue = { source: 'user', delivery: 'queued', clientQueue: true, restartQueue: true } as const;
  const first = await source.sendMessage('first waiting', queue);
  const second = await source.sendMessage('second waiting', queue);
  return { source, waiting: [first.messageId, second.messageId] };
}

/** The held messages arrive once each, in order, and nothing else does. */
async function expectWaitingDeliveredOnce(session: FakeChatDriverSession) {
  await flush();
  expect(session.sent.map(item => item.content)).toEqual([text('first waiting')]);
  session.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
  session.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
  await flush();
  expect(session.sent.map(item => item.content)).toEqual([text('first waiting'), text('second waiting')]);
}

const resumeFactOf = (runtime: unknown) => (runtime as { restartResume?: { hadOriginInput: boolean } }).restartResume;
const restartChat = (extra: Partial<Parameters<typeof restartDurableAgent>[0]> = {}) =>
  restartDurableAgent({ agentId: 'chat', projectPath: h.base, mode: 'resume', ...extra });

describe('Restart resuming a saved chat through a real chat start', () => {
  it.each([false, true])('Restart Dispatcher resumes the chat and delivers its waiting messages (origin input: %s)', async origin => {
    await launch({ agentId: 'work', projectPath: h.base, cwd: h.base, kind: 'durable' } as SpawnAgentParams);
    const { source, waiting } = await busyChat(origin);
    const atStart: unknown[] = [];
    driver.onStart = opts => {
      if (opts.agentId !== 'chat') return;
      const runtime = getAgentRuntime('chat')!;
      atStart.push({ resume: opts.resumeNativeSessionId, fact: resumeFactOf(runtime), queued: runtime.getPendingSnapshot?.()?.queuedMessages.map(item => item.messageId) });
    };

    await expect(startDispatcherFresh('both')).resolves.toEqual({ work: 'now', chat: 'now' });

    expect(atStart).toEqual([{ resume: 'saved-chat', fact: { hadOriginInput: origin }, queued: waiting }]);
    expect(getAgentRuntime('chat')).not.toBe(source);
    expect(driver.sessionsOf('work')).toHaveLength(2);
    expect(hasHeldDurableRestart('chat')).toBe(false);
    await expectWaitingDeliveredOnce(driver.sessionsOf('chat')[1]);
  });

  it('sends nothing until the recovery hold clears', async () => {
    const { waiting } = await busyChat();
    let sentWhileHeld: number | undefined;
    await restartChat({ afterRestore: async result => {
      expect(result.restoredMessageIds).toEqual(waiting);
      await flush();
      sentWhileHeld = driver.last.sent.length;
    } });
    expect(sentWhileHeld).toBe(0);
    await expectWaitingDeliveredOnce(driver.last);
  });

  it('keeps the waiting messages when the provider fails to start, and the next Restart delivers them once', async () => {
    const { waiting } = await busyChat();
    driver.onStart = () => { throw new Error('Made-up provider failure'); };
    await expect(restartChat()).rejects.toThrow('Chat start ended as terminal');
    expect(getAgentRuntime('chat')).toBeUndefined();
    expect(hasChatStartInFlight('chat')).toBe(false);
    expect(heldDurableRestartResult('chat')).toMatchObject({ exitConfirmed: true, restoredMessageIds: waiting });

    driver.onStart = () => {};
    await restartChat();
    expect(hasHeldDurableRestart('chat')).toBe(false);
    await expectWaitingDeliveredOnce(driver.last);
  });

  it('creates no process when authority is lost after the queue moved, and the next Restart delivers it once', async () => {
    const { waiting } = await busyChat();
    let allowed = true;
    const restore = vi.spyOn(ChatAgentRuntime.prototype, 'restoreQueueAfterRestart');
    const starting = vi.spyOn(ChatAgentRuntime.prototype, 'start').mockImplementationOnce(async function (this: ChatAgentRuntime) {
      // Preparation is over and the queue is on the candidate: only beforeCreate is left to refuse.
      expect(restore).toHaveBeenCalledOnce();
      allowed = false;
      starting.mockRestore();
      return this.start();
    });
    try {
      await expect(restartChat({ assertAuthorized: () => { if (!allowed) throw new Error('Connection revoked'); } })).rejects.toThrow('Connection revoked');
    } finally { starting.mockRestore(); restore.mockRestore(); }
    expect(driver.sessions).toHaveLength(1);
    expect(getAgentRuntime('chat')).toBeUndefined();
    expect(heldDurableRestartResult('chat')).toMatchObject({ exitConfirmed: true, restoredMessageIds: waiting });

    await restartChat();
    await expectWaitingDeliveredOnce(driver.last);
  });

  it('opens nothing when the start is cancelled during preparation', async () => {
    const { waiting } = await busyChat();
    const prepare = vi.spyOn(ChatAgentRuntime.prototype, 'prepareRestartResume').mockImplementationOnce(() => { void cancelChatStart('chat'); });
    try { await expect(restartChat()).rejects.toThrow('Chat start ended as cancelled'); }
    finally { prepare.mockRestore(); }
    expect(driver.sessions).toHaveLength(1);
    expect(getAgentRuntime('chat')).toBeUndefined();
    expect(heldDurableRestartResult('chat')).toMatchObject({ restoredMessageIds: waiting });

    await restartChat();
    await expectWaitingDeliveredOnce(driver.last);
  });

  it('still refuses resume preparation while opening, once open, after input and after the end', async () => {
    const refused = 'Prepare a Restart resume before starting the chat.';
    let whileOpening: unknown;
    driver.onStart = () => {
      try { (getAgentRuntime('chat') as ChatAgentRuntime).prepareRestartResume(false); } catch (error) { whileOpening = error; }
    };
    await launch({ agentId: 'chat', projectPath: h.base, cwd: h.base, kind: 'durable' } as SpawnAgentParams);
    expect(whileOpening).toMatchObject({ message: refused });
    const runtime = getAgentRuntime('chat') as ChatAgentRuntime;
    expect(() => runtime.prepareRestartResume(false)).toThrow(refused);
    await runtime.sendMessage('input', { source: 'user' });
    expect(() => runtime.prepareRestartResume(true)).toThrow(refused);
    await runtime.stop();
    expect(() => runtime.prepareRestartResume(false)).toThrow(refused);
    expect(resumeFactOf(runtime)).toBeUndefined();
  });
});
