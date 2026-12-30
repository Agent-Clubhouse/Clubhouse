import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntime } from '../../shared/chat';
import type { OrchestratorProvider } from '../orchestrators';

const mocks = vi.hoisted(() => {
  const exitListeners = new Set<(agentId: string, exitCode: number) => void>();
  return {
    exitListeners,
    emitExit: (agentId: string, exitCode = 0) => {
      for (const listener of [...exitListeners]) listener(agentId, exitCode);
    },
    agentKillRequested: vi.fn(),
    onAgentExit: vi.fn((listener: (agentId: string, exitCode: number) => void) => {
      exitListeners.add(listener);
      return () => { exitListeners.delete(listener); };
    }),
    registryGet: vi.fn(),
    resolveOrchestrator: vi.fn(),
    untrackAgent: vi.fn(),
    isAgentRunning: vi.fn(),
    getAgentRuntime: vi.fn(),
    isChatAgent: vi.fn(),
    cancelChatStart: vi.fn(),
    noteKillRequest: vi.fn(),
    headlessIsHeadless: vi.fn(),
    headlessKill: vi.fn(),
    logFailure: vi.fn(),
    appLog: vi.fn(),
    ptyIsRunning: vi.fn(),
    ptyGracefulKill: vi.fn(),
    noteQuickAgentStop: vi.fn(),
    assertRemoteManagementAuthority: vi.fn(),
    sessionCaptureFor: vi.fn(),
  };
});

vi.mock('../telemetry/agent-telemetry', () => ({ agentKillRequested: mocks.agentKillRequested }));
vi.mock('./agent-exit-broadcast', () => ({ onAgentExit: mocks.onAgentExit }));
vi.mock('./agent-registry', () => ({
  agentRegistry: { get: mocks.registryGet },
  resolveOrchestrator: mocks.resolveOrchestrator,
  untrackAgent: mocks.untrackAgent,
}));
vi.mock('./agent-running', () => ({ isAgentRunning: mocks.isAgentRunning }));
vi.mock('./agent-runtime', () => ({
  getAgentRuntime: mocks.getAgentRuntime,
  isChatAgent: mocks.isChatAgent,
}));
vi.mock('./agent-runtime/chat-spawn', () => ({ cancelChatStart: mocks.cancelChatStart }));
vi.mock('./agent-runtime/sleep-reason', () => ({ noteKillRequest: mocks.noteKillRequest }));
vi.mock('./headless-manager', () => ({
  isHeadless: mocks.headlessIsHeadless,
  kill: mocks.headlessKill,
}));
vi.mock('./log-failure', () => ({ logFailure: mocks.logFailure }));
vi.mock('./log-service', () => ({ appLog: mocks.appLog }));
vi.mock('./pty-manager', () => ({
  isRunning: mocks.ptyIsRunning,
  gracefulKill: mocks.ptyGracefulKill,
}));
vi.mock('./quick-agent-events', () => ({ noteQuickAgentStop: mocks.noteQuickAgentStop }));
vi.mock('./remote-management-authority', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./remote-management-authority')>();
  return {
    ...actual,
    assertRemoteManagementAuthority: mocks.assertRemoteManagementAuthority,
  };
});
vi.mock('./session-capture-barrier', () => ({ sessionCaptureFor: mocks.sessionCaptureFor }));

import { killAgent, waitForAgentStopped } from './agent-stop';
import { RemoteManagementAuthorityError } from './remote-management-authority';

function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(count = 6): Promise<void> {
  for (let i = 0; i < count; i++) await Promise.resolve();
}

function makeChatRuntime(overrides: Partial<AgentRuntime> = {}) {
  const listeners = new Set<() => void>();
  const unsubSpy = vi.fn();
  const onExit = vi.fn((cb: () => void) => {
    listeners.add(cb);
    return () => {
      unsubSpy();
      listeners.delete(cb);
    };
  });
  const runtime = {
    onExit,
    stop: vi.fn(async () => {}),
    stopForRestart: vi.fn(async () => ({ exitConfirmed: true })),
    ...overrides,
  } as unknown as AgentRuntime;
  return {
    runtime,
    listeners,
    unsubSpy,
    emitExit: () => { for (const cb of [...listeners]) cb(); },
  };
}

describe('agent-stop', () => {
  beforeEach(() => {
    mocks.exitListeners.clear();
    mocks.onAgentExit.mockImplementation((listener: (agentId: string, exitCode: number) => void) => {
      mocks.exitListeners.add(listener);
      return () => { mocks.exitListeners.delete(listener); };
    });
    mocks.registryGet.mockReturnValue(undefined);
    mocks.resolveOrchestrator.mockResolvedValue({ getExitCommand: () => '/exit' } as OrchestratorProvider);
    mocks.isAgentRunning.mockReturnValue(false);
    mocks.getAgentRuntime.mockReturnValue(undefined);
    mocks.isChatAgent.mockReturnValue(false);
    mocks.cancelChatStart.mockResolvedValue(false);
    mocks.headlessIsHeadless.mockReturnValue(false);
    mocks.ptyIsRunning.mockReturnValue(false);
    mocks.sessionCaptureFor.mockReturnValue(undefined);
    mocks.assertRemoteManagementAuthority.mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    mocks.exitListeners.clear();
  });

  describe('waitForAgentStopped', () => {
    it('waits for PTY exit and session capture, clears timer on exit, and ignores exits from other agents', async () => {
      vi.useFakeTimers();
      mocks.ptyIsRunning.mockReturnValue(true);
      mocks.isAgentRunning.mockReturnValue(false);
      const capture = makeDeferred<void>();

      const pending = waitForAgentStopped('agent-1');
      let settled = false;
      void pending.then(() => { settled = true; });
      expect(mocks.exitListeners.size).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      // Exit for another agent must not resolve the wait
      mocks.emitExit('agent-other');
      await vi.advanceTimersByTimeAsync(100);
      expect(mocks.exitListeners.size).toBe(1);

      // Register capture for agent-1 only when agent-1 exits; timer must be cleared immediately
      mocks.sessionCaptureFor.mockImplementation((id: string) => (id === 'agent-1' ? capture.promise : undefined));
      mocks.emitExit('agent-1');
      expect(mocks.exitListeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      // Must remain unsettled until session capture resolves
      await flushMicrotasks();
      expect(settled).toBe(false);

      capture.resolve();
      expect(await pending).toBe(true);
      expect(mocks.appLog).toHaveBeenCalledWith(
        'core:agent',
        'info',
        'Agent exited after kill',
        expect.objectContaining({ meta: expect.objectContaining({ agentId: 'agent-1', sessionCaptured: true }) }),
      );
    });

    it('unsubscribes immediately without scheduling a timer when exit fires synchronously during subscribe', async () => {
      vi.useFakeTimers();
      mocks.ptyIsRunning.mockReturnValue(true);
      mocks.isAgentRunning.mockReturnValue(false);
      const off = vi.fn();
      mocks.onAgentExit.mockImplementation((listener: (agentId: string, exitCode: number) => void) => {
        listener('agent-sync', 0);
        return off;
      });

      expect(await waitForAgentStopped('agent-sync')).toBe(true);
      expect(off).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('times out after 12s if PTY never exits and returns false when agent is still running', async () => {
      vi.useFakeTimers();
      mocks.ptyIsRunning.mockReturnValue(true);
      mocks.isAgentRunning.mockReturnValue(true);

      const pending = waitForAgentStopped('agent-timeout');
      await vi.advanceTimersByTimeAsync(11_999);
      expect(mocks.exitListeners.size).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toBe(false);
      expect(mocks.exitListeners.size).toBe(0);
      expect(mocks.appLog).toHaveBeenCalledWith(
        'core:agent',
        'warn',
        'Timed out waiting for agent exit after kill',
        expect.objectContaining({ meta: expect.objectContaining({ agentId: 'agent-timeout', sessionCaptured: false }) }),
      );
    });

    it('drains chained session captures in sequence when PTY already exited', async () => {
      mocks.ptyIsRunning.mockReturnValue(false);
      mocks.isAgentRunning.mockReturnValue(false);
      const first = makeDeferred<void>();
      const second = makeDeferred<void>();
      let stage = 0;
      mocks.sessionCaptureFor.mockImplementation((id: string) => {
        if (id !== 'agent-done') return undefined;
        return stage === 0 ? first.promise : stage === 1 ? second.promise : undefined;
      });

      const pending = waitForAgentStopped('agent-done');
      let settled = false;
      void pending.then(() => { settled = true; });

      await flushMicrotasks();
      expect(settled).toBe(false);

      stage = 1;
      first.resolve();
      await flushMicrotasks();
      expect(settled).toBe(false);

      stage = 2;
      second.resolve();
      expect(await pending).toBe(true);
      expect(mocks.sessionCaptureFor).toHaveBeenCalledWith('agent-done');
      expect(mocks.onAgentExit).not.toHaveBeenCalled();
    });
  });

  describe('killAgent authorization & bookkeeping', () => {
    it('enforces remote authority and beforeStop before any logging, telemetry, or side effects', async () => {
      mocks.assertRemoteManagementAuthority.mockImplementation(() => { throw new RemoteManagementAuthorityError(); });
      await expect(killAgent('a1', '/proj')).rejects.toThrow(RemoteManagementAuthorityError);
      expect(mocks.appLog).not.toHaveBeenCalled();
      expect(mocks.agentKillRequested).not.toHaveBeenCalled();
      expect(mocks.noteKillRequest).not.toHaveBeenCalled();
      expect(mocks.noteQuickAgentStop).not.toHaveBeenCalled();

      mocks.assertRemoteManagementAuthority.mockImplementation(() => {});
      const denied = new Error('beforeStop denied');
      await expect(killAgent('a1', '/proj', undefined, 'user', { beforeStop: () => { throw denied; } })).rejects.toThrow(denied);
      expect(mocks.agentKillRequested).not.toHaveBeenCalled();
    });

    it('records telemetry, kill request omitting by key when absent, and skips noteQuickAgentStop for quickAutoExit or headless', async () => {
      await killAgent('a1', '/proj', 'claude-code', 'agent_tool', { by: 'Parent', waitForExit: true, exitCommand: '/bye' });
      expect(mocks.appLog).toHaveBeenCalledWith('core:agent', 'info', 'Killing agent', { meta: { agentId: 'a1', trigger: 'agent_tool', waitForExit: true } });
      expect(mocks.agentKillRequested).toHaveBeenCalledWith('a1', 'agent_tool');
      expect(mocks.noteKillRequest).toHaveBeenCalledWith('a1', { trigger: 'agent_tool', by: 'Parent' });
      expect(mocks.noteQuickAgentStop).toHaveBeenCalledWith('a1');

      mocks.noteQuickAgentStop.mockClear();
      mocks.noteKillRequest.mockClear();
      await killAgent('a2', '/proj', undefined, 'user', { quickAutoExit: true, exitCommand: '/exit' });
      expect(mocks.noteKillRequest).toHaveBeenCalledWith('a2', { trigger: 'user' });
      expect('by' in mocks.noteKillRequest.mock.calls[0][1]).toBe(false);
      expect(mocks.noteQuickAgentStop).not.toHaveBeenCalled();

      mocks.registryGet.mockReturnValue({ runtime: 'headless', projectPath: '/proj', orchestrator: 'claude-code' });
      await killAgent('a3', '/proj');
      expect(mocks.noteQuickAgentStop).not.toHaveBeenCalled();

      mocks.registryGet.mockReturnValue(undefined);
      mocks.headlessIsHeadless.mockReturnValue(true);
      await killAgent('a4', '/proj');
      expect(mocks.noteQuickAgentStop).not.toHaveBeenCalled();
    });
  });

  describe('killAgent chat-start cancellation', () => {
    it('short-circuits when cancelChatStart returns true and awaits session capture only if waitForExit is set', async () => {
      const capture = makeDeferred<void>();
      mocks.cancelChatStart.mockResolvedValue(true);
      mocks.sessionCaptureFor.mockReturnValue(capture.promise);

      await killAgent('c1', '/proj', undefined, 'user', { throwOnFailure: true, confirmRestartExit: true });
      expect(mocks.cancelChatStart).toHaveBeenCalledWith('c1', { throwOnFailure: true, confirmRestartExit: true });
      expect(mocks.sessionCaptureFor).not.toHaveBeenCalled();
      expect(mocks.ptyGracefulKill).not.toHaveBeenCalled();

      const waitPromise = killAgent('c1', '/proj', undefined, 'user', { waitForExit: true });
      let done = false;
      void waitPromise.then(() => { done = true; });
      await flushMicrotasks();
      expect(done).toBe(false);
      capture.resolve();
      await waitPromise;
      expect(mocks.sessionCaptureFor).toHaveBeenCalledWith('c1');
    });

    it('re-checks remote authority strictly after cancelChatStart resolves and before inspecting registry or orchestrator', async () => {
      let allow = true;
      mocks.assertRemoteManagementAuthority.mockImplementation(() => {
        if (!allow) throw new RemoteManagementAuthorityError();
      });
      mocks.cancelChatStart.mockImplementation(async () => {
        mocks.registryGet.mockClear();
        allow = false;
        return false;
      });

      await expect(killAgent('c2', '/proj')).rejects.toThrow(RemoteManagementAuthorityError);
      expect(mocks.cancelChatStart).toHaveBeenCalledTimes(1);
      expect(mocks.logFailure).toHaveBeenCalled();
      expect(mocks.registryGet).not.toHaveBeenCalled();
      expect(mocks.resolveOrchestrator).not.toHaveBeenCalled();
      expect(mocks.isChatAgent).not.toHaveBeenCalled();
      expect(mocks.ptyGracefulKill).not.toHaveBeenCalled();
    });
  });

  describe('killAgent chat runtime', () => {
    it('stops a chat runtime, waits for its original-instance exit AND pending session capture, unsubscribes once, and succeeds with throwOnFailure', async () => {
      vi.useFakeTimers();
      const { runtime, listeners, unsubSpy, emitExit } = makeChatRuntime();
      mocks.registryGet.mockReturnValue({ runtime: 'chat', projectPath: '/proj', orchestrator: 'claude-code' });
      mocks.getAgentRuntime.mockReturnValue(runtime);
      const stopDeferred = makeDeferred<void>();
      const captureDeferred = makeDeferred<void>();
      vi.mocked(runtime.stop).mockReturnValue(stopDeferred.promise);

      const pending = killAgent('chat-1', '/proj', undefined, 'user', { waitForExit: true, throwOnFailure: true });
      let settled = false;
      void pending.then(() => { settled = true; });
      await flushMicrotasks();
      expect(listeners.size).toBe(1);
      expect(runtime.stop).toHaveBeenCalledWith({ throwOnFailure: true });

      // Register pending session capture for chat-1 and fire exit twice
      mocks.sessionCaptureFor.mockImplementation((id: string) => (id === 'chat-1' ? captureDeferred.promise : undefined));
      emitExit();
      emitExit();
      stopDeferred.resolve();
      await flushMicrotasks();
      // Must wait for settleKill's session capture before resolving killAgent
      expect(settled).toBe(false);

      captureDeferred.resolve();
      await pending;
      expect(settled).toBe(true);
      expect(mocks.sessionCaptureFor).toHaveBeenCalledWith('chat-1');
      expect(listeners.size).toBe(0);
      expect(unsubSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('re-checks authority before stopping a chat runtime', async () => {
      const { runtime } = makeChatRuntime();
      let allow = true;
      mocks.registryGet.mockReturnValue({ runtime: 'chat', projectPath: '/proj', orchestrator: 'claude-code' });
      mocks.getAgentRuntime.mockImplementation(() => {
        allow = false;
        return runtime;
      });

      await expect(
        killAgent('chat-auth', '/proj', undefined, 'user', {
          beforeStop: () => { if (!allow) throw new Error('revoked before chat stop'); },
        }),
      ).rejects.toThrow('revoked before chat stop');
      expect(runtime.stop).not.toHaveBeenCalled();
    });

    it.each([true, false])('passes the live stop check through chat start and session close (throwOnFailure %s)', async loud => {
      const { runtime, listeners } = makeChatRuntime();
      const denial = new Error('check expired');
      let current = true;
      mocks.registryGet.mockReturnValue({ runtime: 'chat', projectPath: '/proj', orchestrator: 'claude-code' });
      mocks.getAgentRuntime.mockReturnValue(runtime);
      vi.mocked(runtime.stop).mockImplementation(async options => {
        current = false;
        options?.beforeStop?.();
      });
      await expect(killAgent('chat-guard', '/proj', undefined, 'user', {
        waitForExit: true, throwOnFailure: loud, beforeStop: () => { if (!current) throw denial; },
      })).rejects.toBe(denial);
      expect(mocks.cancelChatStart).toHaveBeenCalledWith('chat-guard', expect.objectContaining({ beforeStop: expect.any(Function) }));
      expect(listeners.size).toBe(0);
      expect(mocks.logFailure).toHaveBeenCalledWith('core:agent', expect.any(String),
        expect.objectContaining({ message: 'Agent stop failed' }), { agentId: 'chat-guard' });
    });

    it('detects chat agents via isChatAgent fallback, calls stop() without args by default, and cancels exit on error', async () => {
      const { runtime, listeners, unsubSpy } = makeChatRuntime();
      mocks.isChatAgent.mockReturnValue(true);
      mocks.getAgentRuntime.mockReturnValue(runtime);

      await killAgent('chat-default', '/proj');
      expect(runtime.stop).toHaveBeenCalledWith();

      vi.mocked(runtime.stop).mockRejectedValueOnce(new Error('stop boom'));
      await expect(
        killAgent('chat-2', '/proj', undefined, 'user', { waitForExit: true, throwOnFailure: true }),
      ).rejects.toThrow('stop boom');

      expect(runtime.stop).toHaveBeenLastCalledWith({ throwOnFailure: true });
      expect(listeners.size).toBe(0);
      expect(unsubSpy).toHaveBeenCalledTimes(1);
      expect(mocks.logFailure).toHaveBeenCalled();
    });

    it('handles confirmRestartExit confirmation and rejection for chat and non-chat providers', async () => {
      const { runtime } = makeChatRuntime();
      mocks.registryGet.mockReturnValue({ runtime: 'chat', projectPath: '/proj', orchestrator: 'claude-code' });
      mocks.getAgentRuntime.mockReturnValue(runtime);

      vi.mocked(runtime.stopForRestart!).mockResolvedValueOnce({ exitConfirmed: false });
      await expect(killAgent('chat-r', '/proj', undefined, 'user', { confirmRestartExit: true })).rejects.toThrow(
        'The agent process has not exited. Its queued messages are still held. Try Restart again.',
      );

      vi.mocked(runtime.stopForRestart!).mockResolvedValueOnce({ exitConfirmed: true });
      await expect(killAgent('chat-r', '/proj', undefined, 'user', { confirmRestartExit: true })).resolves.toBeUndefined();

      // Non-chat runtime cannot confirm restart exit
      mocks.registryGet.mockReturnValue({ runtime: 'pty', projectPath: '/proj', orchestrator: 'claude-code' });
      mocks.isChatAgent.mockReturnValue(false);
      await expect(killAgent('pty-r', '/proj', undefined, 'user', { confirmRestartExit: true })).rejects.toThrow(
        'This provider cannot confirm process exit for Restart. Its queued messages are still held.',
      );
    });

    it('throws on chat waitForExit timeout only when throwOnFailure is set', async () => {
      vi.useFakeTimers();
      const { runtime } = makeChatRuntime();
      mocks.isChatAgent.mockReturnValue(true);
      mocks.getAgentRuntime.mockReturnValue(runtime);

      const silent = killAgent('chat-t1', '/proj', undefined, 'user', { waitForExit: true });
      await vi.advanceTimersByTimeAsync(12_000);
      await expect(silent).resolves.toBeUndefined();
      expect(mocks.logFailure).not.toHaveBeenCalled();

      const loud = killAgent('chat-t2', '/proj', undefined, 'user', { waitForExit: true, throwOnFailure: true });
      const assertion = expect(loud).rejects.toThrow('Timed out waiting for agent exit');
      await vi.advanceTimersByTimeAsync(12_000);
      await assertion;
    });
  });

  describe('killAgent headless runtime', () => {
    it('untracks immediately before kill when not waiting for exit, even with throwOnFailure', async () => {
      const order: string[] = [];
      mocks.registryGet.mockReturnValue({ runtime: 'headless', projectPath: '/proj', orchestrator: 'claude-code' });
      mocks.headlessIsHeadless.mockReturnValue(true);
      mocks.untrackAgent.mockImplementation(() => { order.push('untrack'); });
      mocks.headlessKill.mockImplementation(() => { order.push('kill'); });

      await killAgent('h1', '/proj', undefined, 'user', { throwOnFailure: true });
      expect(order).toEqual(['untrack', 'kill']);
      expect(mocks.logFailure).not.toHaveBeenCalled();
    });

    it('re-checks authority inside headless branch before untracking or killing', async () => {
      let calls = 0;
      mocks.registryGet.mockReturnValue({ runtime: 'headless', projectPath: '/proj', orchestrator: 'claude-code' });
      mocks.headlessIsHeadless.mockReturnValue(true);

      await expect(
        killAgent('h-auth', '/proj', undefined, 'user', {
          beforeStop: () => { if (++calls === 3) throw new Error('revoked before headless kill'); },
        }),
      ).rejects.toThrow('revoked before headless kill');
      expect(mocks.untrackAgent).not.toHaveBeenCalled();
      expect(mocks.headlessKill).not.toHaveBeenCalled();
    });

    it('untracks only after exit when waitForExit is true and handles timeout with/without throwOnFailure', async () => {
      vi.useFakeTimers();
      mocks.registryGet.mockReturnValue(undefined);
      mocks.headlessIsHeadless.mockReturnValue(true);

      const pending = killAgent('h2', '/proj', undefined, 'user', { waitForExit: true });
      await flushMicrotasks();
      expect(mocks.headlessKill).toHaveBeenCalledWith('h2');
      expect(mocks.untrackAgent).not.toHaveBeenCalled();

      mocks.emitExit('h2');
      await pending;
      expect(mocks.untrackAgent).toHaveBeenCalledWith('h2');

      // Timeout without throwOnFailure does not untrack, throw, or logFailure
      mocks.untrackAgent.mockClear();
      mocks.logFailure.mockClear();
      const timedOut = killAgent('h3', '/proj', undefined, 'user', { waitForExit: true });
      await vi.advanceTimersByTimeAsync(12_000);
      await expect(timedOut).resolves.toBeUndefined();
      expect(mocks.untrackAgent).not.toHaveBeenCalled();
      expect(mocks.logFailure).not.toHaveBeenCalled();

      // Timeout with throwOnFailure throws and does not untrack
      const loud = killAgent('h4', '/proj', undefined, 'user', { waitForExit: true, throwOnFailure: true });
      const assertion = expect(loud).rejects.toThrow('Timed out waiting for agent exit');
      await vi.advanceTimersByTimeAsync(12_000);
      await assertion;
      expect(mocks.untrackAgent).not.toHaveBeenCalled();
    });
  });

  describe('killAgent PTY runtime & error handling', () => {
    it('resolves orchestrator exit command preferring tracked orchestrator, or uses explicit exitCommand override', async () => {
      mocks.registryGet.mockReturnValue({ runtime: 'pty', projectPath: '/proj', orchestrator: 'codex-cli' });
      mocks.resolveOrchestrator.mockResolvedValue({ getExitCommand: () => '/codex-exit' } as OrchestratorProvider);

      await killAgent('p1', '/proj', 'claude-code', 'user', { throwOnFailure: true });
      expect(mocks.resolveOrchestrator).toHaveBeenCalledWith('/proj', 'codex-cli');
      expect(mocks.ptyGracefulKill).toHaveBeenCalledWith('p1', '/codex-exit');
      expect(mocks.logFailure).not.toHaveBeenCalled();

      mocks.resolveOrchestrator.mockClear();
      await killAgent('p2', '/proj', 'claude-code', 'user', { exitCommand: 'exit' });
      expect(mocks.resolveOrchestrator).not.toHaveBeenCalled();
      expect(mocks.ptyGracefulKill).toHaveBeenCalledWith('p2', 'exit');
    });

    it('re-checks both beforeStop and remote management authority after resolveOrchestrator resolves before calling gracefulKill', async () => {
      let allowBeforeStop = true;
      mocks.resolveOrchestrator.mockImplementation(async () => {
        allowBeforeStop = false;
        return { getExitCommand: () => '/exit' } as OrchestratorProvider;
      });

      await expect(
        killAgent('p-auth-before', '/proj', undefined, 'user', {
          beforeStop: () => { if (!allowBeforeStop) throw new Error('revoked after resolve'); },
        }),
      ).rejects.toThrow('revoked after resolve');
      expect(mocks.resolveOrchestrator).toHaveBeenCalledTimes(1);
      expect(mocks.ptyGracefulKill).not.toHaveBeenCalled();

      // Distinct remote authority revocation without any beforeStop option
      let allowRemote = true;
      mocks.assertRemoteManagementAuthority.mockImplementation(() => {
        if (!allowRemote) throw new RemoteManagementAuthorityError();
      });
      mocks.resolveOrchestrator.mockClear();
      mocks.resolveOrchestrator.mockImplementation(async () => {
        allowRemote = false;
        return { getExitCommand: () => '/exit' } as OrchestratorProvider;
      });

      await expect(killAgent('p-auth-remote', '/proj')).rejects.toThrow(RemoteManagementAuthorityError);
      expect(mocks.resolveOrchestrator).toHaveBeenCalledTimes(1);
      expect(mocks.ptyGracefulKill).not.toHaveBeenCalled();
    });

    it('waits for PTY exit when waitForExit is true, succeeds with throwOnFailure, and throws on timeout', async () => {
      vi.useFakeTimers();
      mocks.ptyIsRunning.mockReturnValue(true);

      const pending = killAgent('p3', '/proj', undefined, 'user', { waitForExit: true, throwOnFailure: true, exitCommand: '/exit' });
      await flushMicrotasks();
      expect(mocks.ptyGracefulKill).toHaveBeenCalledWith('p3', '/exit');
      mocks.emitExit('p3');
      await pending;

      const silent = killAgent('p4', '/proj', undefined, 'user', { waitForExit: true, exitCommand: '/exit' });
      await vi.advanceTimersByTimeAsync(12_000);
      await expect(silent).resolves.toBeUndefined();
      expect(mocks.logFailure).not.toHaveBeenCalled();

      const loud = killAgent('p5', '/proj', undefined, 'user', { waitForExit: true, throwOnFailure: true, exitCommand: '/exit' });
      const assertion = expect(loud).rejects.toThrow('Timed out waiting for agent exit');
      await vi.advanceTimersByTimeAsync(12_000);
      await assertion;
    });

    it('swallows unexpected errors by default but rethrows when beforeStop, throwOnFailure, or RemoteManagementAuthorityError applies', async () => {
      mocks.resolveOrchestrator.mockRejectedValue(new Error('provider missing'));

      await expect(killAgent('p-err', '/proj')).resolves.toBeUndefined();
      expect(mocks.logFailure).toHaveBeenCalled();

      await expect(killAgent('p-err', '/proj', undefined, 'user', { throwOnFailure: true })).rejects.toThrow('provider missing');
      await expect(killAgent('p-err', '/proj', undefined, 'user', { beforeStop: () => {} })).rejects.toThrow('provider missing');
    });
  });
});
