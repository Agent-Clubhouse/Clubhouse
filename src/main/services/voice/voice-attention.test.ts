/**
 * Fail-before proof and full regression suite for #5270:
 * - Voice must never repeat the retired generic "Something else needs you in Clubhouse."
 * - Voice mentions attention only for fresh, identifiable `(host, id)` items with host,
 *   requester, and closed-mapping action, never speaking opaque ids or raw request text.
 * - Unchanged turns never repeat; stop, cancel, resolve, and expiry clear announced state.
 * - Stale snapshots (judged by local monotonic receipt time) and `{ status: 'unknown' }`
 *   never confirm or speak pending items and never fall back to a generic count line.
 * - `personWaitingCount` projects grant and permission queues with UTC epoch-ms timestamps
 *   and excludes expired items at live-read time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../../../shared/chat';
import {
  _resetGrantRequestsForTesting,
  recordGrantRequest,
  takeGrantRequest,
  withdrawGrantRequest,
} from '../grant-requests';
import {
  cancelPermission,
  createPermission,
  reset as clearPermissions,
  resolvePermission,
} from '../annex-permission-queue';
import { personWaitingCount, type PersonWaitingItem, type PersonWaitingSnapshot } from '../person-waiting';
import { FakeVoiceSession } from './__tests__/fake-voice-backend';
import {
  CHECKING_LINE,
  MAX_WAITING_SNAPSHOT_AGE_MS,
  VoiceDispatcherBridge,
  formatWaitingNotice,
  waitingItemKey,
} from './dispatcher-bridge';
import type { DispatcherRole, PersonWaiting, VoiceDispatcherPort } from './dispatcher-port';

const EPOCH_MS = 1_780_000_000_000;

function makeItem(overrides: Partial<PersonWaitingItem> = {}): PersonWaitingItem {
  return {
    id: 'perm:opaque-req-1',
    host: 'Mac-Mini',
    scope: 'elsewhere',
    requester: 'Agent',
    action: 'Review permission',
    createdAt: EPOCH_MS - 5_000,
    expiresAt: EPOCH_MS + 60_000,
    snapshotAt: EPOCH_MS,
    ...overrides,
  };
}

describe('voice attention truthfulness (#5270)', () => {
  let live: FakeVoiceSession;
  let waitingState: PersonWaiting;
  let snapshot: PersonWaitingSnapshot;
  let monotonicNow: number;
  let wallClockMs: number;
  let listeners: Set<(event: ChatEvent, role: DispatcherRole) => void>;
  let turnSeq: number;
  let port: VoiceDispatcherPort;

  beforeEach(() => {
    live = new FakeVoiceSession();
    waitingState = null;
    monotonicNow = 10_000;
    wallClockMs = EPOCH_MS;
    snapshot = { status: 'fresh', capturedAt: monotonicNow, items: [] };
    listeners = new Set();
    turnSeq = 0;

    port = {
      available: () => true,
      displayName: () => 'Tael',
      personality: () => ({ preset: 'balanced', text: '' }),
      sendVoiceMessage: vi.fn(async (_text: string) => ({ kind: 'sent' as const, messageId: `vm-${++turnSeq}` })),
      sendCallContextRequest: vi.fn(() => ({ sent: Promise.resolve({ kind: 'unavailable' as const }), cancel: (): void => undefined })),
      addVoiceNote: vi.fn(async () => undefined),
      waitingOnPerson: () => waitingState,
      waitingItems: () => snapshot,
      listAsks: () => [],
      onAsksChanged: () => () => undefined,
      turnCarries: (turnId: string, messageId: string) => turnId === `turn-${messageId}`,
      turnIsNews: () => false,
      onDispatcherEvent: (l) => {
        listeners.add(l);
        return () => { listeners.delete(l); };
      },
    };
  });

  function emitChat(event: ChatEvent): void {
    for (const l of listeners) l(event, 'controller');
  }

  function startBridge(extra: { neutralHostLabel?: string } = {}): VoiceDispatcherBridge {
    return new VoiceDispatcherBridge(live, port, {
      now: () => monotonicNow,
      wallNow: () => wallClockMs,
      ...extra,
    });
  }

  async function runDelegatedTurn(delegationId: string, spoken: string, reply: string): Promise<void> {
    const expectedCalls = turnSeq + 1;
    const nextMsg = `vm-${expectedCalls}`;
    const turnId = `turn-${nextMsg}`;
    live.emit({ type: 'transcript', speaker: 'person', delta: spoken });
    live.delegate(delegationId);
    await vi.waitFor(() => expect(port.sendVoiceMessage).toHaveBeenCalledTimes(expectedCalls));
    await Promise.resolve();
    emitChat({ v: 2, agentId: 'disp-chat', sessionId: 's', seq: 1, ts: 1, turnId, type: 'turn_started', data: { trigger: 'prompt' } } as ChatEvent);
    emitChat({ v: 2, agentId: 'disp-chat', sessionId: 's', seq: 2, ts: 2, turnId, type: 'agent_message', data: { messageId: `a-${expectedCalls}`, text: reply } } as ChatEvent);
    emitChat({ v: 2, agentId: 'disp-chat', sessionId: 's', seq: 3, ts: 3, turnId, type: 'turn_ended', data: { stopReason: 'end_turn' } } as ChatEvent);
  }

  it('never appends or repeats the retired generic "Something else needs you in Clubhouse." line when no identifiable item exists', async () => {
    waitingState = 'elsewhere';
    snapshot = { status: 'unknown' };
    startBridge();

    await runDelegatedTurn('d1', 'Check build one.', 'Build one is green.');
    await runDelegatedTurn('d2', 'Check build two.', 'Build two is green.');

    expect(live.linesFor('d1')).toEqual([CHECKING_LINE, 'Build one is green.']);
    expect(live.linesFor('d2')).toEqual([CHECKING_LINE, 'Build two is green.']);
    expect(live.answers.map((a) => a.text).join(' ')).not.toContain('Something else needs you in Clubhouse.');
  });

  it('says nothing about attention when a fresh snapshot is empty', async () => {
    waitingState = null;
    snapshot = { status: 'fresh', capturedAt: monotonicNow, items: [] };
    startBridge();

    await runDelegatedTurn('d1', 'Any updates?', 'All quiet.');
    expect(live.linesFor('d1')).toEqual([CHECKING_LINE, 'All quiet.']);
  });

  it('names one real request once with neutral host phrase, requester, and action, never speaks hostnames or opaque ids, and does not repeat on unchanged turns', async () => {
    waitingState = 'elsewhere';
    const item = makeItem({
      id: 'perm:secret-opaque-uuid-999',
      host: 'Masons-Mac-Mini.corp.example.com',
      requester: 'Agent',
      action: 'Review permission',
    });
    snapshot = { status: 'fresh', capturedAt: monotonicNow, items: [item] };
    startBridge();

    await runDelegatedTurn('d1', 'Status?', 'Build one is green.');
    monotonicNow += 5_000;
    snapshot = { status: 'fresh', capturedAt: monotonicNow, items: [item] };
    await runDelegatedTurn('d2', 'Anything else?', 'Build two is green.');

    expect(live.linesFor('d1')).toEqual([CHECKING_LINE, 'Build one is green. Agent on this computer: Review permission in Clubhouse.']);
    expect(live.linesFor('d1')[1]).not.toContain('secret-opaque-uuid-999');
    expect(live.linesFor('d1')[1]).not.toContain('Masons-Mac-Mini');
    expect(live.linesFor('d1')[1]).not.toContain('corp.example.com');
    expect(live.linesFor('d2')).toEqual([CHECKING_LINE, 'Build two is green.']);
  });

  it.each([
    { label: 'default settings hostname', host: 'Masons-MacBook-Pro.local', forbidden: ['Masons-MacBook-Pro', '.local'] },
    { label: 'person-set alias', host: 'Studio', forbidden: ['Studio'] },
    { label: 'stale saved Bonjour -2 hostname', host: 'Masons-MacBook-Pro-2.local', forbidden: ['Masons-MacBook-Pro', '-2', '.local'] },
    { label: 'stale deviceName FQDN', host: 'Clubhouse on LT-42.corp.example.com', forbidden: ['LT-42', 'corp.example.com'] },
  ])('speaks no computer names at all for $label (neutral phrase locally and paired)', async ({ host, forbidden }) => {
    waitingState = 'elsewhere';
    const item = makeItem({
      id: `grant:req-${host}`,
      host,
      requester: 'Clubhouse',
      action: 'Review app request',
    });

    // Local call -> "this computer"
    snapshot = { status: 'fresh', capturedAt: monotonicNow, items: [item] };
    startBridge();
    await runDelegatedTurn('d-local', 'Check local.', 'Local checked.');
    expect(live.linesFor('d-local')).toEqual([CHECKING_LINE, 'Local checked. Clubhouse on this computer: Review app request in Clubhouse.']);
    for (const token of forbidden) {
      expect(live.linesFor('d-local')[1]).not.toContain(token);
    }

    // Paired call -> "your other computer"
    live = new FakeVoiceSession();
    listeners.clear();
    snapshot = { status: 'fresh', capturedAt: monotonicNow, items: [item] };
    startBridge({ neutralHostLabel: 'your other computer' });
    await runDelegatedTurn('d-paired', 'Check paired.', 'Paired checked.');
    expect(live.linesFor('d-paired')).toEqual([CHECKING_LINE, 'Paired checked. Clubhouse on your other computer: Review app request in Clubhouse.']);
    for (const token of forbidden) {
      expect(live.linesFor('d-paired')[1]).not.toContain(token);
    }
  });

  it('dedupes strictly by (host, id) together: the same id on two different hosts is spoken for each host', async () => {
    waitingState = 'elsewhere';
    const mini = makeItem({ id: 'grant:shared-id', host: 'host-a.local', requester: 'Clubhouse', action: 'Review app request' });
    const studio = makeItem({ id: 'grant:shared-id', host: 'host-b.local', requester: 'Clubhouse', action: 'Review app request' });
    expect(waitingItemKey(mini)).not.toBe(waitingItemKey(studio));

    snapshot = { status: 'fresh', capturedAt: monotonicNow, items: [mini] };
    startBridge();
    await runDelegatedTurn('d1', 'Turn one.', 'Done one.');

    monotonicNow += 1_000;
    snapshot = { status: 'fresh', capturedAt: monotonicNow, items: [mini, studio] };
    await runDelegatedTurn('d2', 'Turn two.', 'Done two.');

    expect(live.linesFor('d1')).toEqual([CHECKING_LINE, 'Done one. Clubhouse on this computer: Review app request in Clubhouse.']);
    expect(live.linesFor('d2')).toEqual([CHECKING_LINE, 'Done two. Clubhouse on this computer: Review app request in Clubhouse.']);
    expect(live.answers.map((a) => a.text).join(' ')).not.toMatch(/host-a|host-b/i);
  });

  it('clears announced state on resolve/cancel/stop (fresh empty snapshot) and speaks a new request cleanly', async () => {
    waitingState = 'elsewhere';
    const req1 = makeItem({ id: 'perm:req-1', host: 'host-a.local' });
    snapshot = { status: 'fresh', capturedAt: monotonicNow, items: [req1] };
    startBridge();

    await runDelegatedTurn('d1', 'First.', 'First done.');
    expect(live.linesFor('d1')[1]).toContain('Agent on this computer: Review permission in Clubhouse.');

    // Resolved / cancelled / stopped -> fresh empty snapshot clears announced keys.
    monotonicNow += 2_000;
    waitingState = null;
    snapshot = { status: 'fresh', capturedAt: monotonicNow, items: [] };
    await runDelegatedTurn('d2', 'Second.', 'Second done.');
    expect(live.linesFor('d2')).toEqual([CHECKING_LINE, 'Second done.']);

    // A later request (even if an id were ever reused after clearing) is announced fresh.
    monotonicNow += 2_000;
    waitingState = 'elsewhere';
    snapshot = { status: 'fresh', capturedAt: monotonicNow, items: [req1] };
    await runDelegatedTurn('d3', 'Third.', 'Third done.');
    expect(live.linesFor('d3')[1]).toContain('Agent on this computer: Review permission in Clubhouse.');
  });

  it('stops speaking an item the moment its expiresAt passes between two turns', async () => {
    waitingState = 'elsewhere';
    const expiring = makeItem({
      id: 'perm:expiring-1',
      host: 'Mac-Mini',
      createdAt: EPOCH_MS - 1_000,
      expiresAt: EPOCH_MS + 10_000,
      snapshotAt: EPOCH_MS,
    });
    // Advance wall clock past expiresAt before the turn runs -> never spoken.
    wallClockMs = EPOCH_MS + 10_001;
    snapshot = { status: 'fresh', capturedAt: monotonicNow, items: [expiring] };
    startBridge();

    await runDelegatedTurn('d1', 'Check.', 'All clear.');
    expect(live.linesFor('d1')).toEqual([CHECKING_LINE, 'All clear.']);
  });

  it('never confirms a stale snapshot based on local monotonic receipt age, and is immune to remote wall-clock skew', async () => {
    waitingState = 'elsewhere';
    // Remote snapshotAt skewed 5 minutes behind local wall clock, but local capturedAt is fresh -> still spoken!
    const skewedItem = makeItem({
      id: 'grant:skew-ok',
      host: 'Mac-Mini',
      requester: 'Clubhouse',
      action: 'Review app request',
      snapshotAt: EPOCH_MS - 300_000,
      expiresAt: EPOCH_MS + 120_000,
    });
    snapshot = { status: 'fresh', capturedAt: monotonicNow, items: [skewedItem] };
    startBridge();

    await runDelegatedTurn('d1', 'Skewed clock check.', 'Checked.');
    expect(live.linesFor('d1')).toEqual([CHECKING_LINE, 'Checked. Clubhouse on this computer: Review app request in Clubhouse.']);

    // Now local monotonic clock advances past MAX_WAITING_SNAPSHOT_AGE_MS without a fresh capture -> stale, not spoken!
    const secondItem = makeItem({ id: 'grant:stale-capture', host: 'Mac-Mini', requester: 'Clubhouse', action: 'Review app request' });
    const oldCapturedAt = monotonicNow;
    monotonicNow += MAX_WAITING_SNAPSHOT_AGE_MS + 1;
    snapshot = { status: 'fresh', capturedAt: oldCapturedAt, items: [secondItem] };

    await runDelegatedTurn('d2', 'Stale snapshot check.', 'Still checked.');
    expect(live.linesFor('d2')).toEqual([CHECKING_LINE, 'Still checked.']);
  });

  it('never speaks forbidden third-person role words from formatWaitingNotice', () => {
    expect(formatWaitingNotice([makeItem({ requester: 'Dispatcher', action: 'Review permission' })])).toBeNull();
  });
});

describe('personWaitingCount read-only projection (#5270)', () => {
  beforeEach(() => {
    _resetGrantRequestsForTesting();
    clearPermissions();
  });

  afterEach(() => {
    _resetGrantRequestsForTesting();
    clearPermissions();
  });

  it('maps grant requests to Clubhouse / Review app request and permissions to Dispatcher or Agent / Review permission with UTC epoch ms', () => {
    const now = Date.now();
    const grantRes = recordGrantRequest('app-grant-key', {
      kind: 'call',
      agentId: 'helper-1',
      agentName: 'secret-agent-name',
      projectPath: '/private/secret/path',
      actions: ['connection.manage'],
      where: 'secret-where',
      toolName: 'secret_tool_name',
      argumentsText: '{"secret":"payload"}',
    }, now);
    expect(grantRes.ok).toBe(true);
    if (!grantRes.ok) throw new Error('expected grant');

    const dispPerm = createPermission('disp-chat', 'Bash', { command: 'rm -rf /secret' }, 'raw prompt text', 30_000);
    const otherPerm = createPermission('worker-2', 'Edit', { path: '/secret/file.ts' }, 'raw worker prompt', 45_000);

    const readAt = Date.now();
    const res = personWaitingCount(['disp-chat', 'disp-ctl'], { now: readAt, host: 'Mac-Mini' });

    expect(res.mine).toBe(1);
    expect(res.others).toBe(2);
    expect(res.items).toHaveLength(3);

    const grantItem = res.items!.find((i) => i.id === `grant:${grantRes.request.requestId}`);
    expect(grantItem).toEqual({
      id: `grant:${grantRes.request.requestId}`,
      host: 'Mac-Mini',
      scope: 'elsewhere',
      requester: 'Clubhouse',
      action: 'Review app request',
      createdAt: Date.parse(grantRes.request.createdAt),
      expiresAt: Date.parse(grantRes.request.expiresAt),
      snapshotAt: readAt,
    });

    const dispItem = res.items!.find((i) => i.id === `perm:${dispPerm.requestId}`);
    expect(dispItem).toMatchObject({
      id: `perm:${dispPerm.requestId}`,
      host: 'Mac-Mini',
      scope: 'dispatcher',
      requester: 'Dispatcher',
      action: 'Review permission',
      snapshotAt: readAt,
    });
    expect(dispItem!.expiresAt).toBe(dispItem!.createdAt + 30_000);

    const workerItem = res.items!.find((i) => i.id === `perm:${otherPerm.requestId}`);
    expect(workerItem).toMatchObject({
      id: `perm:${otherPerm.requestId}`,
      host: 'Mac-Mini',
      scope: 'elsewhere',
      requester: 'Agent',
      action: 'Review permission',
      snapshotAt: readAt,
    });
    expect(workerItem!.expiresAt).toBe(workerItem!.createdAt + 45_000);

    // Epoch millisecond sanity (not seconds) and zero raw text leakage.
    for (const item of res.items!) {
      expect(item.createdAt).toBeGreaterThan(1_000_000_000_000);
      expect(item.snapshotAt).toBeGreaterThan(1_000_000_000_000);
      expect(item.expiresAt).toBeGreaterThan(item.createdAt);
    }
    const serialized = JSON.stringify(res.items);
    expect(serialized).not.toContain('secret-agent-name');
    expect(serialized).not.toContain('/private/secret/path');
    expect(serialized).not.toContain('secret_tool_name');
    expect(serialized).not.toContain('rm -rf /secret');
    expect(serialized).not.toContain('raw worker prompt');
    expect(serialized).not.toContain('/secret/file.ts');
  });

  it('keeps valid app grants even when agentIds is empty and when an agent permission is withdrawn or resolved', () => {
    const now = Date.now();
    const grantRes = recordGrantRequest('app-only-key', {
      kind: 'call',
      agentId: 'app-owner',
      agentName: 'App',
      projectPath: '/proj',
      actions: ['connection.manage'],
      where: 'agents',
    }, now);
    expect(grantRes.ok).toBe(true);
    if (!grantRes.ok) throw new Error('expected grant');

    const perm1 = createPermission('worker-a', 'Bash', undefined, undefined, 60_000);
    const perm2 = createPermission('worker-b', 'Bash', undefined, undefined, 60_000);

    // Withdraw perm1 and resolve perm2; app grant must remain untouched.
    cancelPermission(perm1.requestId, 'test-withdrawn');
    resolvePermission(perm2.requestId, 'deny');

    const res = personWaitingCount([], { now: now + 100, host: 'Mac-Mini' });
    expect(res.mine).toBe(0);
    expect(res.others).toBe(1);
    expect(res.items).toHaveLength(1);
    expect(res.items![0]).toMatchObject({
      id: `grant:${grantRes.request.requestId}`,
      host: 'Mac-Mini',
      scope: 'elsewhere',
      requester: 'Clubhouse',
      action: 'Review app request',
    });

    // Answering or withdrawing the grant removes it on the next live read.
    takeGrantRequest(grantRes.request.requestId, false, now + 200);
    const afterTake = personWaitingCount([], { now: now + 200, host: 'Mac-Mini' });
    expect(afterTake.items).toEqual([]);
    expect(afterTake.mine).toBe(0);
    expect(afterTake.others).toBe(0);
  });

  it('excludes expired grants and expired permissions at host live-read time', () => {
    const now = Date.now();
    const grantRes = recordGrantRequest('expiring-grant', {
      kind: 'call',
      agentId: 'worker-x',
      agentName: 'X',
      projectPath: '/proj',
      actions: ['connection.manage'],
      where: 'agents',
    }, now);
    expect(grantRes.ok).toBe(true);
    if (!grantRes.ok) throw new Error('expected grant');

    const perm = createPermission('worker-y', 'Bash', undefined, undefined, 5_000);
    const farFuture = Date.parse(grantRes.request.expiresAt) + 1_000;

    const afterExpiry = personWaitingCount([], { now: farFuture, host: 'Mac-Mini' });
    expect(afterExpiry.items).toEqual([]);
    expect(afterExpiry.mine).toBe(0);
    expect(afterExpiry.others).toBe(0);

    // Clean up pending timer from perm.
    cancelPermission(perm.requestId, 'test-cleanup');
    withdrawGrantRequest(grantRes.request.requestId);
  });
});
