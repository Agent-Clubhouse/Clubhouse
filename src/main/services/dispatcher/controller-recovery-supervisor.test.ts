import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentRuntime,
  ChatEvent,
  ChatPendingWorkDiagnostic,
  ChatSessionState,
  PreservedQueuedMessage,
  RuntimePendingSnapshot,
} from '../../../shared/chat';
import {
  controllerRecoverySummary,
  isControllerRecoveryStatus,
  type ControllerRecoveryStatus,
} from '../../../shared/controller-recovery';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: vi.fn(() => undefined) }));
vi.mock('../agent-system', () => ({ isAgentRunning: vi.fn(() => false) }));
vi.mock('../annex-permission-queue', () => ({ listPendingForAgent: vi.fn(() => []) }));
vi.mock('../clubhouse-mcp/dispatcher-gate', () => ({ isDispatcherAgent: vi.fn(() => false) }));
vi.mock('../clubhouse-mcp/mcp-call-gate', () => ({ mcpCallAccess: vi.fn(() => 'closed') }));
vi.mock('./dispatcher-settings', () => ({ isDispatcherEnabled: vi.fn(() => true) }));
vi.mock('./dispatcher-requests', () => ({
  onRequestsChanged: vi.fn(() => () => {}),
  requestsUnderWay: vi.fn(() => 0),
}));

import { appLog } from '../log-service';
import {
  _resetControllerRecoveryForTesting,
  CONTROLLER_NO_PROGRESS_MS,
  evaluateControllerNoProgress,
  getControllerRecoveryStatus,
  MAX_PRESERVED_QUEUE_BYTES,
  MAX_QUEUED_ITEM_TEXT_CHARS,
  observeControllerProgressEvent,
  onControllerRecoveryChanged,
  RECOVERY_BACKOFF_BASE_MS,
  RECOVERY_BACKOFF_MAX_MS,
  RECOVERY_IDEMPOTENCY_TTL_MS,
  RECOVERY_RATE_LIMIT_MAX,
  RECOVERY_RATE_LIMIT_WINDOW_MS,
  requestOwnControllerRecovery,
  requestSelfControllerRecovery,
  syncControllerWaitingObservation,
  type ControllerRecoveryDeps,
  type DurableRecoveryQueueFence,
} from './controller-recovery-supervisor';

const CONTROLLER_ID = 'ctrl_1';
const BASE_NOW = 1_700_000_000_000;

interface FakeRuntimeOptions {
  kind?: 'chat' | 'pty';
  running?: boolean;
  state?: ChatSessionState;
  turnState?: ChatSessionState | 'unknown';
  snapshot?: Partial<RuntimePendingSnapshot>;
  diagnostic?: Partial<ChatPendingWorkDiagnostic>;
  hasPendingNonHeld?: boolean;
  queueStateIds?: string[];
  omitFreeze?: boolean;
  omitSnapshot?: boolean;
}

function makeFakeRuntime(opts: FakeRuntimeOptions = {}) {
  let running = opts.running ?? true;
  let state: ChatSessionState = opts.state ?? 'idle';
  let snapshot: RuntimePendingSnapshot = {
    pendingPermissionIds: [],
    pendingQuestionIds: [],
    queuedMessages: [],
    hasActiveTurn: false,
    inFlightToolCount: 0,
    ...opts.snapshot,
  };
  let diagnostic: ChatPendingWorkDiagnostic = {
    state,
    hasTurnId: false,
    draining: false,
    queuedCount: snapshot.queuedMessages.length,
    pendingTurnsCount: 0,
    driverId: 'fake-driver',
    ...opts.diagnostic,
  };
  let hasPendingNonHeld = opts.hasPendingNonHeld ?? false;
  let queueStateIds = opts.queueStateIds;
  const freezeReleases: boolean[] = [];

  const runtime: Partial<AgentRuntime> = {
    kind: opts.kind ?? 'chat',
    agentId: CONTROLLER_ID,
    isRunning: () => running,
    getState: () => state,
    ...(opts.turnState !== undefined && { getTurnState: () => opts.turnState! }),
    hasPendingWork: (o?: { heldQueue?: boolean }) =>
      o?.heldQueue === false ? hasPendingNonHeld : (hasPendingNonHeld || snapshot.queuedMessages.length > 0),
    getPendingWorkDiagnostic: () => ({ ...diagnostic, state }),
    ...(!opts.omitSnapshot && {
      getPendingSnapshot: () => ({
        ...snapshot,
        pendingPermissionIds: [...snapshot.pendingPermissionIds],
        pendingQuestionIds: [...snapshot.pendingQuestionIds],
        queuedMessages: snapshot.queuedMessages.map((m) => ({ ...m })),
      }),
    }),
    ...(!opts.omitFreeze && {
      freezeQueueForStop: () => ({
        snapshot: () => ({
          ...snapshot,
          pendingPermissionIds: [...snapshot.pendingPermissionIds],
          pendingQuestionIds: [...snapshot.pendingQuestionIds],
          queuedMessages: snapshot.queuedMessages.map((m) => ({ ...m })),
        }),
        release: (discard = false) => { freezeReleases.push(discard); },
      }),
    }),
    getQueueState: () => ({
      queuedMessageIds: queueStateIds ?? snapshot.queuedMessages.map((m) => m.messageId),
      queueStateSeq: 1,
      queueRemovalSupported: true,
    }),
  };

  return {
    runtime: runtime as AgentRuntime,
    freezeReleases,
    setRunning: (v: boolean) => { running = v; },
    setState: (s: ChatSessionState) => { state = s; },
    setSnapshot: (next: Partial<RuntimePendingSnapshot>) => {
      snapshot = { ...snapshot, ...next };
      diagnostic = { ...diagnostic, queuedCount: snapshot.queuedMessages.length };
    },
    setDiagnostic: (next: Partial<ChatPendingWorkDiagnostic>) => {
      diagnostic = { ...diagnostic, ...next };
    },
    setHasPendingNonHeld: (v: boolean) => { hasPendingNonHeld = v; },
    setQueueStateIds: (ids: string[] | undefined) => { queueStateIds = ids; },
  };
}

function makeProvenFence(initialExisting = false) {
  let existing = initialExisting;
  const preserved: Array<{ controllerId: string; attemptId: string; generation: number; messages: PreservedQueuedMessage[] }> = [];
  const rollbacks: Array<{ controllerId: string; attemptId: string; generation: number }> = [];

  const fence: DurableRecoveryQueueFence = {
    exactAtomicPreservation: true,
    exactRestoreSupported: true,
    hasExistingPreserved: vi.fn(async () => existing),
    preserveExact: vi.fn(async (controllerId, attemptId, generation, messages) => {
      const cloned = messages.map((m) => ({ ...m }));
      preserved.push({ controllerId, attemptId, generation, messages: cloned });
      existing = true;
      return { committed: true as const, preservedIds: cloned.map((m) => m.messageId), generation };
    }),
    rollbackPreserved: vi.fn(async (controllerId, attemptId, generation) => {
      rollbacks.push({ controllerId, attemptId, generation });
      const idx = preserved.findIndex((p) => p.controllerId === controllerId && p.attemptId === attemptId && p.generation === generation);
      if (idx >= 0) {
        preserved.splice(idx, 1);
        existing = preserved.length > 0;
      }
    }),
  };

  return { fence, preserved, rollbacks, setExisting: (v: boolean) => { existing = v; } };
}

function queuedItem(id: string, overrides: Partial<PreservedQueuedMessage> = {}): PreservedQueuedMessage {
  return {
    messageId: id,
    source: 'mcp',
    queuedAt: BASE_NOW - 5_000,
    text: `Queued payload for ${id}`,
    ...overrides,
  };
}

function chatEvent(type: ChatEvent['type'], data: unknown, agentId = CONTROLLER_ID): ChatEvent {
  return { v: 1, agentId, sessionId: 'sess_1', seq: 1, ts: BASE_NOW, type, data } as unknown as ChatEvent;
}

let now = BASE_NOW;
let attemptCounter = 0;

function baseDeps(over: Partial<ControllerRecoveryDeps> = {}): ControllerRecoveryDeps {
  return {
    controllerAgentId: () => CONTROLLER_ID,
    isEnabled: () => true,
    isCallerDispatcherController: (id) => id === CONTROLLER_ID,
    mcpAccess: (id) => (id === CONTROLLER_ID ? 'open' : 'closed'),
    isRunning: () => true,
    listPendingPermissions: () => [],
    requestsUnderWay: () => 0,
    hasExistingPreservedQueue: async () => false,
    holdDeliveries: async (_id, fn) => fn(),
    executeRecovery: vi.fn(async () => ({ work: 'now' })),
    now: () => now,
    newAttemptId: () => `rec_test_${++attemptCounter}`,
    ...over,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  _resetControllerRecoveryForTesting();
  now = BASE_NOW;
  attemptCounter = 0;
});

afterEach(() => {
  _resetControllerRecoveryForTesting();
  vi.useRealTimers();
});

describe('shared ControllerRecoveryStatus contract (#5187)', () => {
  it('validates bounded status payloads and rejects unknown fields or control characters', () => {
    const valid: ControllerRecoveryStatus = {
      version: 1,
      phase: 'pending',
      trigger: 'no_progress',
      reason: 'unsafe_pending_approvals',
      attemptId: 'rec_1',
      updatedAt: BASE_NOW,
      stalled: true,
      stalledSince: BASE_NOW - 1000,
      preservedQueuedCount: 1,
      preservedQueuedIds: ['msg_1'],
      blockedBy: {
        pendingApprovals: 1,
        pendingQuestions: 0,
        inFlightTools: 0,
        unknownOutcomes: 0,
        queuedMessages: 1,
        existingPreservedQueue: false,
      },
    };
    expect(isControllerRecoveryStatus(valid)).toBe(true);
    expect(controllerRecoverySummary(valid)).toContain('Recovery pending');
    expect(controllerRecoverySummary(valid)).toContain('No progress observed');
    expect(isControllerRecoveryStatus({ ...valid, extraField: 'nope' })).toBe(false);
    expect(isControllerRecoveryStatus({ ...valid, attemptId: 'bad\nid' })).toBe(false);
    expect(isControllerRecoveryStatus({ ...valid, preservedQueuedIds: Array(51).fill('m') })).toBe(false);
  });
});

describe('trusted self-identity boundary (#5187)', () => {
  it('refuses callers outside the trusted controller boundary without touching runtime or status', async () => {
    const fake = makeFakeRuntime();
    const executeRecovery = vi.fn(async () => undefined);
    const deps = baseDeps({ getRuntime: () => fake.runtime, executeRecovery });

    // Visible chat, ordinary agent, helper, empty string all fail closed.
    for (const caller of ['', 'dispatcher-chat', 'ordinary-agent', 'helper-1']) {
      const res = await requestSelfControllerRecovery(caller, { idempotencyKey: 'k1' }, deps);
      expect(res.outcome).toBe('refused');
      expect(res.reason).toBe('identity_unverified');
    }
    // Matching ID but closed MCP gate or false dispatcher-gate also fails closed.
    expect((await requestSelfControllerRecovery(CONTROLLER_ID, {}, { ...deps, mcpAccess: () => 'closed' })).reason).toBe('identity_unverified');
    expect((await requestSelfControllerRecovery(CONTROLLER_ID, {}, { ...deps, isCallerDispatcherController: () => false })).reason).toBe('identity_unverified');
    expect((await requestSelfControllerRecovery(CONTROLLER_ID, {}, { ...deps, isEnabled: () => false })).reason).toBe('controller_disabled');

    expect(executeRecovery).not.toHaveBeenCalled();
    expect(fake.freezeReleases).toEqual([]);
    expect(getControllerRecoveryStatus().phase).toBe('idle');
  });

  it('allows the verified hidden controller itself to recover when safe', async () => {
    const fake = makeFakeRuntime();
    const executeRecovery = vi.fn(async () => undefined);
    const seen: string[] = [];
    const unsub = onControllerRecoveryChanged((s) => seen.push(s.phase));

    const res = await requestSelfControllerRecovery(
      CONTROLLER_ID,
      { idempotencyKey: 'self-1' },
      baseDeps({ getRuntime: () => fake.runtime, executeRecovery }),
    );
    unsub();

    expect(res.outcome).toBe('recovered');
    expect(executeRecovery).toHaveBeenCalledTimes(1);
    expect(fake.freezeReleases).toEqual([true]);
    expect(seen).toEqual(['recovering', 'idle']);
  });
});

describe('unsafe recovery refusals: approvals, questions, tools, and UNKNOWN outcomes (#5187)', () => {
  it('refuses recovery when pending human approvals exist in runtime snapshot or shared permission queue', async () => {
    const executeRecovery = vi.fn(async () => undefined);
    const fake = makeFakeRuntime({ snapshot: { pendingPermissionIds: ['perm_1'] }, state: 'waiting_permission' });

    const r1 = await requestOwnControllerRecovery(
      { trigger: 'self_request' },
      baseDeps({ getRuntime: () => fake.runtime, executeRecovery }),
    );
    expect(r1.outcome).toBe('pending');
    expect(r1.reason).toBe('unsafe_pending_approvals');
    expect(r1.blockedBy?.pendingApprovals).toBe(1);
    expect(getControllerRecoveryStatus().phase).toBe('pending');

    // Mirrored approval in annex-permission-queue alone still blocks even if runtime snapshot looks idle.
    const idleFake = makeFakeRuntime({ state: 'idle' });
    const r2 = await requestOwnControllerRecovery(
      { trigger: 'self_request' },
      baseDeps({
        getRuntime: () => idleFake.runtime,
        listPendingPermissions: () => [{ requestId: 'queue_perm_1' }],
        executeRecovery,
      }),
    );
    expect(r2.outcome).toBe('pending');
    expect(r2.reason).toBe('unsafe_pending_approvals');
    expect(executeRecovery).not.toHaveBeenCalled();
  });

  it('refuses recovery when open questions or in-flight tools exist', async () => {
    const executeRecovery = vi.fn(async () => undefined);

    const qFake = makeFakeRuntime({ snapshot: { pendingQuestionIds: ['q_1'] }, state: 'waiting_input' });
    const rQ = await requestOwnControllerRecovery({ trigger: 'self_request' }, baseDeps({ getRuntime: () => qFake.runtime, executeRecovery }));
    expect(rQ.outcome).toBe('pending');
    expect(rQ.reason).toBe('unsafe_pending_questions');

    const tFake = makeFakeRuntime({ snapshot: { inFlightToolCount: 2 }, state: 'running' });
    const rT = await requestOwnControllerRecovery({ trigger: 'self_request' }, baseDeps({ getRuntime: () => tFake.runtime, executeRecovery }));
    expect(rT.outcome).toBe('pending');
    expect(rT.reason).toBe('unsafe_in_flight_tools');
    expect(rT.blockedBy?.inFlightTools).toBe(2);
    expect(executeRecovery).not.toHaveBeenCalled();
  });

  it('preserves residual receiptless UNKNOWN outcomes and refuses recovery even when runtime reports idle', async () => {
    const executeRecovery = vi.fn(async () => undefined);

    // Matches CIParentFixtureParity contract: pre-start hold released, state === 'idle',
    // yet residual receiptless pendingTurns reservation remains UNKNOWN.
    const unknownFake = makeFakeRuntime({
      state: 'idle',
      snapshot: { hasActiveTurn: true },
      diagnostic: { pendingTurnsCount: 1, hasTurnId: false, draining: false },
      hasPendingNonHeld: true,
    });

    const res = await requestOwnControllerRecovery(
      { trigger: 'self_request' },
      baseDeps({ getRuntime: () => unknownFake.runtime, executeRecovery }),
    );
    expect(res.outcome).toBe('pending');
    expect(res.reason).toBe('unsafe_unknown_outcome');
    expect(res.blockedBy?.unknownOutcomes).toBe(1);
    expect(res.status.phase).toBe('pending');
    expect(executeRecovery).not.toHaveBeenCalled();
  });
});

describe('durable fence enforcement: pre-existing file, truncation, omitted metadata, and crash/unknown acceptance (#5187)', () => {
  it('refuses fail-closed when runtime lacks a durable freeze/snapshot fence (PTY, unknown turn state, or missing handle)', async () => {
    const executeRecovery = vi.fn(async () => undefined);

    for (const fake of [
      makeFakeRuntime({ kind: 'pty', turnState: 'unknown' }),
      makeFakeRuntime({ kind: 'chat', omitFreeze: true }),
      makeFakeRuntime({ kind: 'chat', omitSnapshot: true }),
    ]) {
      const res = await requestOwnControllerRecovery({ trigger: 'self_request' }, baseDeps({ getRuntime: () => fake.runtime, executeRecovery }));
      expect(res.outcome).toBe('refused');
      expect(res.reason).toBe('unsafe_no_durable_fence');
      expect(res.status.phase).toBe('failed');
    }

    // Running controller with no runtime object also fails closed.
    const noRuntime = await requestOwnControllerRecovery(
      { trigger: 'self_request' },
      baseDeps({ getRuntime: () => undefined, isRunning: () => true, executeRecovery }),
    );
    expect(noRuntime.outcome).toBe('refused');
    expect(noRuntime.reason).toBe('unsafe_no_durable_fence');
    expect(executeRecovery).not.toHaveBeenCalled();
  });

  it('refuses before any persistence, stop, or wake when queued messages exist without a proven end-to-end durable fence', async () => {
    const executeRecovery = vi.fn(async () => undefined);
    const fake = makeFakeRuntime({
      snapshot: { queuedMessages: [queuedItem('msg_keep_1'), queuedItem('msg_keep_2')] },
    });

    const res = await requestOwnControllerRecovery(
      { trigger: 'self_request' },
      baseDeps({ getRuntime: () => fake.runtime, executeRecovery, durableQueueFence: undefined }),
    );
    expect(res.outcome).toBe('refused');
    expect(res.reason).toBe('unsafe_no_durable_fence');
    expect(res.status.phase).toBe('failed');
    expect(res.blockedBy?.queuedMessages).toBe(2);
    expect(fake.freezeReleases).toEqual([false]);
    expect(executeRecovery).not.toHaveBeenCalled();
  });

  it('refuses before any write or stop when a pre-existing preservation file already exists on disk', async () => {
    const executeRecovery = vi.fn(async () => undefined);
    const fake = makeFakeRuntime({
      snapshot: { queuedMessages: [queuedItem('msg_1')] },
    });
    const { fence, preserved } = makeProvenFence(true);

    const liveRes = await requestOwnControllerRecovery(
      { trigger: 'self_request' },
      baseDeps({ getRuntime: () => fake.runtime, durableQueueFence: fence, executeRecovery }),
    );
    expect(liveRes.outcome).toBe('refused');
    expect(liveRes.reason).toBe('unsafe_existing_preserved_queue');
    expect(liveRes.blockedBy?.existingPreservedQueue).toBe(true);
    expect(fake.freezeReleases).toEqual([false]);
    expect(preserved).toHaveLength(0);
    expect(executeRecovery).not.toHaveBeenCalled();

    // Also refuses for sleeping controller when pre-existing preservation file exists.
    const sleepRes = await requestOwnControllerRecovery(
      { trigger: 'self_request' },
      baseDeps({ getRuntime: () => undefined, isRunning: () => false, durableQueueFence: fence, executeRecovery }),
    );
    expect(sleepRes.outcome).toBe('refused');
    expect(sleepRes.reason).toBe('unsafe_existing_preserved_queue');
    expect(executeRecovery).not.toHaveBeenCalled();
  });

  it('refuses before any write or stop on truncation risk (oversized item, byte-budget overflow, or evicted snapshot IDs)', async () => {
    const executeRecovery = vi.fn(async () => undefined);
    const { fence, preserved } = makeProvenFence(false);

    // 1. Single message exceeding MAX_QUEUED_ITEM_TEXT_CHARS.
    const longItem = queuedItem('msg_long', { text: 'x'.repeat(MAX_QUEUED_ITEM_TEXT_CHARS + 1) });
    const f1 = makeFakeRuntime({ snapshot: { queuedMessages: [longItem] } });
    const r1 = await requestOwnControllerRecovery({ trigger: 'self_request' }, baseDeps({ getRuntime: () => f1.runtime, durableQueueFence: fence, executeRecovery }));
    expect(r1.outcome).toBe('refused');
    expect(r1.reason).toBe('unsafe_queue_truncation');
    expect(f1.freezeReleases).toEqual([false]);

    // 2. Total serialized queue exceeding MAX_PRESERVED_QUEUE_BYTES.
    const chunkText = 'a'.repeat(900);
    const count = Math.ceil(MAX_PRESERVED_QUEUE_BYTES / 900) + 2;
    const hugeQueue = Array.from({ length: count }, (_, i) => queuedItem(`msg_big_${i}`, { text: chunkText }));
    const f2 = makeFakeRuntime({ snapshot: { queuedMessages: hugeQueue } });
    const r2 = await requestOwnControllerRecovery({ trigger: 'self_request' }, baseDeps({ getRuntime: () => f2.runtime, durableQueueFence: fence, executeRecovery }));
    expect(r2.outcome).toBe('refused');
    expect(r2.reason).toBe('unsafe_queue_truncation');
    expect(f2.freezeReleases).toEqual([false]);

    // 3. Authoritative queue_state reports IDs already dropped from snapshot.
    const f3 = makeFakeRuntime({
      snapshot: { queuedMessages: [queuedItem('msg_2')] },
      queueStateIds: ['msg_1_evicted', 'msg_2'],
    });
    const r3 = await requestOwnControllerRecovery({ trigger: 'self_request' }, baseDeps({ getRuntime: () => f3.runtime, durableQueueFence: fence, executeRecovery }));
    expect(r3.outcome).toBe('refused');
    expect(r3.reason).toBe('unsafe_queue_truncation');
    expect(f3.freezeReleases).toEqual([false]);

    expect(preserved).toHaveLength(0);
    expect(executeRecovery).not.toHaveBeenCalled();
  });

  it('refuses before any write or stop on omitted, invalid, or duplicate queue metadata', async () => {
    const executeRecovery = vi.fn(async () => undefined);
    const { fence, preserved } = makeProvenFence(false);

    const badQueues: PreservedQueuedMessage[][] = [
      [queuedItem('')], // omitted messageId
      [queuedItem('dup_1'), queuedItem('dup_1')], // duplicate messageId
      [queuedItem('msg_src', { source: 'unknown_source' as PreservedQueuedMessage['source'] })], // invalid source
      [queuedItem('msg_ts', { queuedAt: 0 })], // omitted timestamp
      [queuedItem('msg_nan', { queuedAt: Number.NaN })], // non-finite timestamp
      [queuedItem('msg_empty', { text: '   ' })], // empty text
    ];

    for (const bad of badQueues) {
      const f = makeFakeRuntime({ snapshot: { queuedMessages: bad } });
      const res = await requestOwnControllerRecovery({ trigger: 'self_request' }, baseDeps({ getRuntime: () => f.runtime, durableQueueFence: fence, executeRecovery }));
      expect(res.outcome).toBe('refused');
      expect(res.reason).toBe('unsafe_queue_metadata_loss');
      expect(f.freezeReleases).toEqual([false]);
    }
    expect(preserved).toHaveLength(0);
    expect(executeRecovery).not.toHaveBeenCalled();
  });

  it('preserves exact IDs, metadata, payload, and order when a proven end-to-end durable fence is supplied', async () => {
    const items = [
      queuedItem('msg_alpha', { source: 'user', queuedAt: BASE_NOW - 10_000, text: 'secret-token-should-not-log first' }),
      queuedItem('msg_beta', { source: 'mcp', queuedAt: BASE_NOW - 5_000, text: 'second queued payload' }),
    ];
    const fake = makeFakeRuntime({ snapshot: { queuedMessages: items } });
    const { fence, preserved } = makeProvenFence(false);
    const executeRecovery = vi.fn(async () => undefined);
    const phases: ControllerRecoveryStatus[] = [];
    const unsub = onControllerRecoveryChanged((s) => phases.push(s));

    const res = await requestOwnControllerRecovery(
      { trigger: 'self_request' },
      baseDeps({ getRuntime: () => fake.runtime, durableQueueFence: fence, executeRecovery }),
    );
    unsub();

    expect(res.outcome).toBe('recovered');
    expect(res.preservedQueuedIds).toEqual(['msg_alpha', 'msg_beta']);
    expect(preserved).toHaveLength(1);
    expect(preserved[0].messages).toEqual(items);
    expect(fake.freezeReleases).toEqual([true]);
    expect(phases.map((p) => p.phase)).toEqual(['recovering', 'idle']);
    expect(phases[0].preservedQueuedIds).toEqual(['msg_alpha', 'msg_beta']);
    // No private message content ever enters appLog.
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('secret-token-should-not-log');
  });

  it('handles crash/unknown acceptance mid-recovery: rolls back if still live, retains durable queue if stopped, and never replays', async () => {
    const items = [queuedItem('msg_crash_1')];

    // Case A: execution throws while runtime is STILL running -> roll back exact staged generation and release freeze(false).
    const liveFake = makeFakeRuntime({ snapshot: { queuedMessages: items } });
    const liveFence = makeProvenFence(false);
    const resLive = await requestOwnControllerRecovery(
      { trigger: 'self_request' },
      baseDeps({
        getRuntime: () => liveFake.runtime,
        isRunning: () => true,
        durableQueueFence: liveFence.fence,
        executeRecovery: vi.fn(async () => { throw new Error('stop_failed_before_exit'); }),
      }),
    );
    expect(resLive.outcome).toBe('failed');
    expect(resLive.reason).toBe('recovery_failed');
    expect(resLive.nextRetryAt).toBe(BASE_NOW + RECOVERY_BACKOFF_BASE_MS);
    expect(liveFence.rollbacks).toHaveLength(1);
    expect(liveFence.preserved).toHaveLength(0);
    expect(liveFake.freezeReleases).toEqual([false]);

    // Advance past backoff for Case B.
    now += RECOVERY_BACKOFF_BASE_MS + 1;

    // Case B: execution throws AFTER runtime already exited/crashed -> retain committed durable record intact, release freeze(true), no rollback/replay.
    const crashFake = makeFakeRuntime({ snapshot: { queuedMessages: items } });
    const crashFence = makeProvenFence(false);
    const resCrash = await requestOwnControllerRecovery(
      { trigger: 'self_request' },
      baseDeps({
        getRuntime: () => crashFake.runtime,
        isRunning: () => crashFake.runtime.isRunning(),
        durableQueueFence: crashFence.fence,
        executeRecovery: vi.fn(async () => {
          crashFake.setRunning(false);
          throw new Error('process_exited_unknown_acceptance');
        }),
      }),
    );
    expect(resCrash.outcome).toBe('failed');
    expect(resCrash.reason).toBe('recovery_failed');
    expect(resCrash.preservedQueuedIds).toEqual(['msg_crash_1']);
    expect(crashFence.rollbacks).toHaveLength(0);
    expect(crashFence.preserved).toHaveLength(1);
    expect(crashFake.freezeReleases).toEqual([true]);
    expect(getControllerRecoveryStatus().phase).toBe('failed');
  });
});

describe('rate limit, exponential backoff, and idempotency (#5187)', () => {
  it('enforces rolling rate limit and recovers capacity after window elapses', async () => {
    const executeRecovery = vi.fn(async () => undefined);
    const deps = baseDeps({
      getRuntime: () => makeFakeRuntime().runtime,
      executeRecovery,
    });

    for (let i = 0; i < RECOVERY_RATE_LIMIT_MAX; i++) {
      now += 1_000;
      const ok = await requestOwnControllerRecovery({ trigger: 'self_request' }, deps);
      expect(ok.outcome).toBe('recovered');
    }
    expect(executeRecovery).toHaveBeenCalledTimes(RECOVERY_RATE_LIMIT_MAX);

    now += 1_000;
    const limited = await requestOwnControllerRecovery({ trigger: 'self_request' }, deps);
    expect(limited.outcome).toBe('refused');
    expect(limited.reason).toBe('rate_limited');
    expect(limited.retryAfterMs).toBeGreaterThan(0);
    expect(limited.nextRetryAt).toBeDefined();
    expect(executeRecovery).toHaveBeenCalledTimes(RECOVERY_RATE_LIMIT_MAX);

    // Move past the rolling window for the oldest attempt.
    now = BASE_NOW + 1_000 + RECOVERY_RATE_LIMIT_WINDOW_MS + 1;
    const allowedAgain = await requestOwnControllerRecovery({ trigger: 'self_request' }, deps);
    expect(allowedAgain.outcome).toBe('recovered');
    expect(executeRecovery).toHaveBeenCalledTimes(RECOVERY_RATE_LIMIT_MAX + 1);
  });

  it('applies exponential backoff on consecutive failures and resets on success', async () => {
    let shouldFail = true;
    const executeRecovery = vi.fn(async () => {
      if (shouldFail) throw new Error('boom');
    });
    const deps = baseDeps({
      getRuntime: () => makeFakeRuntime().runtime,
      executeRecovery,
    });

    // Failure 1 -> 15s backoff.
    const f1 = await requestOwnControllerRecovery({ trigger: 'self_request' }, deps);
    expect(f1.outcome).toBe('failed');
    expect(f1.nextRetryAt).toBe(now + RECOVERY_BACKOFF_BASE_MS);

    // Immediate retry refused during backoff.
    const blocked = await requestOwnControllerRecovery({ trigger: 'self_request' }, deps);
    expect(blocked.outcome).toBe('refused');
    expect(blocked.reason).toBe('backoff_active');
    expect(executeRecovery).toHaveBeenCalledTimes(1);

    // Advance past 15s -> Failure 2 -> 30s backoff.
    now += RECOVERY_BACKOFF_BASE_MS;
    const f2 = await requestOwnControllerRecovery({ trigger: 'self_request' }, deps);
    expect(f2.outcome).toBe('failed');
    expect(f2.nextRetryAt).toBe(now + RECOVERY_BACKOFF_BASE_MS * 2);
    expect(f2.nextRetryAt! - now).toBeLessThanOrEqual(RECOVERY_BACKOFF_MAX_MS);

    // Advance past 30s -> Success resets backoff.
    now += RECOVERY_BACKOFF_BASE_MS * 2;
    shouldFail = false;
    const ok = await requestOwnControllerRecovery({ trigger: 'self_request' }, deps);
    expect(ok.outcome).toBe('recovered');
    expect(getControllerRecoveryStatus().phase).toBe('idle');
  });

  it('deduplicates concurrent and replayed retries with the same idempotencyKey within TTL', async () => {
    let release!: () => void;
    const executeRecovery = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const deps = baseDeps({ getRuntime: () => makeFakeRuntime().runtime, executeRecovery });

    const p1 = requestOwnControllerRecovery({ trigger: 'self_request', idempotencyKey: 'idem-abc' }, deps);
    const p2 = requestOwnControllerRecovery({ trigger: 'self_request', idempotencyKey: 'idem-abc' }, deps);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.outcome).toBe('recovered');
    expect(r2.outcome).toBe('recovered');
    expect(r2.deduplicated).toBe(true);
    expect(r2.attemptId).toBe(r1.attemptId);
    expect(executeRecovery).toHaveBeenCalledTimes(1);

    // Replayed retry after settlement returns cached result without executing again.
    const r3 = await requestOwnControllerRecovery({ trigger: 'self_request', idempotencyKey: 'idem-abc' }, deps);
    expect(r3.deduplicated).toBe(true);
    expect(r3.attemptId).toBe(r1.attemptId);
    expect(executeRecovery).toHaveBeenCalledTimes(1);

    // After TTL expires, the key can run a fresh attempt.
    now += RECOVERY_IDEMPOTENCY_TTL_MS + 1;
    executeRecovery.mockImplementationOnce(async () => undefined);
    const r4 = await requestOwnControllerRecovery({ trigger: 'self_request', idempotencyKey: 'idem-abc' }, deps);
    expect(r4.deduplicated).toBeUndefined();
    expect(executeRecovery).toHaveBeenCalledTimes(2);
  });
});

describe('independent no-progress observer: silent idle stalls and visible blocked states (#5187)', () => {
  it('surfaces visible blocked/stalled status on silent idle stall even when recovery is refused', async () => {
    const executeRecovery = vi.fn(async () => undefined);
    // Silent idle controller holding a queued item with no durable fence -> recovery will refuse,
    // yet stalled/blocked status MUST still be visible!
    const fake = makeFakeRuntime({
      state: 'idle',
      snapshot: { queuedMessages: [queuedItem('msg_stuck_1')] },
    });
    const deps = baseDeps({
      getRuntime: () => fake.runtime,
      executeRecovery,
      noProgressThresholdMs: CONTROLLER_NO_PROGRESS_MS,
    });

    syncControllerWaitingObservation(deps);
    expect(getControllerRecoveryStatus().phase).toBe('idle');

    // System turn start does NOT count as forward progress.
    now += CONTROLLER_NO_PROGRESS_MS / 2;
    observeControllerProgressEvent(chatEvent('turn_started', { trigger: 'system' }), deps);
    expect(getControllerRecoveryStatus().stalled).toBeUndefined();

    // Advance past threshold -> observer fires, recovery refuses due to missing fence, stalled status surfaces.
    now += CONTROLLER_NO_PROGRESS_MS / 2;
    const res = await evaluateControllerNoProgress(deps);
    expect(res?.outcome).toBe('refused');
    expect(res?.reason).toBe('unsafe_no_durable_fence');
    const status = getControllerRecoveryStatus();
    expect(status.phase).toBe('failed');
    expect(status.stalled).toBe(true);
    expect(status.stalledSince).toBe(BASE_NOW + CONTROLLER_NO_PROGRESS_MS);
    expect(status.blockedBy?.queuedMessages).toBe(1);
    expect(executeRecovery).not.toHaveBeenCalled();

    // Once queued work actually clears and genuine progress occurs, status clears to idle.
    fake.setSnapshot({ queuedMessages: [] });
    fake.setQueueStateIds([]);
    now += 1_000;
    observeControllerProgressEvent(chatEvent('turn_ended', { stopReason: 'end_turn' }), deps);
    expect(getControllerRecoveryStatus().phase).toBe('idle');
    expect(getControllerRecoveryStatus().stalled).toBeUndefined();
  });

  it('surfaces visible pending blocked state on silent stall caused by unresolved UNKNOWN outcome', async () => {
    const executeRecovery = vi.fn(async () => undefined);
    const fake = makeFakeRuntime({
      state: 'idle',
      snapshot: { hasActiveTurn: true },
      diagnostic: { pendingTurnsCount: 1 },
      hasPendingNonHeld: true,
    });
    const deps = baseDeps({
      getRuntime: () => fake.runtime,
      executeRecovery,
      noProgressThresholdMs: 60_000,
    });

    syncControllerWaitingObservation(deps);
    now += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);

    const status = getControllerRecoveryStatus();
    expect(status.phase).toBe('pending');
    expect(status.reason).toBe('unsafe_unknown_outcome');
    expect(status.stalled).toBe(true);
    expect(status.blockedBy?.unknownOutcomes).toBe(1);
    expect(executeRecovery).not.toHaveBeenCalled();
  });
});
