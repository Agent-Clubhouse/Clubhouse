import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmpState = vi.hoisted(() => ({ base: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => tmpState.base } }));
tmpState.base = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-queue-telemetry-'));

import {
  SCRIBE_QUEUE_STATES,
  emitAnnexDeliveryTransition,
  emitLocalQueueTransition,
  hasQueueTelemetryListeners,
  normalizeAnnexDeliveryState,
  normalizeLocalQueueState,
  onAnnexDeliveryTransition,
  onLocalQueueTransition,
  resetQueueTelemetryForTesting,
  type AnnexDeliveryTransition,
  type LocalQueueTransition,
} from './queue-telemetry';
import {
  ScribeEventCollector,
  type ScribeCollectorDeps,
  type ScribeMessageQueueEvent,
} from './event-collector';
import { createAnnexDeliveryStore, deliveryHash } from '../annex-delivery-store';

function makeCollector(): {
  collector: ScribeEventCollector;
  setNow: (ms: number) => void;
} {
  let now = 1_700_000_000_000;
  const deps: ScribeCollectorDeps = {
    now: () => now,
    machineId: () => 'aa:bb:cc:dd',
    onAppEvent: () => () => {},
    subscribeRunUsage: () => () => {},
    onProjectsChanged: () => () => {},
    listProjects: async () => [{ id: 'proj-1', path: '/repo/one' }],
    projectPathKey: (p) => p,
    knownAgent: (id) => (id === 'a1' || id === 'sender-1' ? { projectPath: '/repo/one', name: id } : undefined),
    getRegistration: (id) => (id === 'a1' ? { projectPath: '/repo/one', orchestrator: 'claude-code', runtime: 'chat' } : undefined),
    registeredAt: () => 1_700_000_000_000,
    peekDurableConfig: () => null,
    getLedgerEntry: () => undefined,
    getChatDriver: () => 'claude_agent_sdk',
    getDisposeChecks: async () => ({ dirty: 0, unpushed: 0, unmerged: 0 }),
    transcriptExists: () => false,
    readChatTranscriptTail: async () => [],
  };
  return {
    collector: new ScribeEventCollector(deps),
    setNow: (ms) => { now = ms; },
  };
}

describe('Scribe message queue & pickup telemetry (#4752 PR 2)', () => {
  beforeEach(() => {
    resetQueueTelemetryForTesting();
  });

  afterEach(() => {
    resetQueueTelemetryForTesting();
    vi.restoreAllMocks();
  });

  it('normalizes local chat-runtime transitions and AnnexDeliveryState values into the 8-state Scribe enum', () => {
    expect(SCRIBE_QUEUE_STATES).toEqual([
      'queued',
      'delivered',
      'replaced',
      'expired',
      'dropped',
      'failed',
      'refused',
      'indeterminate',
    ]);

    expect(normalizeLocalQueueState('queued')).toBe('queued');
    expect(normalizeLocalQueueState('delivered')).toBe('delivered');
    expect(normalizeLocalQueueState('dropped', 'expired')).toBe('expired');
    expect(normalizeLocalQueueState('dropped', 'latest_only')).toBe('replaced');
    expect(normalizeLocalQueueState('dropped', 'replace')).toBe('replaced');
    expect(normalizeLocalQueueState('dropped', 'send_failed')).toBe('failed');
    expect(normalizeLocalQueueState('dropped', 'removed')).toBe('dropped');
    expect(normalizeLocalQueueState('dropped', 'clearContext')).toBe('dropped');
    expect(normalizeLocalQueueState('dropped', 'session_close')).toBe('dropped');

    expect(normalizeAnnexDeliveryState('queued')).toBe('queued');
    expect(normalizeAnnexDeliveryState('retry_later')).toBe('queued');
    expect(normalizeAnnexDeliveryState('sending')).toBeNull();
    expect(normalizeAnnexDeliveryState('delivered')).toBe('delivered');
    expect(normalizeAnnexDeliveryState('refused')).toBe('refused');
    expect(normalizeAnnexDeliveryState('expired')).toBe('expired');
    expect(normalizeAnnexDeliveryState('indeterminate')).toBe('indeterminate');
  });

  it('keeps zero queue listeners and emits zero events when no scribe or inactivity rule is registered', () => {
    const { collector } = makeCollector();
    expect(hasQueueTelemetryListeners()).toBe(false);

    emitLocalQueueTransition({
      agentId: 'a1',
      messageId: 'msg-1',
      status: 'queued',
      source: 'mcp',
      queuedAt: 1000,
      at: 1000,
      waitedMs: 0,
      queueDepth: 1,
      messageCount: 1,
    });
    expect(collector.readEvents().events).toHaveLength(0);

    const unreg = collector.registerTargets('scribe-1', [{ kind: 'agent', agentId: 'a1' }]);
    expect(hasQueueTelemetryListeners()).toBe(true);
    unreg();
    expect(hasQueueTelemetryListeners()).toBe(false);
  });

  it('records normalized local queue waits, deliveries, replacements, expirations, failures, and drops without message bodies', async () => {
    const { collector } = makeCollector();
    collector.registerTargets('scribe-q', [{ kind: 'agent', agentId: 'a1' }]);
    await Promise.resolve();

    const transitions: LocalQueueTransition[] = [
      { agentId: 'a1', messageId: 'm1', status: 'queued', source: 'mcp', queuedAt: 1000, at: 1000, waitedMs: 0, queueDepth: 1, messageCount: 1 },
      { agentId: 'a1', messageId: 'm1', status: 'delivered', source: 'mcp', queuedAt: 1000, at: 2500, waitedMs: 1500, queueDepth: 0, messageCount: 1 },
      { agentId: 'a1', messageId: 'm2', status: 'dropped', reason: 'expired', source: 'action', queuedAt: 2000, at: 8000, waitedMs: 6000, queueDepth: 0, messageCount: 1 },
      { agentId: 'a1', messageId: 'm3', status: 'dropped', reason: 'latest_only', source: 'action', queuedAt: 3000, at: 3500, waitedMs: 500, queueDepth: 1, messageCount: 1 },
      { agentId: 'a1', messageId: 'm4', status: 'dropped', reason: 'send_failed', source: 'user', queuedAt: 4000, at: 4200, waitedMs: 200, queueDepth: 0, messageCount: 1 },
      { agentId: 'a1', messageId: 'm5', status: 'dropped', reason: 'session_close', source: 'user', queuedAt: 5000, at: 9000, waitedMs: 4000, queueDepth: 0, messageCount: 2 },
    ];
    for (const t of transitions) emitLocalQueueTransition(t);

    const events = collector.readEvents({ types: ['message.queue'] }).events as ScribeMessageQueueEvent[];
    expect(events).toHaveLength(6);
    expect(events.map((e) => ({
      transport: e.transport,
      state: e.state,
      messageId: e.messageId,
      waitedMs: e.waitedMs,
      reason: e.reason,
    }))).toEqual([
      { transport: 'local_chat', state: 'queued', messageId: 'm1', waitedMs: 0, reason: null },
      { transport: 'local_chat', state: 'delivered', messageId: 'm1', waitedMs: 1500, reason: null },
      { transport: 'local_chat', state: 'expired', messageId: 'm2', waitedMs: 6000, reason: 'expired' },
      { transport: 'local_chat', state: 'replaced', messageId: 'm3', waitedMs: 500, reason: 'latest_only' },
      { transport: 'local_chat', state: 'failed', messageId: 'm4', waitedMs: 200, reason: 'send_failed' },
      { transport: 'local_chat', state: 'dropped', messageId: 'm5', waitedMs: 4000, reason: 'session_close' },
    ]);
    // Envelope must never include message body/content fields.
    for (const evt of events) {
      expect(evt).not.toHaveProperty('body');
      expect(evt).not.toHaveProperty('content');
      expect(evt).not.toHaveProperty('text');
      expect(evt.projectId).toBe('proj-1');
    }
  });

  it('captures committed annex-delivery-store transitions without leaking message bodies and ignores rolled-back writes', async () => {
    const observed: AnnexDeliveryTransition[] = [];
    const off = onAnnexDeliveryTransition((t) => observed.push(t));
    const { collector } = makeCollector();
    collector.registerTargets('scribe-sender', [{ kind: 'agent', agentId: 'sender-1' }]);
    await Promise.resolve();

    const store = createAnnexDeliveryStore(`scribe-test-${Date.now()}.json`);
    const t0 = 1_700_000_000_000;
    const t1 = t0 + 12_000;
    const t2 = t0 + 30_000;

    // 1. Committed enqueue
    await store.update((file) => {
      file.outbox.push({
        id: 'call-1',
        machine: '11:22:33:44',
        queuedAt: new Date(t0).toISOString(),
        body: {
          v: 1,
          callId: 'call-1',
          from: { agentId: 'sender-1', name: 'Sender' },
          to: 'remote-a1',
          tool: 'send_message',
          args: { message: 'TOP SECRET BODY sk-secret1234567890abcdef' },
        },
      });
      file.deliveries.push({
        callId: 'call-1',
        callerId: 'sender-1',
        targetId: 'remote-a1@11:22:33:44',
        tool: 'send_message',
        state: 'queued',
        queuedAt: new Date(t0).toISOString(),
        updatedAt: new Date(t0).toISOString(),
        attempts: 0,
        payloadHash: deliveryHash('call-1'),
      });
    }, t0);

    // 2. Rolled-back precondition failure must NOT emit any transition!
    await expect(store.update((file) => {
      const rec = file.deliveries.find((d) => d.callId === 'call-1')!;
      rec.state = 'refused';
      rec.reason = 'should_not_emit';
      rec.updatedAt = new Date(t1).toISOString();
    }, t1, { prepare: async () => {}, check: () => { throw new Error('revoked'); } })).rejects.toThrow('revoked');

    // 3. Committed retry_later and then delivered
    await store.update((file) => {
      const rec = file.deliveries.find((d) => d.callId === 'call-1')!;
      rec.state = 'retry_later';
      rec.attempts = 1;
      rec.reason = 'target_not_ready';
      rec.updatedAt = new Date(t1).toISOString();
    }, t1);

    await store.update((file) => {
      const rec = file.deliveries.find((d) => d.callId === 'call-1')!;
      rec.state = 'delivered';
      rec.attempts = 2;
      rec.updatedAt = new Date(t2).toISOString();
      file.outbox = [];
    }, t2);

    // 4. Direct indeterminate/refused/expired transitions via emitter
    emitAnnexDeliveryTransition({
      callId: 'call-2',
      callerId: 'sender-1',
      targetId: 'remote-a1@11:22:33:44',
      tool: 'send_message',
      state: 'indeterminate',
      queuedAt: t0,
      at: t2,
      waitedMs: 30_000,
      attempts: 1,
      reason: 'receiver_interrupted with sk-secret1234567890abcdef',
    });

    off();
    expect(observed.map((o) => o.state)).toEqual(['queued', 'retry_later', 'delivered', 'indeterminate']);

    const events = collector.readEvents({ types: ['message.queue'] }).events as ScribeMessageQueueEvent[];
    expect(events).toHaveLength(4);
    expect(events[0]).toMatchObject({
      transport: 'annex',
      state: 'queued',
      messageId: 'call-1',
      agentId: 'remote-a1',
      machineId: '11:22:33:44',
      senderAgentId: 'sender-1',
      source: 'send_message',
      waitedMs: 0,
      attempts: 0,
    });
    expect(events[1]).toMatchObject({
      transport: 'annex',
      state: 'queued',
      messageId: 'call-1',
      waitedMs: 12_000,
      attempts: 1,
      reason: 'target_not_ready',
    });
    expect(events[2]).toMatchObject({
      transport: 'annex',
      state: 'delivered',
      messageId: 'call-1',
      waitedMs: 30_000,
      attempts: 2,
    });
    expect(events[3]).toMatchObject({
      transport: 'annex',
      state: 'indeterminate',
      messageId: 'call-2',
    });
    expect(events[3].reason).not.toContain('sk-secret1234567890abcdef');
    expect(JSON.stringify(events)).not.toContain('TOP SECRET BODY');

    // Keep unused import check satisfied
    const offLocal = onLocalQueueTransition(() => {});
    offLocal();
  });
});
