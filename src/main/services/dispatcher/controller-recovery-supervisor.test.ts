import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type {
  AgentRuntime,
  ChatEvent,
  ChatEventDataMap,
  ChatPendingWorkDiagnostic,
  ChatSessionState,
  PreservedQueuedMessage,
  RuntimePendingSnapshot,
} from '../../../shared/chat';
import {
  CONTROLLER_RECOVERY_REASONS,
  controllerRecoveryReasonText,
  controllerRecoverySummary,
  isControllerRecoveryStatus,
  type ControllerRecoveryStatus,
} from '../../../shared/controller-recovery';

// Keep REAL dispatcher-clear-chat and REAL dispatcher-delivery (holdDispatcherDeliveries) unmocked
// so tests exercise the real serialization and mutation-boundary seams with fake lifecycle deps only.
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-config', () => ({
  getDurableConfig: async () => ({ id: 'ctrl_1', lastSessionId: 'saved-native', orchestrator: 'claude-code' }),
  quarantineSession: async () => true,
  updateSessionId: async () => undefined,
}));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: () => undefined }));
vi.mock('../agent-runtime/stale-session', () => ({ noteNextStartNotice: vi.fn() }));
vi.mock('../agent-system', () => ({
  isAgentRunning: () => false,
  killAgent: async () => undefined,
}));
vi.mock('../annex-permission-queue', () => ({ listPendingForAgent: () => [] }));
vi.mock('../clubhouse-mcp/dispatcher-gate', () => ({ isDispatcherAgent: () => false }));
vi.mock('../clubhouse-mcp/mcp-call-gate', () => ({ mcpCallAccess: () => 'open' }));
vi.mock('../clubhouse-mcp/ask-first', () => ({ askFirst: async () => ({ kind: 'asked', text: 'ask' }) }));
vi.mock('../clubhouse-mcp/grant-check', () => ({ decideGrant: () => ({ outcome: 'allow' }) }));
vi.mock('../clubhouse-mcp/tools/agent-lifecycle', () => ({ wakeWiredAgent: async () => ({ content: [{ type: 'text', text: '{}' }] }) }));
vi.mock('./dispatcher-news-inbox', () => ({ recordAgentMessage: () => undefined }));
vi.mock('./dispatcher-requests', () => ({
  getRequests: () => [],
  waitingRequests: () => ({ ids: [], started: 0 }),
  endWaitingRequests: () => 0,
}));
vi.mock('./dispatcher-service', () => ({
  defaultDispatcherOrchestrator: () => 'claude-code',
  getDispatcherAgentId: () => 'ctrl_1',
  getDispatcherChatAgentId: () => 'chat_1',
  getDispatcherPath: () => '/tmp/dispatcher-test',
  isDispatcherAgentId: (id: string) => id === 'ctrl_1',
  isDispatcherEnabled: () => true,
  isDispatcherIdentityAgentId: (id: string) => id === 'ctrl_1',
  prepareDispatcherSessionStart: async () => undefined,
  wakeDispatcherController: async () => undefined,
}));
vi.mock('./dispatcher-settings', () => ({ isDispatcherEnabled: () => true }));

import {
  _resetDispatcherDeliveryForTesting,
  holdDispatcherDeliveries,
} from '../clubhouse-mcp/tools/dispatcher-delivery';
import {
  _resetControllerRecoveryForTesting,
  CONTROLLER_NO_PROGRESS_MS,
  evaluateControllerNoProgress,
  getControllerRecoveryStatus,
  observeControllerProgressEvent,
  onControllerRecoveryChanged,
  RECOVERY_BACKOFF_BASE_MS,
  RECOVERY_RATE_LIMIT_MAX,
  RECOVERY_RATE_LIMIT_WINDOW_MS,
  requestOwnControllerRecovery,
  requestSelfControllerRecovery,
  setControllerRecoveryIdLookup,
  syncControllerWaitingObservation,
  type ControllerRecoveryDeps,
} from './controller-recovery-supervisor';

const CTRL_ID = 'ctrl_1';

interface FakeRuntimeOptions {
  kind?: 'chat' | 'pty';
  running?: boolean;
  state?: ChatSessionState;
  sessionId?: string;
  nativeSessionId?: string;
  turnState?: 'idle' | 'running' | 'unknown';
  hasPendingNonHeld?: boolean;
  pendingTurnsCount?: number;
  hasTurnId?: boolean;
  draining?: boolean;
  hasFreeze?: boolean;
  snapshot?: Partial<RuntimePendingSnapshot>;
  authoritativeQueueIds?: string[];
  onClearContext?: (guard?: () => void) => Promise<void>;
}

interface FakeRuntimeControl {
  runtime: AgentRuntime;
  releaseSpy: Mock<(discard?: boolean) => void>;
  addNoticeSpy: Mock<(notice: ChatEventDataMap['notice']) => Promise<void>>;
  clearContextSpy: Mock<(guard?: () => void) => Promise<void>>;
  setRunning: (next: boolean) => void;
  setState: (next: ChatSessionState) => void;
  setSessionId: (next: string) => void;
  setNativeSessionId: (next: string | undefined) => void;
  setHasTurnId: (next: boolean) => void;
  setSnapshot: (next: Partial<RuntimePendingSnapshot>) => void;
  setAuthoritativeQueueIds: (ids: string[] | undefined) => void;
  setPendingTurnsCount: (n: number) => void;
}

function makeFakeRuntime(opts: FakeRuntimeOptions = {}): FakeRuntimeControl {
  let running = opts.running ?? true;
  let state: ChatSessionState = opts.state ?? 'idle';
  let sessionId = opts.sessionId ?? 'sess_1';
  let nativeSessionId: string | undefined = opts.nativeSessionId ?? 'native_1';
  let hasTurnId = opts.hasTurnId ?? false;
  let swapping = false;
  let pendingTurnsCount = opts.pendingTurnsCount ?? 0;
  let authoritativeQueueIds = opts.authoritativeQueueIds;
  let snap: RuntimePendingSnapshot = {
    pendingPermissionIds: [],
    pendingQuestionIds: [],
    queuedMessages: [],
    hasActiveTurn: false,
    inFlightToolCount: 0,
    ...opts.snapshot,
  };

  const releaseSpy = vi.fn<(discard?: boolean) => void>();
  const addNoticeSpy = vi.fn<(notice: ChatEventDataMap['notice']) => Promise<void>>(async () => undefined);
  const clearContextSpy = vi.fn<(guard?: () => void) => Promise<void>>(async (guard?: () => void) => {
    if (opts.onClearContext) {
      await opts.onClearContext(guard);
      return;
    }
    guard?.();
    swapping = true;
    try {
      sessionId = `${sessionId}_next`;
      nativeSessionId = undefined;
      guard?.();
    } finally {
      swapping = false;
    }
  });

  const diag = (): ChatPendingWorkDiagnostic => ({
    state,
    hasTurnId,
    draining: opts.draining ?? false,
    queuedCount: snap.queuedMessages.length,
    pendingTurnsCount,
    driverId: 'fake',
  });

  const runtime = {
    kind: opts.kind ?? 'chat',
    agentId: CTRL_ID,
    isRunning: () => running,
    isSwappingSession: () => swapping,
    getState: () => state,
    getSessionId: () => sessionId,
    getNativeSessionId: () => nativeSessionId,
    getTurnState: () => opts.turnState ?? (state === 'idle' ? 'idle' : 'running'),
    hasPendingWork: (o?: { heldQueue?: boolean }) => {
      if (opts.hasPendingNonHeld) return true;
      if (pendingTurnsCount > 0 || snap.hasActiveTurn) return true;
      if (o?.heldQueue === false) return false;
      return snap.queuedMessages.length > 0;
    },
    getPendingWorkDiagnostic: diag,
    getPendingSnapshot: () => ({
      pendingPermissionIds: [...snap.pendingPermissionIds],
      pendingQuestionIds: [...snap.pendingQuestionIds],
      queuedMessages: snap.queuedMessages.map((m) => ({ ...m })),
      hasActiveTurn: snap.hasActiveTurn,
      inFlightToolCount: snap.inFlightToolCount,
    }),
    getQueueState: () => ({
      queuedMessageIds: authoritativeQueueIds ?? snap.queuedMessages.map((m) => m.messageId),
      queueStateSeq: 1,
      queueRemovalSupported: true,
    }),
    clearContext: clearContextSpy,
    addNotice: addNoticeSpy,
    ...(opts.hasFreeze !== false && {
      freezeQueueForStop: () => ({
        snapshot: () => runtime.getPendingSnapshot(),
        release: releaseSpy,
      }),
    }),
  } as unknown as AgentRuntime;

  return {
    runtime,
    releaseSpy,
    addNoticeSpy,
    clearContextSpy,
    setRunning: (next) => { running = next; },
    setState: (next) => { state = next; },
    setSessionId: (next) => { sessionId = next; },
    setNativeSessionId: (next) => { nativeSessionId = next; },
    setHasTurnId: (next) => { hasTurnId = next; },
    setSnapshot: (next) => { snap = { ...snap, ...next }; },
    setAuthoritativeQueueIds: (ids) => { authoritativeQueueIds = ids; },
    setPendingTurnsCount: (n) => { pendingTurnsCount = n; },
  };
}

function makeMsg(id: string, overrides: Partial<PreservedQueuedMessage> = {}): PreservedQueuedMessage {
  return {
    messageId: id,
    source: 'mcp',
    queuedAt: 1_700_000_000_000,
    text: `payload-${id}`,
    ...overrides,
  };
}

function chatEvent(type: ChatEvent['type'], data: unknown, agentId = CTRL_ID, sessionId = 'sess_1'): ChatEvent {
  return { agentId, sessionId, seq: 1, ts: 1_700_000_000_000, type, data } as ChatEvent;
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetControllerRecoveryForTesting();
  _resetDispatcherDeliveryForTesting();
  setControllerRecoveryIdLookup(() => CTRL_ID);
});

afterEach(() => {
  vi.useRealTimers();
  _resetControllerRecoveryForTesting();
  _resetDispatcherDeliveryForTesting();
  setControllerRecoveryIdLookup(null);
});

describe('real serialization seam with fake lifecycle only (no nested delivery hold deadlock) (#5187)', () => {
  it('completes stale-provider recovery through real holdDispatcherDeliveries + startDispatcherFresh without deadlock and serializes concurrent deliveries', async () => {
    const order: string[] = [];
    const fake = makeFakeRuntime({ running: true, nativeSessionId: 'old-native' });
    let running = true;
    let markStopEntered!: () => void;
    const stopEntered = new Promise<void>((resolve) => { markStopEntered = resolve; });
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
    const quarantine = vi.fn(async (_dir: string, _id: string, sid: string) => { order.push(`quarantine:${sid}`); });
    const wakeWork = vi.fn(async () => { order.push('wake_outside_hold'); });
    const noteNextStart = vi.fn((_id: string, notice: ChatEventDataMap['notice']) => { order.push(`note:${notice.message}`); });

    const recoveryPromise = requestOwnControllerRecovery({ trigger: 'self_request' }, {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake.runtime,
      isRunning: () => running,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      now: () => 1_700_000_000_000,
      newAttemptId: () => 'rec_stale_1',
      clearDeps: {
        verifyPolicy: async () => { order.push('verify_policy'); },
        runningProvider: () => (running ? 'claude-code' : undefined),
        savedProvider: async () => 'codex-cli',
        stopRunning: vi.fn(async () => {
          order.push('stop_enter');
          markStopEntered();
          await stopGate;
          running = false;
          fake.setRunning(false);
          order.push('stop_exit');
        }),
        quarantine,
        noteNextStart,
        wakeWork,
        addNotice: vi.fn(async () => undefined),
      },
    });

    // Wait until recovery is actively inside the REAL holdDispatcherDeliveries queue, then enqueue a concurrent delivery.
    await stopEntered;
    const concurrentDelivery = holdDispatcherDeliveries(CTRL_ID, async () => {
      order.push('concurrent_delivery');
    });

    releaseStop();
    const [result] = await Promise.all([recoveryPromise, concurrentDelivery]);

    expect(result.outcome).toBe('recovered');
    expect(result.status.phase).toBe('idle');
    // Concurrent delivery waited until stop+quarantine released the single hold; wakeWork ran outside the hold.
    expect(order.indexOf('stop_enter')).toBeGreaterThan(-1);
    expect(order.indexOf('quarantine:old-native')).toBeGreaterThan(order.indexOf('stop_exit'));
    expect(order.indexOf('concurrent_delivery')).toBeGreaterThan(order.indexOf('quarantine:old-native'));
    expect(wakeWork).toHaveBeenCalledTimes(1);
    expect(fake.releaseSpy).toHaveBeenCalledWith(false);
    // Distinct self_recovery notice text for both controller and chat (NOT repeated_failures text).
    expect(noteNextStart).toHaveBeenCalledWith(
      CTRL_ID,
      expect.objectContaining({
        message: 'Started fresh. The controller requested bounded recovery, so the previous session ended and is not resumed again.',
      }),
    );
    expect(noteNextStart).toHaveBeenCalledWith(
      'chat_1',
      expect.objectContaining({
        message: 'Dispatcher recovered its controller session. Memory, agents, connections, Actions and settings are unchanged.',
      }),
    );
  });

  it('completes live in-place recovery through real holdDispatcherDeliveries + startDispatcherFresh, preserves queued work via release(false), and emits distinct reason text', async () => {
    const order: string[] = [];
    let markClearEntered!: () => void;
    const clearEntered = new Promise<void>((resolve) => { markClearEntered = resolve; });
    let releaseClear!: () => void;
    const clearGate = new Promise<void>((resolve) => { releaseClear = resolve; });
    const fake = makeFakeRuntime({
      running: true,
      nativeSessionId: 'live-native',
      onClearContext: async (guard) => {
        order.push('clear_enter');
        guard?.();
        markClearEntered();
        await clearGate;
        order.push('clear_exit');
      },
    });
    const quarantine = vi.fn(async (_dir: string, _id: string, sid: string) => { order.push(`quarantine:${sid}`); });
    const chatNotices: string[] = [];

    const recoveryPromise = requestOwnControllerRecovery({ trigger: 'repeated_failures' }, {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      now: () => 1_700_000_000_000,
      newAttemptId: () => 'rec_inplace_1',
      clearDeps: {
        chatAgentId: () => 'chat_1',
        verifyPolicy: async () => { order.push('verify_policy'); },
        runningProvider: () => 'claude-code',
        savedProvider: async () => 'claude-code',
        prepareStart: async () => { order.push('prepare_start'); },
        quarantine,
        addNotice: async (id, notice) => {
          order.push(`notice:${id}`);
          if (id === 'chat_1') chatNotices.push(notice.message);
          else await fake.addNoticeSpy(notice);
        },
      },
    });

    await clearEntered;
    const concurrentDelivery = holdDispatcherDeliveries(CTRL_ID, async () => {
      order.push('concurrent_delivery');
    });

    releaseClear();
    const [result] = await Promise.all([recoveryPromise, concurrentDelivery]);

    expect(result.outcome).toBe('recovered');
    expect(result.status.phase).toBe('idle');
    expect(order.slice(0, 6)).toEqual([
      'verify_policy',
      'prepare_start',
      'clear_enter',
      'clear_exit',
      'quarantine:live-native',
      'notice:ctrl_1',
    ]);
    expect(order.indexOf('concurrent_delivery')).toBeGreaterThan(order.indexOf('notice:ctrl_1'));
    // Live in-place release MUST use discard=false so any queued work on the live runtime is preserved and drains.
    expect(fake.releaseSpy).toHaveBeenCalledTimes(1);
    expect(fake.releaseSpy).toHaveBeenCalledWith(false);
    expect(fake.addNoticeSpy).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Started fresh. The previous controller session failed every turn, so Clubhouse stopped resuming it.',
    }));
    expect(chatNotices[0]).toContain('Dispatcher kept failing at its work, so it restarted.');
  });
});

describe('post-await mutation-boundary revalidation (#5187)', () => {
  it('refuses an absent-runtime-to-running transition during verifyPolicy before any quarantine or notice', async () => {
    let runtime: AgentRuntime | undefined;
    let running = false;
    const quarantine = vi.fn(async () => undefined);
    const forgetSession = vi.fn(async () => undefined);
    const noteNextStart = vi.fn();

    const result = await requestOwnControllerRecovery({ trigger: 'self_request' }, {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => runtime,
      isRunning: () => running,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      now: () => 1_700_000_000_000,
      clearDeps: {
        verifyPolicy: async () => {
          // Controller woke up while verifyPolicy was awaiting.
          runtime = makeFakeRuntime({ running: true }).runtime;
          running = true;
        },
        quarantine,
        forgetSession,
        noteNextStart,
      },
    });

    expect(result.outcome).toBe('refused');
    expect(result.reason).toBe('unsafe_runtime_changed');
    expect(result.status.phase).toBe('failed');
    expect(quarantine).not.toHaveBeenCalled();
    expect(forgetSession).not.toHaveBeenCalled();
    expect(noteNextStart).not.toHaveBeenCalled();
  });

  it('refuses when the live runtime object is swapped or session generation changes during awaits, and preserves queued work on release', async () => {
    const first = makeFakeRuntime({ running: true, sessionId: 's1', nativeSessionId: 'n1' });
    const replacement = makeFakeRuntime({ running: true, sessionId: 's1', nativeSessionId: 'n1' });
    let active: AgentRuntime = first.runtime;
    const quarantine = vi.fn(async () => undefined);

    const swapped = await requestOwnControllerRecovery({ trigger: 'self_request' }, {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => active,
      isRunning: () => true,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      now: () => 1_700_000_000_000,
      clearDeps: {
        runningProvider: () => 'claude-code',
        savedProvider: async () => 'claude-code',
        verifyPolicy: async () => undefined,
        prepareStart: async () => { active = replacement.runtime; },
        quarantine,
      },
    });

    expect(swapped.outcome).toBe('refused');
    expect(swapped.reason).toBe('unsafe_runtime_changed');
    expect(first.clearContextSpy).not.toHaveBeenCalled();
    expect(quarantine).not.toHaveBeenCalled();
    expect(first.releaseSpy).toHaveBeenCalledWith(false);

    // Session generation changed during prepareStart -> distinct unsafe_session_changed refusal (no failure backoff).
    const second = makeFakeRuntime({ running: true, sessionId: 's2', nativeSessionId: 'n2' });
    const sessionChanged = await requestOwnControllerRecovery({ trigger: 'self_request' }, {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => second.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      now: () => 1_700_000_001_000,
      clearDeps: {
        runningProvider: () => 'claude-code',
        savedProvider: async () => 'claude-code',
        verifyPolicy: async () => undefined,
        prepareStart: async () => { second.setNativeSessionId('n3'); },
        quarantine,
      },
    });

    expect(sessionChanged.outcome).toBe('refused');
    expect(sessionChanged.reason).toBe('unsafe_session_changed');
    expect(second.clearContextSpy).not.toHaveBeenCalled();
    expect(quarantine).not.toHaveBeenCalled();
    expect(second.releaseSpy).toHaveBeenCalledWith(false);
  });

  it('refuses when freeze ownership is lost, trusted identity disables, or waiting requests / queued messages arrive during awaits', async () => {
    const fake1 = makeFakeRuntime({ running: true });
    let freezeOwned = true;
    const quarantine = vi.fn(async () => undefined);
    const endWaiting = vi.fn();

    const lostFreeze = await requestOwnControllerRecovery({ trigger: 'self_request' }, {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake1.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      isFreezeOwned: () => freezeOwned,
      now: () => 1_700_000_000_000,
      clearDeps: {
        runningProvider: () => 'claude-code',
        savedProvider: async () => 'claude-code',
        verifyPolicy: async () => undefined,
        prepareStart: async () => { freezeOwned = false; },
        quarantine,
      },
    });
    expect(lostFreeze.outcome).toBe('refused');
    expect(lostFreeze.reason).toBe('unsafe_freeze_lost');
    expect(fake1.clearContextSpy).not.toHaveBeenCalled();
    expect(quarantine).not.toHaveBeenCalled();

    // Waiting request arrives during prepareStart: refused BEFORE clear/quarantine/cancel.
    const fake2 = makeFakeRuntime({ running: true });
    let owedIds: string[] = [];
    const waitingRes = await requestOwnControllerRecovery({ trigger: 'self_request' }, {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake2.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: owedIds, started: 1 }),
      hasExistingPreservedQueueSync: () => false,
      now: () => 1_700_000_001_000,
      clearDeps: {
        runningProvider: () => 'claude-code',
        savedProvider: async () => 'claude-code',
        verifyPolicy: async () => undefined,
        prepareStart: async () => { owedIds = ['req_live_1']; },
        quarantine,
        endWaiting,
      },
    });
    expect(waitingRes.outcome).toBe('pending');
    expect(waitingRes.reason).toBe('unsafe_waiting_requests');
    expect(waitingRes.blockedBy?.waitingRequests).toBe(1);
    expect(fake2.clearContextSpy).not.toHaveBeenCalled();
    expect(quarantine).not.toHaveBeenCalled();
    expect(endWaiting).not.toHaveBeenCalled();
    expect(fake2.releaseSpy).toHaveBeenCalledWith(false);

    // Queued message arrives right before clearContext guard: refused non-mutating and release(false) preserves it.
    const fake3 = makeFakeRuntime({
      running: true,
      onClearContext: async (guard) => {
        fake3.setSnapshot({ queuedMessages: [makeMsg('msg_race_1')] });
        guard?.();
      },
    });
    const queuedRace = await requestOwnControllerRecovery({ trigger: 'self_request' }, {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake3.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      now: () => 1_700_000_002_000,
      clearDeps: {
        runningProvider: () => 'claude-code',
        savedProvider: async () => 'claude-code',
        verifyPolicy: async () => undefined,
        prepareStart: async () => undefined,
        quarantine,
      },
    });
    expect(queuedRace.outcome).toBe('refused');
    expect(queuedRace.reason).toBe('unsafe_queued_messages');
    expect(quarantine).not.toHaveBeenCalled();
    expect(fake3.releaseSpy).toHaveBeenCalledWith(false);

    // Dispatcher disabled during verifyPolicy -> refused with controller_disabled.
    let enabled = true;
    const fake4 = makeFakeRuntime({ running: true });
    const disabledRes = await requestOwnControllerRecovery({ trigger: 'self_request' }, {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => enabled,
      getRuntime: () => fake4.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      now: () => 1_700_000_003_000,
      clearDeps: {
        runningProvider: () => 'claude-code',
        savedProvider: async () => 'claude-code',
        verifyPolicy: async () => { enabled = false; },
        quarantine,
      },
    });
    expect(disabledRes.outcome).toBe('refused');
    expect(disabledRes.reason).toBe('controller_disabled');
    expect(fake4.clearContextSpy).not.toHaveBeenCalled();
    expect(quarantine).not.toHaveBeenCalled();
    expect(fake4.releaseSpy).toHaveBeenCalledWith(false);
  });
});

describe('non-mutating queued recovery and safe-point refusals (#5187)', () => {
  it('refuses queued recovery fail-closed before any persistence, stop, restart, or wake because production snapshots are lossy', async () => {
    const fake = makeFakeRuntime({
      snapshot: { queuedMessages: [makeMsg('msg_1'), makeMsg('msg_2')] },
    });
    const executeRecovery = vi.fn(async () => undefined);

    const res = await requestOwnControllerRecovery({ trigger: 'self_request' }, {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      executeRecovery,
      now: () => 1_700_000_000_000,
    });

    expect(res.outcome).toBe('refused');
    expect(res.reason).toBe('unsafe_queued_messages');
    expect(res.status.phase).toBe('failed');
    expect(res.blockedBy?.queuedMessages).toBe(2);
    expect(executeRecovery).not.toHaveBeenCalled();
  });

  it('refuses when a pre-existing preserved queue exists on disk', async () => {
    const fake = makeFakeRuntime();
    const executeRecovery = vi.fn(async () => undefined);

    const res = await requestOwnControllerRecovery({ trigger: 'self_request' }, {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueue: async () => true,
      executeRecovery,
      now: () => 1_700_000_000_000,
    });

    expect(res.outcome).toBe('refused');
    expect(res.reason).toBe('unsafe_existing_preserved_queue');
    expect(res.blockedBy?.existingPreservedQueue).toBe(true);
    expect(executeRecovery).not.toHaveBeenCalled();
    expect(fake.releaseSpy).toHaveBeenCalledWith(false);
  });

  it('preserves pending approvals, open questions, in-flight tools, UNKNOWN outcomes while idle, and refuses missing fences', async () => {
    const executeRecovery = vi.fn(async () => undefined);
    const baseDeps = (runtime: AgentRuntime | undefined, overrides: Partial<ControllerRecoveryDeps> = {}): ControllerRecoveryDeps => ({
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      executeRecovery,
      now: () => 1_700_000_000_000,
      ...overrides,
    });

    const permRes = await requestOwnControllerRecovery({ trigger: 'self_request' }, baseDeps(makeFakeRuntime().runtime, {
      listPendingPermissions: () => [{ requestId: 'perm_1' }],
    }));
    expect(permRes).toMatchObject({ outcome: 'pending', reason: 'unsafe_pending_approvals' });

    const qRes = await requestOwnControllerRecovery({ trigger: 'self_request' }, baseDeps(
      makeFakeRuntime({ snapshot: { pendingQuestionIds: ['q_1'] } }).runtime,
    ));
    expect(qRes).toMatchObject({ outcome: 'pending', reason: 'unsafe_pending_questions' });

    const toolRes = await requestOwnControllerRecovery({ trigger: 'self_request' }, baseDeps(
      makeFakeRuntime({ snapshot: { inFlightToolCount: 1 } }).runtime,
    ));
    expect(toolRes).toMatchObject({ outcome: 'pending', reason: 'unsafe_in_flight_tools' });

    // Residual receiptless reservation keeps UNKNOWN even when state === 'idle'.
    const unknownRes = await requestOwnControllerRecovery({ trigger: 'self_request' }, baseDeps(
      makeFakeRuntime({ state: 'idle', pendingTurnsCount: 1, hasPendingNonHeld: true }).runtime,
    ));
    expect(unknownRes).toMatchObject({ outcome: 'pending', reason: 'unsafe_unknown_outcome' });
    expect(unknownRes.blockedBy?.unknownOutcomes).toBe(1);

    const noFenceRes = await requestOwnControllerRecovery({ trigger: 'self_request' }, baseDeps(
      makeFakeRuntime({ hasFreeze: false }).runtime,
    ));
    expect(noFenceRes).toMatchObject({ outcome: 'refused', reason: 'unsafe_no_durable_fence' });
    expect(executeRecovery).not.toHaveBeenCalled();
  });
});

describe('observation-only no-progress detector (#5187)', () => {
  it('treats an idle controller awaiting delegated helper work as HEALTHY (never stalled, never recovers or cancels)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const fake = makeFakeRuntime({ state: 'idle', running: true });
    const executeRecovery = vi.fn(async () => undefined);
    const deps: ControllerRecoveryDeps = {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      // Delegated work: controller finished its turn (`turn: 'past'`) and is awaiting a helper.
      listRequests: () => [{ id: 'req_helper', status: 'under_way', turn: 'past', agents: ['helper_1'] }],
      executeRecovery,
      noProgressThresholdMs: 5_000,
    };

    syncControllerWaitingObservation(deps);
    vi.advanceTimersByTime(CONTROLLER_NO_PROGRESS_MS * 2);
    const observed = evaluateControllerNoProgress(deps);

    expect(observed).toBeNull();
    expect(getControllerRecoveryStatus().phase).toBe('idle');
    expect(getControllerRecoveryStatus().stalled).toBeUndefined();
    expect(executeRecovery).not.toHaveBeenCalled();
  });

  it('treats human waits (pending approvals, open questions, waiting_user) as HEALTHY even with queued work behind them', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const fake = makeFakeRuntime({
      state: 'waiting_permission',
      running: true,
      snapshot: {
        pendingPermissionIds: ['perm_human_1'],
        queuedMessages: [makeMsg('msg_waiting_behind_human')],
      },
    });
    const executeRecovery = vi.fn(async () => undefined);
    const deps: ControllerRecoveryDeps = {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [{ requestId: 'perm_human_1' }],
      listRequests: () => [{ id: 'req_q', status: 'waiting_user', turn: 'past', agents: [] }],
      executeRecovery,
      noProgressThresholdMs: 5_000,
    };

    syncControllerWaitingObservation(deps);
    vi.advanceTimersByTime(60_000);
    expect(evaluateControllerNoProgress(deps)).toBeNull();
    expect(getControllerRecoveryStatus().phase).toBe('idle');
    expect(getControllerRecoveryStatus().stalled).toBeUndefined();
    expect(executeRecovery).not.toHaveBeenCalled();

    // Open question wait is also healthy.
    fake.setState('waiting_input');
    fake.setSnapshot({ pendingPermissionIds: [], pendingQuestionIds: ['q_human_1'] });
    const qDeps: ControllerRecoveryDeps = {
      ...deps,
      listPendingPermissions: () => [],
      listRequests: () => [{ id: 'req_await', status: 'under_way', turn: 'awaiting', agents: [] }],
    };
    syncControllerWaitingObservation(qDeps);
    vi.advanceTimersByTime(60_000);
    expect(evaluateControllerNoProgress(qDeps)).toBeNull();
    expect(getControllerRecoveryStatus().phase).toBe('idle');
    expect(executeRecovery).not.toHaveBeenCalled();
  });

  it('surfaces observation-only stalled status for true stuck local delivery without triggering recovery, and clears stale status on subsequent progress', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const fake = makeFakeRuntime({
      state: 'idle',
      running: true,
      snapshot: { queuedMessages: [makeMsg('msg_stuck_1')] },
    });
    const executeRecovery = vi.fn(async () => undefined);
    const seenPhases: ControllerRecoveryStatus['phase'][] = [];
    const unsub = onControllerRecoveryChanged((s) => seenPhases.push(s.phase));

    let localRequests: Array<{ id: string; status: 'under_way' | 'done'; turn: 'awaiting' | 'past'; agents: string[] }> = [
      { id: 'req_local_1', status: 'under_way', turn: 'awaiting', agents: [] },
    ];
    const deps: ControllerRecoveryDeps = {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      listRequests: () => localRequests,
      executeRecovery,
      noProgressThresholdMs: 5_000,
    };

    syncControllerWaitingObservation(deps);
    vi.advanceTimersByTime(4_999);
    expect(getControllerRecoveryStatus().phase).toBe('idle');

    vi.advanceTimersByTime(1);
    const stalled = getControllerRecoveryStatus();
    expect(stalled).toMatchObject({
      version: 1,
      phase: 'pending',
      trigger: 'no_progress',
      reason: 'silent_idle_stall',
      stalled: true,
      stalledSince: 1_700_000_005_000,
    });
    expect(stalled.blockedBy?.queuedMessages).toBe(1);
    expect(stalled.blockedBy?.waitingRequests).toBe(1);
    // Observation/status ONLY: never invokes recovery, quarantine, cancellation, or restart.
    expect(executeRecovery).not.toHaveBeenCalled();
    expect(fake.clearContextSpy).not.toHaveBeenCalled();

    // Subsequent real forward progress clears stale status immediately.
    vi.advanceTimersByTime(2_000);
    fake.setSnapshot({ queuedMessages: [] });
    localRequests = [{ id: 'req_local_1', status: 'done', turn: 'past', agents: [] }];
    observeControllerProgressEvent(chatEvent('agent_message_chunk', { text: 'working' }), deps);

    expect(getControllerRecoveryStatus().phase).toBe('idle');
    expect(getControllerRecoveryStatus().stalled).toBeUndefined();
    expect(seenPhases).toEqual(['pending', 'idle']);
    expect(executeRecovery).not.toHaveBeenCalled();
    unsub();
  });
});

describe('self-identity boundary, rate-limit, backoff, idempotency, and bounded status contract (#5187)', () => {
  it('enforces trusted self identity and rejects spoofed/non-controller/disabled/revoked callers', async () => {
    const executeRecovery = vi.fn(async () => undefined);
    const base: ControllerRecoveryDeps = {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      isCallerDispatcherController: (id) => id === CTRL_ID,
      mcpAccess: () => 'open',
      getRuntime: () => undefined,
      isRunning: () => false,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      executeRecovery,
    };

    expect((await requestSelfControllerRecovery('other_agent', {}, base)).reason).toBe('identity_unverified');
    expect((await requestSelfControllerRecovery(CTRL_ID, {}, { ...base, isCallerDispatcherController: () => false })).reason).toBe('identity_unverified');
    expect((await requestSelfControllerRecovery(CTRL_ID, {}, { ...base, mcpAccess: () => 'closed' })).reason).toBe('identity_unverified');
    expect((await requestSelfControllerRecovery(CTRL_ID, {}, { ...base, isEnabled: () => false })).reason).toBe('controller_disabled');
    expect(executeRecovery).not.toHaveBeenCalled();

    const ok = await requestSelfControllerRecovery(CTRL_ID, { idempotencyKey: 'self-1' }, base);
    expect(ok.outcome).toBe('recovered');
    expect(executeRecovery).toHaveBeenCalledWith(expect.objectContaining({ holdInPlace: true, preserveRequests: true }), 'self_recovery');
  });

  it('enforces idempotency deduplication, exponential backoff on real execution failure, and rolling rate-limit window', async () => {
    let clock = 1_700_000_000_000;
    const executeRecovery = vi.fn(async () => undefined);
    const deps: ControllerRecoveryDeps = {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => undefined,
      isRunning: () => false,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      executeRecovery,
      now: () => clock,
    };

    // Idempotency deduplicates repeated key.
    const first = await requestOwnControllerRecovery({ trigger: 'self_request', idempotencyKey: 'k1' }, deps);
    const dup = await requestOwnControllerRecovery({ trigger: 'self_request', idempotencyKey: 'k1' }, deps);
    expect(first.outcome).toBe('recovered');
    expect(dup.deduplicated).toBe(true);
    expect(executeRecovery).toHaveBeenCalledTimes(1);

    // Exhaust rolling rate limit.
    for (let i = 1; i < RECOVERY_RATE_LIMIT_MAX; i++) {
      clock += 1_000;
      expect((await requestOwnControllerRecovery({ trigger: 'self_request' }, deps)).outcome).toBe('recovered');
    }
    clock += 1_000;
    const limited = await requestOwnControllerRecovery({ trigger: 'self_request' }, deps);
    expect(limited).toMatchObject({ outcome: 'refused', reason: 'rate_limited' });
    expect(limited.status.phase).toBe('pending');

    // Advance past rolling window; verify exponential backoff on real execution failure.
    clock += RECOVERY_RATE_LIMIT_WINDOW_MS + 1;
    executeRecovery.mockRejectedValueOnce(new Error('driver unavailable'));
    const failed = await requestOwnControllerRecovery({ trigger: 'repeated_failures' }, deps);
    expect(failed).toMatchObject({ outcome: 'failed', reason: 'recovery_failed', nextRetryAt: clock + RECOVERY_BACKOFF_BASE_MS });

    clock += 1_000;
    const backedOff = await requestOwnControllerRecovery({ trigger: 'repeated_failures' }, deps);
    expect(backedOff).toMatchObject({ outcome: 'refused', reason: 'backoff_active' });
  });

  it('validates bounded status payloads and keeps every reason text distinct and copy-guard clean', () => {
    const texts = new Set<string>();
    const forbidden = /\bcoordinators?\b|\b(?:second|hidden|background|two|other) (?:agent )?sessions?\b|\bphone ?book\b|\bwork (?:agent|conversation|session)s?\b|\bDispatcher work\b|\bWork only\b/i;
    for (const reason of CONTROLLER_RECOVERY_REASONS) {
      const text = controllerRecoveryReasonText(reason);
      expect(text.length).toBeGreaterThan(0);
      expect(forbidden.test(text)).toBe(false);
      texts.add(text);
    }
    expect(texts.size).toBe(CONTROLLER_RECOVERY_REASONS.length);

    const valid: ControllerRecoveryStatus = {
      version: 1,
      phase: 'pending',
      trigger: 'no_progress',
      reason: 'silent_idle_stall',
      updatedAt: 1_700_000_000_000,
      stalled: true,
      stalledSince: 1_700_000_000_000,
      blockedBy: {
        pendingApprovals: 0,
        pendingQuestions: 0,
        inFlightTools: 0,
        unknownOutcomes: 0,
        waitingRequests: 1,
        queuedMessages: 2,
        existingPreservedQueue: false,
      },
    };
    expect(isControllerRecoveryStatus(valid)).toBe(true);
    expect(isControllerRecoveryStatus({ ...valid, rawPrompt: 'secret' })).toBe(false);
    expect(controllerRecoverySummary(valid)).toContain('Recovery pending');
  });
});

describe('stale visible status reconciliation on successful end_turn (#5187)', () => {
  it('clears refused -> healthy ONLY on successful end_turn once blockers clear (chunks/messages/tool updates never clear)', async () => {
    let clock = 1_700_000_000_000;
    const fake = makeFakeRuntime({
      running: true,
      state: 'idle',
      snapshot: { queuedMessages: [makeMsg('msg_refuse_1')] },
    });
    const executeRecovery = vi.fn(async () => undefined);
    const deps: ControllerRecoveryDeps = {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      listRequests: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      executeRecovery,
      now: () => clock,
    };

    // Refused because queued message is held (non-mutating).
    const refused = await requestOwnControllerRecovery({ trigger: 'self_request' }, deps);
    expect(refused).toMatchObject({ outcome: 'refused', reason: 'unsafe_queued_messages' });
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // end_turn while blocker is STILL present MUST preserve the failed status.
    clock += 1_000;
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }), deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // Clearing the blocker alone without subsequent end_turn does NOT clear status.
    clock += 1_000;
    fake.setSnapshot({ queuedMessages: [] });
    syncControllerWaitingObservation(deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // Activity events (turn_started, chunks, tool updates, agent_message) NEVER clear refused/failed status.
    for (const ev of [
      chatEvent('turn_started', { trigger: 'immediate' }),
      chatEvent('agent_message_chunk', { text: 'partial' }),
      chatEvent('tool_call', { toolCallId: 'tc_1', name: 'Read', status: 'running' }),
      chatEvent('tool_call_update', { toolCallId: 'tc_1', status: 'completed' }),
      chatEvent('agent_message', { messageId: 'a1', text: 'streamed' }),
    ]) {
      clock += 1_000;
      observeControllerProgressEvent(ev, deps);
      expect(getControllerRecoveryStatus().phase).toBe('failed');
    }

    // Active turn prevents clearing even if an end_turn event is observed while runtime is still running/active.
    fake.setState('running');
    fake.setSnapshot({ hasActiveTurn: true });
    clock += 1_000;
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }), deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // Once runtime is idle with no active turn and blockers cleared, successful end_turn reconciles to idle.
    fake.setState('idle');
    fake.setSnapshot({ hasActiveTurn: false });
    clock += 1_000;
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }), deps);
    expect(getControllerRecoveryStatus()).toEqual({ version: 1, phase: 'idle', updatedAt: clock });
    expect(executeRecovery).not.toHaveBeenCalled();

    // Pending approval refusal: tool updates do NOT clear; only successful end_turn after approval clears does.
    let pendingPerms: Array<{ requestId: string }> = [{ requestId: 'perm_1' }];
    const permDeps: ControllerRecoveryDeps = { ...deps, listPendingPermissions: () => pendingPerms };
    clock += 1_000;
    const pendingRes = await requestOwnControllerRecovery({ trigger: 'self_request' }, permDeps);
    expect(pendingRes).toMatchObject({ outcome: 'pending', reason: 'unsafe_pending_approvals' });
    expect(getControllerRecoveryStatus().phase).toBe('pending');

    pendingPerms = [];
    clock += 1_000;
    observeControllerProgressEvent(chatEvent('tool_call_update', { toolCallId: 'tc_2', status: 'completed' }), permDeps);
    expect(getControllerRecoveryStatus().phase).toBe('pending');

    clock += 1_000;
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }), permDeps);
    expect(getControllerRecoveryStatus()).toEqual({ version: 1, phase: 'idle', updatedAt: clock });
    expect(executeRecovery).not.toHaveBeenCalled();
  });

  it('negative controls: chunk -> error never clears, and prior end_turn during backoff -> error before expiry invalidates confirmation and cancels display timer', async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    vi.setSystemTime(clock);
    const fake = makeFakeRuntime({ running: true, state: 'idle' });
    const executeRecovery = vi.fn(async () => undefined);
    const deps: ControllerRecoveryDeps = {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      listRequests: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      executeRecovery,
      now: () => clock,
    };

    // Fail recovery -> backoff 15s.
    executeRecovery.mockRejectedValueOnce(new Error('driver unavailable'));
    await requestOwnControllerRecovery({ trigger: 'repeated_failures' }, deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // Control 1: chunk -> error after backoff expires NEVER clears failed status.
    clock += RECOVERY_BACKOFF_BASE_MS + 1_000;
    vi.advanceTimersByTime(RECOVERY_BACKOFF_BASE_MS + 1_000);
    observeControllerProgressEvent(chatEvent('agent_message_chunk', { text: 'starting...' }), deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');
    clock += 500;
    vi.advanceTimersByTime(500);
    observeControllerProgressEvent(chatEvent('error', { code: 'protocol_error', message: 'boom', fatal: false }), deps);
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'error' }), deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // Control 2: prior successful end_turn during backoff -> non-success turn end / error before expiry cancels timer!
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    executeRecovery.mockRejectedValueOnce(new Error('driver still failing'));
    const failed2 = await requestOwnControllerRecovery({ trigger: 'repeated_failures' }, deps);
    const backoffWindow = failed2.nextRetryAt! - clock;
    expect(backoffWindow).toBe(RECOVERY_BACKOFF_BASE_MS * 2);

    // Successful end_turn arrives 5s into backoff -> arms one-shot display timer for expiry.
    clock += 5_000;
    vi.advanceTimersByTime(5_000);
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }), deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // Before backoff expires, a non-success turn end (error/cancelled) arrives -> MUST invalidate & cancel display timer!
    clock += 5_000;
    vi.advanceTimersByTime(5_000);
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'error' }), deps);

    // Advance past backoff expiry: status MUST remain failed because confirmation was invalidated.
    clock += backoffWindow;
    vi.advanceTimersByTime(backoffWindow);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // Only a fresh successful end_turn after the error clears the stale status.
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }), deps);
    expect(getControllerRecoveryStatus()).toEqual({ version: 1, phase: 'idle', updatedAt: clock });
  });

  it('reconciles failed -> healthy after backoff expiry (both progress after expiry and progress during backoff), while preserving real backoff and internal rate limits', async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    vi.setSystemTime(clock);
    const fake = makeFakeRuntime({ running: true, state: 'idle' });
    const executeRecovery = vi.fn(async () => undefined);
    const deps: ControllerRecoveryDeps = {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      listRequests: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      executeRecovery,
      now: () => clock,
    };

    // Case 1: Successful end_turn DURING backoff stays failed until expiry, then single one-shot timer clears at expiry.
    executeRecovery.mockRejectedValueOnce(new Error('driver unavailable'));
    const failed1 = await requestOwnControllerRecovery({ trigger: 'repeated_failures' }, deps);
    expect(failed1).toMatchObject({
      outcome: 'failed',
      reason: 'recovery_failed',
      nextRetryAt: clock + RECOVERY_BACKOFF_BASE_MS,
    });
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    clock += 5_000;
    vi.advanceTimersByTime(5_000);
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }), deps);
    expect(getControllerRecoveryStatus()).toMatchObject({
      phase: 'failed',
      reason: 'recovery_failed',
      nextRetryAt: 1_700_000_000_000 + RECOVERY_BACKOFF_BASE_MS,
    });

    clock += RECOVERY_BACKOFF_BASE_MS - 5_001;
    vi.advanceTimersByTime(RECOVERY_BACKOFF_BASE_MS - 5_001);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    clock += 1;
    vi.advanceTimersByTime(1);
    expect(getControllerRecoveryStatus()).toEqual({ version: 1, phase: 'idle', updatedAt: clock });
    expect(executeRecovery).toHaveBeenCalledTimes(1);

    // Real backoff escalation (consecutiveFailures) and internal rate-limit count were PRESERVED.
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    executeRecovery.mockRejectedValueOnce(new Error('driver unavailable again'));
    const failed2 = await requestOwnControllerRecovery({ trigger: 'repeated_failures' }, deps);
    expect(failed2).toMatchObject({
      outcome: 'failed',
      reason: 'recovery_failed',
      nextRetryAt: clock + RECOVERY_BACKOFF_BASE_MS * 2,
    });

    clock += 5_000;
    vi.advanceTimersByTime(5_000);
    const duringBackoff = await requestOwnControllerRecovery({ trigger: 'self_request' }, deps);
    expect(duringBackoff).toMatchObject({ outcome: 'refused', reason: 'backoff_active' });
    expect(executeRecovery).toHaveBeenCalledTimes(2);

    // Case 2: No progress during backoff -> remains failed after expiry until successful end_turn arrives.
    clock += RECOVERY_BACKOFF_BASE_MS * 2;
    vi.advanceTimersByTime(RECOVERY_BACKOFF_BASE_MS * 2);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }), deps);
    expect(getControllerRecoveryStatus()).toEqual({ version: 1, phase: 'idle', updatedAt: clock });

    // Internal rolling rate limit was preserved across status clears.
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    executeRecovery.mockRejectedValueOnce(new Error('third failure'));
    await requestOwnControllerRecovery({ trigger: 'repeated_failures' }, deps);
    clock += RECOVERY_BACKOFF_BASE_MS * 4 + 1_000;
    vi.advanceTimersByTime(RECOVERY_BACKOFF_BASE_MS * 4 + 1_000);
    const rateLimited = await requestOwnControllerRecovery({ trigger: 'self_request' }, deps);
    expect(rateLimited).toMatchObject({ outcome: 'refused', reason: 'rate_limited' });
    expect(getControllerRecoveryStatus().phase).toBe('pending');
    expect(executeRecovery).toHaveBeenCalledTimes(3);

    const rateLimitExpiry = rateLimited.nextRetryAt!;
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }), deps);
    expect(getControllerRecoveryStatus().phase).toBe('pending');

    const remaining = rateLimitExpiry - clock;
    clock += remaining;
    vi.advanceTimersByTime(remaining);
    expect(getControllerRecoveryStatus()).toEqual({ version: 1, phase: 'idle', updatedAt: clock });
    expect(executeRecovery).toHaveBeenCalledTimes(3);
  });

  it('preserves active recovery and refuses to clear on backoff expiry if a new blocker or active turn appears before expiry', async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    vi.setSystemTime(clock);
    const fake = makeFakeRuntime({ running: true, state: 'idle' });
    let finishRecovery!: () => void;
    const inFlightGate = new Promise<void>((resolve) => { finishRecovery = resolve; });
    const executeRecovery = vi.fn(async () => { await inFlightGate; });
    const deps: ControllerRecoveryDeps = {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      listRequests: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      executeRecovery,
      now: () => clock,
    };

    const recoveringPromise = requestOwnControllerRecovery({ trigger: 'self_request' }, deps);
    expect(getControllerRecoveryStatus().phase).toBe('recovering');
    clock += 1_000;
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }), deps);
    expect(getControllerRecoveryStatus().phase).toBe('recovering');
    finishRecovery();
    expect((await recoveringPromise).outcome).toBe('recovered');
    expect(getControllerRecoveryStatus().phase).toBe('idle');

    // New blocker arrives before backoff expiry -> display timer preserves failed status.
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    executeRecovery.mockRejectedValueOnce(new Error('transient failure'));
    await requestOwnControllerRecovery({ trigger: 'repeated_failures' }, deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    clock += 5_000;
    vi.advanceTimersByTime(5_000);
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }), deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    fake.setSnapshot({ queuedMessages: [makeMsg('msg_new_blocker')] });
    clock += RECOVERY_BACKOFF_BASE_MS - 5_000;
    vi.advanceTimersByTime(RECOVERY_BACKOFF_BASE_MS - 5_000);
    expect(getControllerRecoveryStatus().phase).toBe('failed');
  });
});

describe('failed wake vs legitimate deferred start outcomes (#5187)', () => {
  it('surfaces wake_failed and preserves failure backoff when a running controller stops on a stale provider and fails to wake', async () => {
    let clock = 1_700_000_000_000;
    const fake = makeFakeRuntime({ running: true, nativeSessionId: 'stale-native' });
    let running = true;
    const quarantine = vi.fn(async () => undefined);
    const wakeWork = vi.fn(async () => { throw new Error('No CLI available'); });

    const res = await requestOwnControllerRecovery({ trigger: 'self_request' }, {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake.runtime,
      isRunning: () => running,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      now: () => clock,
      newAttemptId: () => 'rec_wake_fail',
      clearDeps: {
        verifyPolicy: async () => undefined,
        runningProvider: () => (running ? 'claude-code' : undefined),
        savedProvider: async () => 'codex-cli',
        stopRunning: vi.fn(async () => {
          running = false;
          fake.setRunning(false);
        }),
        quarantine,
        noteNextStart: vi.fn(),
        wakeWork,
      },
    });

    expect(res).toMatchObject({
      outcome: 'failed',
      reason: 'wake_failed',
      deferredStart: true,
      nextRetryAt: clock + RECOVERY_BACKOFF_BASE_MS,
    });
    expect(res.status).toMatchObject({
      phase: 'failed',
      reason: 'wake_failed',
      nextRetryAt: clock + RECOVERY_BACKOFF_BASE_MS,
    });
    expect(quarantine).toHaveBeenCalledTimes(1);
    expect(wakeWork).toHaveBeenCalledTimes(1);
    expect(fake.releaseSpy).toHaveBeenCalledWith(false);

    // Failure backoff was NOT reset: immediate retry is refused with backoff_active.
    clock += 1_000;
    const retry = await requestOwnControllerRecovery({ trigger: 'self_request' }, {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => undefined,
      isRunning: () => false,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      now: () => clock,
    });
    expect(retry).toMatchObject({ outcome: 'refused', reason: 'backoff_active' });
  });

  it('distinguishes legitimate deferred start (already-sleeping controller) as recovered with deferredStart: true and resets failure state', async () => {
    let clock = 1_700_000_000_000;
    const quarantine = vi.fn(async () => undefined);
    const noteNextStart = vi.fn();

    // First record a prior failure, then let backoff expire.
    const failingDeps: ControllerRecoveryDeps = {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => undefined,
      isRunning: () => false,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      executeRecovery: vi.fn(async () => { throw new Error('transient'); }),
      now: () => clock,
    };
    await requestOwnControllerRecovery({ trigger: 'repeated_failures' }, failingDeps);
    clock += RECOVERY_BACKOFF_BASE_MS + 1_000;

    // Legitimate sleeping recovery through real startDispatcherFresh -> work: 'next_start'.
    const res = await requestOwnControllerRecovery({ trigger: 'repeated_failures' }, {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => undefined,
      isRunning: () => false,
      listPendingPermissions: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      now: () => clock,
      newAttemptId: () => 'rec_deferred_ok',
      clearDeps: {
        verifyPolicy: async () => undefined,
        workSessionId: async () => 'sleeping-native',
        quarantine,
        noteNextStart,
      },
    });

    expect(res).toMatchObject({
      outcome: 'recovered',
      reason: 'none',
      deferredStart: true,
    });
    expect(res.status.phase).toBe('idle');
    expect(quarantine).toHaveBeenCalledTimes(1);
    expect(noteNextStart).toHaveBeenCalled();

    // Failure state was legitimately reset: a subsequent failure starts back at 1x base backoff (not 2x).
    clock += 1_000;
    const nextFail = await requestOwnControllerRecovery({ trigger: 'repeated_failures' }, failingDeps);
    expect(nextFail).toMatchObject({
      outcome: 'failed',
      reason: 'recovery_failed',
      nextRetryAt: clock + RECOVERY_BACKOFF_BASE_MS,
    });
  });
});

describe('real-order ChatAgentRuntime turn_ended -> session_state idle reconciliation (#5187 R4)', () => {
  it('records successful end_turn provisionally while running/hasTurnId, stays warning, and clears on matching idle with no work', async () => {
    let clock = 1_700_000_000_000;
    const fake = makeFakeRuntime({
      running: true,
      state: 'idle',
      sessionId: 'sess_live',
      nativeSessionId: 'native_live',
      snapshot: { queuedMessages: [makeMsg('msg_1')] },
    });
    const deps: ControllerRecoveryDeps = {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      listRequests: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      now: () => clock,
    };

    // Refused while queued message is held.
    expect((await requestOwnControllerRecovery({ trigger: 'self_request' }, deps)).reason).toBe('unsafe_queued_messages');
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // Queued message drains into a running turn.
    fake.setSnapshot({ queuedMessages: [], hasActiveTurn: true });
    fake.setState('running');
    fake.setHasTurnId(true);
    clock += 1_000;
    observeControllerProgressEvent(chatEvent('turn_started', { trigger: 'immediate' }, CTRL_ID, 'sess_live'), deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // Real runtime emits turn_ended(end_turn) BEFORE afterEvent clears turnId/state: MUST stay warning.
    clock += 1_000;
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }, CTRL_ID, 'sess_live'), deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // Stale session_state: idle from another session MUST NOT clear.
    clock += 500;
    observeControllerProgressEvent(chatEvent('session_state', { state: 'idle' }, CTRL_ID, 'sess_other'), deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // Real runtime afterEvent clears turnId/hasActiveTurn and publishes matching session_state: idle with no work -> clears!
    fake.setHasTurnId(false);
    fake.setSnapshot({ hasActiveTurn: false, queuedMessages: [] });
    fake.setState('idle');
    clock += 500;
    observeControllerProgressEvent(chatEvent('session_state', { state: 'idle' }, CTRL_ID, 'sess_live'), deps);
    expect(getControllerRecoveryStatus()).toEqual({ version: 1, phase: 'idle', updatedAt: clock });
  });

  it('does not clear on matching idle when queued work remains or when an intervening turn_started (including system), error, or session replacement invalidated confirmation', async () => {
    let clock = 1_700_000_000_000;
    const fake = makeFakeRuntime({ running: true, state: 'idle', sessionId: 'sess_1', nativeSessionId: 'n1' });
    let activeRuntime: AgentRuntime = fake.runtime;
    const executeRecovery = vi.fn(async () => { throw new Error('exec fail'); });
    const deps: ControllerRecoveryDeps = {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => activeRuntime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      listRequests: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      executeRecovery,
      now: () => clock,
    };

    const emitRunningEnd = () => {
      fake.setState('running');
      fake.setHasTurnId(true);
      fake.setSnapshot({ hasActiveTurn: true });
      clock += 100;
      observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }, CTRL_ID, 'sess_1'), deps);
      expect(getControllerRecoveryStatus().phase).toBe('failed');
    };
    const emitCleanIdle = () => {
      fake.setHasTurnId(false);
      fake.setSnapshot({ hasActiveTurn: false });
      fake.setState('idle');
      clock += 100;
      observeControllerProgressEvent(chatEvent('session_state', { state: 'idle' }, CTRL_ID, 'sess_1'), deps);
    };

    await requestOwnControllerRecovery({ trigger: 'repeated_failures' }, deps);
    clock += RECOVERY_BACKOFF_BASE_MS + 1_000;

    // 1. Queued work still present at session_state: idle (before drainQueue): MUST NOT clear, and invalidates confirmation.
    fake.setSnapshot({ queuedMessages: [makeMsg('msg_queued_before_drain')] });
    emitRunningEnd();
    emitCleanIdle();
    expect(getControllerRecoveryStatus().phase).toBe('failed');
    // Removing queued work and getting another idle without a new successful end_turn still MUST NOT clear.
    fake.setSnapshot({ queuedMessages: [] });
    emitCleanIdle();
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // 2. Intervening system turn_started between end_turn and idle invalidates provisional confirmation.
    emitRunningEnd();
    clock += 50;
    observeControllerProgressEvent(chatEvent('turn_started', { trigger: 'system' }, CTRL_ID, 'sess_1'), deps);
    emitCleanIdle();
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // 3. Intervening error between end_turn and idle invalidates provisional confirmation.
    emitRunningEnd();
    clock += 50;
    observeControllerProgressEvent(chatEvent('error', { code: 'protocol_error', message: 'err', fatal: false }, CTRL_ID, 'sess_1'), deps);
    emitCleanIdle();
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // 4. Runtime replacement between end_turn and idle invalidates provisional confirmation.
    emitRunningEnd();
    const replacement = makeFakeRuntime({ running: true, state: 'idle', sessionId: 'sess_1', nativeSessionId: 'n1' });
    activeRuntime = replacement.runtime;
    clock += 50;
    observeControllerProgressEvent(chatEvent('session_state', { state: 'idle' }, CTRL_ID, 'sess_1'), deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');
  });

  it('reconciles real-order running end_turn -> matching idle during backoff at exact expiry, and cancels display timer on intervening system turn_started', async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    vi.setSystemTime(clock);
    const fake = makeFakeRuntime({ running: true, state: 'idle', sessionId: 'sess_b', nativeSessionId: 'nb' });
    const executeRecovery = vi.fn(async () => { throw new Error('driver fail'); });
    const deps: ControllerRecoveryDeps = {
      controllerAgentId: () => CTRL_ID,
      isEnabled: () => true,
      getRuntime: () => fake.runtime,
      isRunning: () => true,
      listPendingPermissions: () => [],
      listRequests: () => [],
      waitingRequests: () => ({ ids: [], started: 0 }),
      hasExistingPreservedQueueSync: () => false,
      executeRecovery,
      now: () => clock,
    };

    // Failure 1 -> 15s backoff.
    await requestOwnControllerRecovery({ trigger: 'repeated_failures' }, deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // At +4s: real-order running end_turn -> still failed; matching clean idle at +5s -> still failed (arms 10s timer).
    fake.setState('running');
    fake.setHasTurnId(true);
    fake.setSnapshot({ hasActiveTurn: true });
    clock += 4_000;
    vi.advanceTimersByTime(4_000);
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }, CTRL_ID, 'sess_b'), deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    fake.setHasTurnId(false);
    fake.setSnapshot({ hasActiveTurn: false });
    fake.setState('idle');
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    observeControllerProgressEvent(chatEvent('session_state', { state: 'idle' }, CTRL_ID, 'sess_b'), deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // 1ms before expiry: still failed.
    clock += RECOVERY_BACKOFF_BASE_MS - 5_001;
    vi.advanceTimersByTime(RECOVERY_BACKOFF_BASE_MS - 5_001);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // Exact expiry: clears to idle without invoking recovery.
    clock += 1;
    vi.advanceTimersByTime(1);
    expect(getControllerRecoveryStatus()).toEqual({ version: 1, phase: 'idle', updatedAt: clock });
    expect(executeRecovery).toHaveBeenCalledTimes(1);

    // Failure 2 -> 30s backoff; real-order end_turn -> idle arms timer, then intervening system turn_started cancels it!
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    const failed2 = await requestOwnControllerRecovery({ trigger: 'repeated_failures' }, deps);
    const backoffMs = failed2.nextRetryAt! - clock;
    expect(backoffMs).toBe(RECOVERY_BACKOFF_BASE_MS * 2);

    fake.setState('running');
    fake.setHasTurnId(true);
    fake.setSnapshot({ hasActiveTurn: true });
    clock += 2_000;
    vi.advanceTimersByTime(2_000);
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }, CTRL_ID, 'sess_b'), deps);

    fake.setHasTurnId(false);
    fake.setSnapshot({ hasActiveTurn: false });
    fake.setState('idle');
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    observeControllerProgressEvent(chatEvent('session_state', { state: 'idle' }, CTRL_ID, 'sess_b'), deps);
    expect(getControllerRecoveryStatus().phase).toBe('failed');

    // Intervening system turn starts before backoff expires -> invalidates confirmation and cancels display timer.
    clock += 2_000;
    vi.advanceTimersByTime(2_000);
    observeControllerProgressEvent(chatEvent('turn_started', { trigger: 'system' }, CTRL_ID, 'sess_b'), deps);

    clock += backoffMs;
    vi.advanceTimersByTime(backoffMs);
    expect(getControllerRecoveryStatus().phase).toBe('failed');
  });
});
