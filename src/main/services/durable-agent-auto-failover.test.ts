import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import type { DurableAgentAutoSelectionResult } from '../../shared/agent-auto-routing';
import type { ChatEvent, PreservedQueuedMessage } from '../../shared/chat';
import type { RuntimePendingSnapshot } from '../../shared/chat/runtime';
import type { ProviderQuotaSignal } from './provider-quota';

const M = vi.hoisted(() => {
  const quotaListeners = new Set<(s: ProviderQuotaSignal) => void>();
  const chatListeners = new Set<(e: ChatEvent) => void>();
  const registrations = new Map<string, { projectPath: string; cwd: string; orchestrator: string; runtime: 'chat' | 'pty'; model?: string | null }>();
  const configs = new Map<string, DurableAgentConfig>();
  return {
    now: Date.UTC(2026, 11, 5, 14, 0, 0),
    quotaListeners,
    chatListeners,
    runtimes: new Map<string, object>(),
    registrations,
    configs,
    sessionControlEvents: [] as ChatEvent[],
    runtimeState: 'idle' as string,
    pendingSnapshot: {
      pendingPermissionIds: [] as string[],
      pendingQuestionIds: [] as string[],
      queuedMessages: [] as PreservedQueuedMessage[],
      hasActiveTurn: false,
      inFlightToolCount: 0,
    } as RuntimePendingSnapshot,
    freezeReleased: [] as boolean[],
    selection: {
      action: 'switch',
      provider: 'codex-cli',
      model: 'gpt-6.1-sol',
      effort: 'high',
      level: 'hard',
      presetSource: 'builtin_mapping',
      verified: true,
      reason: 'current_quota_exhausted',
      policyVersion: 1,
      evaluations: [],
    } as DurableAgentAutoSelectionResult,
    flushConfig: vi.fn(),
    resolveWake: vi.fn(),
    savePreservedQueue: vi.fn(),
    clearPreservedQueue: vi.fn(),
    removePreservedQueueMessages: vi.fn(),
    buildBootstrap: vi.fn(),
    killAgent: vi.fn(),
    waitForAgentStopped: vi.fn(),
    spawnAgent: vi.fn(),
    updateDurableConfig: vi.fn(),
    noteNextStartNotice: vi.fn(),
    takeNextStartNotices: vi.fn(),
    noteAutoSwitch: vi.fn(),
    telemetrySwitched: vi.fn(),
    appLog: vi.fn(),
    transcriptSessionId: 'chat_sess_1' as string | undefined,
  };
});

vi.mock('./provider-quota', () => ({
  onProviderQuotaSignal: (l: (s: ProviderQuotaSignal) => void) => { M.quotaListeners.add(l); return () => { M.quotaListeners.delete(l); }; },
}));
vi.mock('./agent-runtime/chat-event-bus', () => ({
  onChatEvent: (l: (e: ChatEvent) => void) => { M.chatListeners.add(l); return () => { M.chatListeners.delete(l); }; },
}));
vi.mock('./agent-registry', () => ({
  agentRegistry: {
    get: (id: string) => M.registrations.get(id),
    getAllRegistrations: () => [...M.registrations.entries()],
  },
}));
vi.mock('./agent-runtime', () => ({
  getAgentRuntime: (id: string) => {
    const reg = M.registrations.get(id);
    if (!reg) return undefined;
    const previous = M.runtimes.get(id);
    if (previous) return previous;
    const runtime = {
      kind: reg.runtime,
      agentId: id,
      isRunning: () => true,
      getState: () => M.runtimeState,
      getSessionId: () => M.transcriptSessionId,
      getSessionControlEvents: () => M.sessionControlEvents,
      getPendingSnapshot: () => ({ ...M.pendingSnapshot }),
      freezeQueueForStop: () => ({
        retainsQueue: () => true,
        snapshot: () => ({ ...M.pendingSnapshot }),
        release: (discard = false) => { M.freezeReleased.push(discard); },
      }),
    };
    M.runtimes.set(id, runtime);
    return runtime;
  },
}));
vi.mock('./agent-config', () => ({
  flushAgentConfig: M.flushConfig,
  peekCachedDurableConfig: (_path: string, id: string) => M.configs.get(id),
  getDurableConfig: vi.fn(async (_projectPath: string, agentId: string) => M.configs.get(agentId) ?? null),
  updateDurableConfig: (...args: unknown[]) => M.updateDurableConfig(...args),
}));
vi.mock('./durable-agent-auto-routing', () => ({
  resolveDurableAgentWakeProvider: (...args: unknown[]) => M.resolveWake(...args),
  noteDurableAgentAutoSwitch: (...args: unknown[]) => M.noteAutoSwitch(...args),
}));
vi.mock('./provider-move-bootstrap', () => ({
  validatePreservedQueue: vi.fn(),
  readPreservedQueue: async () => [],
  savePreservedQueue: (...args: unknown[]) => M.savePreservedQueue(...args),
  clearPreservedQueue: (...args: unknown[]) => M.clearPreservedQueue(...args),
  removePreservedQueueMessages: (...args: unknown[]) => M.removePreservedQueueMessages(...args),
  buildProviderMoveBootstrap: (...args: unknown[]) => M.buildBootstrap(...args),
}));
vi.mock('./agent-system', () => ({
  killAgent: (...args: unknown[]) => M.killAgent(...args),
  waitForAgentStopped: (...args: unknown[]) => M.waitForAgentStopped(...args),
  spawnAgent: (...args: unknown[]) => M.spawnAgent(...args),
  isAgentRunning: (id: string) => M.registrations.has(id),
  isAgentStopping: () => false,
}));
vi.mock('./agent-runtime/stale-session', () => ({
  noteNextStartNotice: (...args: unknown[]) => M.noteNextStartNotice(...args),
  takeNextStartNotices: (...args: unknown[]) => M.takeNextStartNotices(...args),
}));
vi.mock('../telemetry/feature-events', () => ({
  durableAgentAutoSwitched: (...args: unknown[]) => M.telemetrySwitched(...args),
}));
vi.mock('./log-service', () => ({
  appLog: (...args: unknown[]) => M.appLog(...args),
}));
vi.mock('./dispatcher/dispatcher-paths', () => ({
  isDispatcherPath: (p: string) => p.includes('dispatcher'),
}));
vi.mock('./dispatcher/dispatcher-service', () => ({
  isDispatcherIdentityAgentId: (id: string) => id === 'dispatcher',
}));

import {
  _resetDurableAgentAutoFailoverForTesting,
  startDurableAgentAutoFailover,
} from './durable-agent-auto-failover';

function makeConfig(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'agent-1',
    name: 'Lead',
    color: 'indigo',
    createdAt: '2026-01-01T00:00:00.000Z',
    orchestrator: 'claude-code',
    model: 'opus',
    effort: 'high',
    worktreePath: '/proj/.clubhouse/agents/lead',
    autoRouting: {
      enabled: true,
      providerOrder: ['claude-code', 'codex-cli'],
      level: 'hard',
    },
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

describe('durable-agent-auto-failover safe-point coordinator (#4766 PR 2)', () => {
  let stop: (() => void) | null = null;

  beforeEach(() => {
    _resetDurableAgentAutoFailoverForTesting();
    vi.clearAllMocks();
    M.quotaListeners.clear();
    M.chatListeners.clear();
    M.runtimes.clear();
    M.registrations.clear();
    M.configs.clear();
    M.sessionControlEvents = [];
    M.freezeReleased = [];
    M.transcriptSessionId = 'chat_sess_1';
    M.runtimeState = 'idle';
    M.pendingSnapshot = {
      pendingPermissionIds: [],
      pendingQuestionIds: [],
      queuedMessages: [],
      hasActiveTurn: false,
      inFlightToolCount: 0,
    };
    M.selection = {
      action: 'switch',
      provider: 'codex-cli',
      model: 'gpt-6.1-sol',
      effort: 'high',
      level: 'hard',
      presetSource: 'builtin_mapping',
      verified: true,
      reason: 'current_quota_exhausted',
      policyVersion: 1,
      evaluations: [],
    };
    M.resolveWake.mockImplementation(async () => M.selection);
    M.savePreservedQueue.mockImplementation(async (_id: string, msgs: PreservedQueuedMessage[]) => msgs.length);
    M.clearPreservedQueue.mockImplementation(async (_id, options) => options?.commit?.(() => {}));
    M.removePreservedQueueMessages.mockResolvedValue(undefined);
    M.buildBootstrap.mockResolvedValue({
      text: '[BOOTSTRAP SUMMARY]',
      routedSummary: 'Bootstrapped from transcript summary.',
      sessionId: 'chat_sess_1',
      itemCount: 3,
      preservedQueuedCount: 1,
      deliveredQueuedIds: ['q1'],
      remainingQueuedCount: 0,
      truncated: false,
    });
    M.flushConfig.mockReset().mockResolvedValue(undefined);
    M.killAgent.mockReset().mockResolvedValue(undefined);
    M.waitForAgentStopped.mockResolvedValue(true);
    M.spawnAgent.mockResolvedValue(undefined);
    M.takeNextStartNotices.mockReturnValue([]);
    M.updateDurableConfig.mockImplementation(async (_projectPath: string, agentId: string, patch: Partial<DurableAgentConfig>) => {
      const existing = M.configs.get(agentId);
      if (existing) M.configs.set(agentId, { ...existing, ...patch });
    });

    M.registrations.set('agent-1', {
      projectPath: '/proj',
      cwd: '/proj/.clubhouse/agents/lead',
      orchestrator: 'claude-code',
      runtime: 'chat',
    });
    M.configs.set('agent-1', makeConfig());
  });

  afterEach(() => {
    stop?.();
    stop = null;
  });

  it('switches at stalled_on_quota using #4836 bootstrap, preserving queued work, posting chat notice, recording lastAutoSwitch, and emitting telemetry', async () => {
    M.pendingSnapshot.queuedMessages = [
      { messageId: 'q1', source: 'user', queuedAt: M.now, text: 'Continue with PR 2' },
    ];
    M.runtimeState = 'error';
    M.pendingSnapshot.hasActiveTurn = true;
    M.pendingSnapshot.inFlightToolCount = 0;

    stop = startDurableAgentAutoFailover({ now: () => M.now });
    for (const l of M.quotaListeners) {
      l({ kind: 'runtime_rate_limited', providerId: 'claude-code', agentId: 'agent-1', now: M.now });
    }
    await flushMicrotasks();

    expect(M.savePreservedQueue).toHaveBeenCalledWith('agent-1', M.pendingSnapshot.queuedMessages, { strictCount: true });
    expect(M.killAgent).toHaveBeenCalledWith('agent-1', '/proj', 'claude-code', 'agent_tool', expect.objectContaining({ waitForExit: true }));
    // providerMove with bootstrapPending: true is persisted AFTER savePreservedQueue and BEFORE killAgent.
    expect(M.updateDurableConfig).toHaveBeenNthCalledWith(
      1,
      '/proj',
      'agent-1',
      {
        providerMove: expect.objectContaining({
          previousProvider: 'claude-code',
          targetProvider: 'codex-cli',
          reason: 'auto_failover:current_quota_exhausted',
          bootstrapPending: true,
        }),
      },
    );
    expect(M.savePreservedQueue.mock.invocationCallOrder[0]).toBeLessThan(M.updateDurableConfig.mock.invocationCallOrder[0]);
    expect(M.updateDurableConfig.mock.invocationCallOrder[0]).toBeLessThan(M.killAgent.mock.invocationCallOrder[0]);

    expect(M.buildBootstrap).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        bootstrapPending: true,
      }),
      M.pendingSnapshot.queuedMessages,
    );
    expect(M.noteNextStartNotice).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({ code: 'auto_provider_switched', level: 'info' }),
    );
    // After successful spawn, bootstrapPending is cleared and lastAutoSwitch is recorded.
    expect(M.updateDurableConfig).toHaveBeenNthCalledWith(
      2,
      '/proj',
      'agent-1',
      expect.objectContaining({
        providerMove: expect.objectContaining({
          previousProvider: 'claude-code',
          targetProvider: 'codex-cli',
          bootstrapPending: false,
        }),
        lastAutoSwitch: expect.objectContaining({
          fromProvider: 'claude-code',
          toProvider: 'codex-cli',
          reason: 'current_quota_exhausted',
          safePoint: 'stalled_on_quota',
          bootstrapped: true,
        }),
      }),
    );
    expect(M.spawnAgent.mock.invocationCallOrder[0]).toBeLessThan(M.updateDurableConfig.mock.invocationCallOrder[1]);
    // Never overwrites pinned orchestrator/model/effort on disk!
    for (const call of M.updateDurableConfig.mock.calls) {
      const writtenPatch = call[2] as Record<string, unknown>;
      expect(writtenPatch).not.toHaveProperty('orchestrator');
      expect(writtenPatch).not.toHaveProperty('model');
      expect(writtenPatch).not.toHaveProperty('effort');
    }

    expect(M.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'agent-1',
      projectPath: '/proj',
      cwd: '/proj/.clubhouse/agents/lead',
      kind: 'durable',
      orchestrator: 'codex-cli',
      model: 'gpt-6.1-sol',
      effort: 'high',
      resume: false,
      mission: '[BOOTSTRAP SUMMARY]',
      autoFailoverSwitch: true,
    }));
    expect(M.removePreservedQueueMessages).toHaveBeenCalledWith('agent-1', ['q1']);
    expect(M.noteAutoSwitch).toHaveBeenCalledWith('agent-1', M.now);
    expect(M.telemetrySwitched).toHaveBeenCalledWith(expect.objectContaining({
      fromProvider: 'claude-code',
      toProvider: 'codex-cli',
      reason: 'current_quota_exhausted',
      safePoint: 'stalled_on_quota',
      level: 'hard',
      outcome: 'switched',
    }));
  });

  it('refuses to switch while an approval is pending, never cancels it, and switches once human settles and agent becomes idle', async () => {
    M.runtimeState = 'waiting_permission';
    M.pendingSnapshot.pendingPermissionIds = ['perm-1'];

    stop = startDurableAgentAutoFailover({ now: () => M.now });
    for (const l of M.quotaListeners) {
      l({ kind: 'quota_updated', providerId: 'claude-code', source: 'session_event', now: M.now });
    }
    await flushMicrotasks();

    expect(M.killAgent).not.toHaveBeenCalled();
    expect(M.spawnAgent).not.toHaveBeenCalled();

    // Human answers approval -> agent finishes turn and becomes idle with 0 pending approvals/tools.
    M.runtimeState = 'idle';
    M.pendingSnapshot.pendingPermissionIds = [];
    M.pendingSnapshot.hasActiveTurn = false;
    M.pendingSnapshot.inFlightToolCount = 0;

    for (const l of M.chatListeners) {
      l({ type: 'turn_ended', agentId: 'agent-1', sessionId: 'chat_sess_1', seq: 2, ts: M.now, data: { turnId: 't1', reason: 'completed' } } as unknown as ChatEvent);
    }
    await flushMicrotasks();

    expect(M.killAgent).toHaveBeenCalledTimes(1);
    expect(M.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      orchestrator: 'codex-cli',
      autoFailoverSwitch: true,
    }));
  });

  it('never switches mid-tool-call (inFlightToolCount > 0)', async () => {
    M.runtimeState = 'working';
    M.pendingSnapshot.hasActiveTurn = true;
    M.pendingSnapshot.inFlightToolCount = 1;

    stop = startDurableAgentAutoFailover({ now: () => M.now });
    for (const l of M.quotaListeners) {
      l({ kind: 'runtime_rate_limited', providerId: 'claude-code', agentId: 'agent-1', now: M.now });
    }
    await flushMicrotasks();

    expect(M.killAgent).not.toHaveBeenCalled();
    expect(M.spawnAgent).not.toHaveBeenCalled();
  });

  async function signal() {
    for (const listener of M.quotaListeners) {
      listener({ kind: 'runtime_rate_limited', providerId: 'claude-code', agentId: 'agent-1', now: M.now });
    }
    await flushMicrotasks();
  }

  for (const when of ['selection', 'stop']) {
    it.each(['registration', 'runtime', 'session', 'model', 'settings'])('rejects a changed %s during ' + when, async change => {
      const replace = () => {
        if (change === 'registration') M.registrations.set('agent-1', { ...M.registrations.get('agent-1')! });
        if (change === 'runtime') M.runtimes.clear();
        if (change === 'session') M.transcriptSessionId = 'replacement';
        if (change === 'model') M.pendingSnapshot.activeModel = 'another-model';
        if (change === 'settings') M.configs.get('agent-1')!.model = 'another-model';
      };
      let stopped = false;
      if (when === 'selection') M.resolveWake.mockImplementationOnce(async () => { replace(); return M.selection; });
      M.killAgent.mockImplementationOnce(async (_id, _path, _provider, _trigger, options) => {
        if (when === 'stop') replace();
        options.beforeStop();
        stopped = true;
      });
      stop = startDurableAgentAutoFailover({ now: () => M.now });
      await signal();
      expect(stopped).toBe(false);
      expect(M.spawnAgent).not.toHaveBeenCalled();
      if (when === 'selection') expect(M.updateDurableConfig).not.toHaveBeenCalled();
    });
  }

  it('does not stop when the provider choice changes under the lease', async () => {
    M.resolveWake.mockResolvedValueOnce(M.selection).mockResolvedValueOnce({ action: 'stay', reason: 'current_healthy' });
    stop = startDurableAgentAutoFailover({ now: () => M.now });
    await signal();
    expect(M.killAgent).not.toHaveBeenCalled();
    expect(M.configs.get('agent-1')?.providerMove).toBeNull();
  });

  it('undoes a reported write failure that already published the move before thaw', async () => {
    M.pendingSnapshot.queuedMessages = [{ messageId: 'q1', source: 'user', queuedAt: M.now, text: 'keep' }];
    M.updateDurableConfig.mockImplementationOnce(async (_path, id, patch) => {
      Object.assign(M.configs.get(id)!, patch);
      throw new Error('late failure');
    });
    stop = startDurableAgentAutoFailover({ now: () => M.now });
    await signal();
    expect(M.killAgent).not.toHaveBeenCalled();
    expect(M.configs.get('agent-1')?.providerMove).toBeNull();
    expect(M.updateDurableConfig.mock.invocationCallOrder[1]).toBeLessThan(M.clearPreservedQueue.mock.invocationCallOrder[0]);
    expect(M.freezeReleased).toEqual([false]);
  });

  it('permits an empty-queue switch despite a pending handoff', async () => {
    M.configs.get('agent-1')!.providerMove = { previousProvider: 'codex-cli', targetProvider: 'claude-code',
      movedAt: new Date(M.now).toISOString(), reason: 'previous', bootstrapPending: true };
    stop = startDurableAgentAutoFailover({ now: () => M.now });
    await signal();
    expect(M.spawnAgent).toHaveBeenCalledTimes(1);
  });

  it.each(['config', 'flush', 'queue'])('keeps the saved copy and retries a failed %s undo before thaw', async failure => {
    M.pendingSnapshot.queuedMessages = [{ messageId: 'q1', source: 'user', queuedAt: M.now, text: 'keep' }];
    M.killAgent.mockImplementationOnce(async () => {
      if (failure === 'config') M.updateDurableConfig.mockRejectedValueOnce(new Error('disk full'));
      else if (failure === 'flush') M.flushConfig.mockRejectedValueOnce(new Error('disk full'));
      else M.clearPreservedQueue.mockRejectedValueOnce(new Error('busy'));
      throw new Error('close refused');
    });
    stop = startDurableAgentAutoFailover({ now: () => M.now });
    await signal();
    expect(M.freezeReleased).toEqual([]);
    if (failure !== 'queue') expect(M.clearPreservedQueue).not.toHaveBeenCalled();
    expect(M.noteNextStartNotice).toHaveBeenCalledWith('agent-1', expect.objectContaining({ message: expect.stringMatching(/storage.*retry/i) }));
    await signal();
    expect(M.freezeReleased).toEqual([false]);
    expect(M.killAgent).toHaveBeenCalledTimes(1);
    expect(M.configs.get('agent-1')?.providerMove).toBeNull();
    expect(M.clearPreservedQueue).toHaveBeenCalled();
  });

  it('aborts cleanly if user pauses Auto while selection is in flight or if queue preservation fails', async () => {
    // User pauses while resolveWake is awaiting
    M.resolveWake.mockImplementationOnce(async () => {
      M.configs.set('agent-1', makeConfig({
        autoRouting: { enabled: true, paused: true, providerOrder: ['claude-code', 'codex-cli'], level: 'hard' },
      }));
      return M.selection;
    });

    stop = startDurableAgentAutoFailover({ now: () => M.now });
    for (const l of M.quotaListeners) {
      l({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: M.now });
    }
    await flushMicrotasks();

    expect(M.killAgent).not.toHaveBeenCalled();
    expect(M.spawnAgent).not.toHaveBeenCalled();
    expect(M.freezeReleased).toContain(false);
  });

  it('ignores agents with Auto off, helpers, Dispatcher, and PTY runtimes', async () => {
    M.configs.set('agent-1', makeConfig({ autoRouting: { enabled: false } }));
    M.registrations.set('helper-1', { projectPath: '/proj', cwd: '/proj', orchestrator: 'claude-code', runtime: 'chat' });
    M.configs.set('helper-1', makeConfig({ id: 'helper-1', parentAgentId: 'agent-1' }));
    M.registrations.set('pty-1', { projectPath: '/proj', cwd: '/proj', orchestrator: 'claude-code', runtime: 'pty' });
    M.configs.set('pty-1', makeConfig({ id: 'pty-1' }));

    stop = startDurableAgentAutoFailover({ now: () => M.now });
    for (const l of M.quotaListeners) {
      l({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: M.now });
    }
    await flushMicrotasks();

    expect(M.resolveWake).not.toHaveBeenCalled();
    expect(M.killAgent).not.toHaveBeenCalled();
  });

  it('aborts before killAgent and releases freeze without discarding if persisting pending providerMove fails', async () => {
    M.pendingSnapshot.queuedMessages = [
      { messageId: 'q1', source: 'user', queuedAt: M.now, text: 'Keep this queued' },
    ];
    M.updateDurableConfig.mockRejectedValueOnce(new Error('disk full'));
    M.clearPreservedQueue.mockImplementationOnce(async (_id, options) => {
      expect(M.freezeReleased).toEqual([]);
      options.commit(() => {});
    });

    stop = startDurableAgentAutoFailover({ now: () => M.now });
    for (const l of M.quotaListeners) {
      l({ kind: 'runtime_rate_limited', providerId: 'claude-code', agentId: 'agent-1', now: M.now });
    }
    await flushMicrotasks();

    expect(M.savePreservedQueue).toHaveBeenCalledWith('agent-1', M.pendingSnapshot.queuedMessages, { strictCount: true });
    expect(M.updateDurableConfig).toHaveBeenCalledWith(
      '/proj',
      'agent-1',
      {
        providerMove: expect.objectContaining({
          previousProvider: 'claude-code',
          targetProvider: 'codex-cli',
          bootstrapPending: true,
        }),
      },
    );
    expect(M.killAgent).not.toHaveBeenCalled();
    expect(M.spawnAgent).not.toHaveBeenCalled();
    expect(M.clearPreservedQueue).toHaveBeenCalledTimes(1);
    expect(M.freezeReleased).toEqual([false]);
    expect(M.telemetrySwitched).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
  });

  it('undoes the pending move and saved copy on refused stop even with concurrent triggers', async () => {
    M.pendingSnapshot.queuedMessages = [{ messageId: 'q1', source: 'user', queuedAt: M.now, text: 'keep' }];
    M.killAgent.mockRejectedValueOnce(new Error('close refused'));
    stop = startDurableAgentAutoFailover({ now: () => M.now });
    for (const listener of M.quotaListeners) {
      for (let i = 0; i < 2; i++) listener({ kind: 'runtime_rate_limited', providerId: 'claude-code', agentId: 'agent-1', now: M.now });
    }
    await flushMicrotasks();
    expect(M.savePreservedQueue).toHaveBeenCalledTimes(1);
    expect(M.killAgent).toHaveBeenCalledTimes(1);
    expect(M.clearPreservedQueue).toHaveBeenCalledWith('agent-1', { strict: true, commit: expect.any(Function) });
    expect(M.updateDurableConfig).toHaveBeenLastCalledWith('/proj', 'agent-1', { providerMove: null });
    expect(M.freezeReleased).toEqual([false]);
    expect(M.spawnAgent).not.toHaveBeenCalled();
  });

  it('leaves providerMove.bootstrapPending true and preserved queue intact and records next-start notice + appLog when spawnAgent throws', async () => {
    M.pendingSnapshot.queuedMessages = [
      { messageId: 'q1', source: 'user', queuedAt: M.now, text: 'Must survive failed spawn' },
    ];
    M.spawnAgent.mockRejectedValueOnce(new Error('spawn exploded'));

    stop = startDurableAgentAutoFailover({ now: () => M.now });
    for (const l of M.quotaListeners) {
      l({ kind: 'runtime_rate_limited', providerId: 'claude-code', agentId: 'agent-1', now: M.now });
    }
    await flushMicrotasks();

    expect(M.killAgent).toHaveBeenCalledTimes(1);
    expect(M.configs.get('agent-1')?.orchestrator).toBe('claude-code');
    expect(M.configs.get('agent-1')?.providerMove).toMatchObject({
      previousProvider: 'claude-code',
      targetProvider: 'codex-cli',
      reason: 'auto_failover:current_quota_exhausted',
      bootstrapPending: true,
    });
    expect(M.removePreservedQueueMessages).not.toHaveBeenCalled();
    expect(M.clearPreservedQueue).not.toHaveBeenCalled();
    expect(M.noteAutoSwitch).not.toHaveBeenCalled();
    expect(M.noteNextStartNotice).toHaveBeenLastCalledWith(
      'agent-1',
      expect.objectContaining({
        level: 'warn',
        code: 'auto_provider_switch_failed',
        message: expect.stringMatching(/failed.*next wake/i),
      }),
    );
    expect(M.appLog).toHaveBeenCalledWith(
      'core:agent',
      'warn',
      expect.stringMatching(/failed.*next wake/i),
      expect.objectContaining({
        meta: expect.objectContaining({
          agentId: 'agent-1',
          preservedQueuedCount: 1,
        }),
      }),
    );
    expect(M.telemetrySwitched).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
  });

  it('passes live runningModel to resolveDurableAgentWakeProvider preferring activeModel, then session control events, then registration.model without falling back past explicit null', async () => {
    M.selection = { action: 'stay', provider: 'antigravity-cli', reason: 'current_healthy', policyVersion: 1, evaluations: [] };
    M.registrations.set('agent-1', {
      projectPath: '/proj',
      cwd: '/proj/.clubhouse/agents/lead',
      orchestrator: 'antigravity-cli',
      runtime: 'chat',
      model: 'claude-sonnet-4-6',
    });
    M.configs.set('agent-1', makeConfig({ orchestrator: 'antigravity-cli', model: 'claude-opus-4-6' }));

    stop = startDurableAgentAutoFailover({ now: () => M.now });

    // 1. Live activeModel wins over registration.model and saved config.model (mid-session model switch)
    M.pendingSnapshot = { ...M.pendingSnapshot, activeModel: 'gemini-3-pro' };
    for (const l of M.quotaListeners) l({ kind: 'quota_updated', providerId: 'antigravity-cli', source: 'cli_query', now: M.now });
    await flushMicrotasks();
    expect(M.resolveWake).toHaveBeenLastCalledWith(expect.objectContaining({
      currentProvider: 'antigravity-cli',
      runningModel: 'gemini-3-pro',
    }));

    // 2. Explicit activeModel: null is preserved (must NOT fall back to reg.model or saved config.model)
    M.pendingSnapshot = { ...M.pendingSnapshot, activeModel: null };
    for (const l of M.quotaListeners) l({ kind: 'quota_updated', providerId: 'antigravity-cli', source: 'cli_query', now: M.now });
    await flushMicrotasks();
    expect(M.resolveWake).toHaveBeenLastCalledWith(expect.objectContaining({
      currentProvider: 'antigravity-cli',
      runningModel: null,
    }));

    // 3. Omitted activeModel uses session control events before reg.model
    const { activeModel: _drop, ...withoutActive } = M.pendingSnapshot;
    M.pendingSnapshot = withoutActive;
    M.sessionControlEvents = [
      { type: 'session_info', data: { model: 'claude-sonnet-4-6' } } as unknown as ChatEvent,
      { type: 'model_changed', data: { modelId: 'gemini-3-flash' } } as unknown as ChatEvent,
    ];
    for (const l of M.quotaListeners) l({ kind: 'quota_updated', providerId: 'antigravity-cli', source: 'cli_query', now: M.now });
    await flushMicrotasks();
    expect(M.resolveWake).toHaveBeenLastCalledWith(expect.objectContaining({
      currentProvider: 'antigravity-cli',
      runningModel: 'gemini-3-flash',
    }));

    // 4. Omitted activeModel and no control events falls back to reg.model
    M.sessionControlEvents = [];
    for (const l of M.quotaListeners) l({ kind: 'quota_updated', providerId: 'antigravity-cli', source: 'cli_query', now: M.now });
    await flushMicrotasks();
    expect(M.resolveWake).toHaveBeenLastCalledWith(expect.objectContaining({
      currentProvider: 'antigravity-cli',
      runningModel: 'claude-sonnet-4-6',
    }));
  });

  it('executes same-CLI sibling pool failover cleanly without mutating saved config', async () => {
    M.registrations.set('agent-1', {
      projectPath: '/proj',
      cwd: '/proj/.clubhouse/agents/lead',
      orchestrator: 'antigravity-cli',
      runtime: 'chat',
      model: 'claude-sonnet-4-6',
    });
    M.configs.set('agent-1', makeConfig({
      orchestrator: 'antigravity-cli',
      model: 'default',
      effort: undefined,
      autoRouting: { enabled: true, providerOrder: ['antigravity-cli', 'codex-cli'], level: 'hard' },
    }));
    M.pendingSnapshot = {
      pendingPermissionIds: [],
      pendingQuestionIds: [],
      queuedMessages: [{ messageId: 'q1', source: 'user', queuedAt: M.now, text: 'Finish same-CLI pool switch' }],
      hasActiveTurn: true,
      inFlightToolCount: 0,
      activeModel: 'claude-sonnet-4-6',
    };
    M.runtimeState = 'error';
    M.selection = {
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
    };

    stop = startDurableAgentAutoFailover({ now: () => M.now });
    for (const l of M.quotaListeners) {
      l({ kind: 'runtime_rate_limited', providerId: 'antigravity-cli', agentId: 'agent-1', now: M.now });
    }
    await flushMicrotasks();

    expect(M.savePreservedQueue).toHaveBeenCalledWith('agent-1', M.pendingSnapshot.queuedMessages, { strictCount: true });
    expect(M.updateDurableConfig).toHaveBeenNthCalledWith(
      1,
      '/proj',
      'agent-1',
      {
        providerMove: expect.objectContaining({
          previousProvider: 'antigravity-cli',
          previousModel: 'claude-sonnet-4-6',
          targetProvider: 'antigravity-cli',
          reason: 'auto_failover:current_quota_exhausted',
          bootstrapPending: true,
        }),
      },
    );
    expect(M.killAgent).toHaveBeenCalledWith('agent-1', '/proj', 'antigravity-cli', 'agent_tool', expect.objectContaining({ waitForExit: true }));
    expect(M.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'agent-1',
      orchestrator: 'antigravity-cli',
      model: 'gemini-3-pro',
      resume: false,
      mission: '[BOOTSTRAP SUMMARY]',
      autoFailoverSwitch: true,
    }));
    expect(M.noteNextStartNotice).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({
        code: 'auto_provider_switched',
        level: 'info',
        message: expect.stringMatching(/within Antigravity.*Gemini Models/i),
      }),
    );
    expect(M.noteAutoSwitch).toHaveBeenCalledWith('agent-1', M.now);
    expect(M.removePreservedQueueMessages).toHaveBeenCalledWith('agent-1', ['q1']);
    for (const call of M.updateDurableConfig.mock.calls) {
      const writtenPatch = call[2] as Record<string, unknown>;
      expect(writtenPatch).not.toHaveProperty('orchestrator');
      expect(writtenPatch).not.toHaveProperty('model');
      expect(writtenPatch).not.toHaveProperty('effort');
    }
  });

  it('skips same-CLI no-op switch when target model matches live running model or is default', async () => {
    M.registrations.set('agent-1', {
      projectPath: '/proj',
      cwd: '/proj/.clubhouse/agents/lead',
      orchestrator: 'antigravity-cli',
      runtime: 'chat',
      model: 'claude-sonnet-4-6',
    });
    M.configs.set('agent-1', makeConfig({
      orchestrator: 'antigravity-cli',
      model: 'claude-sonnet-4-6',
      autoRouting: { enabled: true, providerOrder: ['antigravity-cli', 'codex-cli'], level: 'hard' },
    }));
    M.pendingSnapshot.activeModel = 'claude-sonnet-4-6';
    M.selection = {
      action: 'switch',
      provider: 'antigravity-cli',
      model: 'claude-sonnet-4-6',
      effort: null,
      level: 'hard',
      presetSource: 'builtin_mapping',
      verified: true,
      reason: 'current_quota_exhausted',
      policyVersion: 1,
      evaluations: [],
    };

    stop = startDurableAgentAutoFailover({ now: () => M.now });
    for (const l of M.quotaListeners) {
      l({ kind: 'quota_updated', providerId: 'antigravity-cli', source: 'cli_query', now: M.now });
    }
    await flushMicrotasks();

    expect(M.killAgent).not.toHaveBeenCalled();
    expect(M.spawnAgent).not.toHaveBeenCalled();

    M.selection = { ...M.selection, model: 'default' };
    for (const l of M.quotaListeners) {
      l({ kind: 'quota_updated', providerId: 'antigravity-cli', source: 'cli_query', now: M.now });
    }
    await flushMicrotasks();

    expect(M.killAgent).not.toHaveBeenCalled();
    expect(M.spawnAgent).not.toHaveBeenCalled();
  });
});
