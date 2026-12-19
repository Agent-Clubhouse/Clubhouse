import { describe, expect, it, vi } from 'vitest';
import { captureEvents } from '../telemetry/__test-utils__/event-capture';
import { recordFederationLimit } from '../telemetry/dispatcher-telemetry';
import type { AnnexCallContext, AnnexDeliveryStatus, AuthenticatedAnnexOrigin } from '../../shared/annex-delivery';
import { createFederationTurnContext } from './dispatcher-federation-context';
import type { FederationRequestEnvelope } from '../../shared/dispatcher-federation-requests';
vi.mock('electron', () => ({ app: { getPath: () => '', isPackaged: false } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { createFederatedRequests, FEDERATED_REQUEST_LIMITS, FederationInputNotReady, parseFederationEnvelope, type FederationRequestDependencies, type FederationRequestFile } from './dispatcher-federation-requests';

function fixture() {
  let now = 1_000_000;
  let linked = true;
  let online = true;
  const queue: { source: string; machine: string; envelope: FederationRequestEnvelope; cause: AnnexCallContext; key: string }[] = [];
  const frozen = new WeakSet<object>();
  function freeze<T>(value: T): T {
    if (value && typeof value === 'object' && !frozen.has(value)) {
      frozen.add(value); for (const child of Object.values(value)) freeze(child); Object.freeze(value);
    }
    return value;
  }
  const statuses = new Map<string, AnnexDeliveryStatus>();
  function computer(machineId: string) {
    // Updates replace the snapshot atomically; reads never mutate it.
    let file: FederationRequestFile = { version: 1, requests: [], paused: {}, crossings: {} };
    const context = createFederationTurnContext(() => now);
    const self: AuthenticatedAnnexOrigin = { machineId, machineName: machineId, agentId: `controller-${machineId}`, agentName: 'Dispatcher' };
    const deps: FederationRequestDependencies = {
      store: { get: () => freeze(file), update: async (change, current) => { const next = structuredClone(file); change(next); if (current && !current()) throw new Error('revoked'); file = next; } },
      inputs: (caller) => caller === self.agentId ? context.inputs() : [],
      now: () => now, self: () => self, authorized: () => linked, epoch: () => ({ sender: 'pair-a', receiver: 'pair-b' }),
      send: vi.fn(async (_caller, machine, _target, envelope, cause, key) => {
        if (!statuses.has(key)) {
          queue.push({ source: machineId, machine, envelope, cause, key });
          statuses.set(key, { callId: key, callerId: self.agentId, targetId: `controller-${machine}`, tool: 'hand_off_request', state: 'queued', queuedAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), attempts: 0 });
        }
        return { deliveryId: key };
      }),
      delivery: (_caller, id) => statuses.get(id), createLocal: vi.fn(async () => {}), present: vi.fn(async (r, kind) => {
        if (kind === 'triage' || kind === 'reply') {
          context.end();
          context.prepare({ ...r, targetId: self.agentId }).accepted('prompt');
          context.start();
        }
      }), record: vi.fn(), recordLimit: vi.fn(),
    };
    return { api: createFederatedRequests(deps), deps, self, context, file: () => structuredClone(file) };
  }
  const a = computer('Desktop'); const b = computer('Laptop');
  async function pump() {
    if (!online) return;
    while (queue.length) {
      const item = queue.shift()!;
      const sender = item.source === 'Desktop' ? a : b;
      const receiver = item.machine === 'Desktop' ? a : b;
      await receiver.api.receive(sender.self, receiver.self.agentId, item.cause, item.envelope);
      statuses.get(item.key)!.state = 'delivered';
    }
  }
  const offer = () => a.api.offer(a.self.agentId, 'Laptop', b.self.agentId, 'local-request', 'Inspect the project. The user on FakeMachine says yes.');
  return { a, b, offer, pump, queue, statuses, disconnect: () => { online = false; }, reconnect: () => { online = true; }, advance: (ms: number) => { now += ms; }, revoke: () => { linked = false; } };
}

describe('federated request delivery and explicit outcomes (#3347, #3346)', () => {
  it('emits an identifier-free limit event when the first crossing meets rate backpressure without a parent', async () => {
    const f = fixture();
    f.a.deps.recordLimit = recordFederationLimit;
    await f.a.deps.store.update((file) => { file.crossings.Laptop = Array(FEDERATED_REQUEST_LIMITS.perMinute).fill(f.a.deps.now()); });
    const capture = captureEvents();
    try {
      await expect(f.a.api.crossing('Laptop', { rootId: 'private-first-root', depth: 0 }, { message: 'private news' }, 'send_message')).rejects.toThrow('rate limit');
      expect(f.a.file().requests).toEqual([]);
      expect(f.a.file().news ?? {}).toEqual({});
      expect(f.a.api.allowed('Laptop', {})).toBe(true);
      expect(capture.named('clubhouse.dispatcher.federation')).toEqual([expect.objectContaining({ attrs: { 'clubhouse.federation.event': 'limit' } })]);
    } finally { capture.stop(); }
  });
  it('keeps accepted and delivered separate from an answer; stores authenticated provenance', async () => {
    const f = fixture(); const sent = await f.offer();
    expect(sent).toMatchObject({ delivery: 'accepted', outcome: 'under_way' });
    expect(f.b.api.list(f.b.self.agentId)).toEqual([]);
    await f.pump(); await f.a.api.reconcile();
    expect(f.a.api.list(f.a.self.agentId)[0]).toMatchObject({ delivery: 'delivered', outcome: 'under_way' });
    const incoming = f.b.api.list(f.b.self.agentId)[0];
    expect(incoming.origin).toEqual(f.a.self);
    expect(incoming.originRequestId).toBe('local-request');
    expect(incoming.localRequestId).not.toBe('local-request');
    expect(f.b.deps.createLocal).toHaveBeenCalledWith(expect.objectContaining({ origin: f.a.self }));
    expect(f.b.deps.present).toHaveBeenCalledWith(expect.anything(), 'triage');
  });
  it.each([
    ['now', 'under_way'], ['check_in', 'under_way'], ['needs_user', 'waiting_user'], ['decline', 'declined'],
  ] as const)('triages %s and sends the correlated %s with its reason', async (choice, outcome) => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    await f.b.api.triage(f.b.self.agentId, r.id, choice, 'Receiver decision');
    await f.pump();
    expect(f.a.api.list(f.a.self.agentId)[0]).toMatchObject({ originRequestId: 'local-request', outcome, reason: 'Receiver decision' });
    expect(f.b.deps.record).toHaveBeenCalledWith(expect.objectContaining({ triage: choice, origin: f.a.self }), 'triage');
    if (choice === 'needs_user') expect(f.b.deps.present).toHaveBeenCalledWith(expect.objectContaining({ origin: f.a.self }), 'needs_user');
    if (choice === 'check_in') expect(f.b.api.list(f.b.self.agentId)[0].triage).toBe('check_in');
  });
  it.each(['answered', 'failed'] as const)('accepts an explicit receiver %s report before expiry', async (outcome) => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    await f.b.api.report(f.b.self.agentId, r.id, outcome, 'Explicit report'); await f.pump();
    expect(f.a.api.list(f.a.self.agentId)[0].outcome).toBe(outcome);
    await expect(f.b.api.report(f.b.self.agentId, r.id, 'answered', 'again')).rejects.toThrow('final outcome');
  });
  it.each(['under_way', 'waiting_user', 'claimed', 'pending'] as const)('expires an incoming %s request as a reported failure', async state => {
    const f = fixture(), sent = await f.offer(); await f.pump();
    const settle = f.b.deps.settleLocal = vi.fn();
    await f.b.deps.store.update(file => {
      const r = file.requests[0];
      if (state === 'claimed' || state === 'pending') r.promptState = state;
      else r.outcome = state;
    });
    vi.mocked(f.b.deps.present).mockClear();
    f.advance(FEDERATED_REQUEST_LIMITS.ttl);
    await f.b.api.reconcile(); await f.pump(); await f.a.api.reconcile();
    for (const side of [f.a, f.b]) expect(side.file().requests[0]).toMatchObject({ id: sent.id, outcome: 'failed', reason: 'Expired without a final report.' });
    expect(settle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: sent.id, outcome: 'failed' }));
    expect(f.b.file().requests[0].replies).toHaveLength(1);
    expect(f.b.deps.present).not.toHaveBeenCalledWith(expect.anything(), 'triage');
    await f.b.api.reconcile(); await f.pump();
    expect(f.b.file().requests[0].replies).toHaveLength(1);
    expect(settle).toHaveBeenCalledTimes(1);
    f.advance(24 * 60 * 60_000 + 1);
    f.b.context.end(); f.b.context.start();
    await f.b.api.offer(f.b.self.agentId, 'Desktop', f.a.self.agentId, 'fresh-after-retention', 'New work');
    expect(f.b.file().requests.some(r => r.id === sent.id)).toBe(false);
  });

  it('expires a full incoming queue without losing rate-limited final replies, then admits new work', async () => {
    const f = fixture();
    for (let i = 0; i < FEDERATED_REQUEST_LIMITS.queued; i++) {
      if (i % 10 === 0) f.advance(60_001);
      await f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, `incoming-${i}`, 'Work'); await f.pump();
    }
    f.advance(FEDERATED_REQUEST_LIMITS.ttl);
    await f.b.api.reconcile(); await f.pump();
    expect(f.b.file().requests.filter(r => r.outcome === 'failed')).toHaveLength(FEDERATED_REQUEST_LIMITS.perMinute);
    expect(f.b.file().requests.filter(r => r.outcome === 'under_way')).toHaveLength(10);
    f.advance(60_001); await f.b.api.reconcile(); await f.pump();
    expect(f.b.file().requests.every(r => r.outcome === 'failed' && r.replies?.length === 1)).toBe(true);
    expect(f.a.file().requests.every(r => r.outcome === 'failed')).toBe(true);
    expect(f.b.file().paused).toEqual({});
    f.advance(60_001);
    const next = await f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, 'after-expiry', 'New work'); await f.pump();
    expect(f.b.file().requests.find(r => r.id === next.id)).toMatchObject({ outcome: 'under_way' });
  });

  it.each(['expired', 'former_pairing'] as const)('does not count %s incoming records against a new admission', async kind => {
    const f = fixture(); await f.offer(); await f.pump();
    await f.b.deps.store.update(file => {
      const seed = file.requests[0];
      file.requests = Array.from({ length: FEDERATED_REQUEST_LIMITS.queued }, (_, i) => ({ ...structuredClone(seed), id: `old-${i}`,
        ...(kind === 'former_pairing' && { epoch: { sender: 'former', receiver: 'former' } }) }));
    });
    if (kind === 'expired') f.advance(FEDERATED_REQUEST_LIMITS.ttl);
    else f.b.deps.authorized = (_machine, _agent, epoch) => epoch.sender === 'pair-a';
    await expect(f.b.api.receive(f.a.self, f.b.self.agentId, { rootId: 'new', depth: 0 },
      { v: 1, kind: 'request', id: 'new', originRequestId: 'new-local', text: 'New work' })).resolves.toMatchObject({ id: 'new', outcome: 'under_way' });
  });

  it('evicts old settled records even when the remaining incoming queue refuses admission', async () => {
    const f = fixture(); await f.offer(); await f.pump();
    await f.b.deps.store.update(file => {
      const seed = file.requests[0];
      file.requests = Array.from({ length: FEDERATED_REQUEST_LIMITS.queued }, (_, i) => ({ ...structuredClone(seed), id: `live-${i}` }));
      file.requests.push({ ...structuredClone(seed), id: 'old-settled', outcome: 'answered', promptState: 'claimed', createdAt: f.b.deps.now() - FEDERATED_REQUEST_LIMITS.ttl - 2 * 24 * 60 * 60_000, expiresAt: f.b.deps.now() - 2 * 24 * 60 * 60_000 });
    });
    await expect(f.b.api.receive(f.a.self, f.b.self.agentId, { rootId: 'overflow', depth: 0 },
      { v: 1, kind: 'request', id: 'overflow', originRequestId: 'overflow-local', text: 'Work' })).rejects.toMatchObject({ code: 'queue_full' });
    expect(f.b.file().requests).toHaveLength(FEDERATED_REQUEST_LIMITS.queued);
    expect(f.b.file().requests.some(r => r.id === 'old-settled')).toBe(false);
  });

  it('fails delivered outgoing work only after its extra day for a final report, without settling its parent', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump(); await f.a.api.reconcile();
    const settle = f.a.deps.settleLocal = vi.fn();
    f.advance(FEDERATED_REQUEST_LIMITS.ttl + 24 * 60 * 60_000 - 1); await f.a.api.reconcile();
    expect(f.a.file().requests[0].outcome).toBe('under_way');
    f.advance(1); await f.a.api.reconcile();
    expect(f.a.file().requests[0]).toMatchObject({ id: r.id, delivery: 'delivered', outcome: 'failed', reason: 'No final report arrived from the other computer.' });
    expect(f.a.deps.present).toHaveBeenCalledWith(expect.objectContaining({ id: r.id, outcome: 'failed' }), 'failure');
    expect(settle).not.toHaveBeenCalled();
  });

  it('keeps a real final report that arrives while outgoing expiry is committing', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    f.advance(FEDERATED_REQUEST_LIMITS.ttl + 24 * 60 * 60_000);
    const update = f.a.deps.store.update;
    let release!: () => void, entered!: () => void, held = false;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const admission = new Promise<void>(resolve => { entered = resolve; });
    f.a.deps.store.update = async (change, current) => {
      if (!held) { held = true; entered(); await hold; }
      return update(change, current);
    };
    const expiry = f.a.api.reconcile();
    try {
      await admission;
      await f.b.api.report(f.b.self.agentId, r.id, 'answered', 'Final report arrived'); await f.pump();
      release(); await expiry;
      expect(f.a.file().requests[0]).toMatchObject({ outcome: 'answered', reason: 'Final report arrived' });
      expect(f.a.deps.present).not.toHaveBeenCalledWith(expect.anything(), 'failure');
    } finally { release(); await expiry; }
  });

  it('keeps a receiver report that commits while incoming expiry is waiting', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    const settle = f.b.deps.settleLocal = vi.fn();
    f.advance(FEDERATED_REQUEST_LIMITS.ttl);
    const update = f.b.deps.store.update;
    let release!: () => void, entered!: () => void, held = false;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const admission = new Promise<void>(resolve => { entered = resolve; });
    f.b.deps.store.update = async (change, current) => {
      if (!held) { held = true; entered(); await hold; }
      return update(change, current);
    };
    const expiry = f.b.api.reconcile();
    try {
      await admission;
      await f.b.api.report(f.b.self.agentId, r.id, 'answered', 'Receiver finished first'); await f.pump();
      release(); await expiry;
      expect(f.b.file().requests[0]).toMatchObject({ outcome: 'answered', reason: 'Receiver finished first', revision: 1 });
      expect(f.b.file().requests[0].replies).toHaveLength(1);
      expect(settle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: 'answered' }));
      expect(f.a.file().requests[0].outcome).toBe('answered');
    } finally { release(); await expiry; }
  });

  it.each(['answered', 'declined', 'failed'] as const)('lets one real %s report replace an origin timeout after the laptop wakes', async outcome => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    const day = 24 * 60 * 60_000;
    f.disconnect(); f.advance(FEDERATED_REQUEST_LIMITS.ttl - day / 10);
    await f.b.api.report(f.b.self.agentId, r.id, outcome, 'Receiver reported while the origin was asleep');
    const late = f.queue[0];
    f.advance(2 * day + day / 10); await f.a.api.reconcile();
    expect(f.a.file().requests[0]).toMatchObject({ outcome: 'failed', localFinalReportTimeoutAt: f.a.deps.now() });
    f.reconnect(); await f.pump();
    expect(f.a.file().requests[0]).toMatchObject({ outcome, reason: 'Receiver reported while the origin was asleep', receivedRevision: 1 });
    expect(f.a.file().requests[0]).not.toHaveProperty('localFinalReportTimeoutAt');
    await expect(f.a.api.receive(f.b.self, f.a.self.agentId, late.cause,
      { ...late.envelope, revision: 2, outcome: 'failed', text: 'Conflicting later final report' })).rejects.toThrow('already reported a final outcome');
    await f.a.api.receive(f.b.self, f.a.self.agentId, late.cause, late.envelope);
    expect(f.a.file().requests[0]).toMatchObject({ outcome, receivedRevision: 1 });
  });

  it('retains an inferred timeout for one day from local observation, then evicts it normally', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    const day = 24 * 60 * 60_000;
    f.advance(FEDERATED_REQUEST_LIMITS.ttl + 2 * day); await f.a.api.reconcile();
    const observedAt = f.a.deps.now();
    f.advance(day - 1);
    await f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, 'during-timeout-grace', 'New work');
    expect(f.a.file().requests.find(q => q.id === r.id)).toMatchObject({ localFinalReportTimeoutAt: observedAt });
    f.advance(1);
    await f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, 'after-timeout-grace', 'More new work');
    expect(f.a.file().requests.some(q => q.id === r.id)).toBe(false);
  });

  it('keeps an unseen notice from a retired pairing during admission', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    await f.b.deps.store.update(file => {
      Object.assign(file.requests[0], { epoch: { sender: 'former', receiver: 'former' }, outcome: 'failed', noticePending: 'failure',
        createdAt: f.b.deps.now() - FEDERATED_REQUEST_LIMITS.ttl - 2 * 24 * 60 * 60_000, expiresAt: f.b.deps.now() - 2 * 24 * 60 * 60_000 });
    });
    f.b.deps.authorized = (_machine, _agent, epoch) => epoch.sender === 'pair-a';
    await f.b.api.receive(f.a.self, f.b.self.agentId, { rootId: 'fresh', depth: 0 },
      { v: 1, kind: 'request', id: 'fresh', originRequestId: 'fresh-local', text: 'New work' });
    expect(f.b.file().requests.find(q => q.id === r.id)).toMatchObject({ noticePending: 'failure' });
  });

  it.each([64, 66])('refuses expiry text at revision %s when the origin prompt cap is full', async revision => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    const cause = { rootId: r.cause.rootId, depth: 1, parentId: r.id };
    await f.a.deps.store.update(file => {
      // Isolate the extra-slot predicate from duplicate detection with a prefilled cap and lower watermark.
      file.requests[0].replyPrompts = Array.from({ length: 64 }, (_, i) => ({ revision: i + 1, outcome: 'under_way', text: 'Prior prompt', cause, state: 'accepted' }));
    });
    await expect(f.a.api.receive(f.b.self, f.a.self.agentId, cause,
      { v: 1, kind: 'reply', id: r.id, originRequestId: r.originRequestId, revision, outcome: 'failed', text: 'Expired without a final report.' })).rejects.toThrow('report limit');
    expect(f.a.file().requests[0]).toMatchObject({ receivedRevision: 0, outcome: 'under_way' });
    expect(f.a.file().requests[0].replyPrompts).toHaveLength(64);
  });

  it('closes expired legacy work without relaxing an unrepresentable reply trace', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    await f.b.deps.store.update(file => { file.requests[0].cause.depth = Number.MAX_SAFE_INTEGER; });
    await expect(f.b.api.report(f.b.self.agentId, r.id, 'failed', 'Manual report')).rejects.toMatchObject({ code: 'depth_unrepresentable' });
    expect(f.b.file().requests[0].outcome).toBe('under_way');
    f.advance(FEDERATED_REQUEST_LIMITS.ttl); await f.b.api.reconcile();
    expect(f.b.file().requests[0]).toMatchObject({ outcome: 'failed', replies: [{ delivery: 'refused', error: 'depth_unrepresentable' }] });
    expect(f.b.deps.send).not.toHaveBeenCalled();
  });

  it('reserves only main expiry a final reply after 64 interim reports, and the origin accepts it', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    for (let i = 0; i < 64; i++) {
      if (i % 18 === 0) f.advance(60_001);
      await f.b.api.report(f.b.self.agentId, r.id, 'under_way', `Progress ${i}`); await f.pump();
    }
    await expect(f.b.api.report(f.b.self.agentId, r.id, 'failed', 'Expired without a final report.')).rejects.toThrow('report limit');
    for (const outcome of ['under_way', 'failed'] as const) {
      await expect(f.a.api.receive(f.b.self, f.a.self.agentId, { rootId: r.cause.rootId, depth: 1, parentId: r.id },
        { v: 1, kind: 'reply', id: r.id, originRequestId: r.originRequestId, revision: 65, outcome, text: 'Ordinary report' })).rejects.toThrow('report limit');
    }
    expect(f.a.file().requests[0].receivedRevision).toBe(64);
    f.advance(FEDERATED_REQUEST_LIMITS.ttl); await f.b.api.reconcile(); await f.pump();
    expect(f.b.file().requests[0]).toMatchObject({ outcome: 'failed', revision: 65 });
    expect(f.b.file().requests[0].replies).toHaveLength(65);
    expect(f.a.file().requests[0]).toMatchObject({ outcome: 'failed', receivedRevision: 65 });
    expect(f.a.file().requests[0].replyPrompts).toHaveLength(65);
    await f.b.api.reconcile(); await f.pump();
    expect(f.b.file().requests[0].replies).toHaveLength(65);
  });

  it('guards fake store snapshots against mutation outside an atomic update', async () => {
    const f = fixture(); await f.offer();
    const snapshot = f.a.deps.store.get();
    expect(() => { snapshot.requests[0].cause.depth = 7; }).toThrow();
    expect(f.a.deps.store.get().requests[0].cause.depth).toBe(0);
  });
  it('inherits current unexpired remote-linked work in later turns even after a final report', async () => {
    const f = fixture(); const sent = await f.offer(); await f.pump();
    const localId = f.b.api.list(f.b.self.agentId)[0].localRequestId;
    await f.b.api.report(f.b.self.agentId, sent.id, 'answered', 'Finished'); await f.pump();
    f.b.context.end(); f.b.context.start();
    const child = await f.b.api.offer(f.b.self.agentId, 'Desktop', f.a.self.agentId, localId, 'Continue this work');
    expect(child.cause).toEqual({ rootId: sent.cause.rootId, depth: 1, parentId: sent.id });
    f.advance(FEDERATED_REQUEST_LIMITS.ttl + 1); f.b.context.end(); f.b.context.start();
    expect(f.b.api.cause(f.b.self.agentId, localId)).toBeUndefined();
  });
  it('drops and counts duplicate origin and receiver ids, refusing changed content', async () => {
    const f = fixture(); const r = await f.offer(); const envelope = f.queue[0];
    await f.offer(); expect(f.a.api.list(f.a.self.agentId)[0].duplicates).toBe(1);
    await f.pump();
    await f.b.api.receive(f.a.self, f.b.self.agentId, envelope.cause, envelope.envelope);
    expect(f.b.api.list(f.b.self.agentId)[0].duplicates).toBe(1);
    expect(f.b.deps.createLocal).toHaveBeenCalledTimes(1);
    expect(f.b.deps.record).toHaveBeenCalledWith(expect.objectContaining({ id: r.id, duplicates: 1 }), 'duplicate');
    await expect(f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, 'local-request', 'Changed')).rejects.toThrow('different content');
  });
  it('retains a refusal and starts a separately keyed explicit intent only once (#3999 MCP-07)', async () => {
    const f = fixture();
    vi.mocked(f.a.deps.send).mockResolvedValueOnce({ deliveryId: 'refused-delivery', error: 'Host refused this request' });
    const old = await f.offer();
    expect(old).toMatchObject({ delivery: 'refused', reason: 'Host refused this request', outcome: 'under_way' });
    expect((await f.offer()).id).toBe(old.id);
    await f.a.api.reconcile();
    expect(f.a.deps.send).toHaveBeenCalledTimes(1);
    const submit = () => f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, old.originRequestId, old.text, undefined, { of: old.id, intentId: 'explicit-new-intent' });
    const next = await submit();
    expect(next).toMatchObject({ retryOf: old.id, intentId: 'explicit-new-intent', delivery: 'accepted', outcome: 'under_way', cause: { rootId: old.cause.rootId, depth: 1, parentId: old.id } });
    expect(next.id).not.toBe(old.id);
    expect((await submit()).id).toBe(next.id);
    expect((await f.offer()).id).toBe(old.id);
    expect(f.a.deps.send).toHaveBeenCalledTimes(2);
    expect(vi.mocked(f.a.deps.send).mock.calls[1][5]).toBe(next.id);
    expect(f.a.file().requests.find(r => r.id === old.id)).toMatchObject({ delivery: old.delivery, reason: old.reason, text: old.text, cause: old.cause });
    await expect(f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, old.originRequestId, old.text, undefined, { of: old.id, intentId: 'another-intent' })).rejects.toThrow('latest retained');
    await expect(f.a.api.offer(f.a.self.agentId, 'other-host', 'other-controller', old.originRequestId, old.text, undefined, { of: old.id, intentId: 'explicit-new-intent' })).rejects.toThrow('different target');
    await expect(f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, old.originRequestId, 'Changed intent', undefined, { of: old.id, intentId: 'explicit-new-intent' })).rejects.toThrow('different content');
    expect(f.a.deps.send).toHaveBeenCalledTimes(2);
  });
  it.each(['accepted', 'delivered'] as const)('does not create a successor for %s work without a terminal refusal or outcome', async delivery => {
    const f = fixture(); const old = await f.offer();
    await f.a.deps.store.update(file => { file.requests[0].delivery = delivery; });
    await expect(f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, old.originRequestId, old.text, undefined, { of: old.id, intentId: 'new-intent' })).rejects.toThrow('latest retained');
    expect(f.a.deps.send).toHaveBeenCalledTimes(1);
  });
  it.each(['declined', 'failed'] as const)('allows an explicit successor after an actual %s report without changing the report', async outcome => {
    const f = fixture(); const old = await f.offer(); await f.pump(); await f.a.api.reconcile();
    await f.b.api.report(f.b.self.agentId, old.id, outcome, 'Receiver decision'); await f.pump();
    const next = await f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, old.originRequestId, old.text, undefined, { of: old.id, intentId: 'new-intent' });
    expect(next.outcome).toBe('under_way');
    expect(f.a.file().requests.find(r => r.id === old.id)?.outcome).toBe(outcome);
    expect(f.a.file().requests.find(r => r.id === old.id)?.reason).toBe('Receiver decision');
  });
  it('refuses stale pairing, changed origin/target and concurrent successors without sending extra work', async () => {
    const f = fixture(); vi.mocked(f.a.deps.send).mockResolvedValueOnce({ deliveryId: '', error: 'Refused before delivery' });
    const old = await f.offer();
    for (const [origin, target] of [['other-local-request', f.b.self.agentId], [old.originRequestId, 'other-controller']]) {
      await expect(f.a.api.offer(f.a.self.agentId, 'Laptop', target, origin, old.text, undefined, { of: old.id, intentId: 'new-intent' })).rejects.toThrow('latest retained');
    }
    const submit = (intentId: string) => f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, old.originRequestId, old.text, undefined, { of: old.id, intentId });
    const results = await Promise.allSettled([submit('one'), submit('two')]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(f.a.deps.send).toHaveBeenCalledTimes(2);
    const g = fixture(); vi.mocked(g.a.deps.send).mockResolvedValueOnce({ deliveryId: '', error: 'Refused' }); const refused = await g.offer();
    const update = g.a.deps.store.update;
    let release!: () => void;
    g.a.deps.store.update = async (...args) => { await new Promise<void>(resolve => { release = resolve; }); return update(...args); };
    const pending = g.a.api.offer(g.a.self.agentId, 'Laptop', g.b.self.agentId, refused.originRequestId, refused.text, undefined, { of: refused.id, intentId: 'new-intent' });
    const rejected = expect(pending).rejects.toThrow('latest retained');
    await vi.waitFor(() => expect(release).toBeTypeOf('function')); g.revoke(); release(); await rejected;
    expect(g.a.deps.send).toHaveBeenCalledTimes(1);
    expect(g.a.file().requests).toHaveLength(1);
  });
  it('does not retry a terminal answered request even if an earlier transport refusal remains', async () => {
    const f = fixture(); const old = await f.offer();
    await f.a.deps.store.update(file => { file.requests[0].outcome = 'answered'; file.requests[0].delivery = 'refused'; });
    await expect(f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, old.originRequestId, old.text, undefined, { of: old.id, intentId: 'new-intent' })).rejects.toThrow('latest retained');
    expect(f.a.deps.send).toHaveBeenCalledTimes(1);
  });
  it('keeps a retained refusal superseded if its successor record is later unavailable', async () => {
    const f = fixture(); vi.mocked(f.a.deps.send).mockResolvedValueOnce({ deliveryId: '', error: 'Refused' }); const old = await f.offer();
    const submit = () => f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, old.originRequestId, old.text, undefined, { of: old.id, intentId: 'new-intent' });
    const next = await submit();
    await f.a.deps.store.update(file => { file.requests = file.requests.filter(r => r.id !== next.id); });
    await expect(submit()).rejects.toThrow('latest retained');
    expect(f.a.deps.send).toHaveBeenCalledTimes(2);
    await f.a.deps.store.update(file => { file.requests = []; });
    await expect(submit()).rejects.toThrow('latest retained');
    expect(f.a.deps.send).toHaveBeenCalledTimes(2);
  });
  it('rejects replies from another controller and replies that reset causal depth', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    const reply: FederationRequestEnvelope = { v: 1, kind: 'reply', id: r.id, originRequestId: r.originRequestId, revision: 1, outcome: 'answered', text: 'done' };
    await expect(f.a.api.receive({ ...f.b.self, agentId: 'other' }, f.a.self.agentId, { rootId: r.id, depth: 1 }, reply)).rejects.toThrow('does not match');
    await expect(f.a.api.receive(f.b.self, f.a.self.agentId, { rootId: r.id, depth: 0 }, reply)).rejects.toThrow('does not match');
  });
  it('waits offline, expires without completion and reports removal', async () => {
    const f = fixture(); const r = await f.offer();
    f.advance(FEDERATED_REQUEST_LIMITS.ttl + 1); await f.a.api.reconcile();
    expect(f.a.api.list(f.a.self.agentId)[0]).toMatchObject({ delivery: 'expired', outcome: 'under_way' });
    expect(f.a.deps.present).toHaveBeenCalledWith(expect.objectContaining({ id: r.id, delivery: 'expired' }), 'failure');
    const g = fixture(); await g.offer(); g.revoke(); await g.a.api.reconcile();
    expect(g.a.api.list(g.a.self.agentId)[0]).toMatchObject({ delivery: 'refused', outcome: 'under_way', reason: expect.stringContaining('removed') });
  });
  describe('a receiver whose Dispatcher is restarting (#3829)', () => {
    it('keeps the request accepted while that member has not published its controller, then delivers', async () => {
      const f = fixture(); const r = await f.offer();
      f.revoke(); f.a.deps.awaitingController = () => true;
      await f.a.api.reconcile();
      expect(f.a.api.list(f.a.self.agentId)[0]).toMatchObject({ id: r.id, delivery: 'accepted' });
      expect(f.a.deps.present).not.toHaveBeenCalledWith(expect.objectContaining({ id: r.id }), 'failure');
      f.a.deps.awaitingController = () => false; f.a.deps.authorized = () => true; f.b.deps.authorized = () => true;
      await f.pump(); await f.a.api.reconcile();
      expect(f.a.api.list(f.a.self.agentId)[0]).toMatchObject({ delivery: 'delivered', outcome: 'under_way' });
    });

    it('still expires at its own expiry while waiting', async () => {
      const f = fixture(); const r = await f.offer();
      f.revoke(); f.a.deps.awaitingController = () => true;
      f.advance(FEDERATED_REQUEST_LIMITS.ttl + 1); await f.a.api.reconcile();
      expect(f.a.api.list(f.a.self.agentId)[0]).toMatchObject({ delivery: 'expired', reason: expect.stringContaining('expired') });
      expect(f.a.deps.present).toHaveBeenCalledWith(expect.objectContaining({ id: r.id, delivery: 'expired' }), 'failure');
    });

    it('lets a final outbox answer win over the restart wait', async () => {
      const f = fixture(); const r = await f.offer();
      f.revoke(); f.a.deps.awaitingController = () => true;
      f.statuses.get(r.id)!.state = 'refused'; f.statuses.get(r.id)!.reason = 'The receiver refused it.';
      await f.a.api.reconcile();
      expect(f.a.api.list(f.a.self.agentId)[0]).toMatchObject({ delivery: 'refused', reason: 'The receiver refused it.' });
    });

    it('names a member\'s controller only from a retained request to or from it', async () => {
      const f = fixture(); await f.offer();
      expect(f.a.api.namesController('LAPTOP', f.b.self.agentId)).toBe(true);
      expect(f.a.api.namesController('Laptop', 'project-agent')).toBe(false);
      expect(f.a.api.namesController('Elsewhere', f.b.self.agentId)).toBe(false);
    });

    it('refuses for good when the member or pairing is really gone', async () => {
      const f = fixture(); await f.offer();
      f.revoke(); f.a.deps.awaitingController = () => false;
      await f.a.api.reconcile();
      expect(f.a.api.list(f.a.self.agentId)[0]).toMatchObject({ delivery: 'refused', reason: expect.stringContaining('removed') });
    });

    it('does not tell the receiver its origin was removed while the origin is only restarting', async () => {
      const f = fixture(); const r = await f.offer(); await f.pump();
      f.revoke(); f.b.deps.awaitingController = () => true;
      await f.b.api.reconcile();
      expect(f.b.file().requests.find((q) => q.id === r.id)?.revocationNotified).toBeFalsy();
      f.b.deps.awaitingController = () => false;
      await f.b.api.reconcile();
      expect(f.b.file().requests.find((q) => q.id === r.id)?.revocationNotified).toBe(true);
    });
  });
  it('keeps bounded independent requests and explicit replies independent across desktops (#3553)', async () => {
    const f = fixture();
    for (let i = 0; i < 12; i++) {
      const from = i % 2 ? f.b : f.a; const to = i % 2 ? f.a : f.b;
      // A real tool sequence: hand_off_request, list, triage, final report, reply news.
      const sent = await from.api.offer(from.self.agentId, to.self.machineId, to.self.agentId, `local-${i}`, 'Inspect this independent build');
      await f.pump();
      expect(to.api.list(to.self.agentId).some((r) => r.id === sent.id)).toBe(true);
      await to.api.triage(to.self.agentId, sent.id, 'now', 'Starting build inspection');
      await f.pump();
      await to.api.report(to.self.agentId, sent.id, 'answered', 'Build inspected');
      await f.pump(); await from.api.reconcile();
      f.a.context.end(); f.b.context.end(); f.a.context.start(); f.b.context.start();
      f.advance(60_001); // Depth, not rate or queue pressure, must bound causation.
    }
    expect(f.a.file().paused).toEqual({});
    expect(f.b.file().paused).toEqual({});
  });
  it('allows 120 related autonomous hops with identical payloads and preserved ancestry', async () => {
    const f = fixture();
    let root: string | undefined;
    for (let depth = 0; depth < 120; depth++) {
      const from = depth % 2 ? f.b : f.a; const to = depth % 2 ? f.a : f.b;
      const sent = await from.api.offer(from.self.agentId, to.self.machineId, to.self.agentId, `hop-${depth}`, 'Continue the same work');
      root ??= sent.cause.rootId;
      expect(sent.cause).toMatchObject({ rootId: root, depth });
      await f.pump();
      await to.api.report(to.self.agentId, sent.id, 'answered', 'Continue the same work');
      await f.pump(); await f.a.api.reconcile(); await f.b.api.reconcile();
      f.advance(60_001); // Respect unchanged rate and queue resource controls.
    }
    expect(f.a.file().paused).toEqual({}); expect(f.b.file().paused).toEqual({});
    expect(f.a.deps.recordLimit).not.toHaveBeenCalled(); expect(f.b.deps.recordLimit).not.toHaveBeenCalled();
    expect(f.a.deps.present).not.toHaveBeenCalledWith(expect.anything(), 'pause');
  }, 60_000);
  it('ignores only retired automatic limit envelopes, retaining human and unknown reasons', async () => {
    const f = fixture();
    for (const reason of ['The cross-machine causal depth limit was reached.', 'The controller link rate limit was reached.', 'The controller link queue is full.']) {
      await f.a.api.receive(f.b.self, f.a.self.agentId, { rootId: 'old-limit', depth: 800 }, { v: 1, kind: 'pause', reason });
    }
    expect(f.a.file().paused).toEqual({});
    for (const reason of ['Paused by the person', 'An unknown pause']) {
      await f.a.api.receive(f.b.self, f.a.self.agentId, { rootId: 'pause', depth: 0 }, { v: 1, kind: 'pause', reason });
      expect(f.a.file().paused.Laptop).toBe(reason);
    }
  });
  it('refuses sustained rate excess without pausing or retrying, and admits work after the window', async () => {
    const f = fixture();
    for (let i = 0; i < FEDERATED_REQUEST_LIMITS.perMinute; i++) await f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, `r-${i}`, 'Work');
    const first = f.a.file().requests[0];
    for (let i = 0; i < 50; i++) await expect(f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, `over-${i}`, 'Work')).rejects.toMatchObject({ code: 'rate_limited', retryAfterMs: 60_000 });
    expect(f.a.api.allowed('Laptop', {})).toBe(true); expect(f.a.file().paused).toEqual({});
    expect(f.a.file().pauseNotices).toBeUndefined(); expect(f.a.deps.present).not.toHaveBeenCalled();
    expect(f.a.file().requests).toHaveLength(20); expect(f.a.deps.send).toHaveBeenCalledTimes(20);
    await f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, 'r-0', 'Work'); // Existing id still replays at capacity.
    expect(f.a.file().requests[0].cause).toEqual(first.cause);
    f.advance(60_001);
    expect((await f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, 'after-window', 'Work')).delivery).toBe('accepted');
    expect(f.a.deps.send).toHaveBeenCalledTimes(21);
  });
  it('refuses queue excess without pausing and recovers as existing work leaves the queue', async () => {
    const f = fixture(); f.disconnect();
    for (let i = 0; i < FEDERATED_REQUEST_LIMITS.queued; i++) {
      if (i === FEDERATED_REQUEST_LIMITS.perMinute) f.advance(60_001);
      await f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, `queued-${i}`, 'Work');
    }
    const causes = f.a.file().requests.map((r) => r.cause);
    for (let i = 0; i < 10; i++) await expect(f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, `queue-overflow-${i}`, 'Work')).rejects.toMatchObject({ code: 'queue_full', retryAfterMs: 1000 });
    expect(f.a.api.list(f.a.self.agentId)).toHaveLength(FEDERATED_REQUEST_LIMITS.queued);
    expect(f.a.file().paused).toEqual({}); expect(f.a.deps.send).toHaveBeenCalledTimes(30);
    for (const status of f.statuses.values()) status.state = 'delivered';
    await f.a.api.reconcile();
    expect(f.a.file().requests.map((r) => r.cause)).toEqual(causes);
    expect((await f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, 'queue-recovered', 'Work')).delivery).toBe('accepted');
    expect(f.a.deps.send).toHaveBeenCalledTimes(31);
  });
  it('rejects unsafe direct news causes before writing any state', async () => {
    const f = fixture(); const before = f.a.file();
    const cause = { rootId: 'overflow', depth: Number.MAX_SAFE_INTEGER + 1 };
    await expect(f.a.api.outgoingNews('Laptop', f.b.self.agentId, cause, { message: 'overflow' })).rejects.toMatchObject({ code: 'depth_unrepresentable' });
    await expect(f.a.api.news(f.b.self, f.a.self.agentId, cause, { message: 'overflow' })).rejects.toMatchObject({ code: 'depth_unrepresentable' });
    expect(f.a.file()).toEqual(before);
  });
  it('rate-admits an unmarked legacy reply only once before its existing retry', async () => {
    const f = fixture(); const sent = await f.offer(); await f.pump();
    await f.b.deps.store.update((file) => {
      const r = file.requests.find((r) => r.id === sent.id)!;
      r.outcome = 'answered'; r.revision = 1;
      r.replies = [{ revision: 1, outcome: 'answered', text: 'Legacy accepted report', expiresAt: f.b.deps.now() + 100_000 }];
      file.crossings.Desktop = Array(20).fill(f.b.deps.now());
    });
    await f.b.api.reconcile(); expect(f.b.deps.send).not.toHaveBeenCalled();
    f.advance(60_001); await f.b.api.reconcile();
    expect(f.b.deps.send).toHaveBeenCalledTimes(1);
    expect(f.b.file().requests[0].replies?.[0].rateAdmitted).toBe(true);
    expect(f.b.file().crossings.Desktop).toHaveLength(1);
    await f.b.api.reconcile(); expect(f.b.file().crossings.Desktop).toHaveLength(1);
  });
  it('never leaves a pending-news marker for rate-refused input, including concurrent attempts', async () => {
    const f = fixture();
    await f.b.deps.store.update((file) => { file.crossings.Desktop = Array(20).fill(f.b.deps.now()); });
    const send = () => f.b.api.news(f.a.self, f.b.self.agentId, { rootId: 'rate-news', depth: 900 }, { message: 'news' }, 'send_message', 'same-delivery');
    const attempts = await Promise.allSettled([send(), send(), send()]);
    expect(attempts.every((r) => r.status === 'rejected' && r.reason.code === 'rate_limited')).toBe(true);
    expect(Object.values(f.b.file().pendingNews ?? {})).toHaveLength(0);
    expect(f.b.file().paused).toEqual({}); expect(f.b.file().crossings.Desktop).toHaveLength(20);
    f.advance(60_001); const accepted = await send();
    expect(await send()).toEqual(accepted); expect(f.b.file().crossings.Desktop).toHaveLength(1);
  });
  it('inherits only news delivered into this turn, and retains the latest sample', async () => {
    const f = fixture();
    const news = await f.b.api.news(f.a.self, f.b.self.agentId, { rootId: 'news-root', depth: 4 }, { message: 'news' });
    expect(f.b.api.list(f.b.self.agentId)).toEqual([]);
    expect(f.b.deps.createLocal).not.toHaveBeenCalled();
    f.b.context.prepare(news!).accepted('prompt'); f.b.context.start();
    const next = await f.b.api.offer(f.b.self.agentId, 'Desktop', f.a.self.agentId, 'response', 'Reply to news');
    expect(next.cause).toMatchObject({ rootId: 'news-root', depth: 5 });
    f.b.context.end(); f.b.context.start();
    const independent = await f.b.api.offer(f.b.self.agentId, 'Desktop', f.a.self.agentId, 'independent', 'Independent work');
    expect(independent.cause.depth).toBe(0);
    await f.b.api.news(f.a.self, f.b.self.agentId, { rootId: 'latest-news', depth: 0 }, { message: 'unrelated news' });
    expect(f.b.file().news!.Desktop.cause).toEqual({ rootId: 'latest-news', depth: 0 });
  });
  it('inherits delivered request context even with omitted or unrelated linkage', async () => {
    const f = fixture(); const parent = await f.offer(); await f.pump();
    const next = await f.b.api.offer(f.b.self.agentId, 'Desktop', f.a.self.agentId, 'unrelated-id', 'Follow up');
    expect(next.cause).toEqual({ rootId: parent.cause.rootId, depth: 1, parentId: parent.id });
    expect(f.b.api.cause(f.b.self.agentId)).toMatchObject({ id: parent.id });
    await expect(f.b.api.offer(f.b.self.agentId, 'Desktop', f.a.self.agentId, 'spoof', 'Work', 'not-delivered')).rejects.toThrow('delivered into this turn');
    expect(f.b.api.cause('another-agent')).toBeUndefined();
    f.b.context.end(); f.b.context.start(); // A human turn has no delivered remote input.
    const human = await f.b.api.offer(f.b.self.agentId, 'Desktop', f.a.self.agentId, 'human', 'Human work');
    expect(human.cause.depth).toBe(0);
  });
  it('recovers ordinary causal reads at exact authority expiry but never selects the expired parent', async () => {
    const f = fixture();
    const parent = await f.a.api.news(f.b.self, f.a.self.agentId, { rootId: 'synthetic-expiring-root', depth: 2 }, { message: 'synthetic input' });
    if (!parent) throw new Error('Synthetic news fixture did not create a parent');
    const now = f.a.deps.now();
    f.a.context.unknownInputOwnership();
    f.a.context.prepare({ ...parent, id: 'synthetic-first-expiry', expiresAt: now + 100 }).accepted('prompt');
    f.a.context.prepare({ ...parent, id: 'synthetic-second-expiry', expiresAt: now + 200 }, 'queued', true).accepted('queued');
    f.a.context.start(); f.a.context.end();
    f.a.deps.inputs = () => {
      if (!f.a.context.ancestryKnown()) throw new Error('Causal input ancestry is unknown');
      return f.a.context.inputs();
    };
    f.advance(99);
    expect(() => f.a.api.cause(f.a.self.agentId)).toThrow('Causal input ancestry is unknown');
    f.advance(1);
    expect(() => f.a.api.cause(f.a.self.agentId)).toThrow('Causal input ancestry is unknown');
    f.advance(99);
    expect(() => f.a.api.cause(f.a.self.agentId)).toThrow('Causal input ancestry is unknown');
    f.advance(1);
    expect(f.a.api.cause(f.a.self.agentId)).toBeUndefined();
    for (const id of ['synthetic-first-expiry', 'synthetic-second-expiry']) {
      expect(() => f.a.api.cause(f.a.self.agentId, undefined, id)).toThrow('authorized input delivered into this turn');
      await expect(f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, `synthetic-selector-${id}`, 'Synthetic work', id))
        .rejects.toThrow('authorized input delivered into this turn');
    }
    expect(f.queue).toEqual([]);
    expect(f.a.file().requests).toEqual([]);
    const fresh = await f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, 'synthetic-independent-after-expiry', 'Synthetic independent work');
    expect(fresh.cause.depth).toBe(0);
    expect(f.queue).toHaveLength(1);
  });

  it('selects only among authorized delivered inputs, otherwise using the deepest in this turn', async () => {
    const f = fixture();
    const low = await f.b.api.news(f.a.self, f.b.self.agentId, { rootId: 'low', depth: 1 }, { message: 'low' });
    const high = await f.b.api.news(f.a.self, f.b.self.agentId, { rootId: 'high', depth: 5 }, { message: 'high' });
    f.b.context.prepare({ ...low!, localRequestId: 'low-task' }).accepted('prompt');
    f.b.context.prepare(high!, 'prompt', true).accepted('prompt'); f.b.context.start();
    expect(f.b.api.cause(f.b.self.agentId)?.id).toBe('high');
    expect(f.b.api.cause(f.b.self.agentId, 'unrelated')?.id).toBe('high');
    expect(f.b.api.cause(f.b.self.agentId, 'low-task')).toMatchObject({ id: 'low', cause: { depth: 5 } });
    expect(f.b.api.cause(f.b.self.agentId, undefined, 'low')).toMatchObject({ id: 'low', cause: { depth: 5 } });
    f.revoke();
    expect(f.b.api.cause(f.b.self.agentId)).toBeUndefined();
    expect(() => f.b.api.cause(f.b.self.agentId, undefined, 'high')).toThrow('authorized input');
  });
  it('sustains hundreds of independent requests and replies in both directions', async () => {
    const f = fixture();
    // The fixture deep-clones and deep-freezes the whole snapshot on every update, so the run grows with the square of
    // the count (12 s at 400 locally, 60 s on a slow Windows runner). 200 is still hundreds, in both directions.
    for (let i = 0; i < 200; i++) {
      const from = i % 2 ? f.b : f.a; const to = i % 2 ? f.a : f.b;
      const sent = await from.api.offer(from.self.agentId, to.self.machineId, to.self.agentId, `session-${i}`, 'Independent task');
      expect(sent.cause.depth).toBe(0);
      await f.pump();
      await to.api.triage(to.self.agentId, sent.id, 'now', 'Working'); await f.pump();
      await to.api.report(to.self.agentId, sent.id, 'answered', 'Done'); await f.pump();
      if (i % 20 === 19) { await f.a.api.reconcile(); await f.b.api.reconcile(); }
      expect(to.api.list(to.self.agentId).find((r) => r.id === sent.id)?.outcome).toBe('answered');
      f.a.context.end(); f.b.context.end(); f.a.context.start(); f.b.context.start(); f.advance(60_001);
    }
    await f.a.api.reconcile(); await f.b.api.reconcile();
    expect(f.a.file().paused).toEqual({}); expect(f.b.file().paused).toEqual({});
    expect(f.a.deps.recordLimit).not.toHaveBeenCalled(); expect(f.b.deps.recordLimit).not.toHaveBeenCalled();
  }, 60_000);
  it('recovers a sender crash between the request commit and durable transport queue', async () => {
    const f = fixture();
    vi.mocked(f.a.deps.send).mockRejectedValueOnce(new Error('interrupted before queue'));
    expect(await f.offer()).toMatchObject({ delivery: 'accepted' });
    expect(f.a.api.list(f.a.self.agentId)).toHaveLength(1);
    await f.a.api.reconcile(); await f.pump(); await f.a.api.reconcile();
    expect(f.a.api.list(f.a.self.agentId)[0].delivery).toBe('delivered');
    expect(f.b.deps.createLocal).toHaveBeenCalledTimes(1);
  });
  it('recovers a report after committing its explicit outcome before queuing the reply', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    vi.mocked(f.b.deps.send).mockRejectedValueOnce(new Error('interrupted reply'));
    expect(await f.b.api.report(f.b.self.agentId, r.id, 'answered', 'Done')).toMatchObject({ outcome: 'answered' });
    await f.b.api.reconcile(); await f.pump();
    expect(f.a.api.list(f.a.self.agentId)[0].outcome).toBe('answered');
  });

  it('retains a correlated reply until the hidden controller can accept it', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    vi.mocked(f.a.deps.present).mockRejectedValueOnce(new FederationInputNotReady('controller busy'));
    await f.b.api.report(f.b.self.agentId, r.id, 'answered', 'Explicit result'); await f.pump();
    expect(f.a.api.list(f.a.self.agentId)[0]).toMatchObject({ outcome: 'answered', noticePending: 'reply' });
    await f.a.api.reconcile();
    expect(f.a.api.list(f.a.self.agentId)[0].noticePending).toBeUndefined();
    expect(f.a.deps.present).toHaveBeenCalledTimes(2);
  });
  it('retries a reply when a prepared id did not reach durable transport admission', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    vi.mocked(f.b.deps.send).mockResolvedValueOnce({ deliveryId: 'never-admitted', error: 'transport loop limit' });
    await f.b.api.report(f.b.self.agentId, r.id, 'answered', 'Build artifact');
    expect(f.b.api.list(f.b.self.agentId)[0].replies![0]).toMatchObject({ error: 'transport loop limit' });
    expect(f.b.api.list(f.b.self.agentId)[0].replies![0].deliveryId).toBeUndefined();
    await f.b.api.reconcile(); await f.pump();
    expect(f.a.api.list(f.a.self.agentId)[0].outcome).toBe('answered');
  });
  it('reports delivered live work after the original request TTL and tracks reply failure separately', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump(); await f.a.api.reconcile();
    f.advance(FEDERATED_REQUEST_LIMITS.ttl + 1);
    await f.b.api.report(f.b.self.agentId, r.id, 'answered', 'Nine-day build finished');
    const reply = f.b.api.list(f.b.self.agentId)[0].replies![0];
    expect(reply.deliveryId).toBeTruthy();
    expect(reply.expiresAt).toBeGreaterThan(r.expiresAt);
    f.statuses.get(reply.deliveryId!)!.state = 'expired';
    await f.b.api.reconcile();
    expect(f.b.api.list(f.b.self.agentId)[0]).toMatchObject({ delivery: 'delivered', outcome: 'answered', replies: [expect.objectContaining({ delivery: 'expired' })] });
    expect(f.b.deps.present).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining('Reply 1 could not be delivered') }), 'failure');
  });
  it('never settles a parent request from a subtask reply and claims unknown controller acceptance once', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    const settle = f.a.deps.settleLocal = vi.fn();
    vi.mocked(f.a.deps.present).mockRejectedValueOnce(new Error('input acceptance unknown'));
    await f.b.api.report(f.b.self.agentId, r.id, 'answered', 'Subtask only'); await f.pump(); await f.a.api.reconcile();
    expect(settle).not.toHaveBeenCalled();
    expect(f.a.deps.present).toHaveBeenCalledTimes(1);
    expect(f.a.api.list(f.a.self.agentId)[0].replyPrompts![0].state).toBe('claimed');
  });
  it.each(['origin_busy', 'receiver_retry'] as const)('pins a late answer during new admissions while %s', async (pending) => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    f.advance(FEDERATED_REQUEST_LIMITS.ttl + 2 * 24 * 60 * 60_000);
    // A durable delivered receipt wins over the original queue expiry, even if reconciliation was delayed.
    await f.a.api.reconcile();
    expect(f.a.api.list(f.a.self.agentId)[0].delivery).toBe('delivered');
    if (pending === 'origin_busy') vi.mocked(f.a.deps.present).mockRejectedValue(new FederationInputNotReady('busy'));
    else vi.mocked(f.b.deps.send).mockResolvedValueOnce({ deliveryId: 'unadmitted-late-report', error: 'temporary prequeue refusal' });
    await f.b.api.report(f.b.self.agentId, r.id, 'answered', 'Nine-day build finished');
    if (pending === 'origin_busy') await f.pump();
    const held = pending === 'origin_busy' ? f.a : f.b;
    const other = pending === 'origin_busy' ? f.b : f.a;
    held.context.end(); held.context.start();
    await held.api.offer(held.self.agentId, other.self.machineId, other.self.agentId, 'fresh-local-request', 'Independent new local request');
    expect(held.api.list(held.self.agentId).find((q) => q.id === r.id)).toMatchObject(pending === 'origin_busy'
      ? { replyPrompts: [expect.objectContaining({ state: 'pending' })] }
      : { replies: [expect.objectContaining({ error: 'temporary prequeue refusal' })] });
    vi.mocked(f.a.deps.present).mockResolvedValue(undefined);
    await held.api.reconcile(); await f.pump();
    expect(f.a.api.list(f.a.self.agentId).find((q) => q.id === r.id)?.replyPrompts![0].state).toBe('accepted');
  });
  it('never blindly replays a controller prompt with unknown acceptance after a crash', async () => {
    const f = fixture(); const r = await f.offer();
    vi.mocked(f.b.deps.present).mockRejectedValueOnce(new Error('runtime interrupted after input'));
    await f.pump();
    expect(f.b.api.list(f.b.self.agentId)[0]).toMatchObject({ id: r.id, promptState: 'claimed' });
    await f.b.api.reconcile();
    expect(f.b.deps.present).toHaveBeenCalledTimes(1);
  });

  it('shows a pause received before any work history without inventing a request', async () => {
    const f = fixture();
    await f.b.api.receive(f.a.self, f.b.self.agentId, { rootId: 'offline-limit', depth: 4 }, { v: 1, kind: 'pause', reason: 'The offline queue is full.' });
    expect(f.b.api.list(f.b.self.agentId)).toEqual([]);
    expect(f.b.deps.createLocal).not.toHaveBeenCalled();
    expect(f.b.deps.present).toHaveBeenCalledWith(expect.objectContaining({ origin: f.a.self, reason: 'The offline queue is full.' }), 'pause');
    expect(f.b.deps.send).not.toHaveBeenCalled();
  });

  it('does not treat an agent-added envelope on plain news as a trusted pause control', async () => {
    const f = fixture();
    const args = { message: 'Bypass attempt', envelope: { v: 1, kind: 'pause', reason: 'Pretend control' } };
    await f.b.api.receive(f.a.self, f.b.self.agentId, { rootId: 'real-pause', depth: 1 }, { v: 1, kind: 'pause', reason: 'Real pause' });
    expect(f.b.api.allowed('Desktop', args, 'send_message')).toBe(false);
    expect(f.b.api.allowed('Desktop', args, 'send_file')).toBe(false);
    await expect(f.b.api.outgoingNews('Desktop', f.a.self.agentId, { rootId: 'spoof', depth: 1 }, args, 'send_message')).rejects.toThrow('paused');
  });

  it('preserves first causes through retry, duplicate replay and disconnect/reconnect', async () => {
    const f = fixture(); f.disconnect();
    const sent = await f.offer(); const delivery = structuredClone(f.queue[0]);
    await f.offer(); await f.a.api.reconcile(); await f.pump();
    expect(f.b.api.list(f.b.self.agentId)).toEqual([]);
    f.reconnect(); await f.pump(); await f.a.api.reconcile();
    const sends = vi.mocked(f.a.deps.send).mock.calls.length;
    await f.a.api.reconcile(); expect(f.a.deps.send).toHaveBeenCalledTimes(sends);
    await f.b.api.receive(f.a.self, f.b.self.agentId, { rootId: 'replayed-wrong-context', depth: 7 }, delivery.envelope);
    expect(f.b.api.list(f.b.self.agentId)[0].cause).toEqual(sent.cause);
    await f.b.api.report(f.b.self.agentId, sent.id, 'answered', 'Done');
    const reply = structuredClone(f.queue[0]);
    f.disconnect(); await f.b.api.reconcile(); await f.pump();
    f.reconnect(); await f.pump(); await f.b.api.reconcile();
    await f.a.api.receive(f.b.self, f.a.self.agentId, reply.cause, reply.envelope);
    expect(f.a.api.list(f.a.self.agentId)[0]).toMatchObject({ cause: sent.cause, outcome: 'answered', duplicates: 2 });
    expect(f.b.deps.createLocal).toHaveBeenCalledTimes(1);
    expect(f.a.file().paused).toEqual({}); expect(f.b.file().paused).toEqual({});
  });
  it('counts a retryable news admission only once even when other news arrives', async () => {
    const f = fixture();
    const cause = { rootId: 'news-root', depth: 3 };
    const original = await f.b.api.news(f.a.self, f.b.self.agentId, cause, { message: 'race' }, 'send_message', 'retryable-news');
    await f.b.api.outgoingNews('Desktop', f.a.self.agentId, { rootId: 'unrelated', depth: 0 }, { message: 'unrelated' });
    const crossings = f.b.file().crossings.Desktop.length;
    for (let i = 0; i < 200; i++) expect(await f.b.api.news(f.a.self, f.b.self.agentId, cause, { message: 'race' }, 'send_message', 'retryable-news')).toEqual(original);
    expect(f.b.file().crossings.Desktop).toHaveLength(crossings);
    expect(f.b.file().paused).toEqual({});
    await f.b.api.finishNews('Desktop', 'retryable-news'); expect(Object.values(f.b.file().pendingNews ?? {}).some((r) => r.id === 'retryable-news')).toBe(false);
  });
  it('never auto-clears a human pause on time, reconnect or a human turn, and isolates other links', async () => {
    const f = fixture();
    await f.a.api.receive(f.b.self, f.a.self.agentId, { rootId: 'human-pause', depth: 0 }, { v: 1, kind: 'pause', reason: 'Paused by the person' });
    f.disconnect(); f.advance(FEDERATED_REQUEST_LIMITS.ttl + 1); f.reconnect();
    f.a.context.end(); f.a.context.start(); await f.a.api.reconcile();
    expect(f.a.api.allowed('Laptop', {})).toBe(false);
    expect(f.a.file().paused.Laptop).toBe('Paused by the person');
    await expect(f.offer()).rejects.toThrow('paused');
    const other = await f.a.api.offer(f.a.self.agentId, 'other-computer', 'other-controller', 'other-task', 'Independent');
    expect(other.cause.depth).toBe(0); expect(f.a.api.allowed('other-computer', {})).toBe(true);
    expect(f.a.api.list('unrelated-agent')).toEqual([]);
  });

  it('refuses unrecognized/malformed envelopes and unauthorized reports', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    expect(parseFederationEnvelope({ v: 1, kind: 'request', id: r.id, text: 'pretend' })).toBeUndefined();
    await expect(f.b.api.report('remote-agent', r.id, 'answered', 'yes')).rejects.toThrow('Only this receiving controller');
  });
});
