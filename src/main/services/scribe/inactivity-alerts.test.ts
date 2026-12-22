import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChatEvent } from '../../../shared/chat';
import {
  ScribeEventCollector,
  type ScribeCollectedEvent,
  type ScribeTarget,
  type ScribeTargetRegistration,
} from './event-collector';
import { emitLocalQueueTransition } from './queue-telemetry';
import { onAppEvent, publishAppEvent, type AppEvent } from '../app-event-bus';
import {
  ScribeInactivityEngine,
  DEFAULT_RECONNECT_GRACE_MS,
  MAX_ALERT_SUMMARY_CHARS,
  sanitizeInactivityState,
  type InactivityAlertDeliveryInput,
  type InactivityEngineClock,
  type InactivityEngineState,
  type InactivityWaitStorage,
  type ScribeInactivityAlertPayload,
  type ScribeInactivityEngineDeps,
} from './inactivity-alerts';

// ── Deterministic Clock ──────────────────────────────────────────────────────

class FakeClock implements InactivityEngineClock {
  private currentMs: number;
  private nextId = 1;
  private timers = new Map<number, { dueAt: number; fn: () => void }>();

  constructor(startMs = Date.parse('2026-12-06T00:00:00.000Z')) {
    this.currentMs = startMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { dueAt: this.currentMs + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number') this.timers.delete(handle);
  }

  activeTimerCount(): number {
    return this.timers.size;
  }

  /** Advance clock smoothly, firing any timers in dueAt order. */
  advance(ms: number): void {
    const target = this.currentMs + ms;
    for (;;) {
      let next: { id: number; dueAt: number; fn: () => void } | null = null;
      for (const [id, t] of this.timers) {
        if (t.dueAt <= target && (!next || t.dueAt < next.dueAt)) {
          next = { id, dueAt: t.dueAt, fn: t.fn };
        }
      }
      if (!next) break;
      this.timers.delete(next.id);
      this.currentMs = Math.max(this.currentMs, next.dueAt);
      next.fn();
    }
    this.currentMs = target;
  }

  /**
   * Simulate an OS sleep / lid-close wall-clock jump: the clock jumps straight
   * forward by `ms` without intermediate ticks, then any overdue timers fire
   * at the new wall-clock time.
   */
  jumpWallClock(ms: number): void {
    this.currentMs += ms;
    const due: Array<{ id: number; dueAt: number; fn: () => void }> = [];
    for (const [id, t] of this.timers) {
      if (t.dueAt <= this.currentMs) {
        due.push({ id, dueAt: t.dueAt, fn: t.fn });
      }
    }
    due.sort((a, b) => a.dueAt - b.dueAt);
    for (const t of due) {
      if (!this.timers.has(t.id)) continue;
      this.timers.delete(t.id);
      t.fn();
    }
  }
}

// ── Test Harness ─────────────────────────────────────────────────────────────

const LOCAL_MACHINE_ID = 'local';
const REMOTE_MACHINE_ID = 'remote-mac-00112233445566778899aabbccddeeff';

function emptyMetadata() {
  return {
    provider: 'claude-code',
    model: 'claude-opus-4-6',
    canonicalModelId: 'claude-opus-4-6',
    effort: 'high',
    contextWindow: { choice: null, usableTokens: null, compactAtTokens: null, usedTokens: null },
    routingMode: null,
    routingReason: null,
  };
}

function emptyUsage() {
  return {
    input: null,
    cachedInput: null,
    cacheWrite: null,
    output: null,
    reasoning: null,
    source: null,
    dedup: null,
    scope: null,
    completeness: null,
    durationMs: null,
  };
}

interface HarnessOptions {
  storage?: InactivityWaitStorage;
  clock?: FakeClock;
  dispatcherEnabled?: boolean;
  dispatcherAgentId?: string | null;
}

function createMemoryStorage(initial?: Partial<InactivityEngineState>): InactivityWaitStorage & { saved: InactivityEngineState[] } {
  let state: InactivityEngineState = {
    version: 1,
    rules: [],
    waits: [],
    offlineMachines: {},
    ...initial,
  };
  const saved: InactivityEngineState[] = [];
  return {
    saved,
    load: () => structuredClone(state),
    save: (next) => {
      state = structuredClone(next);
      saved.push(structuredClone(next));
    },
  };
}

function createHarness(opts: HarnessOptions = {}) {
  const clock = opts.clock ?? new FakeClock();
  const storage = opts.storage ?? createMemoryStorage();
  const registrations = new Map<string, ScribeTargetRegistration>();
  const collectedListeners = new Set<(event: ScribeCollectedEvent) => void>();
  const appEventListeners = new Set<(event: AppEvent) => void>();
  const chatEventListeners = new Set<(event: ChatEvent) => void>();

  const runningLocal = new Map<string, { name: string; projectId: string | null }>();
  const runningRemote = new Map<string, Map<string, { name: string; projectId: string | null }>>();
  const remoteHostOnline = new Map<string, boolean | undefined>();
  const localPendingInteraction = new Map<string, { question: boolean; permission: boolean }>();
  const localQueuedMessages = new Map<string, Set<string>>();
  const deliveredToDispatcher: InactivityAlertDeliveryInput[] = [];
  const emittedAlerts: ScribeInactivityAlertPayload[] = [];
  let seq = 0;

  let dispatcherEnabled = opts.dispatcherEnabled ?? true;
  let dispatcherAgentId: string | null = opts.dispatcherAgentId !== undefined ? opts.dispatcherAgentId : 'dispatcher_root';

  const collectorStub = {
    registerTargets: vi.fn((id: string, targets: readonly ScribeTarget[], kind: 'scribe' | 'inactivity_rule' = 'inactivity_rule') => {
      registrations.set(id, { id, kind, targets: [...targets] });
      return () => {
        registrations.delete(id);
      };
    }),
    unregisterTargets: vi.fn((id: string) => registrations.delete(id)),
    onCollectedEvent: vi.fn((listener: (event: ScribeCollectedEvent) => void) => {
      collectedListeners.add(listener);
      return () => {
        collectedListeners.delete(listener);
      };
    }),
  } as unknown as Pick<ScribeEventCollector, 'registerTargets' | 'unregisterTargets' | 'onCollectedEvent'>;

  const deliverAlert = vi.fn(async (input: InactivityAlertDeliveryInput) => {
    deliveredToDispatcher.push(input);
    return { delivered: dispatcherEnabled && !!dispatcherAgentId, woke: false };
  });

  const deps: ScribeInactivityEngineDeps = {
    clock,
    storage,
    collector: collectorStub,
    localMachineId: () => LOCAL_MACHINE_ID,
    onAppEvent: vi.fn((listener: (event: AppEvent) => void) => {
      appEventListeners.add(listener);
      return () => {
        appEventListeners.delete(listener);
      };
    }),
    onChatEvent: vi.fn((listener: (event: ChatEvent) => void) => {
      chatEventListeners.add(listener);
      return () => {
        chatEventListeners.delete(listener);
      };
    }),
    listAwakeTargets: () => {
      const out: Array<{ agentId: string; machineId: string; remote: boolean; projectId: string | null; name: string | null }> = [];
      for (const [agentId, info] of runningLocal) {
        out.push({ agentId, machineId: LOCAL_MACHINE_ID, remote: false, projectId: info.projectId, name: info.name });
      }
      for (const [machineId, agents] of runningRemote) {
        for (const [agentId, info] of agents) {
          out.push({ agentId, machineId, remote: true, projectId: info.projectId, name: info.name });
        }
      }
      return out;
    },
    isLocalAgentRunning: (agentId) => runningLocal.has(agentId),
    isRemoteAgentRunning: (machineId, agentId) => {
      const host = runningRemote.get(machineId.toLowerCase());
      if (!host) return undefined;
      return host.has(agentId);
    },
    isRemoteHostOnline: (machineId) => remoteHostOnline.get(machineId.toLowerCase()),
    hasLocalPendingInteraction: (agentId, reason) => {
      const entry = localPendingInteraction.get(agentId);
      if (!entry) return undefined;
      return reason === 'question' ? entry.question : entry.permission;
    },
    isLocalMessageStillQueued: (agentId, messageId) => {
      const set = localQueuedMessages.get(agentId);
      if (!set) return undefined;
      return set.has(messageId);
    },
    agentName: (agentId, machineId) => {
      if (!machineId || machineId === LOCAL_MACHINE_ID) {
        return runningLocal.get(agentId)?.name ?? null;
      }
      return runningRemote.get(machineId.toLowerCase())?.get(agentId)?.name ?? null;
    },
    deliverToDispatcherController: deliverAlert,
  };

  const engine = new ScribeInactivityEngine(deps);
  engine.onAlert((alert) => emittedAlerts.push(alert));

  const emitCollected = (partial: Record<string, unknown>) => {
    const event = {
      seq: ++seq,
      ts: clock.now(),
      parentAgentId: null,
      projectId: null,
      machineId: LOCAL_MACHINE_ID,
      metadata: emptyMetadata(),
      matchedRegistrationIds: [],
      ...partial,
    } as ScribeCollectedEvent;
    for (const listener of [...collectedListeners]) listener(event);
  };

  const emitApp = (event: AppEvent) => {
    for (const listener of [...appEventListeners]) listener(event);
  };

  const emitChat = (event: ChatEvent) => {
    for (const listener of [...chatEventListeners]) listener(event);
  };

  return {
    engine,
    clock,
    storage,
    collectorStub,
    registrations,
    collectedListeners,
    appEventListeners,
    chatEventListeners,
    runningLocal,
    runningRemote,
    remoteHostOnline,
    localPendingInteraction,
    localQueuedMessages,
    deliveredToDispatcher,
    emittedAlerts,
    deliverAlert,
    setDispatcherState: (enabled: boolean, id: string | null) => {
      dispatcherEnabled = enabled;
      dispatcherAgentId = id;
    },
    emitCollected,
    emitApp,
    emitChat,
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('ScribeInactivityEngine (#4753)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('has zero overhead when no rules are registered and detaches cleanly when rules are removed', () => {
    const h = createHarness();
    h.engine.start();

    expect(h.registrations.size).toBe(0);
    expect(h.collectedListeners.size).toBe(0);
    expect(h.appEventListeners.size).toBe(0);
    expect(h.chatEventListeners.size).toBe(0);
    expect(h.clock.activeTimerCount()).toBe(0);

    h.runningLocal.set('agent-1', { name: 'worker-1', projectId: 'proj-a' });
    const dispose = h.engine.registerRule({
      id: 'rule-1',
      kind: 'no_progress',
      thresholdMinutes: 15,
      targets: [{ kind: 'agent', agentId: 'agent-1' }],
      notifyOnHostOffline: false,
    });

    expect(h.registrations.size).toBe(1);
    expect(h.collectedListeners.size).toBe(1);
    expect(h.appEventListeners.size).toBe(1);
    expect(h.chatEventListeners.size).toBe(1);
    expect(h.clock.activeTimerCount()).toBe(1);

    dispose();

    expect(h.registrations.size).toBe(0);
    expect(h.collectedListeners.size).toBe(0);
    expect(h.appEventListeners.size).toBe(0);
    expect(h.chatEventListeners.size).toBe(0);
    expect(h.clock.activeTimerCount()).toBe(0);
    h.clock.advance(60 * 60_000);
    expect(h.emittedAlerts).toHaveLength(0);
    expect(h.deliveredToDispatcher).toHaveLength(0);
  });

  describe('no_progress alerts & host liveness independence', () => {
    it('fires deterministically after thresholdMinutes, resets on turn.ended and git.commit, and cancels on sleep', () => {
      const h = createHarness();
      h.engine.start();
      h.runningLocal.set('agent-1', { name: 'builder', projectId: 'proj-a' });

      h.engine.registerRule({
        id: 'rule-np',
        scribeId: 'scribe-1',
        kind: 'no_progress',
        thresholdMinutes: 10,
        targets: [{ kind: 'agent', agentId: 'agent-1' }],
        notifyOnHostOffline: false,
      });

      // 8 minutes pass, then a turn.ended resets the timer.
      h.clock.advance(8 * 60_000);
      expect(h.emittedAlerts).toHaveLength(0);
      h.emitCollected({
        type: 'turn.ended',
        agentId: 'agent-1',
        projectId: 'proj-a',
        via: 'chat',
        outcome: 'completed',
        usage: emptyUsage(),
      });

      // Another 8 minutes pass (16m total, 8m since turn.ended), then a git.commit resets the timer.
      h.clock.advance(8 * 60_000);
      expect(h.emittedAlerts).toHaveLength(0);
      h.emitCollected({
        type: 'git.commit',
        agentId: 'agent-1',
        projectId: 'proj-a',
        branch: 'feat/work',
        usage: null,
      });

      // 9m59s passes: still no alert.
      h.clock.advance(9 * 60_000 + 59_000);
      expect(h.emittedAlerts).toHaveLength(0);

      // Final second ticks over 10m threshold -> fires deterministically.
      h.clock.advance(1_000);
      expect(h.emittedAlerts).toHaveLength(1);
      expect(h.deliveredToDispatcher).toHaveLength(1);

      const alert = h.emittedAlerts[0];
      expect(alert.alertKind).toBe('no_progress');
      expect(alert.ruleId).toBe('rule-np');
      expect(alert.scribeId).toBe('scribe-1');
      expect(alert.target.agentId).toBe('agent-1');
      expect(alert.target.agentName).toBe('builder');
      expect(alert.target.remote).toBe(false);
      expect(alert.thresholdMinutes).toBe(10);
      expect(alert.elapsedQuietMs).toBe(10 * 60_000);
      expect(alert.lastObservedEvent?.type).toBe('git.commit');

      // Does not spam on further ticks without new activity.
      h.clock.advance(30 * 60_000);
      expect(h.emittedAlerts).toHaveLength(1);

      // New activity re-arms; agent going asleep cancels before threshold.
      h.emitCollected({
        type: 'turn.ended',
        agentId: 'agent-1',
        projectId: 'proj-a',
        via: 'chat',
        outcome: 'completed',
        usage: emptyUsage(),
      });
      h.clock.advance(5 * 60_000);
      h.runningLocal.delete('agent-1');
      h.emitCollected({
        type: 'agent.asleep',
        agentId: 'agent-1',
        projectId: 'proj-a',
        exitCode: 0,
        sleepReason: 'manual',
        usage: null,
      });
      h.clock.advance(20 * 60_000);
      expect(h.emittedAlerts).toHaveLength(1);
    });

    it('fires even when the owning scribe helper is asleep, errored, or failed (liveness independence)', () => {
      const h = createHarness();
      h.engine.start();
      h.runningLocal.set('worker-1', { name: 'worker-1', projectId: 'proj-a' });

      h.engine.registerRule({
        id: 'rule-indep',
        scribeId: 'scribe-helper-99',
        kind: 'no_progress',
        thresholdMinutes: 5,
        targets: [{ kind: 'agent', agentId: 'worker-1' }],
        notifyOnHostOffline: false,
      });

      // Owning scribe helper fails, errors, and goes to sleep.
      h.emitCollected({
        type: 'agent.error',
        agentId: 'scribe-helper-99',
        via: 'chat',
        message: 'rate_limit_exceeded',
        usage: null,
      });
      h.emitCollected({
        type: 'turn.ended',
        agentId: 'scribe-helper-99',
        via: 'chat',
        outcome: 'failed',
        usage: emptyUsage(),
      });
      h.emitCollected({
        type: 'agent.asleep',
        agentId: 'scribe-helper-99',
        exitCode: 1,
        sleepReason: 'error',
        usage: null,
      });

      // Host timer still fires on schedule at 5m, routing exclusively to Dispatcher.
      h.clock.advance(5 * 60_000);
      expect(h.emittedAlerts).toHaveLength(1);
      expect(h.emittedAlerts[0].target.agentId).toBe('worker-1');
      expect(h.emittedAlerts[0].scribeId).toBe('scribe-helper-99');
      expect(h.deliveredToDispatcher).toHaveLength(1);
    });
  });

  describe('waiting_input alerts with #4751 pending-question summaries', () => {
    it('attaches scrubbed pendingQuestion summary and fires after thresholdMinutes', () => {
      const h = createHarness();
      h.engine.start();
      h.runningLocal.set('agent-q', { name: 'reviewer', projectId: 'proj-a' });
      h.localPendingInteraction.set('agent-q', { question: true, permission: false });

      h.engine.registerRule({
        id: 'rule-wait',
        kind: 'waiting_input',
        thresholdMinutes: 5,
        targets: [{ kind: 'agent', agentId: 'agent-q' }],
        notifyOnHostOffline: false,
      });

      h.emitCollected({
        type: 'agent.waiting',
        agentId: 'agent-q',
        projectId: 'proj-a',
        via: 'chat',
        reason: 'question',
        pendingQuestion: {
          questions: [
            {
              header: 'Deploy target',
              prompt: 'Approve token ghp_1234567890abcdefghij1234567890 for staging?',
              options: [{ label: 'Staging' }, { label: 'Production' }],
              multiSelect: false,
              allowFreeText: false,
            },
          ],
        },
        pendingPermission: null,
        usage: null,
      });

      // Duplicate waiting notification mid-countdown must NOT reset dueAt.
      h.clock.advance(3 * 60_000);
      h.emitCollected({
        type: 'agent.waiting',
        agentId: 'agent-q',
        projectId: 'proj-a',
        via: 'chat',
        reason: 'question',
        pendingQuestion: {
          questions: [
            {
              header: 'Deploy target',
              prompt: 'Approve token ghp_1234567890abcdefghij1234567890 for staging?',
              options: [{ label: 'Staging' }, { label: 'Production' }],
              multiSelect: false,
              allowFreeText: false,
            },
          ],
        },
        pendingPermission: null,
        usage: null,
      });

      h.clock.advance(2 * 60_000);
      expect(h.emittedAlerts).toHaveLength(1);
      const alert = h.emittedAlerts[0];
      expect(alert.alertKind).toBe('waiting_input');
      expect(alert.waitingReason).toBe('question');
      expect(alert.pendingQuestion?.questions[0]?.header).toBe('Deploy target');
      // Secret scrubbed from both structured summary and formatted text.
      expect(alert.pendingQuestion?.questions[0]?.prompt).not.toContain('ghp_1234567890abcdefghij1234567890');
      expect(alert.summary).not.toContain('ghp_1234567890abcdefghij1234567890');
      expect(alert.summary).toContain('Deploy target');
    });

    it('keeps a permission wait when another request is denied automatically', () => {
      const h = createHarness();
      h.engine.start();
      h.runningLocal.set('agent-q', { name: 'reviewer', projectId: 'proj-a' });
      h.localPendingInteraction.set('agent-q', { question: false, permission: true });
      h.engine.registerRule({
        id: 'rule-wait', kind: 'waiting_input', thresholdMinutes: 5,
        targets: [{ kind: 'agent', agentId: 'agent-q' }], notifyOnHostOffline: false,
      });
      h.emitCollected({
        type: 'agent.waiting', agentId: 'agent-q', via: 'chat', reason: 'permission',
        pendingQuestion: null, pendingPermission: null, usage: null,
      });
      h.clock.advance(2 * 60_000);
      h.emitChat({
        v: 2, agentId: 'agent-q', sessionId: 'sess-1', seq: 1, ts: h.clock.now(),
        type: 'permission_resolved', data: { requestId: 'hidden', optionId: 'deny', decision: 'deny', by: 'mode', unattendedAutoDeny: true },
      });
      h.clock.advance(10 * 60_000);
      expect(h.emittedAlerts).toHaveLength(1);
    });

    it('cancels waiting_input wait on question_resolved or permission_resolved chat events', () => {
      const h = createHarness();
      h.engine.start();
      h.runningLocal.set('agent-q', { name: 'reviewer', projectId: 'proj-a' });
      h.localPendingInteraction.set('agent-q', { question: true, permission: false });

      h.engine.registerRule({
        id: 'rule-wait',
        kind: 'waiting_input',
        thresholdMinutes: 5,
        targets: [{ kind: 'agent', agentId: 'agent-q' }],
        notifyOnHostOffline: false,
      });

      h.emitCollected({
        type: 'agent.waiting',
        agentId: 'agent-q',
        via: 'chat',
        reason: 'question',
        pendingQuestion: {
          questions: [{ prompt: 'Continue?', multiSelect: false, allowFreeText: true }],
        },
        pendingPermission: null,
        usage: null,
      });

      h.clock.advance(2 * 60_000);
      h.localPendingInteraction.set('agent-q', { question: false, permission: false });
      h.emitChat({
        v: 2,
        agentId: 'agent-q',
        sessionId: 'sess-1',
        seq: 1,
        ts: h.clock.now(),
        type: 'question_resolved',
        data: { requestId: 'req-1', answers: {} },
      });

      h.clock.advance(10 * 60_000);
      expect(h.emittedAlerts).toHaveLength(0);
    });
  });

  describe('queue_unpicked alerts', () => {
    it('tracks queued messages independently, cancels on pickup/terminal transition, and fires when unpicked', () => {
      const h = createHarness();
      h.engine.start();
      h.runningLocal.set('agent-m', { name: 'worker-m', projectId: 'proj-a' });
      h.localQueuedMessages.set('agent-m', new Set(['msg-1', 'msg-2']));

      h.engine.registerRule({
        id: 'rule-queue',
        kind: 'queue_unpicked',
        thresholdMinutes: 3,
        targets: [{ kind: 'agent', agentId: 'agent-m' }],
        notifyOnHostOffline: false,
      });

      const t0 = h.clock.now();
      h.emitCollected({
        type: 'message.queue',
        agentId: 'agent-m',
        projectId: 'proj-a',
        transport: 'local_chat',
        state: 'queued',
        messageId: 'msg-1',
        senderAgentId: 'dispatcher_root',
        source: 'agent',
        queuedAt: t0,
        waitedMs: 0,
        queueDepth: 1,
        messageCount: 1,
        attempts: null,
        reason: null,
        usage: null,
      });
      h.emitCollected({
        type: 'message.queue',
        agentId: 'agent-m',
        projectId: 'proj-a',
        transport: 'local_chat',
        state: 'queued',
        messageId: 'msg-2',
        senderAgentId: 'dispatcher_root',
        source: 'agent',
        queuedAt: t0,
        waitedMs: 0,
        queueDepth: 2,
        messageCount: 1,
        attempts: null,
        reason: null,
        usage: null,
      });

      // msg-1 is delivered after 1 minute -> cancels msg-1 wait only.
      h.clock.advance(60_000);
      h.localQueuedMessages.get('agent-m')?.delete('msg-1');
      h.emitCollected({
        type: 'message.queue',
        agentId: 'agent-m',
        projectId: 'proj-a',
        transport: 'local_chat',
        state: 'delivered',
        messageId: 'msg-1',
        senderAgentId: 'dispatcher_root',
        source: 'agent',
        queuedAt: t0,
        waitedMs: 60_000,
        queueDepth: 1,
        messageCount: 1,
        attempts: null,
        reason: null,
        usage: null,
      });

      // 2 more minutes -> msg-2 hits 3m threshold and fires; msg-1 does not.
      h.clock.advance(2 * 60_000);
      expect(h.emittedAlerts).toHaveLength(1);
      expect(h.emittedAlerts[0].alertKind).toBe('queue_unpicked');
      expect(h.emittedAlerts[0].messageId).toBe('msg-2');
      expect(h.emittedAlerts[0].transport).toBe('local_chat');
      expect(h.emittedAlerts[0].elapsedQuietMs).toBe(3 * 60_000);
    });
  });

  describe('restart persistence (modeled on PersistedWait)', () => {
    it('survives app restarts without losing active countdowns and drops asleep local targets on restore', () => {
      const storage = createMemoryStorage();
      const clock = new FakeClock();
      const h1 = createHarness({ storage, clock });
      h1.engine.start();
      h1.runningLocal.set('agent-awake', { name: 'awake-worker', projectId: 'proj-a' });
      h1.runningLocal.set('agent-sleeps', { name: 'asleep-worker', projectId: 'proj-a' });

      h1.engine.registerRule({
        id: 'rule-persist',
        kind: 'no_progress',
        thresholdMinutes: 10,
        targets: [
          { kind: 'agent', agentId: 'agent-awake' },
          { kind: 'agent', agentId: 'agent-sleeps' },
        ],
        notifyOnHostOffline: false,
      });

      // 4 minutes elapse, then the app restarts (engine stops).
      clock.advance(4 * 60_000);
      expect(h1.engine.listWaits()).toHaveLength(2);
      h1.engine.stop();

      // App restarts 2 minutes later: agent-awake is still running, agent-sleeps is NOT running.
      clock.advance(2 * 60_000);
      const h2 = createHarness({ storage, clock });
      h2.runningLocal.set('agent-awake', { name: 'awake-worker', projectId: 'proj-a' });
      // agent-sleeps is intentionally NOT in h2.runningLocal.
      h2.engine.start();

      // Only agent-awake's persisted wait survives, with 4 minutes remaining (10 - 6).
      expect(h2.engine.listWaits()).toHaveLength(1);
      expect(h2.engine.listWaits()[0].agentId).toBe('agent-awake');

      clock.advance(3 * 60_000 + 59_000);
      expect(h2.emittedAlerts).toHaveLength(0);

      clock.advance(1_000);
      expect(h2.emittedAlerts).toHaveLength(1);
      expect(h2.emittedAlerts[0].target.agentId).toBe('agent-awake');
      expect(h2.emittedAlerts[0].elapsedQuietMs).toBe(10 * 60_000);
    });

    it('sanitizes corrupt or malformed persisted state safely', () => {
      const sanitized = sanitizeInactivityState({
        version: 99,
        rules: [{ id: '', kind: 'bogus' }, { id: 'ok', kind: 'no_progress', thresholdMinutes: 5, targets: [{ kind: 'all_readable' }], notifyOnHostOffline: true }],
        waits: [{ key: '', ruleId: 'missing' }, { key: 'k1', ruleId: 'ok', kind: 'no_progress', machineId: 'local', remote: false, agentId: 'a1', startedAt: 100, dueAt: 200 }],
        offlineMachines: { 'REMOTE-A': { since: 10, deviceName: 'Mac', notifiedRuleIds: ['ok', 123] } },
      } as unknown as Record<string, unknown>);

      expect(sanitized.version).toBe(1);
      expect(sanitized.rules).toHaveLength(1);
      expect(sanitized.rules[0].id).toBe('ok');
      expect(sanitized.waits).toHaveLength(1);
      expect(sanitized.offlineMachines['remote-a']?.notifiedRuleIds).toEqual(['ok']);
    });
  });

  describe('device.offline and device.online remote host handling', () => {
    it('pauses remote inactivity timers on device.offline, emits deduplicated host_offline alert, and resumes cleanly on device.online', () => {
      const h = createHarness();
      h.engine.start();
      h.remoteHostOnline.set(REMOTE_MACHINE_ID, true);
      h.runningRemote.set(REMOTE_MACHINE_ID, new Map([['remote-agent-1', { name: 'gpu-worker', projectId: 'proj-r' }]]));
      h.runningLocal.set('local-agent-1', { name: 'local-worker', projectId: 'proj-l' });

      h.engine.registerRule({
        id: 'rule-remote',
        kind: 'no_progress',
        thresholdMinutes: 10,
        targets: [
          { kind: 'agent', agentId: 'remote-agent-1', machineId: REMOTE_MACHINE_ID },
          { kind: 'agent', agentId: 'local-agent-1' },
        ],
        notifyOnHostOffline: true,
      });

      // 4 minutes pass: 6 minutes remaining on both local and remote waits.
      h.clock.advance(4 * 60_000);
      expect(h.emittedAlerts).toHaveLength(0);

      // Remote host goes offline -> remote timer pauses, host_offline alert fires once.
      h.remoteHostOnline.set(REMOTE_MACHINE_ID, false);
      h.emitCollected({
        type: 'device.offline',
        agentId: null,
        machineId: REMOTE_MACHINE_ID,
        deviceName: 'Mac Studio',
        deviceKind: 'computer',
        usage: null,
      });

      expect(h.emittedAlerts).toHaveLength(1);
      expect(h.emittedAlerts[0].alertKind).toBe('host_offline');
      expect(h.emittedAlerts[0].target.machineId).toBe(REMOTE_MACHINE_ID);
      expect(h.emittedAlerts[0].target.deviceName).toBe('Mac Studio');
      expect(h.emittedAlerts[0].target.remote).toBe(true);

      // Duplicate device.offline does NOT emit a second host_offline alert.
      h.emitCollected({
        type: 'device.offline',
        agentId: null,
        machineId: REMOTE_MACHINE_ID,
        deviceName: 'Mac Studio',
        deviceKind: 'computer',
        usage: null,
      });
      expect(h.emittedAlerts).toHaveLength(1);

      // 30 minutes pass while remote host is offline:
      // - local-agent-1 fires no_progress at +6m (unaffected by remote offline)
      // - remote-agent-1 does NOT fire a false no_progress alert!
      h.clock.advance(30 * 60_000);
      expect(h.emittedAlerts).toHaveLength(2);
      expect(h.emittedAlerts[1].alertKind).toBe('no_progress');
      expect(h.emittedAlerts[1].target.agentId).toBe('local-agent-1');

      // Remote host comes back online -> remote wait resumes with 6 minutes remaining.
      h.remoteHostOnline.set(REMOTE_MACHINE_ID, true);
      h.emitCollected({
        type: 'device.online',
        agentId: null,
        machineId: REMOTE_MACHINE_ID,
        deviceName: 'Mac Studio',
        deviceKind: 'computer',
        usage: null,
      });

      h.clock.advance(5 * 60_000 + 59_000);
      expect(h.emittedAlerts).toHaveLength(2);

      h.clock.advance(1_000);
      expect(h.emittedAlerts).toHaveLength(3);
      expect(h.emittedAlerts[2].alertKind).toBe('no_progress');
      expect(h.emittedAlerts[2].target.agentId).toBe('remote-agent-1');
    });

    it('pauses remote timers without emitting host_offline when notifyOnHostOffline is false', () => {
      const h = createHarness();
      h.engine.start();
      h.remoteHostOnline.set(REMOTE_MACHINE_ID, true);
      h.runningRemote.set(REMOTE_MACHINE_ID, new Map([['remote-agent-1', { name: 'gpu-worker', projectId: 'proj-r' }]]));

      h.engine.registerRule({
        id: 'rule-remote-quiet',
        kind: 'no_progress',
        thresholdMinutes: 10,
        targets: [{ kind: 'agent', agentId: 'remote-agent-1', machineId: REMOTE_MACHINE_ID }],
        notifyOnHostOffline: false,
      });

      h.clock.advance(2 * 60_000);
      h.remoteHostOnline.set(REMOTE_MACHINE_ID, false);
      h.emitCollected({
        type: 'device.offline',
        agentId: null,
        machineId: REMOTE_MACHINE_ID,
        deviceName: 'Mac Studio',
        deviceKind: 'computer',
        usage: null,
      });

      h.clock.advance(60 * 60_000);
      expect(h.emittedAlerts).toHaveLength(0);
    });
  });

  describe('OS sleep/wake reconciliation (app.returned and wall-clock jump)', () => {
    it('reconciles on app.returned: drops sleeping local targets and excludes sleep gap for still-awake local targets', () => {
      const h = createHarness();
      h.engine.start();
      h.runningLocal.set('agent-slept', { name: 'slept-worker', projectId: 'proj-a' });
      h.runningLocal.set('agent-awake', { name: 'awake-worker', projectId: 'proj-a' });

      h.engine.registerRule({
        id: 'rule-sleep',
        kind: 'no_progress',
        thresholdMinutes: 15,
        targets: [
          { kind: 'agent', agentId: 'agent-slept' },
          { kind: 'agent', agentId: 'agent-awake' },
        ],
        notifyOnHostOffline: false,
      });

      // 5 minutes of awake time pass (10 minutes remaining).
      h.clock.advance(5 * 60_000);

      // Laptop sleeps for 2 hours. During sleep, agent-slept exited; agent-awake stayed alive.
      h.runningLocal.delete('agent-slept');
      h.clock.jumpWallClock(120 * 60_000);
      h.emitApp({ type: 'app.returned', at: h.clock.now(), actionIds: [] });

      // Neither agent fires immediately upon waking!
      expect(h.emittedAlerts).toHaveLength(0);
      expect(h.engine.listWaits().map((w) => w.agentId)).toEqual(['agent-awake']);

      // After the remaining 10 awake minutes, agent-awake fires; agent-slept never fires.
      h.clock.advance(9 * 60_000 + 59_000);
      expect(h.emittedAlerts).toHaveLength(0);
      h.clock.advance(1_000);
      expect(h.emittedAlerts).toHaveLength(1);
      expect(h.emittedAlerts[0].target.agentId).toBe('agent-awake');
    });

    it('detects sudden wall-clock jump even without an app.returned event and defers reconnecting remote hosts', () => {
      const h = createHarness();
      h.engine.start();
      h.runningLocal.set('agent-local-slept', { name: 'local-slept', projectId: 'proj-a' });
      h.remoteHostOnline.set(REMOTE_MACHINE_ID, true);
      h.runningRemote.set(REMOTE_MACHINE_ID, new Map([['remote-agent-1', { name: 'remote-1', projectId: 'proj-r' }]]));

      h.engine.registerRule({
        id: 'rule-jump',
        kind: 'no_progress',
        thresholdMinutes: 10,
        targets: [
          { kind: 'agent', agentId: 'agent-local-slept' },
          { kind: 'agent', agentId: 'remote-agent-1', machineId: REMOTE_MACHINE_ID },
        ],
        notifyOnHostOffline: true,
      });

      h.clock.advance(2 * 60_000);
      // Lid closes: local agent sleeps, remote host reachability becomes unknown while reconnecting.
      h.runningLocal.delete('agent-local-slept');
      h.remoteHostOnline.set(REMOTE_MACHINE_ID, undefined);

      // Wall clock jumps 3 hours with no app.returned event.
      h.clock.jumpWallClock(180 * 60_000);

      // Local sleeping agent dropped cleanly; remote agent deferred during reconnect grace.
      expect(h.emittedAlerts).toHaveLength(0);
      expect(h.engine.listWaits().map((w) => w.agentId)).toEqual(['remote-agent-1']);

      // Once remote host reconnects and reports agent still running after grace, alert fires.
      h.remoteHostOnline.set(REMOTE_MACHINE_ID, true);
      h.clock.advance(DEFAULT_RECONNECT_GRACE_MS);
      expect(h.emittedAlerts).toHaveLength(1);
      expect(h.emittedAlerts[0].target.agentId).toBe('remote-agent-1');
    });
  });

  describe('Dispatcher-first delivery, bounds, and fault isolation', () => {
    it('routes all alerts exclusively to the Dispatcher controller, bounds summary length, and handles disabled Dispatcher gracefully', () => {
      const h = createHarness({ dispatcherEnabled: false });
      h.engine.start();
      h.runningLocal.set('agent-1', { name: 'A'.repeat(500), projectId: 'proj-a' });

      h.engine.registerRule({
        id: 'rule-bounds',
        kind: 'no_progress',
        thresholdMinutes: 1,
        targets: [{ kind: 'agent', agentId: 'agent-1' }],
        notifyOnHostOffline: false,
        label: 'Watch ' + 'X'.repeat(4000) + ' sk-ant-api03-1234567890abcdef1234567890',
      });

      // Even with Dispatcher disabled, alert fires without throwing.
      h.clock.advance(60_000);
      expect(h.emittedAlerts).toHaveLength(1);
      expect(h.deliveredToDispatcher).toHaveLength(1);
      expect(h.emittedAlerts[0].summary.length).toBeLessThanOrEqual(MAX_ALERT_SUMMARY_CHARS);
      expect(h.emittedAlerts[0].summary).not.toContain('sk-ant-api03-1234567890abcdef1234567890');
    });

    it('supports registerScribeAlerts with default targets, pendingPermission scrubbing, and unregisterScribeRules', () => {
      const h = createHarness();
      h.engine.start();
      h.runningLocal.set('agent-p', { name: 'ops', projectId: 'proj-a' });
      h.localPendingInteraction.set('agent-p', { question: false, permission: true });

      h.engine.registerScribeAlerts(
        'scribe-ops',
        [{ kind: 'agent', agentId: 'agent-p' }],
        [
          { id: 'perm-wait', kind: 'waiting_input', thresholdMinutes: 4 },
          { id: 'stall', kind: 'no_progress', thresholdMinutes: 20 },
        ],
        'Ops watch',
      );
      expect(h.engine.listRules()).toHaveLength(2);

      h.emitCollected({
        type: 'agent.waiting',
        agentId: 'agent-p',
        via: 'chat',
        reason: 'permission',
        pendingQuestion: null,
        pendingPermission: {
          title: 'Run shell command',
          toolName: 'Bash',
          detail: 'curl -H "Authorization: Bearer supersecretvalue12345" https://example.com',
        },
        usage: null,
      });

      h.clock.advance(4 * 60_000);
      expect(h.emittedAlerts).toHaveLength(1);
      expect(h.emittedAlerts[0].alertKind).toBe('waiting_input');
      expect(h.emittedAlerts[0].waitingReason).toBe('permission');
      expect(h.emittedAlerts[0].pendingPermission?.detail).not.toContain('supersecretvalue12345');
      expect(h.emittedAlerts[0].summary).not.toContain('supersecretvalue12345');

      expect(h.engine.unregisterScribeRules('scribe-ops')).toBe(2);
      expect(h.engine.hasActiveRules()).toBe(false);
    });
  });

  describe('integration with real ScribeEventCollector', () => {
    it('consumes live app-event-bus and queue telemetry events through ScribeEventCollector without tokens', () => {
      const clock = new FakeClock();
      const storage = createMemoryStorage();
      const runningLocal = new Set<string>(['agent-live']);
      const delivered: InactivityAlertDeliveryInput[] = [];

      const collector = new ScribeEventCollector({
        now: () => clock.now(),
        machineId: () => LOCAL_MACHINE_ID,
        onAppEvent,
        subscribeRunUsage: () => () => {},
        onProjectsChanged: () => () => {},
        listProjects: async () => [{ id: 'proj-live', path: '/repo' }],
        projectPathKey: (p) => p,
        knownAgent: (id) => (id === 'agent-live' ? { name: 'live-worker', projectPath: '/repo' } : undefined),
        getRegistration: () => undefined,
        registeredAt: () => null,
        peekDurableConfig: () => null,
        getLedgerEntry: () => undefined,
        getDisposeChecks: async () => ({ dirty: 0, unpushed: 0, unmerged: 0 }),
        transcriptExists: () => false,
        readChatTranscriptTail: async () => [],
      });

      const engine = new ScribeInactivityEngine({
        clock,
        storage,
        collector,
        localMachineId: () => LOCAL_MACHINE_ID,
        onAppEvent,
        onChatEvent: () => () => {},
        listAwakeTargets: () => [
          { agentId: 'agent-live', machineId: LOCAL_MACHINE_ID, remote: false, projectId: 'proj-live', name: 'live-worker' },
        ],
        isLocalAgentRunning: (id) => runningLocal.has(id),
        isRemoteAgentRunning: () => undefined,
        isRemoteHostOnline: () => undefined,
        hasLocalPendingInteraction: () => true,
        isLocalMessageStillQueued: () => true,
        agentName: (id) => (id === 'agent-live' ? 'live-worker' : null),
        deliverToDispatcherController: async (input) => {
          delivered.push(input);
          return { delivered: true, woke: false };
        },
      });

      engine.start();
      engine.registerScribeAlerts(
        'scribe-live',
        [{ kind: 'agent', agentId: 'agent-live' }],
        [
          { id: 'np', kind: 'no_progress', thresholdMinutes: 5 },
          { id: 'q', kind: 'queue_unpicked', thresholdMinutes: 2 },
        ],
      );

      expect(collector.hasActiveRegistrations()).toBe(true);

      // Emit a real local queue transition -> arms queue_unpicked through ScribeEventCollector.
      emitLocalQueueTransition({
        agentId: 'agent-live',
        status: 'queued',
        messageId: 'q-live-1',
        source: 'agent',
        queuedAt: clock.now(),
        at: clock.now(),
        waitedMs: 0,
        queueDepth: 1,
        messageCount: 1,
      });

      clock.advance(2 * 60_000);
      expect(delivered.map((d) => d.alert.alertKind)).toEqual(['queue_unpicked']);
      expect(delivered[0].alert.messageId).toBe('q-live-1');

      // Publish a real app-event-bus turn.ended -> resets no_progress timer.
      publishAppEvent({ type: 'turn.ended', agentId: 'agent-live', via: 'chat', outcome: 'completed', at: clock.now() });
      clock.advance(4 * 60_000);
      expect(delivered).toHaveLength(1);

      clock.advance(60_000);
      expect(delivered).toHaveLength(2);
      expect(delivered[1].alert.alertKind).toBe('no_progress');

      engine.stop();
      collector.reset();
    });
  });
});

describe('ScribeInactivityEngine: which wait an event starts, keeps or restarts', () => {
  const REMOTE = { agentId: 'far', projectId: 'proj-r', machineId: REMOTE_MACHINE_ID };
  const NEAR = { agentId: 'near', projectId: 'proj-l' };
  const MINUTE = 60_000;

  /** An engine that watches everything with one ten-minute rule of `kind`. Nothing is awake yet. */
  function watching(kind: 'no_progress' | 'waiting_input' | 'queue_unpicked', targets: ScribeTarget[] = [{ kind: 'all_readable' }]) {
    const storage = createMemoryStorage();
    const h = createHarness({ storage });
    h.engine.start();
    h.engine.registerRule({ id: 'rule', scribeId: 'scribe-1', kind, thresholdMinutes: 10, targets, notifyOnHostOffline: false });
    return { ...h, storage, waits: () => h.engine.listWaits(), savedWaits: () => storage.saved.at(-1)?.waits };
  }
  const deviceOffline = { type: 'device.offline', agentId: null, machineId: REMOTE_MACHINE_ID, deviceName: 'Mac Studio', deviceKind: 'computer', usage: null } as const;
  const queued = { type: 'message.queue', messageId: 'm1', transport: 'annex', state: 'queued', queuedAt: null } as const;

  it('records the rule, its Scribe, the project and the event that started a wait', () => {
    const h = watching('no_progress');
    const now = h.clock.now();
    h.emitCollected({ type: 'turn.ended', outcome: 'completed', ...NEAR });

    expect(h.waits()).toEqual([{
      key: `rule|no_progress|${LOCAL_MACHINE_ID}|near|`, ruleId: 'rule', scribeId: 'scribe-1', kind: 'no_progress',
      machineId: LOCAL_MACHINE_ID, remote: false, agentId: 'near', projectId: 'proj-l',
      startedAt: now, dueAt: now + 10 * MINUTE, lastEvent: { type: 'turn.ended', ts: now, detail: 'completed' },
    }]);
    expect(h.savedWaits()).toEqual(h.waits());
  });

  it.each([
    ['no_progress', { type: 'turn.ended', outcome: 'completed' }],
    ['no_progress', { type: 'turn.started' }],
    ['waiting_input', { type: 'agent.waiting', reason: 'question', pendingQuestion: null, pendingPermission: null }],
    ['queue_unpicked', queued],
  ] as const)('a %s rule ignores %o from an agent it does not cover, and other kinds of rule ignore it', (kind, event) => {
    const h = watching(kind, [{ kind: 'agent', agentId: 'near' }]);
    h.emitCollected({ ...event, ...NEAR, agentId: 'someone-else' });
    expect(h.waits()).toEqual([]);
    h.emitCollected({ ...event, ...NEAR });
    expect(h.waits().map((w) => [w.kind, w.agentId])).toEqual([[kind, 'near']]);

    const other = watching(kind === 'no_progress' ? 'queue_unpicked' : 'no_progress');
    other.emitCollected({ ...event, ...NEAR });
    expect(other.waits()).toEqual([]);
  });

  it('starts paused while the agent\'s computer is offline, and counts from its return', () => {
    const h = watching('no_progress');
    h.emitCollected(deviceOffline);
    h.emitCollected({ type: 'turn.ended', outcome: 'completed', ...REMOTE });
    expect(h.waits()).toEqual([expect.objectContaining({ remote: true, pausedAt: h.clock.now(), remainingMs: 10 * MINUTE })]);

    h.remoteHostOnline.set(REMOTE_MACHINE_ID, true);
    h.runningRemote.set(REMOTE_MACHINE_ID, new Map([['far', { name: 'far', projectId: 'proj-r' }]]));
    h.clock.advance(60 * MINUTE);
    expect(h.emittedAlerts).toEqual([]);
    h.emitCollected({ type: 'device.online', agentId: null, machineId: REMOTE_MACHINE_ID, deviceName: 'Mac Studio', deviceKind: 'computer', usage: null });
    h.clock.advance(9 * MINUTE);
    expect(h.emittedAlerts).toEqual([]);
    h.clock.advance(1 * MINUTE);
    expect(h.emittedAlerts).toHaveLength(1);
  });

  it('does not pause an agent on this computer because another one is offline', () => {
    const h = watching('no_progress');
    h.emitCollected(deviceOffline);
    h.emitCollected({ type: 'turn.ended', outcome: 'completed', ...NEAR });
    expect(h.waits()[0]).not.toHaveProperty('pausedAt');
  });

  it.each([
    ['known offline from an event', true, undefined, true],
    ['reported offline by the connection', false, false, true],
    ['online', false, true, false],
    ['not known yet', false, undefined, false],
  ])('a new rule on an awake agent whose computer is %s', (_name, sawOffline, online, paused) => {
    const h = createHarness();
    h.engine.start();
    h.engine.registerRule({ id: 'other', kind: 'queue_unpicked', thresholdMinutes: 10, targets: [{ kind: 'all_readable' }], notifyOnHostOffline: false });
    if (sawOffline) h.emitCollected(deviceOffline);
    h.remoteHostOnline.set(REMOTE_MACHINE_ID, online);
    h.runningRemote.set(REMOTE_MACHINE_ID, new Map([['far', { name: 'far', projectId: 'proj-r' }]]));
    h.engine.registerRule({ id: 'rule', kind: 'no_progress', thresholdMinutes: 10, targets: [{ kind: 'all_readable' }], notifyOnHostOffline: false });

    expect(h.engine.listWaits()).toHaveLength(1);
    expect(h.engine.listWaits()[0].remainingMs).toBe(paused ? 10 * MINUTE : undefined);
  });

  it('keeps a saved countdown across a restart instead of starting it again', () => {
    const storage = createMemoryStorage();
    const clock = new FakeClock();
    const first = createHarness({ storage, clock });
    first.engine.start();
    first.runningLocal.set('near', { name: 'near', projectId: 'proj-l' });
    first.engine.registerRule({ id: 'rule', kind: 'no_progress', thresholdMinutes: 10, targets: [{ kind: 'all_readable' }], notifyOnHostOffline: false });
    const [before] = first.engine.listWaits();
    first.engine.stop();

    clock.advance(4 * MINUTE);
    const second = createHarness({ storage, clock });
    second.runningLocal.set('near', { name: 'near', projectId: 'proj-l' });
    second.engine.start();
    expect(second.engine.listWaits()).toEqual([before]);
  });

  it('a started turn begins a countdown, but does not restart one that is running', () => {
    const h = watching('no_progress');
    const start = h.clock.now();
    h.emitCollected({ type: 'turn.started', ...NEAR });
    expect(h.savedWaits()).toEqual([expect.objectContaining({ startedAt: start, lastEvent: { type: 'turn.started', ts: start } })]);

    h.clock.advance(3 * MINUTE);
    h.emitCollected({ type: 'turn.started', ...NEAR });
    const kept = [expect.objectContaining({ startedAt: start, dueAt: start + 10 * MINUTE, lastEvent: { type: 'turn.started', ts: start + 3 * MINUTE } })];
    expect(h.waits()).toEqual(kept);
    expect(h.savedWaits()).toEqual(kept);
  });

  it('a second question replaces the first in the alert without restarting its countdown', () => {
    const h = watching('waiting_input');
    h.runningLocal.set('near', { name: 'near', projectId: 'proj-l' });
    const start = h.clock.now();
    const ask = (prompt: string) => h.emitCollected({
      type: 'agent.waiting', reason: 'question', pendingPermission: null, pendingQuestion: { questions: [{ header: null, prompt, options: [] }] }, ...NEAR,
    });
    ask('Which port?');
    const saves = h.storage.saved.length;
    h.clock.advance(6 * MINUTE);
    ask('Which host?');
    expect(h.storage.saved.length).toBe(saves + 1);
    expect(h.waits()).toEqual([expect.objectContaining({ startedAt: start, lastEvent: { type: 'agent.waiting', ts: start + 6 * MINUTE, detail: 'question' } })]);

    h.clock.advance(4 * MINUTE);
    expect(h.emittedAlerts.map((a) => a.pendingQuestion?.questions[0].prompt)).toEqual(['Which host?']);
  });

  it.each([
    ['the time the message was queued', -4 * MINUTE, -4 * MINUTE],
    ['now, without that time', null, 0],
    ['now, when that time is not a number', Number.NaN, 0],
  ])('a queued message counts from %s', (_name, offset, expected) => {
    const h = watching('queue_unpicked');
    const now = h.clock.now();
    h.emitCollected({ ...queued, ...NEAR, queuedAt: offset === null ? null : now + offset });
    expect(h.waits()).toEqual([expect.objectContaining({
      messageId: 'm1', transport: 'annex', startedAt: now + expected, dueAt: now + expected + 10 * MINUTE,
      lastEvent: { type: 'message.queue', ts: now, detail: 'annex:queued' },
    })]);
  });

  it.each([[4, 6], [25, 0]])('a message queued %i minutes ago for an offline computer has %i minutes left', (age, left) => {
    const h = watching('queue_unpicked');
    h.emitCollected(deviceOffline);
    h.emitCollected({ ...queued, ...REMOTE, queuedAt: h.clock.now() - age * MINUTE });
    expect(h.waits()[0].remainingMs).toBe(left * MINUTE);
  });

  it('tracks each queued message once, and stops only the one that was picked up', () => {
    const h = watching('queue_unpicked');
    h.emitCollected({ ...queued, ...NEAR });
    h.emitCollected({ ...queued, ...NEAR, messageId: 'm2' });
    h.emitCollected({ ...queued, ...NEAR, messageId: '' });
    const first = h.waits();
    expect(first.map((w) => w.messageId)).toEqual(['m1', 'm2']);

    h.clock.advance(MINUTE);
    h.emitCollected({ ...queued, ...NEAR });
    expect(h.waits()).toEqual(first);

    h.emitCollected({ ...queued, ...NEAR, state: 'delivered' });
    expect(h.waits().map((w) => w.messageId)).toEqual(['m2']);
  });

  it('a commit without an agent restarts the countdowns of its own project and computer only', () => {
    const h = watching('no_progress');
    const start = h.clock.now();
    const agents = [NEAR, { agentId: 'near-2', projectId: 'proj-l' }, { agentId: 'elsewhere', projectId: 'proj-x' }, { ...REMOTE, projectId: 'proj-l' }];
    for (const agent of agents) h.emitCollected({ type: 'turn.ended', outcome: 'completed', ...agent });
    h.clock.advance(5 * MINUTE);
    h.emitCollected({ type: 'git.commit', branch: 'main', agentId: null, projectId: 'proj-l' });

    expect(h.waits().map((w) => [w.agentId, w.startedAt - start])).toEqual([['near', 5 * MINUTE], ['near-2', 5 * MINUTE], ['elsewhere', 0], ['far', 0]]);
    expect(h.waits()[0].lastEvent).toEqual({ type: 'git.commit', ts: start + 5 * MINUTE, detail: 'main' });
  });
});
