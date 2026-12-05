/**
 * #4727: Bounded safe diagnostics when "Restart when idle" waits on or times
 * out behind a working chat agent (including an unconsumed pendingTurns token).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MINIMAL_CHAT_CAPABILITIES, type ChatCapabilities, type ChatDriverId } from '../../shared/chat';
import { APP_UPDATE_IDLE_WAIT_MS } from '../../shared/app-update';
import type { UpdateStatus } from '../../shared/types';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '1.0.0' } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-runtime/chat-transcript', () => ({
  agentMediaDir: (agentId: string) => `/tmp/${agentId}/media`,
  appendChatEvent: vi.fn(async () => {}),
  readChatTranscript: vi.fn(async () => []),
}));
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: () => {} }));
vi.mock('./auto-update-service', () => ({
  checkForUpdates: vi.fn(async () => {}),
  preflightUpdate: vi.fn(async () => {}),
  getUpdateInstallNotice: () => null,
  getStatus: (): UpdateStatus => ({
    state: 'ready',
    availableVersion: '1.1.0',
    downloadProgress: 100,
    error: null,
  } as UpdateStatus),
  getSelfUpdateUnsupportedReason: () => null,
  getReadyUpdateProblem: () => null,
  getReadyUpdateIdentity: () => 'sha-reviewed',
  isNewerVersion: (a: string, b: string) => a !== b,
  onStatusChanged: () => () => {},
}));
vi.mock('./dispatcher/dispatcher-service', () => ({
  getDispatcherPath: () => '/dispatcher',
  getDispatcherState: () => ({ enabled: false, agentId: null, chatAgentId: null, config: null }),
}));
vi.mock('./agent-config', () => ({ getDurableConfig: vi.fn(async () => ({ name: 'Secret Agent Name' })) }));
vi.mock('./update-restart-service', () => ({
  applyUpdateRestart: vi.fn(async () => {}),
  resolveAgentForUpdate: vi.fn(async () => ({ status: 'resolved', isWorking: false })),
}));
vi.mock('./grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));

import { ChatAgentRuntime } from './agent-runtime/chat-runtime';
import { FakeChatDriver } from './agent-runtime/fake-chat-driver';
import { clearChatRuntimes, registerChatRuntime } from './agent-runtime';
import { agentRegistry } from './agent-registry';
import { reopenLaunches } from './launch-gate';
import { getLiveAgentsForUpdate } from './restart-session-service';
import {
  _resetAppUpdateForTesting,
  answerAppUpdateRequest,
  cancelAppUpdate,
  getAppUpdateStatus,
  requestAppUpdate,
} from './app-update-request';
import { _resetGrantRequestsForTesting } from './grant-requests';
import { appLog } from './log-service';
import { applyUpdateRestart } from './update-restart-service';

const NATIVE_QUEUE_CAPS: ChatCapabilities = { ...MINIMAL_CHAT_CAPABILITIES, steer: true, queue: 'native', interrupt: true };
const CLIENT_QUEUE_CAPS: ChatCapabilities = { ...MINIMAL_CHAT_CAPABILITIES, steer: false, queue: 'client', interrupt: true };

async function flush(times = 10): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}

function enableFakeTimers(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-11-11T12:00:00Z'));
}

describe('Restart when idle chat pending-work diagnostics (#4727)', () => {
  const runtimes: ChatAgentRuntime[] = [];
  const registeredIds: string[] = [];

  async function startChatAgent(agentId: string, driverId: ChatDriverId, caps: ChatCapabilities) {
    const driver = new FakeChatDriver(driverId, 'claude-code', caps);
    let seq = 0;
    const runtime = new ChatAgentRuntime({
      agentId,
      provider: 'claude-code',
      driverId,
      cwd: '/repo',
      level: 'ask',
      idleTimeoutMs: 0,
      startSession: (resumeId) => driver.start({
        agentId,
        provider: 'claude-code',
        cwd: '/repo',
        binaryPath: '/bin/claude',
        level: 'ask',
        resumeNativeSessionId: resumeId,
      }),
      newId: () => `id-${++seq}`,
      now: () => 1000,
    });
    await runtime.start();
    agentRegistry.register(agentId, { projectPath: '/repo', orchestrator: 'claude-code', runtime: 'chat' });
    registerChatRuntime(runtime);
    runtimes.push(runtime);
    registeredIds.push(agentId);
    return { driver, runtime };
  }

  function idleWaitLogs(message: string) {
    return vi.mocked(appLog).mock.calls.filter(
      ([ns, , msg]) => ns === 'update:session-resume' && msg === message,
    );
  }

  beforeEach(() => {
    _resetAppUpdateForTesting();
    _resetGrantRequestsForTesting();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    vi.useRealTimers();
    _resetAppUpdateForTesting();
    _resetGrantRequestsForTesting();
    reopenLaunches();
    for (const runtime of runtimes.splice(0)) await runtime.stop();
    clearChatRuntimes();
    for (const id of registeredIds.splice(0)) agentRegistry.untrack(id);
  });

  it('logs bounded chat diagnostics once per agent per wait, not on every poll, with no agent id or prompt text', async () => {
    const { driver, runtime } = await startChatAgent('secret-agent-id-alpha', 'claude_stream_json', NATIVE_QUEUE_CAPS);
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();
    await runtime.sendMessage('SECRET_QUEUED_PROMPT_CANARY', { source: 'user', delivery: 'queued' });

    enableFakeTimers();
    const pending = await requestAppUpdate();
    vi.mocked(appLog).mockClear();

    expect(answerAppUpdateRequest(pending.requestId, true, 'when_idle')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(250 + 5000);

    const waiting = idleWaitLogs('Restart when idle waiting on chat agent');
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toEqual([
      'update:session-resume',
      'info',
      'Restart when idle waiting on chat agent',
      {
        meta: {
          phase: 'waiting',
          state: 'running',
          hasTurnId: true,
          draining: false,
          queuedCount: 0,
          pendingTurnsCount: 1,
          driverId: 'claude_stream_json',
        },
      },
    ]);
    const serialized = JSON.stringify(waiting);
    expect(serialized).not.toContain('secret-agent-id-alpha');
    expect(serialized).not.toContain('Secret Agent Name');
    expect(serialized).not.toContain('SECRET_QUEUED_PROMPT_CANARY');
    expect(serialized).not.toContain('agentId');
    expect(serialized).not.toContain('id-1');
  });

  it('logs the same bounded fields on 30-minute timeout when an unconsumed pendingTurns token keeps an idle agent working', async () => {
    const { driver, runtime } = await startChatAgent('secret-agent-id-beta', 'claude_stream_json', NATIVE_QUEUE_CAPS);
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();

    // Two natively queued submissions add two pendingTurns tokens.
    await runtime.sendMessage('SECRET_MSG_ONE', { source: 'user', delivery: 'queued' });
    await runtime.sendMessage('SECRET_MSG_TWO', { source: 'user', delivery: 'queued' });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();

    // Simulate a provider that opens and finishes only one merged turn, leaving one token unconsumed.
    driver.last.emit({ type: 'turn_started', data: { trigger: 'queued' } });
    await flush();
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();

    expect(getLiveAgentsForUpdate({ includePendingWork: true }).find((a) => a.agentId === 'secret-agent-id-beta')?.isWorking).toBe(true);

    enableFakeTimers();
    const pending = await requestAppUpdate();
    vi.mocked(appLog).mockClear();

    expect(answerAppUpdateRequest(pending.requestId, true, 'when_idle')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(APP_UPDATE_IDLE_WAIT_MS + 1000);

    expect(getAppUpdateStatus().request).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('30 minutes'),
    });

    const waiting = idleWaitLogs('Restart when idle waiting on chat agent');
    expect(waiting).toHaveLength(1);
    expect(waiting[0][3]).toEqual({
      meta: {
        phase: 'waiting',
        state: 'idle',
        hasTurnId: false,
        draining: false,
        queuedCount: 0,
        pendingTurnsCount: 1,
        driverId: 'claude_stream_json',
      },
    });

    const timedOut = idleWaitLogs('Restart when idle timed out with chat agent working');
    expect(timedOut).toHaveLength(1);
    expect(timedOut[0]).toEqual([
      'update:session-resume',
      'warn',
      'Restart when idle timed out with chat agent working',
      {
        meta: {
          phase: 'timeout',
          state: 'idle',
          hasTurnId: false,
          draining: false,
          queuedCount: 0,
          pendingTurnsCount: 1,
          driverId: 'claude_stream_json',
        },
      },
    ]);

    const serialized = JSON.stringify([...waiting, ...timedOut]);
    expect(serialized).not.toContain('secret-agent-id-beta');
    expect(serialized).not.toContain('Secret Agent Name');
    expect(serialized).not.toContain('SECRET_MSG_ONE');
    expect(serialized).not.toContain('SECRET_MSG_TWO');
    expect(serialized).not.toContain('agentId');
  });

  it('reports client-queued counts and resets per-wait deduplication after cancellation', async () => {
    const { driver, runtime } = await startChatAgent('chat-client-queue', 'codex_app_server', CLIENT_QUEUE_CAPS);
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();
    await runtime.sendMessage('SECRET_CLIENT_QUEUED', { source: 'user', delivery: 'queued' });

    enableFakeTimers();
    const first = await requestAppUpdate();
    vi.mocked(appLog).mockClear();

    expect(answerAppUpdateRequest(first.requestId, true, 'when_idle')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(250 + 2000);
    expect(idleWaitLogs('Restart when idle waiting on chat agent')).toHaveLength(1);
    expect(idleWaitLogs('Restart when idle waiting on chat agent')[0][3]).toEqual({
      meta: {
        phase: 'waiting',
        state: 'running',
        hasTurnId: true,
        draining: false,
        queuedCount: 1,
        pendingTurnsCount: 0,
        driverId: 'codex_app_server',
      },
    });

    cancelAppUpdate(first.requestId);
    const second = await requestAppUpdate();
    expect(answerAppUpdateRequest(second.requestId, true, 'when_idle')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(idleWaitLogs('Restart when idle waiting on chat agent')).toHaveLength(2);
    expect(JSON.stringify(idleWaitLogs('Restart when idle waiting on chat agent'))).not.toContain('chat-client-queue');
    expect(JSON.stringify(idleWaitLogs('Restart when idle waiting on chat agent'))).not.toContain('SECRET_CLIENT_QUEUED');
  });

  it('logs once per distinct working chat agent within a single idle wait', async () => {
    const first = await startChatAgent('chat-one', 'claude_stream_json', NATIVE_QUEUE_CAPS);
    first.driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();

    const second = await startChatAgent('chat-two', 'claude_agent_sdk', NATIVE_QUEUE_CAPS);
    await second.runtime.sendMessage('SECRET_PROMPT_TWO', { source: 'user', delivery: 'prompt' });

    enableFakeTimers();
    const pending = await requestAppUpdate();
    vi.mocked(appLog).mockClear();

    expect(answerAppUpdateRequest(pending.requestId, true, 'when_idle')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(250 + 3000);

    const waiting = idleWaitLogs('Restart when idle waiting on chat agent');
    expect(waiting).toHaveLength(2);
    expect(waiting.map((call) => call[3])).toEqual(expect.arrayContaining([
      {
        meta: {
          phase: 'waiting',
          state: 'running',
          hasTurnId: true,
          draining: false,
          queuedCount: 0,
          pendingTurnsCount: 0,
          driverId: 'claude_stream_json',
        },
      },
      {
        meta: {
          phase: 'waiting',
          state: 'idle',
          hasTurnId: false,
          draining: false,
          queuedCount: 0,
          pendingTurnsCount: 1,
          driverId: 'claude_agent_sdk',
        },
      },
    ]));
    const serialized = JSON.stringify(waiting);
    expect(serialized).not.toContain('chat-one');
    expect(serialized).not.toContain('chat-two');
    expect(serialized).not.toContain('SECRET_PROMPT_TWO');
  });

  it('isolates a throwing diagnostic getter from working-agent enumeration, polling, and canonical timeout', async () => {
    const broken = await startChatAgent('chat-broken-getter', 'claude_stream_json', NATIVE_QUEUE_CAPS);
    broken.driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();
    vi.spyOn(broken.runtime, 'getPendingWorkDiagnostic').mockImplementation(() => {
      throw new Error('SECRET_GETTER_BOOM');
    });

    const healthy = await startChatAgent('chat-healthy-peer', 'claude_agent_sdk', NATIVE_QUEUE_CAPS);
    await healthy.runtime.sendMessage('SECRET_PEER_PROMPT', { source: 'user', delivery: 'prompt' });

    const seen: string[] = [];
    const live = getLiveAgentsForUpdate({
      includePendingWork: true,
      onWorkingChatDiagnostic: (agentId) => seen.push(agentId),
    });
    expect(live.filter((a) => a.isWorking).map((a) => a.agentId).sort()).toEqual([
      'chat-broken-getter',
      'chat-healthy-peer',
    ]);
    expect(seen).toEqual(['chat-healthy-peer']);

    enableFakeTimers();
    const pending = await requestAppUpdate();
    vi.mocked(appLog).mockClear();

    expect(answerAppUpdateRequest(pending.requestId, true, 'when_idle')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(250 + 2000);
    expect(getAppUpdateStatus().request?.state).toBe('waiting_for_idle');
    expect(idleWaitLogs('Restart when idle waiting on chat agent')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(APP_UPDATE_IDLE_WAIT_MS);
    expect(getAppUpdateStatus().request).toMatchObject({
      state: 'failed',
      error: 'Agents did not become idle within 30 minutes. Nothing was interrupted.',
    });
    expect(idleWaitLogs('Restart when idle timed out with chat agent working')).toHaveLength(1);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('SECRET_GETTER_BOOM');
    expect(JSON.stringify(getAppUpdateStatus())).not.toContain('SECRET_GETTER_BOOM');
  });

  it('isolates a throwing diagnostic callback and throwing logger so polling continues and canonical timeout survives', async () => {
    const { driver } = await startChatAgent('chat-throwing-log', 'claude_stream_json', NATIVE_QUEUE_CAPS);
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();

    // Direct callback throw must not break getLiveAgentsForUpdate enumeration.
    const live = getLiveAgentsForUpdate({
      includePendingWork: true,
      onWorkingChatDiagnostic: () => { throw new Error('SECRET_CALLBACK_BOOM'); },
    });
    expect(live.find((a) => a.agentId === 'chat-throwing-log')?.isWorking).toBe(true);

    // Throwing diagnostic logger must not break polling or replace the canonical timeout error.
    vi.mocked(appLog).mockImplementation((_ns, _level, msg) => {
      if (msg === 'Restart when idle waiting on chat agent' || msg === 'Restart when idle timed out with chat agent working') {
        throw new Error('SECRET_LOGGER_BOOM');
      }
    });
    try {
      enableFakeTimers();
      const first = await requestAppUpdate();
      expect(answerAppUpdateRequest(first.requestId, true, 'when_idle')).toEqual({ ok: true });
      await vi.advanceTimersByTimeAsync(250 + 2000);
      expect(getAppUpdateStatus().request?.state).toBe('waiting_for_idle');
      expect(vi.mocked(applyUpdateRestart)).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(APP_UPDATE_IDLE_WAIT_MS);
      expect(getAppUpdateStatus().request).toMatchObject({
        state: 'failed',
        error: 'Agents did not become idle within 30 minutes. Nothing was interrupted.',
      });
      expect(JSON.stringify(getAppUpdateStatus())).not.toContain('SECRET_LOGGER_BOOM');

      // Verify polling still completes and restarts when the agent later becomes idle despite a throwing waiting logger.
      const second = await requestAppUpdate();
      expect(answerAppUpdateRequest(second.requestId, true, 'when_idle')).toEqual({ ok: true });
      await vi.advanceTimersByTimeAsync(250 + 1000);
      expect(getAppUpdateStatus().request?.state).toBe('waiting_for_idle');

      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      await vi.advanceTimersByTimeAsync(1000);
      expect(vi.mocked(applyUpdateRestart)).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(appLog).mockReset();
    }
  });
});
