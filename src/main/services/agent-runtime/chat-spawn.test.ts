import { captureRemoteManagementAuthority, RemoteManagementAuthorityError, withRemoteManagementAuthority } from '../remote-management-authority';
import * as providerRecoveryState from '../provider-recovery';
import { getProviderRecovery } from '../provider-recovery';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { agentScratchDir } from '../agent-scratch';
import type { ChatDriver, ChatDriverId, ChatDriverSession, ChatDriverStartOptions, ChatEvent } from '../../../shared/chat';
import { CHAT_CONTRACT_VERSION } from '../../../shared/chat';
import { HOST_SESSION_ENV_FIXTURE, USER_CLAUDE_CONFIG_FIXTURE } from '../../util/__fixtures__/host-session-env';

const checkCopilotHooks = vi.hoisted(() => vi.fn(async (_cwd: string) => {}));
vi.mock('../../orchestrators/copilot-hooks-config', () => ({ assertNoCopilotTerminalHooksForChat: checkCopilotHooks }));
const mode = vi.hoisted(() => ({ chatOn: true, value: { mode: 'chat' } as { mode: 'chat' | 'terminal'; driver?: string } }));
vi.mock('../../util/shell', async (importActual) => ({
  ...await importActual<typeof import('../../util/shell')>(),
  getShellEnvironment: vi.fn(),
}));
vi.mock('../chat-runtime-settings', () => ({
  isChatEnabled: () => mode.chatOn,
  getSettings: vi.fn(() => ({ 'claude-code': mode.value, 'codex-cli': mode.value, 'copilot-cli': mode.value })),
}));
const transcript = vi.hoisted(() => ({ events: [] as ChatEvent[] }));
vi.mock('./chat-transcript', () => ({
  readChatTranscript: vi.fn(async () => transcript.events),
  listChatSessions: vi.fn(async () => {
    const sessions = new Map<string, { sessionId: string; nativeSessionId?: string; lastSeq: number }>();
    for (const e of transcript.events) {
      const entry = sessions.get(e.sessionId) ?? { sessionId: e.sessionId, lastSeq: 0 };
      entry.lastSeq = Math.max(entry.lastSeq, e.seq);
      if (e.type === 'session_started') entry.nativeSessionId = e.data.nativeSessionId;
      sessions.set(e.sessionId, entry);
    }
    return [...sessions.values()].reverse();
  }),
  appendChatEvent: vi.fn(async () => {}),
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
const known = vi.hoisted(() => new Map<string, { projectPath: string; parentAgentId?: string; quick?: boolean }>());
vi.mock('../app-event-sources', async (importActual) => ({
  ...await importActual<typeof import('../app-event-sources')>(),
  knownAgents: () => known,
}));
const registry = vi.hoisted(() => ({ setNonce: vi.fn(), setRuntime: vi.fn(), get: vi.fn(), setLaunchCap: vi.fn(), setUserLaunchAccess: vi.fn(), reportLaunchAccess: vi.fn(), markConversationStart: vi.fn() }));
vi.mock('../agent-registry', () => ({ agentRegistry: registry, untrackAgent: vi.fn() }));
vi.mock('../config-pipeline', () => ({ snapshotFile: vi.fn(), restoreForAgent: vi.fn() }));
vi.mock('../clubhouse-mcp/bridge-server', () => ({
  waitReady: vi.fn(async () => 4321),
  // A cancelled chat start must leave the shared bridge running.
  stop: vi.fn(),
  NONCE_HEADER: 'X-Clubhouse-Nonce',
  agentEndpointUrl: (port: number, agentId: string) => `http://127.0.0.1:${port}/mcp/${agentId}`,
}));
vi.mock('../clubhouse-mcp/injection', () => ({
  injectClubhouseMcp: vi.fn(async () => {}),
  buildClubhouseMcpDef: vi.fn(() => ({ type: 'http', url: 'http://127.0.0.1:4321/mcp' })),
  CLUBHOUSE_NONCE_ENV: 'CLUBHOUSE_HOOK_NONCE',
  // The mocked bridge def isn't the real bridge script, so nothing is pre-approved (#3366).
  isInjectedClubhouseBridge: vi.fn(() => false),
}));
vi.mock('../agent-mcp-servers', () => ({ resolveAgentMcpServers: vi.fn(async () => ({})) }));
const agentConfig = vi.hoisted(() => ({ touchSessionEntry: vi.fn(async (_path: string, _agentId: string, _sessionId: string, _provider?: string) => {}), updateDurableConfig: vi.fn(async () => {}) }));
vi.mock('../agent-config', () => agentConfig);
const exitBroadcast = vi.hoisted(() => ({ broadcastAgentExit: vi.fn() }));
vi.mock('../agent-exit-broadcast', () => exitBroadcast);
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
vi.mock('../pty-manager', () => ({ isRunning: () => false }));
vi.mock('../annex-permission-queue', () => ({ createPermission: vi.fn(), resolvePermission: vi.fn() }));
vi.mock('./chat-version-policy', async (importActual) => {
  const actual = await importActual<typeof import('./chat-version-policy')>();
  return { ...actual, evaluateCliVersion: vi.fn(actual.evaluateCliVersion) };
});

import { ChatNonAdmissionError, toPreWriteError } from '../../../shared/chat';
import { SavedChatDelivery, levelForFreeAgent, findChatSessionFor, tryStartChatAgent, isLoginRequiredError, cancelChatStart, hasChatStartInFlight, stopAllChatAgents, untilCancelled, type ChatStartFacts } from './chat-spawn';
import { HelperEvalsStore, _setHelperEvalsStoreForTesting } from '../helper-evals-store';
import { _resetHelperEvalsCaptureForTesting } from '../helper-evals-capture';
import type { HelperDecisionRecord } from '../../../shared/telemetry/helper-usage-contract';
import { whenSessionCapturesSettled, sessionCaptureFor } from '../session-capture-barrier';
import { takeChatStartFailure } from './stale-session';
import { getSettings } from '../chat-runtime-settings';
import { untrackAgent } from '../agent-registry';
import { appLog } from '../log-service';
import { registerChatDriver, clearChatDrivers } from './chat-drivers';
import { getAgentRuntime, clearChatRuntimes, isChatAgent, registerChatRuntime } from './index';
import { FakeChatDriver } from './fake-chat-driver';
import { ChatAgentRuntime, ChatStartCancelledError, RESTART_OPEN_EXIT_WAIT_MS, type ChatAgentRuntimeOptions } from './chat-runtime';
import type { DurableAgentConfig } from '../../../shared/types';
import { chatIdleTimeoutMs, clearAgentIdleSleep, setAgentIdleSleep } from '../chat-idle-settings';
import { clearHelperSpawning, markHelperSpawning, resetHelperSpawning } from '../helper-activity';
import { clearDriverHealth, DRIVER_FAILURE_THRESHOLD } from './chat-driver-health';
import { evaluateCliVersion, TESTED_CLI_VERSIONS } from './chat-version-policy';
import { appendChatEvent, listChatSessions, readChatTranscript } from './chat-transcript';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';
import { noteKillRequest } from './sleep-reason';
import { IPC } from '../../../shared/ipc-channels';
import { waitReady as waitMcpBridgeReady, stop as stopMcpBridge } from '../clubhouse-mcp/bridge-server';
import { setProducingRuntime } from '../../telemetry/__test-utils__/producing-runtime';
import pkg from '../../../../package.json';
import type { TelemetryRuntime } from '../../telemetry/types';
import type { OrchestratorProvider } from '../../orchestrators';
import { getShellEnvironment } from '../../util/shell';
import { injectClubhouseMcp, buildClubhouseMcpDef } from '../clubhouse-mcp/injection';
import { resolveAgentMcpServers } from '../agent-mcp-servers';
import { CodexChatDriver } from '../../orchestrators/adapters/codex-chat-driver';
import { ClaudeChatDriver } from '../../chat/claude/driver';
import { ClaudeSdkTransport, SDK_INIT_TIMEOUT_MS } from '../../chat/claude/sdk-transport';
import { ClaudeStartupTimeoutError } from '../../chat/claude/transport';
import * as codexFixture from '../../orchestrators/adapters/codex-protocol/__fixtures__/app-server-session';

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

const provider = {
  id: 'claude-code',
  conventions: { mcpConfigFile: '.mcp.json' },
  getBinaryPath: () => '/usr/local/bin/claude',
} as unknown as OrchestratorProvider;

const params = {
  agentId: 'agent-1', projectPath: '/p', cwd: '/p/wt', kind: 'durable' as const,
  permissionMode: 'auto' as const, mission: 'hello',
};

function ev(partial: Partial<ChatEvent> & Pick<ChatEvent, 'type' | 'data' | 'sessionId' | 'seq'>): ChatEvent {
  return { v: CHAT_CONTRACT_VERSION, agentId: 'agent-1', ts: 1, ...partial } as ChatEvent;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearChatDrivers();
  clearChatRuntimes();
  clearDriverHealth();
  mode.chatOn = true;
  mode.value = { mode: 'chat' };
  transcript.events = [];
  vi.mocked(getShellEnvironment).mockReturnValue({
    PATH: '/shell/bin', HOME: '/shell/home', SHELL_ONLY: 'preserved',
    CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli',
  });
});

describe('chat spawn of an unattended helper', () => {
  const helper: DurableAgentConfig = { id: params.agentId, name: 'Fixture', color: 'red', createdAt: '', parentAgentId: 'orch' };

  beforeEach(() => {
    const driver = new FakeChatDriver('claude_agent_sdk');
    registerChatDriver(driver);
    mode.value = { mode: 'chat', driver: driver.id };
  });

  afterEach(async () => {
    await getAgentRuntime(params.agentId)?.stop();
    await whenSessionCapturesSettled();
  });

  function optionsFor(id: string) {
    const runtime = getAgentRuntime(id);
    expect(runtime).toBeInstanceOf(ChatAgentRuntime);
    return (runtime as unknown as { opts: ChatAgentRuntimeOptions }).opts;
  }

  it('marks a helper unattended only while another agent runs it', async () => {
    try {
      expect(await tryStartChatAgent({ ...params, access: 'full_access', unattended: true }, provider, undefined, helper)).toBe('chat');
      const options = optionsFor(params.agentId);
      expect(options.level).toBe('full_access');
      // Not in the agent list yet: its saved parent counts.
      expect(options.unattended?.()).toBe(true);
      known.set(params.agentId, { projectPath: '/p', parentAgentId: 'orch' });
      expect(options.unattended?.()).toBe(true);
      // Kept as an ordinary agent while it runs.
      known.set(params.agentId, { projectPath: '/p' });
      expect(options.unattended?.()).toBe(false);
    } finally { known.clear(); }
  });

  it.each([undefined, false])('leaves a helper a person started attended, its parent notwithstanding (unattended: %s)', async (unattended) => {
    known.set(params.agentId, { projectPath: '/p', parentAgentId: 'orch' });
    try {
      expect(await tryStartChatAgent({ ...params, access: 'full_access', unattended }, provider, undefined, helper)).toBe('chat');
      expect(optionsFor(params.agentId)).not.toHaveProperty('unattended');
    } finally { known.clear(); }
  });

  it("does not mark a person's own agent, or a quick agent in chat, unattended", async () => {
    // Woken by another agent, but nobody's helper.
    expect(await tryStartChatAgent({ ...params, access: 'full_access', unattended: true }, provider, undefined, null)).toBe('chat');
    expect(optionsFor(params.agentId).unattended?.()).toBe(false);
    await getAgentRuntime(params.agentId)?.stop();
    expect(await tryStartChatAgent({ ...params, kind: 'quick', interactive: true, access: 'full_access', unattended: true }, provider, undefined, null)).toBe('chat');
    expect(optionsFor(params.agentId)).not.toHaveProperty('unattended');
  });
});

describe('saved chat admission', () => {
  const batch = { savedIds: ['q1', 'q2'], bootstrapId: 'move', missionId: 'caller', text: 'one whole envelope' };
  const { mission: _mission, ...launch } = params;

  function fixture(native = false) {
    const driver = new FakeChatDriver();
    const send = vi.fn<ChatDriverSession['send']>().mockResolvedValue('prompt');
    const start = driver.start.bind(driver);
    vi.spyOn(driver, 'start').mockImplementation(async opts => {
      const session = await start(opts);
      if (native) session.sendWithReceipt = async (...args: Parameters<ChatDriverSession['send']>) => ({ delivery: await send(...args) });
      else session.send = send;
      return session;
    });
    registerChatDriver(driver);
    const attempting = vi.fn(async () => {});
    const settle = vi.fn(async () => {});
    const isCurrent = vi.fn(() => true);
    const delivery = new SavedChatDelivery(params.agentId, batch, { attempting, settle, isCurrent });
    const run = (kind: 'resume' | 'fresh' | 'rollback' = 'resume') =>
      delivery.start(kind, kind === 'resume' ? { ...launch, resume: true, sessionId: 'original' } : launch, provider, undefined, null);
    return { run, driver, send, attempting, settle, isCurrent };
  }

  afterEach(async () => {
    await getAgentRuntime(params.agentId)?.stop();
    await whenSessionCapturesSettled();
  });

  describe.each([false, true])('native receipt = %s', native => {
    it.each(['accepted', 'exact', 'foreign', 'untagged', 'disconnect'] as const)('records %s at the transport boundary', async result => {
      const { run, send, attempting, settle } = fixture(native);
      send.mockImplementation(async (_blocks, _mode, _check, options) => {
        expect(attempting).toHaveBeenCalledOnce();
        if (result === 'accepted') return 'prompt';
        if (result === 'disconnect') throw new Error('lost response');
        throw new ChatNonAdmissionError('refused', { stage: 'before_write', code: 'before_input_refused',
          attemptId: result === 'exact' ? options?.attemptId : result === 'foreign' ? 'other' : undefined });
      });
      const outcome = await run();
      const status = result === 'accepted' ? 'confirmed' : result === 'exact' ? 'unsent' : 'uncertain';
      expect(outcome).toMatchObject({ status, kind: 'resume', savedIds: batch.savedIds, missionId: 'caller', bootstrapId: 'move' });
      expect(send).toHaveBeenCalledExactlyOnceWith([{ type: 'text', text: batch.text }], 'prompt', expect.any(Function),
        expect.objectContaining({ attemptId: outcome.attemptId }));
      expect(settle).toHaveBeenCalledExactlyOnceWith(outcome);
      if (status !== 'unsent') await expect(run('fresh')).rejects.toThrow(/blocked/);
    });

    it('checks authority after the attempt write without yielding before send', async () => {
      const { run, attempting, isCurrent, send } = fixture(native);
      let checked = false;
      attempting.mockImplementation(async () => {
        isCurrent.mockImplementation(() => { checked = true; queueMicrotask(() => { checked = false; }); return true; });
      });
      let atDispatch = false;
      send.mockImplementation(async () => { atDispatch = checked; return 'prompt'; });
      expect((await run()).status).toBe('confirmed');
      expect(atDispatch).toBe(true);
    });

    it.each(['revoke', 'cancel', 'freeze', 'replace', 'busy'] as const)('keeps input unsent on %s during persistence', async change => {
      const { run, attempting, isCurrent, send } = fixture(native);
      attempting.mockImplementation(async () => {
        const runtime = getAgentRuntime(params.agentId)!;
        if (change === 'cancel') await cancelChatStart(params.agentId);
        if (change === 'revoke') isCurrent.mockReturnValue(false);
        if (change === 'freeze') (runtime as ChatAgentRuntime).freezeQueueForStop();
        if (change === 'replace') clearChatRuntimes();
        if (change === 'busy') await runtime.sendMessage('other', { source: 'mission' });
      });
      expect((await run()).status).toBe('unsent');
      expect(send).toHaveBeenCalledTimes(change === 'busy' ? 1 : 0);
    });

    it('rechecks exclusive ownership when another prompt gets to the driver first', async () => {
      const { run, send } = fixture(native);
      const writes: string[] = [];
      send.mockImplementationOnce(async (_blocks, _delivery, check, options) => {
        await getAgentRuntime(params.agentId)!.sendMessage('other', { source: 'mission', delivery: 'prompt' });
        try { check!(); }
        catch (error) { throw toPreWriteError(error, 'before_input_refused', options?.attemptId); }
        writes.push('saved');
        return 'prompt';
      }).mockImplementationOnce(async () => { writes.push('other'); return 'prompt'; });
      expect((await run()).status).toBe('unsent');
      expect(writes).toEqual(['other']);
    });

    it('settles cancellation without a driver reply and ignores a late refusal', async () => {
      const { run, send, settle } = fixture(native);
      let rejectLate!: () => void;
      send.mockImplementation((_blocks, _delivery, _check, options) => new Promise<never>((_resolve, reject) => {
        options?.onHandoffEntered?.();
        rejectLate = () => reject(new ChatNonAdmissionError('late', {
          stage: 'rpc_pre_admission', code: 'rpc_invalid_params', attemptId: options?.attemptId,
        }));
      }));
      const pending = run();
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      try {
        await cancelChatStart(params.agentId);
        await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce());
        expect(await pending).toMatchObject({ status: 'uncertain', start: 'cancelled' });
      } finally {
        rejectLate();
        await pending;
      }
      await flushMicrotasks();
      expect(settle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'uncertain' }));
      await expect(run('rollback')).rejects.toThrow(/blocked/);
    });

    it.each(['slow success', 'slow refusal', 'immediate refusal'] as const)(
      'settles a killed attempt independently of the original strict stop (%s)', async mode => {
        const { restoreForAgent } = await import('../config-pipeline');
        const { run, driver, send, settle } = fixture(native);
        send.mockImplementationOnce((_blocks, _delivery, _check, options) => {
          options?.onHandoffEntered?.();
          return new Promise<never>(() => {});
        });
        const pending = run();
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        const original = getAgentRuntime(params.agentId)!;
        const session = driver.last;
        const close = session.close.bind(session);
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const refusal = new Error('strict close refused');
        const closing = vi.spyOn(session, 'close').mockImplementationOnce(async () => {
          if (mode !== 'immediate refusal') await gate;
          if (mode !== 'slow success') throw refusal;
          await close();
        }).mockImplementationOnce(async () => { await gate; await close(); });
        const stop = cancelChatStart(params.agentId, { throwOnFailure: true }).catch(error => error);
        try {
          await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce());
          expect(await pending).toMatchObject({ status: 'uncertain', start: 'cancelled' });
          expect(closing).toHaveBeenCalledOnce();
          expect(getAgentRuntime(params.agentId)).toBe(original);
          expect(restoreForAgent).not.toHaveBeenCalled();
          expect(untrackAgent).not.toHaveBeenCalled();
          expect(exitBroadcast.broadcastAgentExit).not.toHaveBeenCalled();
          release();
          if (mode === 'slow success') {
            expect(await stop).toBe(true);
            expect(closing).toHaveBeenCalledOnce();
          } else {
            expect(await stop).toBe(refusal);
            expect(getAgentRuntime(params.agentId)).toBe(original);
            expect(original.isRunning()).toBe(true);
            expect(closing).toHaveBeenCalledOnce();
            expect(exitBroadcast.broadcastAgentExit).not.toHaveBeenCalled();
            await original.stop({ throwOnFailure: true });
            expect(closing).toHaveBeenCalledTimes(2);
          }
          expect(session.closed).toBe(true);
          expect(getAgentRuntime(params.agentId)).toBeUndefined();
          expect(restoreForAgent).toHaveBeenCalledExactlyOnceWith(params.agentId);
          expect(untrackAgent).toHaveBeenCalledExactlyOnceWith(params.agentId);
          expect(exitBroadcast.broadcastAgentExit).toHaveBeenCalledExactlyOnceWith(params.agentId, 0);
          expect(settle).toHaveBeenCalledOnce();
        } finally {
          release();
          await Promise.all([stop, pending]);
        }
      });

    it('lets the superseding start close the old driver without ending the replacement', async () => {
      const { run, driver, send, settle } = fixture(native);
      send.mockImplementationOnce(() => new Promise<never>(() => {}));
      const pending = run();
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      const old = getAgentRuntime(params.agentId) as ChatAgentRuntime;
      const abandon = vi.spyOn(old, 'abandon');
      const prior = driver.last;
      const close = prior.close.bind(prior);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const closing = vi.spyOn(prior, 'close').mockImplementation(async () => { await gate; await close(); });
      const replacement = tryStartChatAgent(launch, provider, undefined, null);
      try {
        await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce());
        expect(await pending).toMatchObject({ status: 'uncertain', start: 'cancelled' });
        expect(abandon).toHaveBeenCalledOnce();
        expect(closing).toHaveBeenCalledOnce();
        expect(getAgentRuntime(params.agentId)).toBe(old);
      } finally {
        release();
        await replacement;
      }
      expect(await replacement).toBe('chat');
      expect(prior.closed).toBe(true);
      expect(getAgentRuntime(params.agentId)).not.toBe(old);
      expect(getAgentRuntime(params.agentId)?.isRunning()).toBe(true);
      expect(untrackAgent).not.toHaveBeenCalled();
      expect(exitBroadcast.broadcastAgentExit).not.toHaveBeenCalled();
    });

    it('blocks a local-only retry until the first runtime has closed', async () => {
      const { run, driver, send } = fixture(native);
      send.mockImplementationOnce(async (_blocks, _delivery, _check, options) => {
        options?.onLocalOnly?.('command_hidden');
        return 'prompt';
      });
      expect(await run()).toMatchObject({ status: 'unsent', start: 'chat' });
      const original = getAgentRuntime(params.agentId)!;
      const first = driver.last;
      try {
        await expect(run('fresh')).rejects.toThrow(/blocked/);
        expect(getAgentRuntime(params.agentId)).toBe(original);
        expect(driver.sessions).toHaveLength(1);
        expect(first.closed).toBe(false);
        vi.spyOn(first, 'close').mockRejectedValueOnce(new Error('still running'));
        await expect(original.stop({ throwOnFailure: true })).rejects.toThrow('still running');
        await expect(run('rollback')).rejects.toThrow(/blocked/);
        expect(getAgentRuntime(params.agentId)).toBe(original);
        expect(driver.sessions).toHaveLength(1);
      } finally {
        await original.stop();
      }
      expect(first.closed).toBe(true);
      expect((await run('fresh')).status).toBe('confirmed');
      expect(driver.sessions).toHaveLength(2);
    });

    it.each(['command_hidden', 'command_busy'] as const)('records %s as definitively local', async reason => {
      const { run, send, settle } = fixture(native);
      send.mockImplementationOnce(async (_blocks, _delivery, _check, options) => {
        options?.onLocalOnly?.(reason);
        return 'prompt';
      });
      const outcome = await run();
      expect(outcome.status).toBe('unsent');
      expect(settle).toHaveBeenCalledExactlyOnceWith(outcome);
    });

    it.each(['driver', 'reported', 'fallback'] as const)('rejects %s resume drift before invocation and before write', async change => {
      for (const stage of ['prepare', 'write']) {
        clearChatDrivers();
        const { run, attempting, send, driver } = fixture(native);
        const drift = async () => {
          if (change === 'driver') driver.last.nativeSessionId = 'unrelated';
          if (change === 'fallback') driver.last.resumeFallback = 'stalled';
          if (change === 'reported') {
            driver.last.emit({ type: 'session_info', data: { nativeSessionId: 'unrelated' } });
            await flushMicrotasks();
          }
        };
        const write = vi.fn();
        if (stage === 'prepare') attempting.mockImplementation(drift);
        send.mockImplementationOnce(async (_blocks, _delivery, check, options) => {
          if (stage === 'write') await drift();
          try { check!(); }
          catch (error) { throw toPreWriteError(error, 'before_input_refused', options?.attemptId); }
          write();
          return 'prompt';
        });
        expect((await run()).status).toBe('unsent');
        expect(send).toHaveBeenCalledTimes(stage === 'prepare' ? 0 : 1);
        expect(write).not.toHaveBeenCalled();
      }
    });

    it('keeps transport acceptance even when the start is cancelled', async () => {
      const { run, send } = fixture(native);
      send.mockImplementation(async () => { await cancelChatStart(params.agentId); return 'prompt'; });
      expect(await run()).toMatchObject({ status: 'confirmed', start: 'cancelled' });
      await expect(run('fresh')).rejects.toThrow(/blocked/);
    });

    it('accepts exact RPC non-admission after handoff but rejects contradictory pre-write evidence', async () => {
      const { run, send } = fixture(native);
      send.mockImplementation(async (_content, _mode, _before, options) => {
        options?.onHandoffEntered?.();
        throw new ChatNonAdmissionError('RPC refused', { stage: 'rpc_pre_admission', code: 'rpc_invalid_params', attemptId: options?.attemptId });
      });
      expect((await run()).status).toBe('unsent');
      send.mockImplementation(async (_content, _mode, _before, options) => {
        options?.onHandoffEntered?.();
        throw new ChatNonAdmissionError('conflicting evidence', { stage: 'before_write', code: 'before_input_refused', attemptId: options?.attemptId });
      });
      expect((await run('fresh')).status).toBe('uncertain');
    });

    it('retains unknown delivery across cancellation after dispatch', async () => {
      const { run, send, settle } = fixture(native);
      send.mockImplementation(async () => { await cancelChatStart(params.agentId); throw new Error('disconnected'); });
      const result = await run();
      expect(result.status).toBe('uncertain');
      expect(settle).toHaveBeenCalledExactlyOnceWith(result);
      await expect(run('rollback')).rejects.toThrow(/blocked/);
    });
  });

  it.each(['fresh', 'rollback'] as const)('classifies the %s attempt separately and fences further starts', async kind => {
    const { run, send, driver, settle } = fixture();
    vi.mocked(driver.start).mockRejectedValueOnce(new Error('stale session'));
    const first = await run();
    expect(first.status).toBe('unsent');
    send.mockRejectedValueOnce(new Error('lost reply'));
    const second = await run(kind);
    expect(second).toMatchObject({ kind, status: 'uncertain' });
    expect(second.attemptId).not.toBe(first.attemptId);
    expect(settle).toHaveBeenLastCalledWith(second);
    await expect(run('rollback')).rejects.toThrow(/blocked/);
    expect(send).toHaveBeenCalledOnce();
  });

  it('does not pass a disconnected attempt to a fallback driver', async () => {
    const { run, driver, send } = fixture();
    const fallback = new FakeChatDriver('claude_agent_sdk');
    registerChatDriver(fallback);
    mode.value = { mode: 'chat', driver: driver.id };
    const fallbackStart = vi.spyOn(fallback, 'start');
    send.mockRejectedValueOnce(new Error('connection lost'));
    expect(await run()).toMatchObject({ start: 'failed', status: 'uncertain' });
    expect(fallbackStart).not.toHaveBeenCalled();
  });

  it('rechecks remote authority after persistence, even outside the management scope', async () => {
    const { run, attempting, send } = fixture();
    let live = true;
    attempting.mockImplementation(async () => { live = false; });
    const outcome = await withRemoteManagementAuthority(() => {
      if (!live) throw new RemoteManagementAuthorityError();
    }, () => run());
    expect(outcome.status).toBe('unsent');
    expect(send).not.toHaveBeenCalled();
  });

  it('requires an explicit fresh attempt after a driver silently substitutes another session', async () => {
    const { run, driver, send } = fixture();
    driver.resumeFallback = 'not_found';
    expect((await run()).status).toBe('unsent');
    expect(send).not.toHaveBeenCalled();
    expect((await run('fresh')).status).toBe('confirmed');
  });

  it.each(['attempting', 'settle'] as const)('blocks retries when %s fails', async write => {
    const test = fixture();
    const cause = new Error('disk unavailable');
    test[write].mockRejectedValueOnce(cause);
    await expect(test.run()).rejects.toBe(cause);
    expect(test.send).toHaveBeenCalledTimes(write === 'settle' ? 1 : 0);
    await expect(test.run('rollback')).rejects.toThrow(/blocked/);
  });

  it('does not retry during settlement', async () => {
    const { run, settle } = fixture();
    let concurrent: unknown;
    settle.mockImplementation(async () => { concurrent = await run('rollback').catch(error => error); });
    expect((await run()).status).toBe('confirmed');
    expect(concurrent).toMatchObject({ message: 'Saved chat delivery blocked.' });
  });

  it('refuses terminal delivery', async () => {
    const { run, send } = fixture();
    clearChatDrivers();
    expect((await run()).status).toBe('unsent');
    expect(send).not.toHaveBeenCalled();
  });
});

describe('chat spawn', () => {
  it('refuses an initial mission after creation when its scoped input authority retires, with no fallback replay', async () => {
    const driver = new FakeChatDriver(), fallback = new FakeChatDriver('claude_agent_sdk');
    registerChatDriver(driver); registerChatDriver(fallback); mode.value = { mode: 'chat', driver: driver.id };
    const fallbackStart = vi.spyOn(fallback, 'start');
    await expect(tryStartChatAgent({ ...params, beforeInput: () => { throw new Error('initial input authority retired'); } }, provider, undefined, null)).rejects.toThrow('initial input authority retired');
    expect(driver.last.sent).toEqual([]); expect(fallbackStart).not.toHaveBeenCalled();
    expect(getAgentRuntime(params.agentId)).toBeUndefined(); expect(hasChatStartInFlight(params.agentId)).toBe(false);
  });
  it.each(['success', 'failure'] as const)('tracks pending chat sleep persistence %s without delaying visible exit', async disposition => {
    registerChatDriver(new FakeChatDriver());
    await tryStartChatAgent(params, provider, undefined, null); await whenSessionCapturesSettled();
    let finish!: () => void, reject!: (error: Error) => void;
    agentConfig.updateDurableConfig.mockImplementationOnce(() => new Promise<void>((done, fail) => { finish = done; reject = fail; }));
    noteKillRequest(params.agentId, { trigger: 'user' });
    await getAgentRuntime(params.agentId)!.stop();
    await new Promise<void>(done => setImmediate(done));
    expect(isChatAgent(params.agentId)).toBe(false); expect(untrackAgent).toHaveBeenCalledWith(params.agentId);
    expect(exitBroadcast.broadcastAgentExit).toHaveBeenCalledWith(params.agentId, 0);
    const pending = sessionCaptureFor(params.agentId); expect(pending).toBeDefined();
    let settled = false; void pending?.then(() => { settled = true; }); await Promise.resolve(); expect(settled).toBe(false);
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith('/p', 'agent-1', { lastSleep: { reason: 'user', at: expect.any(String) } });
    if (disposition === 'success') finish(); else reject(new Error('fixture sleep persistence failure'));
    await pending;
    expect(agentConfig.touchSessionEntry).toHaveBeenCalledWith('/p', 'agent-1', 'native-1', 'claude-code');
    if (disposition === 'failure') expect(appLog).toHaveBeenCalledWith('core:agent', 'warn', 'Failed to save sleep reason', expect.any(Object));
  });
  it('records and broadcasts a crashed CLI as a crash, with its exit code (#4357)', async () => {
    const driver = new FakeChatDriver(); registerChatDriver(driver);
    await tryStartChatAgent(params, provider, undefined, null); await whenSessionCapturesSettled();
    driver.last.emit({ type: 'session_ended', data: { reason: 'error', exitCode: 137 } });
    driver.last.exit();
    await vi.waitFor(() => expect(isChatAgent(params.agentId)).toBe(false));
    await whenSessionCapturesSettled();
    expect(exitBroadcast.broadcastAgentExit).toHaveBeenCalledExactlyOnceWith(params.agentId, 137);
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith('/p', 'agent-1', { lastSleep: { reason: 'crashed', at: expect.any(String), exitCode: 137 } });
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.AGENT.AGENT_SLEEP_REASON, 'agent-1', expect.objectContaining({ reason: 'crashed', exitCode: 137 }));
  });
  it('observes the specific newly started chat runtime while keeping observation failures out of launch behavior', async () => {
    const driver = new FakeChatDriver(); registerChatDriver(driver);
    const observed = vi.fn(() => { throw new Error('display failure'); });
    try {
      expect(await tryStartChatAgent({ ...params, kind: 'quick', interactive: true, observeStarted: observed }, provider, undefined, null)).toBe('chat');
      expect(observed).toHaveBeenCalledExactlyOnceWith(getAgentRuntime(params.agentId));
      expect(getAgentRuntime(params.agentId)?.isRunning()).toBe(true);
    } finally { await getAgentRuntime(params.agentId)?.stop(); }
  });
  it('does not observe a chat runtime whose driver failed before start', async () => {
    const driver = new FakeChatDriver(); registerChatDriver(driver);
    vi.spyOn(driver, 'start').mockRejectedValue(new Error('cannot start'));
    const observed = vi.fn();
    await tryStartChatAgent({ ...params, kind: 'quick', interactive: true, observeStarted: observed }, provider, undefined, null);
    expect(observed).not.toHaveBeenCalled();
    expect(getAgentRuntime(params.agentId)).toBeUndefined();
  });
  it('retains the remote creation fence across preparation, even though the accepted runtime is independent', async () => {
    const driver = new FakeChatDriver(); registerChatDriver(driver);
    mode.value = { mode: 'chat', driver: driver.id };
    let live = true;
    vi.spyOn(driver, 'probe').mockImplementationOnce(async () => { await Promise.resolve(); live = false; return { handshakeOk: true, capabilities: driver.capabilities }; });
    const started = vi.spyOn(driver, 'start');
    await expect(withRemoteManagementAuthority(() => { if (!live) throw new RemoteManagementAuthorityError(); },
      () => tryStartChatAgent(params, provider, undefined, null))).rejects.toThrow('No further management effect');
    expect(started).not.toHaveBeenCalled();
  });
  it('independent review: remote chat preparation does not reach MCP injection after revocation', async () => {
    const driver = new FakeChatDriver(); registerChatDriver(driver);
    mode.value = { mode: 'chat', driver: driver.id };
    let live = true;
    vi.spyOn(driver, 'probe').mockImplementationOnce(async () => { await Promise.resolve(); live = false; return { handshakeOk: true, capabilities: driver.capabilities }; });
    await expect(withRemoteManagementAuthority(() => { if (!live) throw new RemoteManagementAuthorityError(); }, () => tryStartChatAgent(params, provider, undefined, null))).rejects.toThrow('No further management effect');
    expect(injectClubhouseMcp).not.toHaveBeenCalled();
  });

  it('lets an accepted chat own its events and later clear without inheriting the old remote scope', async () => {
    const driver = new FakeChatDriver(); registerChatDriver(driver);
    mode.value = { mode: 'chat', driver: driver.id };
    const start = driver.start.bind(driver);
    let release!: () => void, later: Promise<unknown> | undefined;
    const event = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(driver, 'start').mockImplementationOnce(async (...args) => {
      later = event.then(() => captureRemoteManagementAuthority());
      return start(...args);
    });
    await withRemoteManagementAuthority(() => {}, () => tryStartChatAgent({ ...params, mission: undefined }, provider, undefined, null));
    release(); expect(await later).toBeUndefined();
    await getAgentRuntime(params.agentId)!.clearContext();
    expect(driver.sessions).toHaveLength(2);
  });

  it.each(['probe', 'mcp', 'transcript', 'bridge'] as const)('refuses driver and CLI fallback when strict authority changes during %s preparation', async (stage) => {
    const driver = new FakeChatDriver();
    const fallback = new FakeChatDriver('claude_agent_sdk');
    registerChatDriver(driver); registerChatDriver(fallback);
    mode.value = { mode: 'chat', driver: driver.id };
    const actualStart = vi.spyOn(driver, 'start');
    const fallbackStart = vi.spyOn(fallback, 'start');
    let permitted = true;
    if (stage === 'probe') vi.spyOn(driver, 'probe').mockImplementationOnce(async () => {
      await Promise.resolve(); permitted = false; return { handshakeOk: true, capabilities: driver.capabilities };
    });
    if (stage === 'mcp') vi.mocked(resolveAgentMcpServers).mockImplementationOnce(async () => { await Promise.resolve(); permitted = false; return {}; });
    if (stage === 'transcript') vi.mocked(listChatSessions).mockImplementationOnce(async () => { await Promise.resolve(); permitted = false; return []; });
    if (stage === 'bridge') vi.mocked(waitMcpBridgeReady).mockImplementationOnce(async () => { await Promise.resolve(); permitted = false; return 4321; });
    await expect(tryStartChatAgent({
      ...params, resume: stage === 'transcript', sessionId: 'native-original',
      beforeCreate: () => { if (!permitted) throw new Error('restart authority changed'); },
    }, provider, undefined, null)).rejects.toThrow('restart authority changed');
    expect(actualStart).not.toHaveBeenCalled();
    expect(fallbackStart).not.toHaveBeenCalled();
    expect(getAgentRuntime(params.agentId)).toBeUndefined();
    expect(hasChatStartInFlight(params.agentId)).toBe(false);
  });

  it('restores config pipeline and re-queues next-start notices when beforeCreate refuses (#4781)', async () => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    const actualStart = vi.spyOn(driver, 'start');
    const configPipeline = await import('../config-pipeline');
    const { noteNextStartNotice, takeNextStartNotices } = await import('./stale-session');
    let restoreResolved = false;
    vi.mocked(configPipeline.restoreForAgent).mockImplementationOnce(async () => {
      await Promise.resolve();
      restoreResolved = true;
    });
    noteNextStartNotice(params.agentId, { level: 'warn', code: 'resume_blocked', message: 'Not resumed.' });
    await expect(tryStartChatAgent({
      ...params,
      beforeCreate: () => { throw new Error('settings reloaded from disk'); },
    }, provider, undefined, null)).rejects.toThrow('settings reloaded from disk');
    expect(actualStart).not.toHaveBeenCalled();
    expect(configPipeline.restoreForAgent).toHaveBeenCalledWith(params.agentId);
    expect(restoreResolved).toBe(true);
    expect(takeNextStartNotices(params.agentId)).toEqual([
      expect.objectContaining({ code: 'resume_blocked', message: 'Not resumed.' }),
    ]);
    expect(getAgentRuntime(params.agentId)).toBeUndefined();
    expect(hasChatStartInFlight(params.agentId)).toBe(false);
  });

  it('does not create through a replacement of its exact candidate runtime', async () => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    await tryStartChatAgent({ ...params, mission: undefined }, provider, undefined, null);
    const original = getAgentRuntime(params.agentId)!;
    const actualStart = vi.spyOn(driver, 'start');
    const realStart = ChatAgentRuntime.prototype.start;
    let stopCandidate: (() => Promise<void>) | undefined;
    const window = vi.spyOn(ChatAgentRuntime.prototype, 'start').mockImplementationOnce(function (this: ChatAgentRuntime, ...args) {
      stopCandidate = () => this.stop();
      const pending = realStart.apply(this, args);
      registerChatRuntime(original);
      return pending;
    });
    try {
      await expect(tryStartChatAgent({ ...params, beforeCreate: () => {} }, provider, undefined, null)).rejects.toThrow();
      expect(actualStart).not.toHaveBeenCalled();
      expect(getAgentRuntime(params.agentId)).toBe(original);
      expect(original.isRunning()).toBe(true);
    } finally { window.mockRestore(); await stopCandidate?.(); await original.stop(); }
  });

  it('does not retain an initial creation guard as authority for later clear-context sessions', async () => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    let permitted = true;
    const beforeCreate = vi.fn(() => { if (!permitted) throw new Error('old restart authority'); });
    expect(await tryStartChatAgent({ ...params, beforeCreate }, provider, undefined, null)).toBe('chat');
    permitted = false;
    await getAgentRuntime(params.agentId)!.clearContext();
    expect(beforeCreate).toHaveBeenCalledOnce();
    expect(driver.sessions).toHaveLength(2);
  });

  it('uses fresh clear authority and the original replacement AbortSignal without replaying initial Ask', async () => {
    const driver = new FakeChatDriver(); registerChatDriver(driver);
    const beforeCreate = vi.fn();
    await tryStartChatAgent({ ...params, mission: undefined, beforeCreate }, provider, undefined, null);
    const runtime = getAgentRuntime(params.agentId)!;
    const actualStart = vi.spyOn(driver, 'start');
    const options = (runtime as unknown as { opts: ChatAgentRuntimeOptions }).opts;
    const startSession = options.startSession;
    let originalSignal: AbortSignal | undefined;
    options.startSession = (resume, signal, check) => { originalSignal = signal; return startSession(resume, signal, check); };
    const check = vi.fn(); await runtime.clearContext(check);
    expect(beforeCreate).toHaveBeenCalledOnce(); expect(check).toHaveBeenCalled(); expect(actualStart).toHaveBeenCalledOnce();
    const signal = actualStart.mock.calls[0][0].signal;
    expect(signal).toBe(originalSignal); expect(signal).toBeInstanceOf(AbortSignal); expect(signal?.aborted).toBe(false);
    await runtime.stop();
  });

  it('replacement submission independently refuses a changed registered runtime', async () => {
    const driver = new FakeChatDriver(); registerChatDriver(driver);
    await tryStartChatAgent({ ...params, mission: undefined }, provider, undefined, null);
    const runtime = getAgentRuntime(params.agentId)!;
    const actualStart = vi.spyOn(driver, 'start');
    let replaced = false;
    try {
      await expect(runtime.clearContext(() => {
        if (!replaced && runtime.getState() === 'starting') {
          replaced = true;
          registerChatRuntime({ ...runtime } as ChatAgentRuntime);
        }
      })).rejects.toThrow('runtime changed before replacement submission');
      expect(replaced).toBe(true); expect(actualStart).not.toHaveBeenCalled();
    } finally { registerChatRuntime(runtime); await runtime.stop(); }
  });

  it.each(['codex_app_server', 'antigravity_acp', 'copilot_sdk', 'claude_stream_json'] as const)('passes replacement authority only to supported provider seams (%s)', async id => {
    const driver = new FakeChatDriver(id, id === 'codex_app_server' ? 'codex-cli' : 'claude-code');
    registerChatDriver(driver);
    const selectedProvider = { ...provider, id: driver.provider } as OrchestratorProvider;
    await tryStartChatAgent({ ...params, mission: undefined }, selectedProvider, undefined, null);
    const runtime = getAgentRuntime(params.agentId)!;
    try {
      expect(driver.last.startOptions).not.toHaveProperty('assertAuthorized');
      const options = (runtime as unknown as { opts: ChatAgentRuntimeOptions }).opts;
      const startSession = options.startSession;
      let replacementGuard: (() => void) | undefined;
      options.startSession = (resume, signal, check) => { replacementGuard = check; return startSession(resume, signal, check); };
      await runtime.clearContext(() => {});
      expect(replacementGuard).toBeTypeOf('function');
      if (id !== 'claude_stream_json') expect(driver.last.startOptions).toHaveProperty('assertAuthorized', replacementGuard);
      else expect(driver.last.startOptions).not.toHaveProperty('assertAuthorized');
      await runtime.clearContext();
      expect(driver.last.startOptions).not.toHaveProperty('assertAuthorized');
    } finally { await runtime.stop(); }
  });

  it.each([undefined, { PATH: '/launch/bin', CODEX_HOME: '/launch/codex' }])(
    'uses the launch environment, CLI config dirs included, for both probe and start (%j)', async (launch) => {
      vi.mocked(getShellEnvironment).mockReturnValue({
        PATH: '/shell/bin', HOME: '/shell/home', SHELL_ONLY: 'preserved',
        CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', ...launch,
      });
      const driver = new FakeChatDriver();
      const probe = vi.spyOn(driver as ChatDriver, 'probe');
      registerChatDriver(driver);
      expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('chat');
      const expected = { PATH: '/shell/bin', HOME: '/shell/home', SHELL_ONLY: 'preserved', ...launch };
      expect(probe.mock.calls[0][1]).toEqual(expected);
      expect(driver.last.startOptions?.env).toMatchObject({ ...expected, CLUBHOUSE_AGENT_ID: params.agentId, CLUBHOUSE_SCRATCH_DIR: agentScratchDir(params.agentId) });
      expect(driver.last.startOptions?.env).not.toHaveProperty('CLAUDECODE');
      expect(driver.last.startOptions?.env).not.toHaveProperty('CLAUDE_CODE_ENTRYPOINT');
      expect(getShellEnvironment()).toHaveProperty('CLAUDECODE', '1');
    },
  );

  it('strips inherited Claude Code host-session vars from probe and start env, keeping user Claude config', async () => {
    vi.mocked(getShellEnvironment).mockReturnValue({ PATH: '/shell/bin', HOME: '/shell/home', ...HOST_SESSION_ENV_FIXTURE, ...USER_CLAUDE_CONFIG_FIXTURE });
    const driver = new FakeChatDriver();
    const probe = vi.spyOn(driver as ChatDriver, 'probe');
    registerChatDriver(driver);
    expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('chat');
    for (const env of [probe.mock.calls[0][1], driver.last.startOptions?.env]) {
      for (const key of Object.keys(HOST_SESSION_ENV_FIXTURE)) expect(env).not.toHaveProperty(key);
      expect(env).toMatchObject({ PATH: '/shell/bin', ...USER_CLAUDE_CONFIG_FIXTURE });
    }
  });

  it.skipIf(process.platform === 'win32')('launches an env-node Codex shim for probe and session with a minimal app PATH', async () => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-launch-env-')));
    const bin = path.join(dir, 'bin');
    const report = path.join(dir, 'launches.jsonl');
    fs.mkdirSync(bin);
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    const shim = path.join(bin, 'codex');
    fs.writeFileSync(shim, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(report)}, JSON.stringify({ path: process.env.PATH, home: process.env.HOME, agent: process.env.CLUBHOUSE_AGENT_ID, scratch: process.env.CLUBHOUSE_SCRATCH_DIR }) + '\\n');
const replies = ${JSON.stringify({ initialize: codexFixture.initializeResult, 'thread/start': codexFixture.threadStartResult })};
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined) process.stdout.write(JSON.stringify({ id: msg.id, result: replies[msg.method] || {} }) + '\\n');
});
`, { mode: 0o755 });
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    vi.stubEnv('PATH', dir); // No node here: only the login shell PATH can launch the shim.
    vi.mocked(getShellEnvironment).mockReturnValue({ PATH: bin, HOME: dir });
    const codex = { ...provider, id: 'codex-cli', getBinaryPath: () => shim } as unknown as OrchestratorProvider;
    registerChatDriver(new CodexChatDriver());
    try {
      expect(await tryStartChatAgent({ ...params, cwd: dir, mission: undefined }, codex, undefined, null)).toBe('chat');
      const launches = fs.readFileSync(report, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(launches).toEqual([
        { path: bin, home: dir },
        { path: bin, home: dir, agent: params.agentId, scratch: agentScratchDir(params.agentId) },
      ]);
    } finally {
      await getAgentRuntime(params.agentId)?.stop();
      vi.unstubAllEnvs();
      removeTestTempDirSync(dir);
    }
  });

  it('retries a paused driver when its effective shell PATH changes', async () => {
    const driver = new FakeChatDriver();
    const probe = vi.spyOn(driver, 'probe').mockResolvedValue({ handshakeOk: false, capabilities: driver.capabilities, error: 'missing node' });
    registerChatDriver(driver);
    for (let i = 0; i <= DRIVER_FAILURE_THRESHOLD; i++) {
      expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('terminal');
    }
    expect(probe).toHaveBeenCalledTimes(DRIVER_FAILURE_THRESHOLD);
    vi.mocked(getShellEnvironment).mockReturnValue({ PATH: '/fixed/bin' });
    probe.mockResolvedValue({ handshakeOk: true, capabilities: driver.capabilities });
    expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('chat');
    expect(probe).toHaveBeenCalledTimes(DRIVER_FAILURE_THRESHOLD + 1);
  });

  it('maps Free Agent Mode onto the permission ladder', () => {
    expect(levelForFreeAgent(false, 'auto')).toBe('ask');
    expect(levelForFreeAgent(true, 'auto')).toBe('auto');
    expect(levelForFreeAgent(true, 'skip-all')).toBe('full_access');
  });

  it('finds the chat session that last ran a native session', async () => {
    transcript.events = [
      ev({ type: 'session_started', sessionId: 'c1', seq: 1, data: { driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/', resumed: false, nativeSessionId: 'n1', capabilities: {} as never } }),
      ev({ type: 'session_state', sessionId: 'c1', seq: 2, data: { state: 'idle' } }),
      ev({ type: 'session_started', sessionId: 'c2', seq: 1, data: { driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/', resumed: false, nativeSessionId: 'n2', capabilities: {} as never } }),
    ];
    expect(await findChatSessionFor('agent-1', 'n1')).toEqual({ sessionId: 'c1', lastSeq: 2 });
    expect(await findChatSessionFor('agent-1', 'unknown')).toBeUndefined();
    expect(listChatSessions).toHaveBeenCalledWith('agent-1');
    expect(readChatTranscript).not.toHaveBeenCalled();
  });

  it('falls back to the terminal when the mode is terminal, the agent is quick, or no driver exists', async () => {
    registerChatDriver(new FakeChatDriver());
    const onStarting = vi.fn();
    mode.value = { mode: 'terminal' };
    expect(await tryStartChatAgent(params, provider, undefined, null, onStarting)).toBe('terminal');
    mode.value = { mode: 'chat' };
    expect(await tryStartChatAgent({ ...params, kind: 'quick' }, provider, undefined, null, onStarting)).toBe('terminal');
    clearChatDrivers();
    expect(await tryStartChatAgent(params, provider, undefined, null, onStarting)).toBe('terminal');
    expect(registry.setRuntime).not.toHaveBeenCalled();
    // Never chat: no start began.
    expect(onStarting).not.toHaveBeenCalled();
  });

  it('falls back to the terminal when the CLI binary cannot be found', async () => {
    registerChatDriver(new FakeChatDriver());
    const missing = { ...provider, getBinaryPath: () => { throw new Error('claude not found'); } } as unknown as OrchestratorProvider;
    expect(await tryStartChatAgent(params, missing, undefined, null)).toBe('terminal');
    expect(registry.setRuntime).not.toHaveBeenCalled();
  });

  it('starts the driver with the agent\'s effort, and without one when it has none (#2671)', async () => {
    const driver = new FakeChatDriver();
    const start = vi.spyOn(driver, 'start');
    registerChatDriver(driver);
    expect(await tryStartChatAgent({ ...params, effort: 'high' }, provider, undefined, null)).toBe('chat');
    expect(start.mock.calls[0][0]).toMatchObject({ effort: 'high' });
    start.mockClear();
    expect(await tryStartChatAgent({ ...params, agentId: 'agent-2' }, provider, undefined, null)).toBe('chat');
    expect(start.mock.calls[0][0]).not.toHaveProperty('effort');
  });

  it('passes the Dispatcher chat\'s pre-approved tools to the driver, and none when the start has none (#3578)', async () => {
    const driver = new FakeChatDriver();
    const start = vi.spyOn(driver, 'start');
    registerChatDriver(driver);
    expect(await tryStartChatAgent({ ...params, preapprovedClubhouseTools: ['start_work', 'tell_user'] }, provider, undefined, null)).toBe('chat');
    expect(start.mock.calls[0][0].preapprovedClubhouseTools).toEqual(['start_work', 'tell_user']);
    start.mockClear();
    expect(await tryStartChatAgent({ ...params, agentId: 'agent-2' }, provider, undefined, null)).toBe('chat');
    expect(start.mock.calls[0][0]).not.toHaveProperty('preapprovedClubhouseTools');
  });

  describe('a chat start waiting on the MCP bridge', () => {
    describe('with a bridge whose readiness never settles', () => {
      const flushMacrotasks = () => new Promise<void>((resolve) => { setImmediate(resolve); });
      /** Runs `run`, then lets a turn pass, and returns any unhandled rejections seen meanwhile. */
      async function unhandledRejectionsDuring(run: () => Promise<void>): Promise<unknown[]> {
        const seen: unknown[] = [];
        const onUnhandled = (reason: unknown) => { seen.push(reason); };
        process.on('unhandledRejection', onUnhandled);
        try {
          await run();
          await flushMacrotasks();
          await flushMacrotasks();
        } finally {
          process.off('unhandledRejection', onUnhandled);
        }
        return seen;
      }

      it('a cancel settles the start at once, removes its abort listener, leaves the bridge alone and admits nothing', async () => {
        const add = vi.spyOn(EventTarget.prototype, 'addEventListener');
        const remove = vi.spyOn(EventTarget.prototype, 'removeEventListener');
        /** add's call count when the start began waiting on the bridge. */
        let waitBegan = -1;
        vi.mocked(waitMcpBridgeReady).mockImplementation(() => {
          waitBegan = add.mock.calls.length;
          return new Promise<number>(() => { /* never ready */ });
        });
        const driver = new FakeChatDriver();
        const driverStart = vi.spyOn(driver, 'start');
        registerChatDriver(driver);
        let result: string | undefined;
        const unhandled = await unhandledRejectionsDuring(async () => {
          const pending = tryStartChatAgent(params, provider, undefined, null);
          await vi.waitFor(() => expect(waitBegan).toBeGreaterThanOrEqual(0));
          expect(await cancelChatStart('agent-1')).toBe(true);
          result = await pending;
        });
        // The abort listeners the bridge wait added on the start's signal, each removed again.
        const abortListeners = add.mock.calls
          .map((call, i) => ({ type: call[0], listener: call[1], target: add.mock.contexts[i] }))
          .slice(waitBegan)
          .filter((entry) => entry.type === 'abort' && entry.target instanceof AbortSignal);
        expect(abortListeners).toHaveLength(1);
        expect(remove.mock.calls.some((call, i) => call[0] === 'abort' && call[1] === abortListeners[0].listener && remove.mock.contexts[i] === abortListeners[0].target)).toBe(true);
        expect(result).toBe('cancelled');
        expect(unhandled).toEqual([]);
        expect(driverStart).not.toHaveBeenCalled();
        expect(injectClubhouseMcp).not.toHaveBeenCalled();
        expect(stopMcpBridge).not.toHaveBeenCalled();
        expect(hasChatStartInFlight('agent-1')).toBe(false);
      });

      it('a late readiness for a replaced start admits nothing and leaves the newer start as it is', async () => {
        let releaseFirst!: (port: number) => void;
        vi.mocked(waitMcpBridgeReady).mockImplementationOnce(() => new Promise<number>((resolve) => { releaseFirst = resolve; }));
        const driver = new FakeChatDriver();
        const driverStart = vi.spyOn(driver, 'start');
        registerChatDriver(driver);
        const unhandled = await unhandledRejectionsDuring(async () => {
          const first = tryStartChatAgent(params, provider, undefined, null);
          await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
          const second = tryStartChatAgent(params, provider, undefined, null);
          // The replaced start returns without its readiness ever arriving.
          expect(await first).toBe('cancelled');
          expect(await second).toBe('chat');
          releaseFirst(9999);
        });
        expect(unhandled).toEqual([]);
        expect(driverStart).toHaveBeenCalledTimes(1);
        expect(driver.last.startOptions!.mcpHttpEndpoints).toEqual({ clubhouse: expect.objectContaining({ url: expect.stringContaining(':4321/') }) });
        expect(injectClubhouseMcp).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), 9999, expect.anything());
        expect(stopMcpBridge).not.toHaveBeenCalled();
      });
    });
  });

  describe('untilCancelled', () => {
    const flushMacrotasks = () => new Promise<void>((resolve) => { setImmediate(resolve); });
    function watchedSignal() {
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      const listeners = () => ({
        added: add.mock.calls.filter((call) => call[0] === 'abort').map((call) => call[1]),
        removed: remove.mock.calls.filter((call) => call[0] === 'abort').map((call) => call[1]),
      });
      return { controller, listeners };
    }

    it('passes a value through and removes its abort listener', async () => {
      const { controller, listeners } = watchedSignal();
      await expect(untilCancelled(Promise.resolve(7), controller.signal)).resolves.toBe(7);
      const { added, removed } = listeners();
      expect(added).toHaveLength(1);
      expect(removed).toEqual(added);
    });

    it('passes a rejection through and removes its abort listener', async () => {
      const { controller, listeners } = watchedSignal();
      await expect(untilCancelled(Promise.reject(new Error('synthetic bridge failure')), controller.signal)).rejects.toThrow('synthetic bridge failure');
      const { added, removed } = listeners();
      expect(added).toHaveLength(1);
      expect(removed).toEqual(added);
    });

    it('rejects as cancelled on abort while what it waits on never settles, and removes its listener', async () => {
      const { controller, listeners } = watchedSignal();
      const waiting = untilCancelled(new Promise<number>(() => { /* never ready */ }), controller.signal);
      controller.abort();
      await expect(waiting).rejects.toBeInstanceOf(ChatStartCancelledError);
      const { added, removed } = listeners();
      expect(added).toHaveLength(1);
      expect(removed).toEqual(added);
    });

    it('ignores a late result or failure after the abort, with no unhandled rejection', async () => {
      const seen: unknown[] = [];
      const onUnhandled = (reason: unknown) => { seen.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      try {
        const { controller } = watchedSignal();
        let fail!: (err: Error) => void;
        const waiting = untilCancelled(new Promise<number>((_resolve, reject) => { fail = reject; }), controller.signal);
        controller.abort();
        await expect(waiting).rejects.toBeInstanceOf(ChatStartCancelledError);
        fail(new Error('synthetic late failure'));
        // Already cancelled: it doesn't wait, adds no listener, and a later failure is still handled.
        const { controller: before, listeners } = watchedSignal();
        before.abort();
        await expect(untilCancelled(Promise.reject(new Error('synthetic late failure')), before.signal)).rejects.toBeInstanceOf(ChatStartCancelledError);
        expect(listeners().added).toEqual([]);
        await flushMacrotasks();
        await flushMacrotasks();
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
      expect(seen).toEqual([]);
    });
  });

  it('passes every-tool-up-front to the driver only when the start asks for it (#3615)', async () => {
    const driver = new FakeChatDriver();
    const start = vi.spyOn(driver, 'start');
    registerChatDriver(driver);
    expect(await tryStartChatAgent({ ...params, loadAllTools: true }, provider, undefined, null)).toBe('chat');
    expect(start.mock.calls[0][0].loadAllTools).toBe(true);
    start.mockClear();
    expect(await tryStartChatAgent({ ...params, agentId: 'agent-2' }, provider, undefined, null)).toBe('chat');
    expect(start.mock.calls[0][0]).not.toHaveProperty('loadAllTools');
  });

  it('closes the chat CLI without an exit broadcast when the mission cannot be sent', async () => {
    const driver = new FakeChatDriver();
    const realStart = driver.start.bind(driver);
    driver.start = async (opts) => {
      const session = await realStart(opts);
      session.send = async () => { throw new Error('stdin closed'); };
      return session;
    };
    registerChatDriver(driver);
    const onStarting = vi.fn();
    expect(await tryStartChatAgent(params, provider, undefined, null, onStarting)).toBe('terminal');
    // A start that began and fell back.
    expect(onStarting).toHaveBeenCalledTimes(1);
    expect(driver.last.closed).toBe(true);
    expect(registry.setRuntime).toHaveBeenLastCalledWith('agent-1', 'pty');
    expect(getAgentRuntime('agent-1')).toBeUndefined();
    await flushMicrotasks();
    expect(exitBroadcast.broadcastAgentExit).not.toHaveBeenCalled();
  });

  it('stays in the terminal with Chat off without reading the per-CLI settings (#5462)', async () => {
    registerChatDriver(new FakeChatDriver());
    mode.chatOn = false;
    vi.mocked(getSettings).mockClear();
    const config = { id: 'agent-1', runtimeMode: 'chat' } as unknown as DurableAgentConfig;
    expect(await tryStartChatAgent(params, provider, undefined, config)).toBe('terminal');
    expect(getSettings).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'durable' as const, override: 'chat' as const, saved: 'terminal' as const, expected: 'chat' },
    { kind: 'durable' as const, override: 'terminal' as const, saved: 'chat' as const, expected: 'terminal' },
    { kind: 'durable' as const, override: undefined, saved: 'terminal' as const, expected: 'terminal' },
    { kind: 'quick' as const, override: 'chat' as const, saved: 'terminal' as const, expected: 'chat' },
    { kind: 'quick' as const, override: 'terminal' as const, saved: 'chat' as const, expected: 'terminal' },
    { kind: 'quick' as const, override: undefined, saved: 'terminal' as const, expected: 'terminal' },
  ])('$kind: agent override $override over per-CLI $saved gives $expected (#5462)', async ({ kind, override, saved, expected }) => {
    registerChatDriver(new FakeChatDriver());
    mode.value = { mode: saved };
    const config = { id: 'agent-1', runtimeMode: override } as unknown as DurableAgentConfig;
    expect(await tryStartChatAgent({ ...params, kind, interactive: kind === 'quick' }, provider, undefined, config)).toBe(expected);
  });

  it('starts the fixed Copilot SDK driver over a different saved driver (#5462)', async () => {
    const retired = 'copilot_acp' as ChatDriverId;
    const acp = new FakeChatDriver(retired, 'copilot-cli');
    const probe = vi.spyOn(acp, 'probe');
    registerChatDriver(acp); registerChatDriver(new FakeChatDriver('copilot_sdk', 'copilot-cli'));
    mode.value = { mode: 'chat', driver: retired };
    const copilot = { ...provider, id: 'copilot-cli' } as unknown as OrchestratorProvider;
    const facts: ChatStartFacts = { attempts: [] };
    expect(await tryStartChatAgent(params, copilot, undefined, null, undefined, facts)).toBe('chat');
    expect(facts.preferredDriver).toBe('copilot_sdk');
    expect(probe).not.toHaveBeenCalled();
  });

  it('starts chat for a quick agent started to talk to (interactive)', async () => {
    registerChatDriver(new FakeChatDriver());
    mode.value = { mode: 'chat' };
    expect(await tryStartChatAgent({ ...params, kind: 'quick', interactive: true }, provider, undefined, null)).toBe('chat');
  });

  it('sends isolation through the Claude handshake and managed quick chat launch', async () => {
    const driver = new FakeChatDriver('claude_agent_sdk');
    const probe = vi.spyOn(driver, 'probe');
    registerChatDriver(driver);
    expect(await tryStartChatAgent({
      ...params, kind: 'quick', interactive: true,
      quickManaged: { isolateMcps: true, servers: { docs: { command: 'docs-mcp' } } },
    }, provider, undefined, null)).toBe('chat');
    expect(probe).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }),
      expect.objectContaining({ isolation: expect.objectContaining({ claudeStrictMcpConfig: true }) }));
    expect(driver.last.startOptions).toMatchObject({
      claudeStrictMcpConfig: true,
      mcpServers: { docs: { command: 'docs-mcp' }, clubhouse: expect.any(Object) },
    });
    expect(vi.mocked(injectClubhouseMcp)).not.toHaveBeenCalled();
  });

  it('starts a chat runtime with the user binary, the Clubhouse MCP bridge and agent env', async () => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    vi.mocked(getShellEnvironment).mockReturnValue({ PATH: '/shell/bin', CLAUDE_CONFIG_DIR: '/cfg' });
    const started = await tryStartChatAgent({ ...params, freeAgentMode: true }, provider, undefined, null);

    expect(started).toBe('chat');
    expect(registry.setRuntime).toHaveBeenCalledWith('agent-1', 'chat');
    const opts = driver.last.startOptions!;
    expect(opts.binaryPath).toBe('/usr/local/bin/claude');
    expect(opts.level).toBe('auto');
    expect(opts.env).toMatchObject({ CLAUDE_CONFIG_DIR: '/cfg', CLUBHOUSE_AGENT_ID: 'agent-1', CLUBHOUSE_MCP_PORT: '4321' });
    expect(opts.mcpServers).toHaveProperty('clubhouse');
    expect(driver.last.sent[0].content).toEqual([{ type: 'text', text: 'hello' }]);
    expect(getAgentRuntime('agent-1')?.kind).toBe('chat');
    expect(isChatAgent('agent-1')).toBe(true);
    // Into session history (the Sessions picker), not just lastSessionId.
    expect(agentConfig.touchSessionEntry).toHaveBeenCalledWith('/p', 'agent-1', 'native-1', 'claude-code');
  });

  it('does not inject the bridge into the MCP config until its snapshot has resolved (#4475)', async () => {
    const configPipeline = await import('../config-pipeline');
    let release!: () => void;
    vi.mocked(configPipeline.snapshotFile).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    registerChatDriver(new FakeChatDriver());
    const started = tryStartChatAgent(params, provider, undefined, null);
    await flushMicrotasks();
    expect(configPipeline.snapshotFile).toHaveBeenCalledWith('agent-1', path.join('/p/wt', '.mcp.json'));
    expect(vi.mocked(injectClubhouseMcp)).not.toHaveBeenCalled();
    release();
    expect(await started).toBe('chat');
    expect(vi.mocked(injectClubhouseMcp)).toHaveBeenCalledWith('/p/wt', 'agent-1', 4321, provider.conventions);
    expect(vi.mocked(configPipeline.snapshotFile).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(injectClubhouseMcp).mock.invocationCallOrder[0]);
  });

  it.each([
    ['a plain agent', {}],
    ['a helper', { parentAgentId: 'orch' }],
    ['an agent with a saved mcpOverride false from before', { mcpOverride: false }],
  ])('gives %s the bridge and its MCP servers (#2610)', async (_label, own) => {
    vi.mocked(resolveAgentMcpServers).mockResolvedValue({ github: { command: 'gh' } } as never);
    try {
      const driver = new FakeChatDriver();
      registerChatDriver(driver);
      const config = { id: 'agent-1', name: 'a', color: 'red', createdAt: '', ...own } as DurableAgentConfig;
      expect(await tryStartChatAgent(params, provider, undefined, config)).toBe('chat');
      expect(vi.mocked(injectClubhouseMcp)).toHaveBeenCalledWith('/p/wt', 'agent-1', 4321, provider.conventions);
      expect(Object.keys(driver.last.startOptions!.mcpServers!).sort()).toEqual(['clubhouse', 'github']);
    } finally {
      vi.mocked(resolveAgentMcpServers).mockResolvedValue({});
    }
  });

  it('with no bridge, the agent has no CLUBHOUSE_MCP_PORT rather than one from its base env (#2620)', async () => {
    vi.mocked(waitMcpBridgeReady).mockRejectedValueOnce(new Error('MCP bridge server not started'));
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    vi.mocked(getShellEnvironment).mockReturnValue({ PATH: '/shell/bin', CLUBHOUSE_MCP_PORT: '40001' });
    expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('chat');
    const opts = driver.last.startOptions!;
    expect(opts.env).not.toHaveProperty('CLUBHOUSE_MCP_PORT');
    expect(opts.env).toMatchObject({ CLUBHOUSE_AGENT_ID: 'agent-1' });
    expect(opts.mcpServers).not.toHaveProperty('clubhouse');
    expect(opts.mcpHttpEndpoints).toEqual({});
  });

  it('refuses with managed_mcp_unavailable under strictManagedMcp when the bridge fails or returns port 0 (#5886)', async () => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    vi.mocked(waitMcpBridgeReady).mockRejectedValueOnce(new Error('MCP bridge server not started'));
    await expect(tryStartChatAgent({ ...params, strictManagedMcp: true }, provider, undefined, null)).rejects.toMatchObject({ code: 'managed_mcp_unavailable' });
    expect(driver.sessions).toHaveLength(0);

    vi.mocked(waitMcpBridgeReady).mockResolvedValueOnce(0);
    await expect(tryStartChatAgent({ ...params, strictManagedMcp: true }, provider, undefined, null)).rejects.toMatchObject({ code: 'managed_mcp_unavailable' });
    expect(driver.sessions).toHaveLength(0);
  });

  it.each([true, false])('requires a ready bridge for a managed chat when Isolate MCPs is %s', async (isolateMcps) => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    vi.mocked(waitMcpBridgeReady).mockResolvedValueOnce(0);
    const launched = tryStartChatAgent(params, provider, undefined, { managed: {}, isolateMcps } as DurableAgentConfig);
    if (isolateMcps) {
      await expect(launched).rejects.toMatchObject({ code: 'managed_mcp_unavailable' });
      expect(driver.sessions).toHaveLength(0);
    } else {
      await expect(launched).resolves.toBe('chat');
      expect(driver.last.startOptions?.mcpServers).not.toHaveProperty('clubhouse');
    }
  });

  it('with a bridge, the agent gets the bridge\'s port over one from its base env (#2620)', async () => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    vi.mocked(getShellEnvironment).mockReturnValue({ PATH: '/shell/bin', CLUBHOUSE_MCP_PORT: '40001' });
    expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('chat');
    expect(driver.last.startOptions!.env).toMatchObject({ CLUBHOUSE_MCP_PORT: '4321' });
  });

  it.each([
    ['claude-code', 'claude_agent_sdk'],
    ['claude-code', 'claude_stream_json'],
    ['codex-cli', 'codex_app_server'],
    ['copilot-cli', 'copilot_sdk'],
  ] as const)('%s (%s): the nonce reaches the driver only through the CLI env (#2222)', async (id, driverId) => {
    const driver = new FakeChatDriver(driverId, id);
    registerChatDriver(driver);
    const p = { ...provider, id } as unknown as OrchestratorProvider;
    expect(await tryStartChatAgent(params, p, undefined, null)).toBe('chat');

    const nonce = registry.setNonce.mock.calls[0][1] as string;
    expect(nonce).toMatch(/^[0-9a-f-]{36}$/);
    const opts = driver.last.startOptions!;
    expect(opts.env).toMatchObject({ CLUBHOUSE_HOOK_NONCE: nonce, CLUBHOUSE_AGENT_ID: 'agent-1', CLUBHOUSE_MCP_PORT: '4321' });
    // Neither the worktree config nor the session's MCP definitions get it.
    expect(vi.mocked(injectClubhouseMcp)).toHaveBeenCalledWith('/p/wt', 'agent-1', 4321, p.conventions);
    expect(vi.mocked(buildClubhouseMcpDef)).toHaveBeenCalledWith(4321, 'agent-1');
    expect(JSON.stringify(opts.mcpServers)).not.toContain(nonce);
    // The bridge's HTTP endpoint names the nonce's env var, not its value (#2240).
    expect(opts.mcpHttpEndpoints).toEqual({
      clubhouse: { url: 'http://127.0.0.1:4321/mcp/agent-1', headersFromEnv: { 'X-Clubhouse-Nonce': 'CLUBHOUSE_HOOK_NONCE' } },
    });
    expect(JSON.stringify(opts.mcpHttpEndpoints)).not.toContain(nonce);
  });

  it('reads the agent\'s own auto-sleep at start and re-arms when it changes, until the session ends (#2143)', async () => {
    clearAgentIdleSleep();
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    const config = { id: 'agent-1', idleSleep: 15 } as unknown as DurableAgentConfig;
    expect(await tryStartChatAgent(params, provider, undefined, config)).toBe('chat');
    expect(chatIdleTimeoutMs('agent-1')).toBe(15 * 60_000);

    const runtime = getAgentRuntime('agent-1') as ChatAgentRuntime;
    const changed = vi.spyOn(runtime, 'idleTimeoutChanged');
    setAgentIdleSleep('agent-1', 'never');
    expect(changed).toHaveBeenCalledTimes(1);
    expect(chatIdleTimeoutMs('agent-1')).toBe(0);

    await runtime.stop();
    await vi.waitFor(() => expect(isChatAgent('agent-1')).toBe(false));
    setAgentIdleSleep('agent-1', 60);
    expect(changed).toHaveBeenCalledTimes(1);
    clearAgentIdleSleep();
  });

  describe('idle sleep while helpers work (#4356)', () => {
    const config = { id: 'agent-1', idleSleep: 1 } as unknown as DurableAgentConfig;
    const startIdle = async () => {
      clearAgentIdleSleep();
      registerChatDriver(new FakeChatDriver());
      expect(await tryStartChatAgent({ ...params, mission: undefined }, provider, undefined, config)).toBe('chat');
      return getAgentRuntime('agent-1')!;
    };
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
    afterEach(async () => {
      vi.useRealTimers();
      await getAgentRuntime('agent-1')?.stop();
      known.clear(); resetHelperSpawning(); clearAgentIdleSleep();
    });

    it('stays awake while a helper runs, and sleeps one period after it stops', async () => {
      let helperRunning = true;
      known.set('helper-1', { projectPath: '/p', parentAgentId: 'agent-1' });
      registerChatRuntime({ agentId: 'helper-1', kind: 'chat', isRunning: () => helperRunning } as never);
      const runtime = await startIdle();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runtime.isRunning()).toBe(true);
      helperRunning = false;
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(isChatAgent('agent-1')).toBe(false));
      expect(exitBroadcast.broadcastAgentExit).toHaveBeenCalledWith('agent-1', 0);
    });

    it('stays awake while a helper is still being started', async () => {
      markHelperSpawning('helper-2', 'agent-1');
      const runtime = await startIdle();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runtime.isRunning()).toBe(true);
      clearHelperSpawning('helper-2');
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(isChatAgent('agent-1')).toBe(false));
    });

    it('still sleeps on time when only other agents have helpers, or its helpers are asleep', async () => {
      known.set('helper-3', { projectPath: '/p', parentAgentId: 'someone-else' });
      registerChatRuntime({ agentId: 'helper-3', kind: 'chat', isRunning: () => true } as never);
      known.set('helper-4', { projectPath: '/p', parentAgentId: 'agent-1' });
      markHelperSpawning('helper-5', 'someone-else');
      await startIdle();
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(isChatAgent('agent-1')).toBe(false));
    });
  });

  it('records the chat session in session history when it ends, as its last activity (#2157)', async () => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('chat');
    agentConfig.touchSessionEntry.mockClear();

    await getAgentRuntime('agent-1')?.stop();

    await vi.waitFor(() => expect(agentConfig.touchSessionEntry).toHaveBeenCalledWith('/p', 'agent-1', 'native-1', 'claude-code'));
  });

  it('guided resume closes a fresh substitute before any prompt', async () => {
    const driver = new FakeChatDriver();
    driver.resumeFallback = 'not_found';
    registerChatDriver(driver);
    expect(await tryStartChatAgent({ ...params, mission: 'must not send', resume: true, strictResume: true, sessionId: 'n9' }, provider, undefined, null)).toBe('terminal');
    expect(driver.last.sent).toEqual([]);
    expect(driver.last.closed).toBe(true);
    expect(getAgentRuntime(params.agentId)).toBeUndefined();
  });

  it('resumes the native session and continues the chat session sequence', async () => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    transcript.events = [
      ev({ type: 'session_started', sessionId: 'c9', seq: 1, data: { driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/', resumed: false, nativeSessionId: 'n9', capabilities: {} as never } }),
      ev({ type: 'session_state', sessionId: 'c9', seq: 5, data: { state: 'idle' } }),
    ];
    await tryStartChatAgent({ ...params, mission: undefined, resume: true, sessionId: 'n9' }, provider, undefined, null);
    expect(driver.last.startOptions?.resumeNativeSessionId).toBe('n9');
  });

  describe('telemetry (#2305)', () => {
    let event: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      event = vi.fn();
      setProducingRuntime({ level: 'standard', count: vi.fn(), replaySpan: vi.fn(), event } as unknown as TelemetryRuntime);
    });
    afterEach(() => setProducingRuntime(null));
    const recorded = (name: string) => event.mock.calls
      .filter(([n]) => n === name)
      .map(([, attrs]) => Object.fromEntries((attrs as Array<{ key: string; value: unknown }>).map((a) => [a.key, a.value])));

    it.each([
      [undefined, 'resumed'],
      ['not_found', 'fresh_not_found'],
      ['stalled', 'fresh_stalled'],
    ] as const)('a resume the driver answers with fallback %s is %s', async (fallback, result) => {
      const driver = new FakeChatDriver();
      driver.resumeFallback = fallback;
      registerChatDriver(driver);
      await tryStartChatAgent({ ...params, mission: undefined, resume: true, sessionId: 'n9' }, provider, undefined, null);
      expect(recorded('clubhouse.agent.resume_outcome')).toEqual([{
        'clubhouse.orchestrator': 'claude-code', 'clubhouse.agent.id_hash': 'agent-1',
        'clubhouse.agent.runtime': 'chat', 'clubhouse.session.resume.result': result,
      }]);
    });

    it('a chat resume whose start then fails records no chat outcome (the terminal records its own)', async () => {
      const driver = new FakeChatDriver();
      vi.spyOn(driver, 'start').mockImplementationOnce(async (opts) => {
        const session = await FakeChatDriver.prototype.start.call(driver, opts);
        vi.spyOn(session, 'send').mockRejectedValue(new Error('boom'));
        return session;
      });
      registerChatDriver(driver);
      expect(await tryStartChatAgent({ ...params, resume: true, sessionId: 'n9' }, provider, undefined, null)).toBe('terminal');
      expect(recorded('clubhouse.agent.resume_outcome')).toEqual([]);
    });

    it('retains the previous session for an explicit resume after a failed clear (#5580)', async () => {
      const driver = new FakeChatDriver();
      registerChatDriver(driver);
      const start = { ...params, mission: undefined };
      expect(await tryStartChatAgent(start, provider, undefined, null)).toBe('chat');
      const previous = driver.last.nativeSessionId!;
      vi.spyOn(driver, 'start').mockRejectedValueOnce(new Error('replacement failed'));
      await expect(getAgentRuntime(params.agentId)!.clearContext()).rejects.toThrow('replacement failed');
      expect(recorded('clubhouse.agent.session_capture')).toEqual([
        expect.objectContaining({ 'clubhouse.session.capture.result': 'kept_previous', 'process.exit.code': 1 }),
      ]);
      expect(agentConfig.touchSessionEntry).toHaveBeenCalledExactlyOnceWith('/p', params.agentId, previous, provider.id);
      expect(await tryStartChatAgent({ ...start, resume: true, sessionId: previous }, provider, undefined, null)).toBe('chat');
      expect(driver.last.startOptions?.resumeNativeSessionId).toBe(previous);
      await getAgentRuntime(params.agentId)!.stop();
    });

    it('a fresh start records no resume outcome; its end records the provider-reported capture', async () => {
      registerChatDriver(new FakeChatDriver());
      await tryStartChatAgent(params, provider, undefined, null);
      expect(recorded('clubhouse.agent.resume_outcome')).toEqual([]);
      // Ids noted while running aren't capture events; only the end is.
      expect(recorded('clubhouse.agent.session_capture')).toEqual([]);
      await getAgentRuntime('agent-1')?.stop();
      await vi.waitFor(() => expect(recorded('clubhouse.agent.session_capture')).toEqual([{
        'clubhouse.orchestrator': 'claude-code', 'clubhouse.agent.id_hash': 'agent-1', 'clubhouse.agent.runtime': 'chat',
        'clubhouse.session.capture.result': 'captured', 'clubhouse.session.capture.source': 'provider_reported', 'process.exit.code': 0,
      }]));
      expect(JSON.stringify(event.mock.calls)).not.toContain('native-1');
    });

    it('records persist_failed when the session entry can\'t be written at the end', async () => {
      registerChatDriver(new FakeChatDriver());
      await tryStartChatAgent(params, provider, undefined, null);
      agentConfig.touchSessionEntry.mockRejectedValueOnce(new Error('EACCES'));
      await getAgentRuntime('agent-1')?.stop();
      await vi.waitFor(() => expect(recorded('clubhouse.agent.session_capture')).toEqual([
        expect.objectContaining({ 'clubhouse.session.capture.result': 'persist_failed', 'clubhouse.session.capture.source': 'provider_reported' }),
      ]));
    });
  });

  it('scrubs planted mission/system text from a failed start log, retaining the original failure (#1919)', async () => {
    const mission = 'CHAT-START-PRIVATE-MISSION-1919';
    const system = 'CHAT-START-PRIVATE-SYSTEM-1919';
    const driver = new FakeChatDriver();
    driver.start = async () => { throw new Error(`start failed: ${mission} ${system}`); };
    registerChatDriver(driver);
    await tryStartChatAgent({ ...params, mission, systemPrompt: system }, provider, undefined, null);
    const log = vi.mocked(appLog).mock.calls.find((c) => c[2] === 'Chat start failed');
    expect(log?.[3]?.meta?.error).toBe(`start failed: <redacted: ${mission.length} chars> <redacted: ${system.length} chars>`);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(mission);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(system);
  });

  it('recognizes login-required errors from each CLI', () => {
    expect(isLoginRequiredError('RPC error -32000: Authentication required')).toBe(true);
    expect(isLoginRequiredError('not logged in')).toBe(true);
    expect(isLoginRequiredError('401 Unauthorized')).toBe(true);
    expect(isLoginRequiredError('Please run /login')).toBe(true);
    expect(isLoginRequiredError('No conversation found with session ID: stale')).toBe(false);
    expect(isLoginRequiredError('SDK spawn failed')).toBe(false);
  });

  it('logs the request, each driver check and the start with a values-free env summary', async () => {
    registerChatDriver(new FakeChatDriver());
    vi.mocked(getShellEnvironment).mockReturnValue({ PATH: '/shell/bin', CLAUDE_CONFIG_DIR: '/cfg' });
    await tryStartChatAgent({ ...params, resume: true, sessionId: 'n1' }, provider, undefined, null);
    const logs = vi.mocked(appLog).mock.calls.map(([, , msg, opts]) => ({ msg, meta: opts?.meta as Record<string, unknown> }));
    expect(logs.find((l) => l.msg === 'Chat start requested')?.meta).toMatchObject({ resumeSessionId: 'n1' });
    expect(logs.find((l) => l.msg === 'Chat driver check')?.meta).toMatchObject({ ok: true, durationMs: expect.any(Number) });
    const start = logs.find((l) => l.msg === 'Starting chat agent')?.meta;
    expect(start).toMatchObject({ resumeSessionId: 'n1', mcpServers: ['clubhouse'], env: { keyCount: expect.any(Number), missing: expect.any(Array) } });
    expect(JSON.stringify(start)).not.toContain('/cfg');
  });

  describe('fallback', () => {
    const notices = () => vi.mocked(appendChatEvent).mock.calls
      .map((c) => c.find((a): a is ChatEvent => typeof a === 'object' && a !== null && 'type' in a))
      .filter((e): e is ChatEvent => e?.type === 'notice')
      .map((e) => (e.data as { code: string; message: string }));
    const toasts = () => vi.mocked(broadcastToAllWindows).mock.calls
      .filter((c) => c[0] === IPC.CHAT.RUNTIME_NOTICE)
      .map((c) => c[2] as { code: string; message: string });

    function drivers() {
      const sdk = new FakeChatDriver('claude_agent_sdk');
      const stream = new FakeChatDriver('claude_stream_json');
      registerChatDriver(sdk);
      registerChatDriver(stream);
      return { sdk, stream };
    }

    describe('Copilot SDK, the only Copilot chat driver (#2868)', () => {
      const copilot = { ...provider, id: 'copilot-cli' } as unknown as OrchestratorProvider;
      function copilotDriver() {
        const sdk = new FakeChatDriver('copilot_sdk', 'copilot-cli');
        registerChatDriver(sdk);
        return sdk;
      }

      it('repairs version-only residue before starting the SDK chat session', async () => {
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-chat-repair-'));
        const file = path.join(cwd, '.github', 'hooks', 'hooks.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '{"version":1}');
        const actual = await vi.importActual<typeof import('../../orchestrators/copilot-hooks-config')>('../../orchestrators/copilot-hooks-config');
        checkCopilotHooks.mockImplementationOnce(actual.assertNoCopilotTerminalHooksForChat);
        const sdk = copilotDriver();
        try {
          expect(await tryStartChatAgent({ ...params, cwd }, copilot, undefined, null)).toBe('chat');
          expect(sdk.sessions).toHaveLength(1);
          expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 1, hooks: {} });
        } finally {
          fs.rmSync(cwd, { recursive: true, force: true });
        }
      });

      it('refuses duplicate terminal callbacks before starting', async () => {
        const sdk = copilotDriver();
        mode.value = { mode: 'chat', driver: 'copilot_sdk' };
        checkCopilotHooks.mockRejectedValueOnce(new Error('callbacks could be duplicated'));
        await expect(tryStartChatAgent(params, copilot, undefined, null)).rejects.toThrow('callbacks could be duplicated');
        expect(sdk.sessions).toHaveLength(0);
      });

      it('uses the SDK when nothing is chosen', async () => {
        const sdk = copilotDriver();
        expect(await tryStartChatAgent(params, copilot, undefined, null)).toBe('chat');
        expect(sdk.sessions).toHaveLength(1);
      });

      it.each([
        ['a failed handshake', { handshakeOk: false, error: 'protocol mismatch' }, 'handshake failed: protocol mismatch'],
        ['a CLI below its floor', { handshakeOk: true, cliVersion: '1.0.82' }, 'older than chat supports (1.0.113 or newer)'],
      ])('opens the Terminal view on %s, and says how to try chat again', async (_name, probe, why) => {
        const sdk = copilotDriver();
        mode.value = { mode: 'chat', driver: 'copilot_sdk' };
        sdk.probe = async () => ({ capabilities: sdk.capabilities, ...probe }) as never;
        expect(await tryStartChatAgent(params, copilot, undefined, null)).toBe('terminal');
        expect(sdk.sessions).toHaveLength(0);
        expect(toasts()[0].message).toContain(why);
        expect(toasts()[0].message).toContain('sleep and wake the agent to try chat again');
        expect(toasts()[0].message).not.toMatch(/ACP/);
        const logged = vi.mocked(appLog).mock.calls.map(([, , msg, opts]) => ({ msg, meta: opts?.meta as Record<string, unknown> }));
        expect(logged.find((l) => l.msg === 'Chat driver check' && l.meta.driver === 'copilot_sdk')?.meta).toMatchObject({ ok: false, reason: expect.stringContaining(why) });
      });

      it.each(['probe', 'cached-probe-start'] as const)('explains a protocol mismatch at %s and restores prepared config', async (failureAt) => {
        const sdk = copilotDriver();
        // An actual file identity is required for the production probe cache.
        const binaryPath = __filename;
        const installedCopilot = { ...copilot, getBinaryPath: () => binaryPath };
        const error = 'SDK protocol version mismatch: SDK supports versions 4-4, but server reports version 3';
        const probe = vi.spyOn(sdk, 'probe').mockResolvedValue({ handshakeOk: true, cliVersion: '1.0.113', capabilities: sdk.capabilities });
        if (failureAt === 'probe') probe.mockResolvedValue({ handshakeOk: false, error, errorCode: 'protocol_error', capabilities: sdk.capabilities });
        else {
          const { probeDriver } = await import('./chat-driver-health');
          const { chatLaunchEnvironment } = await import('./chat-spawn');
          await probeDriver(sdk, binaryPath, chatLaunchEnvironment());
          vi.spyOn(sdk, 'start').mockRejectedValue(Object.assign(new Error(error), { code: 'protocol_error' }));
        }
        expect(await tryStartChatAgent(params, installedCopilot, undefined, null)).toBe('terminal');
        expect(probe).toHaveBeenCalledTimes(1);
        expect(sdk.sessions).toHaveLength(0);
        const message = toasts()[0].message;
        expect(message).toContain(failureAt === 'probe' ? 'handshake failed' : 'failed to start');
        expect(message).toContain(`@microsoft/copilot-sdk ${pkg.dependencies['@microsoft/copilot-sdk']} (protocol 4)`);
        expect(message).toContain('Copilot CLI 1.0.113');
        expect(message).toContain('Update your installed Copilot CLI');
        expect(message).toContain('Protocol-3 CLIs require a Clubhouse build with @github/copilot-sdk 1.x');
        expect(message).toContain('sessions and configuration are preserved');
        expect(message).not.toContain('try chat again');
        if (failureAt === 'cached-probe-start') {
          const configPipeline = await import('../config-pipeline');
          expect(configPipeline.restoreForAgent).toHaveBeenCalledWith(params.agentId);
        }
      });

      it('reports an unregistered SDK driver and opens the Terminal view', async () => {
        mode.value = { mode: 'chat', driver: 'copilot_sdk' };
        expect(await tryStartChatAgent(params, copilot, undefined, null)).toBe('terminal');
        expect(toasts()[0]).toMatchObject({ code: 'fallback', message: expect.stringContaining('Copilot SDK is not registered') });
        expect(toasts()[0].message).not.toMatch(/ACP/);
        expect(notices()).toEqual([]);
      });

      it('sends a missing login to the Terminal view', async () => {
        const sdk = copilotDriver();
        mode.value = { mode: 'chat', driver: 'copilot_sdk' };
        sdk.probe = async () => ({ handshakeOk: true, capabilities: sdk.capabilities, needsLogin: true, loginHint: 'Run copilot and use /login' });
        expect(await tryStartChatAgent(params, copilot, undefined, null)).toBe('terminal');
        expect(sdk.sessions).toHaveLength(0);
      });
    });

    it('writes notices left for the next start into the new session, once (#3240)', async () => {
      drivers();
      const { noteNextStartNotice } = await import('./stale-session');
      noteNextStartNotice(params.agentId, { level: 'warn', code: 'resume_blocked', message: 'Not resumed.' });
      expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('chat');
      expect(notices()).toContainEqual({ level: 'warn', code: 'resume_blocked', message: 'Not resumed.' });
      vi.mocked(appendChatEvent).mockClear();
      expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('chat');
      expect(notices().filter((n) => n.code === 'resume_blocked')).toEqual([]);
    });

    it('keeps notices left for the next start when the start falls back to the terminal (#3240)', async () => {
      const { sdk, stream } = drivers();
      sdk.probe = async () => ({ handshakeOk: false, capabilities: sdk.capabilities, error: 'initialize timed out' });
      stream.probe = async () => ({ handshakeOk: false, capabilities: stream.capabilities, error: 'initialize timed out' });
      const { noteNextStartNotice, takeNextStartNotices } = await import('./stale-session');
      noteNextStartNotice(params.agentId, { level: 'warn', code: 'resume_blocked', message: 'Not resumed.' });
      expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('terminal');
      // No chat session wrote it: it waits for the terminal start to say it.
      expect(notices().filter((n) => n.code === 'resume_blocked')).toEqual([]);
      expect(takeNextStartNotices(params.agentId)).toEqual([{ level: 'warn', code: 'resume_blocked', message: 'Not resumed.' }]);
    });

    it('drops from the Agent SDK to stream-json when the SDK handshake fails, and says why', async () => {
      const { sdk, stream } = drivers();
      sdk.probe = async () => ({ handshakeOk: false, capabilities: sdk.capabilities, error: 'initialize timed out' });
      expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('chat');
      expect(sdk.sessions).toHaveLength(0);
      expect(stream.sessions).toHaveLength(1);
      const expected = 'Using Claude Code (stream-json): Claude Code (Agent SDK) handshake failed: initialize timed out';
      expect(toasts()).toEqual([{ level: 'warn', code: 'fallback', message: expected }]);
      expect(notices()).toEqual([{ level: 'warn', code: 'fallback', message: expected }]);
    });

    it('drops to stream-json when the Agent SDK initialize never settles (#2274)', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        // A real SDK driver over a fake query whose initialize never answers.
        const close = vi.fn();
        const stalled = {
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise<IteratorResult<never>>((r) => close.mockImplementation(() => r({ done: true, value: undefined }))),
          }),
          initializationResult: () => new Promise<never>(() => {}),
          close: (...a: unknown[]) => close(...a),
        };
        registerChatDriver(new ClaudeChatDriver({
          createTransport: (opts) => new ClaudeSdkTransport(opts, async () => ({ query: (() => stalled) as never })),
        }));
        const stream = new FakeChatDriver('claude_stream_json');
        registerChatDriver(stream);
        const started = tryStartChatAgent(params, provider, undefined, null);
        await vi.advanceTimersByTimeAsync(SDK_INIT_TIMEOUT_MS);
        expect(await started).toBe('chat');
        expect(close).toHaveBeenCalled();
        expect(stream.sessions).toHaveLength(1);
        expect(toasts()[0].message).toContain(`did not finish initializing within ${SDK_INIT_TIMEOUT_MS}ms`);
      } finally {
        vi.useRealTimers();
      }
      await getAgentRuntime('agent-1')?.stop();
    });

    it('opens in the terminal when every driver is unusable, with the reasons', async () => {
      const { sdk, stream } = drivers();
      sdk.probe = async () => ({ handshakeOk: true, cliVersion: '2.1.250', capabilities: sdk.capabilities });
      stream.probe = sdk.probe;
      vi.mocked(evaluateCliVersion).mockReturnValue({ status: 'known_bad', version: '2.1.250', message: 'Claude Code 2.1.250 is known to break chat: hangs' });
      expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('terminal');
      expect(registry.setRuntime).not.toHaveBeenCalled();
      expect(toasts()).toEqual([{
        level: 'warn', code: 'fallback',
        message: 'Opened in the Terminal view: Claude Code 2.1.250 is known to break chat: hangs; Claude Code 2.1.250 is known to break chat: hangs',
      }]);
    });

    it('opens the terminal for a CLI that needs a login, without trying the other drivers', async () => {
      const { sdk, stream } = drivers();
      sdk.probe = async () => ({ handshakeOk: true, needsLogin: true, loginHint: 'run claude, then /login', capabilities: sdk.capabilities });
      expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('terminal');
      expect(sdk.sessions).toHaveLength(0);
      expect(stream.sessions).toHaveLength(0);
      expect(getProviderRecovery(params.agentId)).toMatchObject({ providerId: 'claude-code', state: 'login_required' });
      expect(JSON.stringify(getProviderRecovery(params.agentId))).not.toContain('run claude');
      expect(toasts()).toEqual([{
        level: 'info', code: 'login_required',
        message: "Claude Code requires sign-in. Chat did not start. A terminal has been requested for the provider's own login flow; its availability is not yet confirmed.",
      }]);
    });

    it('#3998 does not retain incidental interactive quick attempts or publish absent recovery status', async () => {
      drivers();
      const begin = vi.spyOn(providerRecoveryState, 'beginProviderAttempt');
      const changed = vi.fn(); const off = providerRecoveryState.onProviderRecoveryChanged(changed);
      try {
        const quick = { ...params, agentId: 'incidental-quick-fixture', kind: 'quick' as const, interactive: true };
        expect(await tryStartChatAgent(quick, provider, undefined, null)).toBe('chat');
        expect(begin).not.toHaveBeenCalled();
        expect(changed).not.toHaveBeenCalled();
        expect(getProviderRecovery(quick.agentId)).toBeUndefined();
      } finally { off(); begin.mockRestore(); }
    });

    it('#3998 a later successful chat start is the recovery confirmation', async () => {
      const { sdk } = drivers();
      sdk.probe = async () => ({ handshakeOk: true, needsLogin: true, loginHint: 'synthetic-private-hint', capabilities: sdk.capabilities });
      expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('terminal');
      const first = getProviderRecovery(params.agentId)!;
      expect(first.state).toBe('login_required');
      sdk.probe = async () => ({ handshakeOk: true, capabilities: sdk.capabilities });
      expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('chat');
      expect(getProviderRecovery(params.agentId)).toMatchObject({ state: 'chat_ready' });
      expect(getProviderRecovery(params.agentId)?.attemptId).not.toBe(first.attemptId);
      expect(JSON.stringify(getProviderRecovery(params.agentId))).not.toContain('synthetic-private-hint');
    });

    it('probes through the project\'s command prefix', async () => {
      const { sdk } = drivers();
      const calls: unknown[][] = [];
      sdk.probe = async (...args: unknown[]) => { calls.push(args); return { handshakeOk: true, capabilities: sdk.capabilities }; };
      vi.mocked(getShellEnvironment).mockReturnValue({ PATH: '/shell/bin', A: '1' });
      expect(await tryStartChatAgent(params, provider, 'wsl -e', null)).toBe('chat');
      expect(calls[0]).toEqual([expect.any(String), expect.objectContaining({ A: '1', PATH: '/shell/bin' }), { commandPrefix: 'wsl -e' }]);
      expect(sdk.last.startOptions?.commandPrefix).toBe('wsl -e');
    });

    it('keeps chat on a newer-than-tested CLI and notes it in the transcript only', async () => {
      const { sdk } = drivers();
      sdk.probe = async () => ({ handshakeOk: true, cliVersion: '2.1.900', capabilities: sdk.capabilities });
      expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('chat');
      expect(sdk.sessions).toHaveLength(1);
      expect(toasts()).toEqual([]);
      expect(notices()).toEqual([{ level: 'info', code: 'untested_cli_version', message: 'Claude Code 2.1.900 is newer than the version chat was tested with (2.1.316).' }]);
    });

    describe('the Codex version notice follows the policy (#2699)', () => {
      const codexProvider = { ...provider, id: 'codex-cli', getBinaryPath: () => 'codex' } as unknown as OrchestratorProvider;
      const testedMax = TESTED_CLI_VERSIONS.codex_app_server?.testedMax as string;

      async function startOn(cliVersion: string | undefined) {
        const codex = new FakeChatDriver('codex_app_server', 'codex-cli');
        registerChatDriver(codex);
        codex.probe = async () => ({ handshakeOk: true, cliVersion, capabilities: codex.capabilities });
        expect(await tryStartChatAgent(params, codexProvider, undefined, null)).toBe('chat');
      }

      it.each([
        ['inside the range', '0.163.0'],
        ['at the top of the range', testedMax],
        ['below the range, where Codex has no floor', '0.1.0'],
        ['unparseable', 'not-a-version'],
        ['unreported', undefined],
      ])('stays quiet %s', async (_case, version) => {
        await startOn(version);
        expect(notices()).toEqual([]);
      });

      it('notes a version above the range', async () => {
        await startOn('99.0.0');
        expect(notices()).toEqual([{ level: 'info', code: 'untested_cli_version', message: `Codex 99.0.0 is newer than the version chat was tested with (${testedMax}).` }]);
      });
    });

    it('tries the next driver when a session fails to start, and pauses a driver that keeps failing', async () => {
      const { sdk, stream } = drivers();
      let sdkProbes = 0;
      sdk.probe = async () => { sdkProbes++; return { handshakeOk: true, capabilities: sdk.capabilities }; };
      sdk.start = async () => { throw new Error('SDK spawn failed'); };
      for (let i = 0; i < DRIVER_FAILURE_THRESHOLD; i++) {
        expect(await tryStartChatAgent({ ...params, agentId: `a${i}` }, provider, undefined, null)).toBe('chat');
      }
      expect(stream.sessions).toHaveLength(DRIVER_FAILURE_THRESHOLD);
      expect(toasts()[0].message).toBe('Using Claude Code (stream-json): Claude Code (Agent SDK) failed to start: SDK spawn failed');
      // Paused now: the SDK isn't even probed.
      const before = sdkProbes;
      expect(await tryStartChatAgent({ ...params, agentId: 'a9' }, provider, undefined, null)).toBe('chat');
      expect(sdkProbes).toBe(before);
      expect(toasts().at(-1)?.message).toMatch(/^Using Claude Code \(stream-json\): Claude Code \(Agent SDK\) chat is paused after repeated failures/);
    });

    it('does not probe or report later drivers when the preferred one works', async () => {
      const { sdk, stream } = drivers();
      let streamProbes = 0;
      stream.probe = async () => { streamProbes++; return { handshakeOk: false, capabilities: stream.capabilities, error: 'broken' }; };
      for (let i = 0; i < 3; i++) {
        expect(await tryStartChatAgent({ ...params, agentId: `ok${i}` }, provider, undefined, null)).toBe('chat');
      }
      expect(sdk.sessions).toHaveLength(3);
      expect(streamProbes).toBe(0);
      expect(toasts()).toEqual([]);
      expect(notices()).toEqual([]);
    });

    it('never hands the mission to another driver once a session has started', async () => {
      const { sdk, stream } = drivers();
      let sdkStarts = 0;
      const realStart = sdk.start.bind(sdk);
      sdk.start = async (opts) => {
        sdkStarts++;
        const session = await realStart(opts);
        session.send = async () => { throw new Error('stdin closed'); };
        return session;
      };
      for (let i = 0; i <= DRIVER_FAILURE_THRESHOLD; i++) {
        expect(await tryStartChatAgent({ ...params, agentId: `m${i}` }, provider, undefined, null)).toBe('terminal');
      }
      expect(stream.sessions).toHaveLength(0);
      // A failure after the session started isn't counted against the driver.
      expect(sdkStarts).toBe(DRIVER_FAILURE_THRESHOLD + 1);
      expect(toasts().at(-1)?.message).toBe('Opened in the Terminal view: Claude Code (Agent SDK) failed after its session started: stdin closed');
    });

    it('does not pause a driver for failed resumes', async () => {
      const { sdk, stream } = drivers();
      let sdkStarts = 0;
      sdk.start = async () => { sdkStarts++; throw new Error('No conversation found with session ID: stale'); };
      stream.start = sdk.start;
      const resume = { ...params, mission: undefined, resume: true, sessionId: 'stale' };
      for (let i = 0; i <= DRIVER_FAILURE_THRESHOLD; i++) {
        expect(await tryStartChatAgent({ ...resume, agentId: `r${i}` }, provider, undefined, null)).toBe('terminal');
      }
      // Both drivers were tried on every attempt: none was paused.
      expect(sdkStarts).toBe(2 * (DRIVER_FAILURE_THRESHOLD + 1));
    });

    it('leaves the failure reason for the terminal fallback (#2086)', async () => {
      const { sdk, stream } = drivers();
      sdk.start = async () => { throw new Error('No conversation found with session ID: stale'); };
      stream.start = sdk.start;
      expect(await tryStartChatAgent({ ...params, agentId: 'rf', mission: undefined, resume: true, sessionId: 'stale' }, provider, undefined, null)).toBe('terminal');
      expect(takeChatStartFailure('rf')).toBe('No conversation found with session ID: stale');
      expect(takeChatStartFailure('rf')).toBeUndefined();
    });

    it('keeps the first driver\'s "no such session" when a later driver fails vaguely (#4619)', async () => {
      const { sdk, stream } = drivers();
      sdk.start = async () => { throw new Error('Claude Code returned an error result: No conversation found with session ID: stale'); };
      stream.start = async () => { throw new Error('claude exited (code 1, signal null)'); };
      const facts: ChatStartFacts = { attempts: [] };
      expect(await tryStartChatAgent({ ...params, agentId: 'rv', mission: undefined, resume: true, sessionId: 'stale' }, provider, undefined, null, undefined, facts)).toBe('terminal');
      expect(takeChatStartFailure('rv')).toMatch(/No conversation found with session ID: stale/);
      // The reason the terminal start reports to its caller.
      expect(facts.terminalReason).toMatch(/Claude Code \(Agent SDK\) failed to start: .*No conversation found.*; Claude Code \(stream-json\) failed to start: claude exited/);
    });

    it('treats an auth error at session start as a login, not a broken driver', async () => {
      const { sdk, stream } = drivers();
      let sdkStarts = 0;
      sdk.start = async () => { sdkStarts++; throw new Error('RPC error -32000: Authentication required'); };
      for (let i = 0; i <= DRIVER_FAILURE_THRESHOLD; i++) {
        expect(await tryStartChatAgent({ ...params, agentId: `l${i}` }, provider, undefined, null)).toBe('terminal');
      }
      // Every driver shares the login: the next one isn't tried, and the SDK is never paused.
      expect(stream.sessions).toHaveLength(0);
      expect(sdkStarts).toBe(DRIVER_FAILURE_THRESHOLD + 1);
      expect(toasts().at(-1)).toMatchObject({ code: 'login_required' });
      expect(registry.setRuntime).toHaveBeenLastCalledWith(`l${DRIVER_FAILURE_THRESHOLD}`, 'pty');
    });

    it('falls back to the terminal and restores config when every start fails', async () => {
      const { sdk, stream } = drivers();
      sdk.start = async () => { throw new Error('a'); };
      stream.start = async () => { throw new Error('b'); };
      expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('terminal');
      expect(registry.setRuntime).toHaveBeenLastCalledWith('agent-1', 'pty');
      expect(toasts().at(-1)?.message).toBe('Opened in the Terminal view: Claude Code (Agent SDK) failed to start: a; Claude Code (stream-json) failed to start: b');
      expect(getAgentRuntime('agent-1')).toBeUndefined();
    });
  });
});

describe('chat start facts for telemetry (#2304)', () => {
  const facts = (): ChatStartFacts => ({ attempts: [] });
  /** Attempts without their timings, which vary run to run. */
  const tried = (f: ChatStartFacts) => f.attempts.map(({ checkMs, sessionStartMs, ...rest }) => {
    expect(checkMs).toBeGreaterThanOrEqual(0);
    if (sessionStartMs !== undefined) expect(sessionStartMs).toBeGreaterThanOrEqual(0);
    return { ...rest, ...(sessionStartMs !== undefined && { started: true }) };
  });
  function drivers() {
    const sdk = new FakeChatDriver('claude_agent_sdk');
    const stream = new FakeChatDriver('claude_stream_json');
    registerChatDriver(sdk);
    registerChatDriver(stream);
    return { sdk, stream };
  }
  afterEach(async () => { await getAgentRuntime('agent-1')?.stop(); });

  it('records nothing for an agent that was never chat', async () => {
    registerChatDriver(new FakeChatDriver());
    const f = facts();
    mode.value = { mode: 'terminal' };
    expect(await tryStartChatAgent(params, provider, undefined, null, undefined, f)).toBe('terminal');
    expect(f).toEqual({ attempts: [] });
  });

  it('records no driver and a missing binary as reasons, with no attempts', async () => {
    const none = facts();
    expect(await tryStartChatAgent(params, provider, undefined, null, undefined, none)).toBe('terminal');
    expect(none).toEqual({ attempts: [], reason: 'no_driver', terminalReason: 'no chat driver is registered for Claude Code' });

    registerChatDriver(new FakeChatDriver('claude_agent_sdk'));
    const missing = { ...provider, getBinaryPath: () => { throw new Error('claude not found at /secret/path'); } } as unknown as OrchestratorProvider;
    const f = facts();
    expect(await tryStartChatAgent(params, missing, undefined, null, undefined, f)).toBe('terminal');
    // The reason a caller is told never carries the lookup's path.
    expect(f).toEqual({ attempts: [], reason: 'binary_missing', preferredDriver: 'claude_agent_sdk', terminalReason: 'Claude Code wasn\'t found' });

    const noLookup = facts();
    const { getBinaryPath: _unused, ...rest } = provider as unknown as Record<string, unknown>;
    expect(await tryStartChatAgent(params, rest as unknown as OrchestratorProvider, undefined, null, undefined, noLookup)).toBe('terminal');
    expect(noLookup.reason).toBe('binary_missing');
  });

  it('records a start on the first driver with its version verdict and no reason', async () => {
    const { sdk } = drivers();
    sdk.probe = async () => ({ handshakeOk: true, cliVersion: '2.1.0', capabilities: sdk.capabilities });
    vi.mocked(evaluateCliVersion).mockReturnValue({ status: 'untested', version: '2.1.0', message: 'newer than tested' });
    const f = facts();
    expect(await tryStartChatAgent(params, provider, undefined, null, undefined, f)).toBe('chat');
    expect(tried(f)).toEqual([{ driver: 'claude_agent_sdk', versionStatus: 'untested', started: true }]);
    expect(f.reason).toBeUndefined();
  });

  it('records a handshake failure with its probe error code, then the driver that worked', async () => {
    const { sdk } = drivers();
    sdk.probe = async () => ({ handshakeOk: false, capabilities: sdk.capabilities, error: 'probe did not finish within 30000ms', errorCode: 'rpc_timeout' });
    const f = facts();
    expect(await tryStartChatAgent(params, provider, undefined, null, undefined, f)).toBe('chat');
    expect(tried(f)).toEqual([
      { driver: 'claude_agent_sdk', reason: 'handshake_failed', errorCode: 'rpc_timeout' },
      { driver: 'claude_stream_json', versionStatus: 'unknown', started: true },
    ]);
    expect(JSON.stringify(f)).not.toContain('30000ms');
  });

  it('records the Claude init deadline at session start as rpc_timeout (#2283)', async () => {
    const { sdk } = drivers();
    sdk.start = async () => { throw new ClaudeStartupTimeoutError(SDK_INIT_TIMEOUT_MS); };
    const f = facts();
    expect(await tryStartChatAgent(params, provider, undefined, null, undefined, f)).toBe('chat');
    expect(tried(f)[0]).toEqual({ driver: 'claude_agent_sdk', versionStatus: 'unknown', reason: 'start_failed', errorCode: 'rpc_timeout', started: true });
  });

  it('records a version the probe could not read as lookup_failed (#2275), and a version below the minimum', async () => {
    const { sdk, stream } = drivers();
    sdk.probe = async () => ({ handshakeOk: true, capabilities: sdk.capabilities, versionTransient: true });
    stream.probe = async () => ({ handshakeOk: true, cliVersion: '0.1.0', capabilities: stream.capabilities });
    vi.mocked(evaluateCliVersion)
      .mockReturnValueOnce({ status: 'unknown' })
      .mockReturnValueOnce({ status: 'below_min', version: '0.1.0', message: 'too old' });
    sdk.start = async () => { throw new Error('boom'); };
    const f = facts();
    expect(await tryStartChatAgent(params, provider, undefined, null, undefined, f)).toBe('terminal');
    expect(tried(f)).toEqual([
      { driver: 'claude_agent_sdk', versionStatus: 'lookup_failed', reason: 'start_failed', started: true },
      { driver: 'claude_stream_json', versionStatus: 'below_min', reason: 'version_below_min' },
    ]);
    expect(f.reason).toBe('version_below_min');
  });

  it('records a login at the probe or at session start as login_required, and a failure after the session started', async () => {
    const { sdk } = drivers();
    sdk.probe = async () => ({ handshakeOk: true, needsLogin: true, loginHint: 'run claude /login', capabilities: sdk.capabilities });
    const probeLogin = facts();
    expect(await tryStartChatAgent(params, provider, undefined, null, undefined, probeLogin)).toBe('terminal');
    expect(tried(probeLogin)).toEqual([{ driver: 'claude_agent_sdk', reason: 'login_required' }]);
    expect(probeLogin.reason).toBe('login_required');

    sdk.probe = async () => ({ handshakeOk: true, capabilities: sdk.capabilities });
    sdk.start = async () => { throw new Error('RPC error -32000: Authentication required'); };
    const startLogin = facts();
    expect(await tryStartChatAgent({ ...params, agentId: 'l2' }, provider, undefined, null, undefined, startLogin)).toBe('terminal');
    expect(tried(startLogin)).toEqual([{ driver: 'claude_agent_sdk', versionStatus: 'unknown', reason: 'login_required', errorCode: 'auth_required', started: true }]);

    const realStart = FakeChatDriver.prototype.start;
    sdk.start = async (opts) => {
      const session = await realStart.call(sdk, opts);
      session.send = async () => { throw new Error('stdin closed'); };
      return session;
    };
    const after = facts();
    expect(await tryStartChatAgent({ ...params, agentId: 'm2' }, provider, undefined, null, undefined, after)).toBe('terminal');
    expect(after.reason).toBe('failed_after_session_start');
    expect(after.attempts).toHaveLength(1);
  });

  it('records a paused driver as paused', async () => {
    const { sdk } = drivers();
    sdk.start = async () => { throw new Error('SDK spawn failed'); };
    for (let i = 0; i < DRIVER_FAILURE_THRESHOLD; i++) await tryStartChatAgent({ ...params, agentId: `p${i}` }, provider, undefined, null);
    const f = facts();
    expect(await tryStartChatAgent({ ...params, agentId: 'p9' }, provider, undefined, null, undefined, f)).toBe('chat');
    expect(tried(f)[0]).toEqual({ driver: 'claude_agent_sdk', reason: 'paused' });
    await getAgentRuntime('p9')?.stop();
  });

  it('records whether a requested resume was honored, and the driver\'s load timings', async () => {
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code');
    const realStart = driver.start.bind(driver);
    // A driver that times its native session load and gave up on it: a fresh session, with the load's timings.
    driver.start = async (opts) => Object.assign(await realStart({ ...opts, resumeNativeSessionId: undefined }), { resumeTiming: { loadMs: 20_000 } });
    registerChatDriver(driver);
    const f = facts();
    expect(await tryStartChatAgent({ ...params, mission: undefined, resume: true, sessionId: 'n9' }, provider, undefined, null, undefined, f)).toBe('chat');
    expect(f).toMatchObject({ resumeHonored: false, resumeTiming: { loadMs: 20_000 } });
    await getAgentRuntime('agent-1')?.stop();

    driver.start = realStart;
    const honored = facts();
    await tryStartChatAgent({ ...params, mission: undefined, resume: true, sessionId: 'n9' }, provider, undefined, null, undefined, honored);
    expect(honored.resumeHonored).toBe(true);
    expect(honored.resumeTiming).toBeUndefined();
    await getAgentRuntime('agent-1')?.stop();

    const fresh = facts();
    await tryStartChatAgent(params, provider, undefined, null, undefined, fresh);
    expect(fresh).not.toHaveProperty('resumeHonored');
  });

  it('records a kill as killed and a newer start as superseded', async () => {
    const driver = new FakeChatDriver();
    const finish: Array<() => void> = [];
    vi.spyOn(driver, 'probe').mockImplementation(() => new Promise((resolve) => {
      finish.push(() => resolve({ handshakeOk: true, capabilities: driver.capabilities }));
    }));
    registerChatDriver(driver);

    const killedFacts = facts();
    const killed = tryStartChatAgent(params, provider, undefined, null, undefined, killedFacts);
    await vi.waitFor(() => expect(finish).toHaveLength(1));
    await cancelChatStart('agent-1');
    finish[0]();
    expect(await killed).toBe('cancelled');
    expect(killedFacts.reason).toBe('killed');

    const firstFacts = facts();
    const first = tryStartChatAgent(params, provider, undefined, null, undefined, firstFacts);
    await vi.waitFor(() => expect(finish).toHaveLength(2));
    // The newer start cancels it right away; both wait on the same probe.
    const second = tryStartChatAgent(params, provider, undefined, null);
    for (const done of finish.slice(1)) done();
    expect(await first).toBe('cancelled');
    expect(firstFacts.reason).toBe('superseded');
    expect(await second).toBe('chat');
  });

  it('records a start that threw as error', async () => {
    registerChatDriver(new FakeChatDriver());
    vi.mocked(getShellEnvironment).mockImplementationOnce(() => { throw new Error('shell env blew up'); });
    const f = facts();
    await expect(tryStartChatAgent(params, provider, undefined, null, undefined, f)).rejects.toThrow('shell env blew up');
    expect(f.reason).toBe('error');
  });
});

describe('overlapping chat starts (#2087)', () => {
  /** A driver whose starts hang until the test settles them, like a session/load that never answers. */
  class HangingDriver extends FakeChatDriver {
    readonly starts: Array<{ opts: ChatDriverStartOptions; resolve: () => void; reject: (err: Error) => void }> = [];
    override start(opts: ChatDriverStartOptions): Promise<ChatDriverSession> {
      return new Promise((resolve, reject) => {
        this.starts.push({
          opts,
          resolve: () => { void super.start(opts).then(resolve); },
          reject,
        });
      });
    }
  }
  const timeout = () => new Error("RPC request 'session/load' timed out after 30000ms");
  const resumeParams = { ...params, resume: true, sessionId: '88618d97' };
  const fallbackNotices = () => vi.mocked(broadcastToAllWindows).mock.calls
    .filter(([channel, , notice]) => channel === IPC.CHAT.RUNTIME_NOTICE && (notice as { code: string }).code === 'fallback');

  it('a runtime switch (kill, then respawn) during a start cancels it; its later timeout opens nothing', async () => {
    const driver = new HangingDriver();
    registerChatDriver(driver);
    const first = tryStartChatAgent(resumeParams, provider, undefined, null);
    await vi.waitFor(() => expect(driver.starts).toHaveLength(1));

    // The switch: kill (waits for the exit), then spawn again.
    expect(await cancelChatStart('agent-1')).toBe(true);
    expect(exitBroadcast.broadcastAgentExit).toHaveBeenCalledTimes(1);
    expect(driver.starts[0].opts.signal?.aborted).toBe(true);
    const second = tryStartChatAgent(resumeParams, provider, undefined, null);
    await vi.waitFor(() => expect(driver.starts).toHaveLength(2));

    driver.starts[0].reject(timeout());
    expect(await first).toBe('cancelled');
    driver.starts[1].resolve();
    expect(await second).toBe('chat');

    expect(fallbackNotices()).toEqual([]);
    expect(registry.setRuntime).not.toHaveBeenCalledWith('agent-1', 'pty');
    expect(isChatAgent('agent-1')).toBe(true);
    expect(exitBroadcast.broadcastAgentExit).toHaveBeenCalledTimes(1);
    await getAgentRuntime('agent-1')?.stop();
  });

  it('three overlapping starts end in one chat and no terminal fallback', async () => {
    const driver = new HangingDriver();
    registerChatDriver(driver);
    const starts = [];
    for (let i = 0; i < 3; i++) {
      starts.push(tryStartChatAgent(resumeParams, provider, undefined, null));
      await vi.waitFor(() => expect(driver.starts).toHaveLength(i + 1));
    }
    // A newer start replaces the older ones without an exit broadcast: it owns the agent id.
    expect(driver.starts.slice(0, 2).every((s) => s.opts.signal?.aborted)).toBe(true);
    expect(exitBroadcast.broadcastAgentExit).not.toHaveBeenCalled();

    driver.starts[0].reject(timeout());
    driver.starts[1].reject(timeout());
    driver.starts[2].resolve();
    expect(await Promise.all(starts)).toEqual(['cancelled', 'cancelled', 'chat']);
    expect(fallbackNotices()).toEqual([]);
    expect(registry.setRuntime).not.toHaveBeenCalledWith('agent-1', 'pty');
    await getAgentRuntime('agent-1')?.stop();
  });

  it('a newer start restores the MCP config the replaced start had injected', async () => {
    const configPipeline = await import('../config-pipeline');
    const driver = new HangingDriver();
    registerChatDriver(driver);
    const first = tryStartChatAgent(params, provider, undefined, null);
    await vi.waitFor(() => expect(driver.starts).toHaveLength(1));
    expect(configPipeline.restoreForAgent).not.toHaveBeenCalled();

    const second = tryStartChatAgent(params, provider, undefined, null);
    await vi.waitFor(() => expect(driver.starts).toHaveLength(2));
    expect(configPipeline.restoreForAgent).toHaveBeenCalledTimes(1);
    expect(configPipeline.restoreForAgent).toHaveBeenCalledWith('agent-1');

    driver.starts[0].reject(timeout());
    driver.starts[1].resolve();
    expect(await first).toBe('cancelled');
    expect(await second).toBe('chat');
    // The replaced start restores nothing more of its own.
    expect(configPipeline.restoreForAgent).toHaveBeenCalledTimes(1);
    await getAgentRuntime('agent-1')?.stop();
  });

  it('a cancelled start that times out does not try the next driver or count a failure', async () => {
    const hanging = new HangingDriver();
    const next = new FakeChatDriver('claude_agent_sdk');
    const nextStart = vi.spyOn(next, 'start');
    registerChatDriver(hanging);
    registerChatDriver(next);
    const started = tryStartChatAgent(params, provider, undefined, null);
    await vi.waitFor(() => expect(hanging.starts).toHaveLength(1));

    await cancelChatStart('agent-1');
    hanging.starts[0].reject(timeout());
    expect(await started).toBe('cancelled');
    expect(nextStart).not.toHaveBeenCalled();
    expect(fallbackNotices()).toEqual([]);
    expect(hasChatStartInFlight('agent-1')).toBe(false);

    // Not paused: the next start uses the same driver again.
    const again = tryStartChatAgent(params, provider, undefined, null);
    await vi.waitFor(() => expect(hanging.starts).toHaveLength(2));
    hanging.starts[1].resolve();
    expect(await again).toBe('chat');
    await getAgentRuntime('agent-1')?.stop();
  });

  it('a kill during the driver probe tracks the sleep write and immediately publishes the same exit (#5731)', async () => {
    const driver = new FakeChatDriver();
    let finishProbe!: () => void;
    vi.spyOn(driver, 'probe').mockImplementation(() => new Promise((resolve) => {
      finishProbe = () => resolve({ handshakeOk: true, capabilities: driver.capabilities });
    }));
    const start = vi.spyOn(driver, 'start');
    registerChatDriver(driver);
    const started = tryStartChatAgent(params, provider, undefined, null);
    await vi.waitFor(() => expect(finishProbe).toBeDefined());

    await whenSessionCapturesSettled();
    let finishWrite!: () => void;
    const write = new Promise<void>(resolve => { finishWrite = resolve; });
    agentConfig.updateDurableConfig.mockReturnValueOnce(write);
    noteKillRequest('agent-1', { trigger: 'user' });
    try {
      expect(await cancelChatStart('agent-1')).toBe(true);
      expect(exitBroadcast.broadcastAgentExit).toHaveBeenCalledWith('agent-1', 0);
      expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith('/p', 'agent-1', { lastSleep: { reason: 'user', at: expect.any(String) } });
      expect(sessionCaptureFor('agent-1')).toBeDefined();
    } finally {
      finishWrite();
      finishProbe();
      await whenSessionCapturesSettled();
    }
    expect(untrackAgent).toHaveBeenCalledWith('agent-1');
    // The reason goes out before the exit, so the renderer shows Sleeping, not "couldn't start" (#2127).
    const reasonAt = vi.mocked(broadcastToAllWindows).mock.invocationCallOrder[
      vi.mocked(broadcastToAllWindows).mock.calls.findIndex((c) => c[0] === IPC.AGENT.AGENT_SLEEP_REASON)];
    expect(vi.mocked(broadcastToAllWindows)).toHaveBeenCalledWith(IPC.AGENT.AGENT_SLEEP_REASON, 'agent-1', expect.objectContaining({ reason: 'user' }));
    expect(reasonAt).toBeLessThan(exitBroadcast.broadcastAgentExit.mock.invocationCallOrder.at(-1)!);
    expect(await started).toBe('cancelled');
    expect(start).not.toHaveBeenCalled();
    expect(fallbackNotices()).toEqual([]);
  });

  it('closes a session that arrives after the start was cancelled', async () => {
    const driver = new HangingDriver();
    registerChatDriver(driver);
    const started = tryStartChatAgent(params, provider, undefined, null);
    await vi.waitFor(() => expect(driver.starts).toHaveLength(1));

    await cancelChatStart('agent-1');
    driver.starts[0].resolve();
    expect(await started).toBe('cancelled');
    await flushMicrotasks();
    expect(driver.last.closed).toBe(true);
    expect(getAgentRuntime('agent-1')).toBeUndefined();
  });

  it('Restart cancels a hung opening and keeps its exact source until its late process exit is proven', async () => {
    const driver = new HangingDriver(); registerChatDriver(driver);
    const started = tryStartChatAgent({ ...params, mission: undefined }, provider, undefined, null);
    await vi.waitFor(() => expect(driver.starts).toHaveLength(1));
    const original = getAgentRuntime('agent-1');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const stopping = cancelChatStart('agent-1', { confirmRestartExit: true });
      const refused = expect(stopping).rejects.toThrow('not confirmed exit');
      await vi.advanceTimersByTimeAsync(RESTART_OPEN_EXIT_WAIT_MS); await refused;
    } finally { vi.useRealTimers(); }
    expect(driver.starts[0].opts.signal?.aborted).toBe(true);
    expect(getAgentRuntime('agent-1')).toBe(original);
    expect(hasChatStartInFlight('agent-1')).toBe(true);
    driver.starts[0].resolve();
    const close = driver.last.close.bind(driver.last);
    const stop = vi.fn(async () => { await close(); return { exitConfirmed: true }; });
    Object.assign(driver.last, { close: vi.fn(async () => {}), stopForRestart: stop, hasExited: () => driver.last.closed });
    await flushMicrotasks();
    expect(await cancelChatStart('agent-1', { confirmRestartExit: true })).toBe(true);
    expect(await started).toBe('cancelled');
    expect(stop).toHaveBeenCalled();
    expect(hasChatStartInFlight('agent-1')).toBe(false);
    expect(getAgentRuntime('agent-1')).toBeUndefined();
    expect(fallbackNotices()).toEqual([]);
  });

  it('preserves an unknown initial prompt through Restart cancellation rather than reporting not started', async () => {
    class PendingMissionDriver extends FakeChatDriver {
      entered = false;
      override async start(opts: ChatDriverStartOptions): Promise<ChatDriverSession> {
        const session = await super.start(opts);
        session.send = async () => { this.entered = true; return new Promise<never>(() => {}); };
        Object.assign(session, { stopForRestart: async () => { await session.close(); return { exitConfirmed: true }; }, hasExited: () => this.last.closed });
        return session;
      }
    }
    const driver = new PendingMissionDriver(); registerChatDriver(driver);
    const started = tryStartChatAgent({ ...params, mission: 'synthetic initial prompt' }, provider, undefined, null);
    const unknown = expect(started).rejects.toMatchObject({ code: 'chat_input_outcome_unknown' });
    await vi.waitFor(() => expect(driver.entered).toBe(true));
    await getAgentRuntime('agent-1')?.takeQueueForRestart?.({});
    expect(await cancelChatStart('agent-1', { confirmRestartExit: true })).toBe(true);
    await unknown; expect(fallbackNotices()).toEqual([]); expect(driver.sessions).toHaveLength(1);
  });

  it('reports no start in flight when there is nothing to cancel', async () => {
    expect(await cancelChatStart('agent-1')).toBe(false);
    expect(exitBroadcast.broadcastAgentExit).not.toHaveBeenCalled();
  });
});

describe('stopAllChatAgents (#2053)', () => {
  /** Starts hang until settled, like a CLI still doing its handshake at quit. */
  class HangingDriver extends FakeChatDriver {
    readonly pending: ChatDriverStartOptions[] = [];
    override start(opts: ChatDriverStartOptions): Promise<ChatDriverSession> {
      if (opts.agentId === 'agent-1') return super.start(opts);
      this.pending.push(opts);
      return new Promise(() => undefined);
    }
  }

  it('stops running sessions and cancels starts, and the session-id writes join the barrier', async () => {
    const driver = new HangingDriver();
    registerChatDriver(driver);
    expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('chat');
    const starting = tryStartChatAgent({ ...params, agentId: 'agent-2' }, provider, undefined, null);
    await vi.waitFor(() => expect(driver.pending).toHaveLength(1));

    await whenSessionCapturesSettled();
    const written: string[] = [];
    let releaseWrite!: () => void;
    let signalWriteEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const entered = new Promise<void>((resolve) => { signalWriteEntered = resolve; });
    let writeEntered = false;
    agentConfig.touchSessionEntry.mockImplementation(async (_p: string, agentId: string, id: string) => {
      writeEntered = true;
      signalWriteEntered();
      await gate;
      written.push(`${agentId}:${id}`);
    });

    const stop = stopAllChatAgents();
    let snapshot: Promise<string[]> | undefined;
    try {
      await Promise.race([entered, stop]);
      expect(writeEntered).toBe(true);
      expect(sessionCaptureFor('agent-1')).toBeDefined();
      expect(written).toEqual([]);
      snapshot = whenSessionCapturesSettled().then(() => written.slice());
      void Promise.allSettled([snapshot]);

      releaseWrite();
      await stop;
      expect(driver.sessions[0].closed).toBe(true);
      expect(getAgentRuntime('agent-1')).toBeUndefined();
      expect(driver.pending[0].signal?.aborted).toBe(true);
      expect(await starting).toBe('cancelled');
      expect(exitBroadcast.broadcastAgentExit).toHaveBeenCalledWith('agent-2', 0);

      await whenSessionCapturesSettled();
      expect(written).toContain('agent-1:native-1');
      expect(await snapshot).toContain('agent-1:native-1');
    } finally {
      releaseWrite();
      await Promise.allSettled([stop, starting, snapshot]);
    }
  });

  it('settles even when a driver close fails', async () => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    expect(await tryStartChatAgent(params, provider, undefined, null)).toBe('chat');
    vi.spyOn(driver.last, 'close').mockRejectedValue(new Error('EPIPE'));
    await expect(stopAllChatAgents()).resolves.toBeUndefined();
    expect(getAgentRuntime('agent-1')).toBeUndefined();
  });
});

describe('helper eval coverage hooks on sleep, app quit, crash, and clearContext (#6290)', () => {
  const evalDecision: HelperDecisionRecord = {
    decisionId: 'd1', decidedAtMs: 0, policyVersion: 9, mode: 'auto', outcome: 'chosen',
    requested: { provider: 'auto', model: null, effort: null, difficulty: 'medium' },
    resolved: { provider: 'claude-code', model: 'model-a', effort: null, difficulty: 'medium' },
    settings: { autoEnabled: true, enabledProviders: 1 },
    candidates: [{ provider: 'claude-code', eligible: true, chosen: true, load: { live: 0, reserved: 0 } }],
  };
  const helperConfig: DurableAgentConfig = {
    id: 'helper-1', name: 'helper', color: 'blue', createdAt: '2026-12-10T00:00:00.000Z', parentAgentId: 'orch-1',
  };

  let evalBase: string;
  let evalStore: HelperEvalsStore;

  beforeEach(async () => {
    evalBase = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-spawn-evals-'));
    evalStore = new HelperEvalsStore({ baseDir: evalBase });
    _setHelperEvalsStoreForTesting(evalStore);
    await evalStore.start({
      helperId: 'helper-1', parentAgentId: 'orch-1', projectId: 'proj-1', crossProject: false, task: 'Fix bug', decision: evalDecision,
    });
    await evalStore.spawn('helper-1', 'started');
  });

  afterEach(async () => {
    await evalStore.flush();
    _resetHelperEvalsCaptureForTesting();
    _setHelperEvalsStoreForTesting();
    fs.rmSync(evalBase, { recursive: true, force: true });
  });

  it('records turnCutOff when a helper is put to sleep partway through a turn', async () => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    expect(await tryStartChatAgent({ ...params, agentId: 'helper-1' }, provider, undefined, helperConfig)).toBe('chat');
    driver.last.emit({ type: 'turn_started', turnId: 't-1', data: { trigger: 'prompt' } });
    await vi.waitFor(() => expect(getAgentRuntime('helper-1')?.getState()).toBe('running'));
    await getAgentRuntime('helper-1')!.stop();
    await evalStore.flush();
    expect((await evalStore.read('helper-1'))?.execution.turnCutOff).toBe(true);
  });

  it('records and flushes turnCutOff when a helper is stopped mid-turn on app quit (stopAllChatAgents)', async () => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    expect(await tryStartChatAgent({ ...params, agentId: 'helper-1' }, provider, undefined, helperConfig)).toBe('chat');
    driver.last.emit({ type: 'turn_started', turnId: 't-1', data: { trigger: 'prompt' } });
    await vi.waitFor(() => expect(getAgentRuntime('helper-1')?.getState()).toBe('running'));
    await stopAllChatAgents();
    // stopAllChatAgents flushes helper evals before resolving, so the record on disk already has turnCutOff.
    const reopened = new HelperEvalsStore({ baseDir: evalBase });
    expect((await reopened.read('helper-1'))?.execution.turnCutOff).toBe(true);
  });

  it('does not record turnCutOff when an idle helper sleeps or quits between turns', async () => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    expect(await tryStartChatAgent({ ...params, agentId: 'helper-1' }, provider, undefined, helperConfig)).toBe('chat');
    await stopAllChatAgents();
    expect((await evalStore.read('helper-1'))?.execution.turnCutOff).toBeUndefined();
  });

  it('records turnCutOff when a helper CLI exits mid-turn without emitting turn_ended', async () => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    expect(await tryStartChatAgent({ ...params, agentId: 'helper-1' }, provider, undefined, helperConfig)).toBe('chat');
    driver.last.emit({ type: 'turn_started', turnId: 't-1', data: { trigger: 'prompt' } });
    await vi.waitFor(() => expect(getAgentRuntime('helper-1')?.getState()).toBe('running'));
    driver.last.exit();
    await vi.waitFor(() => expect(getAgentRuntime('helper-1')).toBeUndefined());
    await evalStore.flush();
    expect((await evalStore.read('helper-1'))?.execution.turnCutOff).toBe(true);
  });

  it('counts clearContext as a new session start and marks turnCutOff if cleared mid-turn', async () => {
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    expect(await tryStartChatAgent({ ...params, agentId: 'helper-1' }, provider, undefined, helperConfig)).toBe('chat');
    await getAgentRuntime('helper-1')!.clearContext();
    await evalStore.flush();
    expect((await evalStore.read('helper-1'))?.execution).toMatchObject({ runCount: 2 });
    expect((await evalStore.read('helper-1'))?.execution.turnCutOff).toBeUndefined();

    // Clearing while a turn is open also marks turnCutOff and counts the new session.
    driver.last.emit({ type: 'turn_started', turnId: 't-2', data: { trigger: 'prompt' } });
    await vi.waitFor(() => expect(getAgentRuntime('helper-1')?.getState()).toBe('running'));
    await getAgentRuntime('helper-1')!.clearContext();
    await evalStore.flush();
    expect((await evalStore.read('helper-1'))?.execution).toMatchObject({ runCount: 3, turnCutOff: true });
  });

  it('does not touch helper evals for a non-helper agent sleeping or clearing context', async () => {
    const spyTurn = vi.spyOn(evalStore, 'turnCutOff');
    const spyClear = vi.spyOn(evalStore, 'contextCleared');
    const driver = new FakeChatDriver();
    registerChatDriver(driver);
    expect(await tryStartChatAgent({ ...params, agentId: 'agent-1' }, provider, undefined, {
      id: 'agent-1', name: 'plain', color: 'blue', createdAt: '2026-12-10T00:00:00.000Z',
    })).toBe('chat');
    driver.last.emit({ type: 'turn_started', turnId: 't-1', data: { trigger: 'prompt' } });
    await vi.waitFor(() => expect(getAgentRuntime('agent-1')?.getState()).toBe('running'));
    await getAgentRuntime('agent-1')!.clearContext();
    await stopAllChatAgents();
    expect(spyTurn).not.toHaveBeenCalled();
    expect(spyClear).not.toHaveBeenCalled();
  });
});
