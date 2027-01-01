import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureEvents } from '../telemetry/__test-utils__/event-capture';
import { recordFederationLimit } from '../telemetry/dispatcher-telemetry';
import type { AnnexCallContext, AnnexDeliveryStatus, AuthenticatedAnnexOrigin } from '../../shared/annex-delivery';
import { createFederationTurnContext } from './dispatcher-federation-context';
import type { FederatedRequest, FederationRequestEnvelope } from '../../shared/dispatcher-federation-requests';
const storeFixture = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => storeFixture.dir, isPackaged: false } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { appLog } from './log-service';
import { createFederatedRequests, createFederationRequestStore, FEDERATED_REQUEST_LIMITS, FederationInputNotReady, parseFederationEnvelope, type FederationRequestDependencies, type FederationRequestFile } from './dispatcher-federation-requests';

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
  }, 60_000); // 120 sequential hops, each offering, pumping, reporting and reconciling on both deep-cloned fixture desktops
  it('acknowledges a pause from an older computer without any effect', async () => {
    const f = fixture(); const before = f.a.file();
    for (const reason of ['The cross-machine causal depth limit was reached.', 'The controller link rate limit was reached.', 'The controller link queue is full.', 'An unknown pause']) {
      expect(await f.a.api.receive(f.b.self, f.a.self.agentId, { rootId: 'old-limit', depth: 800 }, { v: 1, kind: 'pause', reason })).toBeUndefined();
    }
    expect(f.a.file()).toEqual(before);
    expect(f.a.deps.present).not.toHaveBeenCalled(); expect(f.a.deps.send).not.toHaveBeenCalled(); expect(f.a.deps.recordLimit).not.toHaveBeenCalled();
    expect((await f.offer()).delivery).toBe('accepted');
    await expect(f.a.api.receive(f.b.self, f.a.self.agentId, { rootId: 'old-limit', depth: 0 }, { v: 1, kind: 'pause' })).rejects.toThrow('Malformed');
    f.revoke();
    await expect(f.a.api.receive(f.b.self, f.a.self.agentId, { rootId: 'old-limit', depth: 0 }, { v: 1, kind: 'pause', reason: 'Late pause' })).rejects.toThrow('no longer authorized');
  });
  it('refuses sustained rate excess without pausing or retrying, and admits work after the window', async () => {
    const f = fixture();
    for (let i = 0; i < FEDERATED_REQUEST_LIMITS.perMinute; i++) await f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, `r-${i}`, 'Work');
    const first = f.a.file().requests[0];
    for (let i = 0; i < 50; i++) await expect(f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, `over-${i}`, 'Work')).rejects.toMatchObject({ code: 'rate_limited', retryAfterMs: 60_000 });
    expect(f.a.file().paused).toEqual({}); expect(f.a.deps.present).not.toHaveBeenCalled();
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
  }, 60_000); // 200 two-way requests; the fixture deep-clones and freezes every snapshot, so cost grows with the square of the count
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

  it('still counts plain news that carries an agent-added envelope', async () => {
    const f = fixture();
    const args = { message: 'Bypass attempt', envelope: { v: 1, kind: 'pause', reason: 'Pretend control' } };
    await f.b.api.outgoingNews('Desktop', f.a.self.agentId, { rootId: 'spoof', depth: 1 }, args, 'send_message');
    expect(f.b.file().crossings.Desktop).toHaveLength(1);
    expect(f.b.file().news?.Desktop?.cause).toEqual({ rootId: 'spoof', depth: 1 });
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

  it('refuses unrecognized/malformed envelopes and unauthorized reports', async () => {
    const f = fixture(); const r = await f.offer(); await f.pump();
    expect(parseFederationEnvelope(null)).toBeUndefined();
    expect(parseFederationEnvelope('not-an-object')).toBeUndefined();
    expect(parseFederationEnvelope([])).toBeUndefined();
    expect(parseFederationEnvelope({ v: 2, kind: 'request', id: 'a', originRequestId: 'b', text: 'c' })).toBeUndefined();
    expect(parseFederationEnvelope({ v: 1, kind: 'unknown', id: 'a', originRequestId: 'b', text: 'c' })).toBeUndefined();
    expect(parseFederationEnvelope({ v: 1, kind: 'request', id: r.id, text: 'pretend' })).toBeUndefined();
    expect(parseFederationEnvelope({ v: 1, kind: 'request', id: 'x'.repeat(201), originRequestId: 'b', text: 'c' })).toBeUndefined();
    expect(parseFederationEnvelope({ v: 1, kind: 'request', id: 'x'.repeat(200), originRequestId: 'b', text: 't'.repeat(8000) })).toMatchObject({ kind: 'request' });
    expect(parseFederationEnvelope({ v: 1, kind: 'request', id: 'a', originRequestId: 'b', text: 't'.repeat(8001) })).toBeUndefined();
    expect(parseFederationEnvelope({ v: 1, kind: 'request', id: 'a', originRequestId: 'b', text: '   ' })).toBeUndefined();
    expect(parseFederationEnvelope({ v: 1, kind: 'reply', id: 'a', originRequestId: 'b', text: 'ok', revision: 0, outcome: 'answered' })).toBeUndefined();
    expect(parseFederationEnvelope({ v: 1, kind: 'reply', id: 'a', originRequestId: 'b', text: 'ok', revision: 1.5, outcome: 'answered' })).toBeUndefined();
    expect(parseFederationEnvelope({ v: 1, kind: 'reply', id: 'a', originRequestId: 'b', text: 'ok', revision: 1, outcome: 'bogus' })).toBeUndefined();
    expect(parseFederationEnvelope({ v: 1, kind: 'reply', id: 'a', originRequestId: 'b', text: 'ok', revision: 1, outcome: 'answered' })).toMatchObject({ kind: 'reply', revision: 1 });
    await expect(f.b.api.report('remote-agent', r.id, 'answered', 'yes')).rejects.toThrow('Only this receiving controller');
    await expect(f.b.api.report(f.b.self.agentId, 'missing-id', 'answered', 'yes')).rejects.toThrow('Only this receiving controller');
    await expect(f.a.api.report(f.a.self.agentId, r.id, 'answered', 'yes')).rejects.toThrow('Only this receiving controller');
    await expect(f.b.api.report(f.b.self.agentId, r.id, 'answered', '   ')).rejects.toThrow('explicit outcome');
    await expect(f.b.api.triage(f.b.self.agentId, r.id, 'bogus' as never, 'why')).rejects.toThrow('Choose now');
    await expect(f.b.api.triage('wrong-caller', r.id, 'now', 'why')).rejects.toThrow('Only the receiving controller');
    await expect(f.b.api.triage(f.b.self.agentId, 'missing-id', 'now', 'why')).rejects.toThrow('Only the receiving controller');
    await expect(f.a.api.triage(f.a.self.agentId, r.id, 'now', 'why')).rejects.toThrow('Only the receiving controller');
    await expect(f.b.api.triage(f.b.self.agentId, r.id, 'now', '   ')).rejects.toThrow('Give the reason');
    f.revoke();
    await expect(f.b.api.report(f.b.self.agentId, r.id, 'answered', 'yes')).rejects.toThrow('Only this receiving controller');
    await expect(f.b.api.triage(f.b.self.agentId, r.id, 'now', 'why')).rejects.toThrow('Only the receiving controller');
  });

  it('validates offer/cause inputs, retry max depth, list/namesController scoping, and exact cause expiry boundaries', async () => {
    const f = fixture();
    await expect(f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, '', 'work')).rejects.toThrow('origin request id');
    await expect(f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, 'ok', '   ')).rejects.toThrow('origin request id');
    await expect(f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, 'ok', 'work', undefined, { of: '', intentId: 'i1' })).rejects.toThrow('retry_of');
    await expect(f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, 'ok', 'work', undefined, { of: 'r1', intentId: '' })).rejects.toThrow('retry_of');
    expect(() => f.a.api.cause(f.a.self.agentId, undefined, 123)).toThrow('caused_by must identify');
    expect(() => f.a.api.cause(f.a.self.agentId, undefined, '')).toThrow('caused_by must identify');

    // Exact expiry boundary on active and linked causes (expiresAt === now is expired).
    const first = await f.offer();
    await f.pump();
    const incoming = f.b.api.list(f.b.self.agentId)[0];
    expect(f.b.api.namesController('Desktop', f.a.self.agentId)).toBe(true);
    expect(f.b.api.namesController('Desktop', 'other-agent')).toBe(false);
    expect(f.b.api.list('unrelated-caller')).toEqual([]);
    await f.b.deps.store.update((file) => {
      file.requests.push({ ...structuredClone(incoming), id: 'other-caller-req', callerId: 'specific-caller', machineId: 'OtherHost' });
    });
    expect(f.b.api.list('specific-caller').map((r) => r.id)).toEqual(['other-caller-req']);
    expect(f.b.api.list(f.b.self.agentId)).toHaveLength(2);
    expect(f.b.api.namesController('DESKTOP', f.a.self.agentId)).toBe(true);

    // Exact expiry boundary on active context inputs (expiresAt === now is expired).
    const activeInput = await f.b.api.news(f.a.self, f.b.self.agentId, { rootId: 'exact-act', depth: 2 }, {});
    f.b.context.end();
    f.b.context.prepare({ ...activeInput, expiresAt: f.b.deps.now() + 50 }).accepted('prompt');
    f.b.context.start();
    f.advance(49);
    expect(f.b.api.cause(f.b.self.agentId)?.id).toBe(activeInput.id);
    f.advance(1);
    expect(f.b.api.cause(f.b.self.agentId)).toBeUndefined();
    f.b.context.end();

    // At exact expiresAt - 1, linked cause is live; at exact expiresAt, cause is expired.
    f.advance(FEDERATED_REQUEST_LIMITS.ttl - 51);
    expect(f.b.api.cause(f.b.self.agentId, incoming.localRequestId)).toBeDefined();
    f.advance(1);
    expect(f.b.api.cause(f.b.self.agentId, incoming.localRequestId)).toBeUndefined();
    expect(f.b.api.cause(f.b.self.agentId)).toBeUndefined();

    // Retry from a deeper turn inherits Math.max(previous.depth, parent.depth).
    const g = fixture();
    vi.mocked(g.a.deps.send).mockResolvedValueOnce({ deliveryId: '', error: 'Refused' });
    const refused = await g.offer();
    const deepNews = await g.a.api.news(g.b.self, g.a.self.agentId, { rootId: 'deep-root', depth: 5 }, { message: 'deep' });
    g.a.context.prepare(deepNews).accepted('prompt');
    g.a.context.start();
    const retried = await g.a.api.offer(g.a.self.agentId, 'Laptop', g.b.self.agentId, refused.originRequestId, refused.text, undefined, { of: refused.id, intentId: 'deep-retry' });
    expect(retried.cause.depth).toBe(6);
    // Replaying same intentId with mismatched originRequestId, targetId, or retryOf throws.
    await expect(g.a.api.offer(g.a.self.agentId, 'Laptop', g.b.self.agentId, 'other-origin', refused.text, undefined, { of: refused.id, intentId: 'deep-retry' })).rejects.toThrow('different');
    await expect(g.a.api.offer(g.a.self.agentId, 'Laptop', 'other-target', refused.originRequestId, refused.text, undefined, { of: refused.id, intentId: 'deep-retry' })).rejects.toThrow('different');
    await expect(g.a.api.offer(g.a.self.agentId, 'Laptop', g.b.self.agentId, refused.originRequestId, refused.text, undefined, { of: 'other-retry-of', intentId: 'deep-retry' })).rejects.toThrow('different');

    // Replaying an existing outgoing offer with mismatched fields or revoked pairing throws.
    g.revoke();
    await expect(g.a.api.offer(g.a.self.agentId, 'Laptop', g.b.self.agentId, refused.originRequestId, refused.text)).rejects.toThrow('former pairing');
    expect(first.id).toBeTruthy();
  });

  it('counts transport duplicates only for matching machine, peer agent, envelope kind, and active authorization', async () => {
    const f = fixture();
    const sent = await f.offer();
    await f.pump();
    const reqEnv = { v: 1, kind: 'request', id: sent.id, originRequestId: sent.originRequestId, text: sent.text };

    // Non-matching cases are no-ops.
    await f.b.api.duplicate('Desktop', f.a.self.agentId, { envelope: { v: 99 } });
    await f.b.api.duplicate('Desktop', f.a.self.agentId, { envelope: { v: 1, kind: 'pause', reason: 'old' } });
    await f.b.api.duplicate('Desktop', f.a.self.agentId, { envelope: { ...reqEnv, id: 'unknown-id' } });
    await f.b.api.duplicate('WrongMachine', f.a.self.agentId, { envelope: reqEnv });
    await f.b.api.duplicate('Desktop', 'wrong-agent', { envelope: reqEnv });
    expect(f.b.file().requests[0].duplicates).toBe(0);

    // Matching incoming duplicate increments counter and records duplicate.
    await f.b.api.duplicate('Desktop', f.a.self.agentId, { envelope: reqEnv });
    expect(f.b.file().requests[0].duplicates).toBe(1);
    expect(f.b.deps.record).toHaveBeenCalledWith(expect.objectContaining({ id: sent.id, duplicates: 1 }), 'duplicate');

    // Matching outgoing duplicate (e.g. reply duplicate checked against targetId) increments counter; wrong target is ignored.
    const replyEnv = { v: 1, kind: 'reply', id: sent.id, originRequestId: sent.originRequestId, revision: 1, outcome: 'answered', text: 'done' };
    await f.a.api.duplicate('Laptop', 'wrong-target', { envelope: replyEnv });
    expect(f.a.file().requests[0].duplicates).toBe(0);
    await f.a.api.duplicate('Laptop', f.b.self.agentId, { envelope: replyEnv });
    expect(f.a.file().requests[0].duplicates).toBe(1);

    // Revoked request does not count duplicates.
    f.revoke();
    await f.b.api.duplicate('Desktop', f.a.self.agentId, { envelope: reqEnv });
    expect(f.b.file().requests[0].duplicates).toBe(1);
  });

  it('enforces crossing, outgoingNews, news conflict/concurrency/expiry, finishNews, and authorizedNews vs authorized routing', async () => {
    const f = fixture();
    // crossing() checks depth, skips valid hand_off_request envelopes, and allows undefined cause.
    await expect(f.a.api.crossing('Laptop', { rootId: 'r', depth: Number.MAX_SAFE_INTEGER + 1 }, {}, 'send_message')).rejects.toMatchObject({ code: 'depth_unrepresentable' });
    await f.a.api.crossing('Laptop', undefined, { message: 'no cause' }, 'send_message');
    expect(f.a.file().crossings.Laptop).toHaveLength(1);
    await f.a.api.crossing('Laptop', { rootId: 'r', depth: 0 }, { envelope: { v: 1, kind: 'pause', reason: 'old' } }, 'hand_off_request');
    expect(f.a.file().crossings.Laptop).toHaveLength(1);
    await f.a.api.crossing('Laptop', { rootId: 'r', depth: 0 }, { envelope: { v: 99 } }, 'hand_off_request');
    expect(f.a.file().crossings.Laptop).toHaveLength(2);

    // outgoingNews delegates valid hand_off_request envelopes without writing file.news, sets agentName for non-self callers, and sets positive TTL.
    await f.a.api.outgoingNews('Laptop', f.b.self.agentId, { rootId: 'ho', depth: 0 }, { envelope: { v: 1, kind: 'pause', reason: 'old' } }, 'hand_off_request');
    expect(f.a.file().news).toBeUndefined();
    await f.a.api.outgoingNews('Laptop', f.b.self.agentId, { rootId: 'n1', depth: 0 }, { message: 'from project' }, 'send_message', 'project-agent-1');
    expect(f.a.file().news?.Laptop).toMatchObject({
      callerId: 'project-agent-1',
      origin: expect.objectContaining({ agentId: 'project-agent-1', agentName: 'project-agent-1' }),
    });
    expect(f.a.file().news!.Laptop.expiresAt).toBe(f.a.deps.now() + FEDERATED_REQUEST_LIMITS.ttl);
    await f.a.api.outgoingNews('Laptop', f.b.self.agentId, { rootId: 'n2', depth: 0 }, { message: 'from self' }, 'send_message');
    expect(f.a.file().news?.Laptop.origin.agentName).toBe(f.a.self.agentName);

    // authorizedNews applies to news (localRequestId === '') while authorized applies to requests (localRequestId !== '').
    const authNews = vi.fn(() => true);
    const authReq = vi.fn((_m: string, agent: string) => agent === f.a.self.agentId || agent === f.b.self.agentId);
    f.b.deps.authorizedNews = authNews;
    f.b.deps.authorized = authReq;
    const cause = { rootId: 'news-c', depth: 1 };
    await f.b.api.news(f.a.self, f.b.self.agentId, cause, { message: 'm' }, 'send_message', 'del-1');
    expect(authNews).toHaveBeenCalled();

    // Fast-path pending news retry rejects every mismatched field and revoked authorization.
    await expect(f.b.api.news({ ...f.a.self, agentId: 'spoof' }, f.b.self.agentId, cause, {}, 'send_message', 'del-1')).rejects.toThrow('does not match');
    await expect(f.b.api.news(f.a.self, 'other-target', cause, {}, 'send_message', 'del-1')).rejects.toThrow('does not match');
    await expect(f.b.api.news(f.a.self, f.b.self.agentId, { rootId: 'other', depth: 1 }, {}, 'send_message', 'del-1')).rejects.toThrow('does not match');
    authNews.mockReturnValueOnce(false);
    await expect(f.b.api.news(f.a.self, f.b.self.agentId, cause, {}, 'send_message', 'del-1')).rejects.toThrow('does not match');

    // Concurrent news admission with same deliveryId records crossing only once and validates mismatched concurrent retry.
    const updateOrig = f.b.deps.store.update;
    let releaseFirst!: () => void;
    let pausedOnce = false;
    f.b.deps.store.update = async (change, cur) => {
      if (!pausedOnce) {
        pausedOnce = true;
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      return updateOrig(change, cur);
    };
    vi.mocked(f.b.deps.record).mockClear();
    const p1 = f.b.api.news(f.a.self, f.b.self.agentId, { rootId: 'conc', depth: 0 }, {}, 'send_message', 'del-conc');
    const p2 = f.b.api.news(f.a.self, f.b.self.agentId, { rootId: 'conc', depth: 0 }, {}, 'send_message', 'del-conc');
    const pBad = f.b.api.news({ ...f.a.self, agentId: 'evil' }, f.b.self.agentId, { rootId: 'conc', depth: 0 }, {}, 'send_message', 'del-conc');
    const pBadTarget = f.b.api.news(f.a.self, 'wrong-target', { rootId: 'conc', depth: 0 }, {}, 'send_message', 'del-conc');
    const pBadCause = f.b.api.news(f.a.self, f.b.self.agentId, { rootId: 'wrong-cause', depth: 0 }, {}, 'send_message', 'del-conc');
    // Let p2 commit first while p1 is queued, then release p1 so p1 hits in-lock `if (saved)`.
    await p2;
    releaseFirst();
    const [r1, bad1, bad2, bad3] = await Promise.allSettled([p1, pBad, pBadTarget, pBadCause]);
    f.b.deps.store.update = updateOrig;
    expect(r1.status).toBe('fulfilled');
    expect(bad1.status).toBe('rejected');
    expect(bad2.status).toBe('rejected');
    expect(bad3.status).toBe('rejected');
    expect(vi.mocked(f.b.deps.record).mock.calls.filter((c) => c[1] === 'crossing')).toHaveLength(1);

    // Exact expiry sweeps active pendingNews at saved.expiresAt === now, keeping unexpired ones.
    f.advance(FEDERATED_REQUEST_LIMITS.ttl);
    await f.b.api.news(f.a.self, f.b.self.agentId, { rootId: 'fresh-sweep', depth: 0 }, {}, 'send_message', 'del-fresh');
    expect(Object.values(f.b.file().pendingNews ?? {}).map((r) => r.id)).toEqual(['del-fresh']);

    // finishNews on an unknown deliveryId does not invoke store.update.
    const updateSpy = vi.spyOn(f.b.deps.store, 'update');
    await f.b.api.finishNews('Desktop', 'nonexistent-delivery');
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('rejects every reply/request conflict field, non-terminal timeout replacement, and concurrent duplicate reply', async () => {
    const f = fixture();
    const sent = await f.offer();
    await f.pump();
    const validCause = { rootId: sent.cause.rootId, depth: 1, parentId: sent.id };
    const validReply: FederationRequestEnvelope = { v: 1, kind: 'reply', id: sent.id, originRequestId: sent.originRequestId, revision: 1, outcome: 'answered', text: 'done' };

    // Unsafe depth in receive() fails before any state change.
    await expect(f.a.api.receive(f.b.self, f.a.self.agentId, { rootId: sent.id, depth: Number.MAX_SAFE_INTEGER + 1 }, validReply)).rejects.toMatchObject({ code: 'depth_unrepresentable' });

    // Reply mismatch checks on every field.
    await expect(f.a.api.receive(f.b.self, f.a.self.agentId, validCause, { ...validReply, id: 'missing' })).rejects.toThrow('does not match');
    await expect(f.b.api.receive(f.a.self, f.b.self.agentId, validCause, validReply)).rejects.toThrow('does not match'); // incoming, not outgoing
    await expect(f.a.api.receive({ ...f.b.self, machineId: 'Other' }, f.a.self.agentId, validCause, validReply)).rejects.toThrow('does not match');
    await expect(f.a.api.receive(f.b.self, f.a.self.agentId, validCause, { ...validReply, originRequestId: 'wrong-origin' })).rejects.toThrow('does not match');
    await expect(f.a.api.receive(f.b.self, f.a.self.agentId, { ...validCause, rootId: 'wrong-root' }, validReply)).rejects.toThrow('does not match');
    await expect(f.a.api.receive(f.b.self, f.a.self.agentId, { ...validCause, parentId: 'wrong-parent' }, validReply)).rejects.toThrow('does not match');

    // Non-terminal reply cannot replace a localFinalReportTimeoutAt timeout.
    await f.a.deps.store.update((file) => {
      file.requests[0].outcome = 'failed';
      file.requests[0].localFinalReportTimeoutAt = f.a.deps.now();
    });
    await expect(f.a.api.receive(f.b.self, f.a.self.agentId, validCause, { ...validReply, outcome: 'under_way' })).rejects.toThrow('already reported a final outcome');

    // Concurrent duplicate reply hits in-lock replay branch and records duplicate without double-presenting.
    const updateOrig = f.a.deps.store.update;
    let releaseFirst!: () => void;
    let held = false;
    f.a.deps.store.update = async (change, cur) => {
      if (!held) {
        held = true;
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      return updateOrig(change, cur);
    };
    vi.mocked(f.a.deps.present).mockClear();
    const r1 = f.a.api.receive(f.b.self, f.a.self.agentId, validCause, validReply);
    const r2 = f.a.api.receive(f.b.self, f.a.self.agentId, validCause, validReply);
    await r2;
    releaseFirst();
    await r1;
    f.a.deps.store.update = updateOrig;
    expect(f.a.file().requests[0].duplicates).toBe(1);
    expect(f.a.deps.present).toHaveBeenCalledTimes(1);
    expect(vi.mocked(f.a.deps.record).mock.calls.filter((c) => c[1] === 'duplicate')).toHaveLength(1);
    expect(vi.mocked(f.a.deps.record).mock.calls.filter((c) => c[1] === 'crossing')).toHaveLength(2); // initial offer + 1st reply only

    // Duplicate incoming request conflict checks on every field.
    const origEnv: FederationRequestEnvelope = { v: 1, kind: 'request', id: sent.id, originRequestId: sent.originRequestId, text: sent.text };
    await expect(f.a.api.receive(f.b.self, f.a.self.agentId, { rootId: sent.id, depth: 0 }, origEnv)).rejects.toThrow('conflicts'); // existing is outgoing
    await expect(f.b.api.receive({ ...f.a.self, machineId: 'Other' }, f.b.self.agentId, sent.cause, origEnv)).rejects.toThrow('conflicts');
    await expect(f.b.api.receive({ ...f.a.self, agentId: 'other' }, f.b.self.agentId, sent.cause, origEnv)).rejects.toThrow('conflicts');
    await expect(f.b.api.receive(f.a.self, f.b.self.agentId, sent.cause, { ...origEnv, text: 'tampered' })).rejects.toThrow('conflicts');
    await expect(f.b.api.receive(f.a.self, f.b.self.agentId, sent.cause, { ...origEnv, originRequestId: 'tampered' })).rejects.toThrow('conflicts');
    f.b.deps.epoch = () => ({ sender: 'new-epoch', receiver: 'new-epoch' });
    await expect(f.b.api.receive(f.a.self, f.b.self.agentId, sent.cause, origEnv)).rejects.toThrow('conflicts');

    // Duplicate incoming request while promptState is pending retries presentIncoming, whereas accepted does not.
    const g = fixture();
    await g.offer();
    const env2 = g.queue[0];
    vi.mocked(g.b.deps.present).mockRejectedValueOnce(new FederationInputNotReady('busy'));
    await g.pump();
    expect(g.b.file().requests[0]).toMatchObject({ promptState: 'pending', reason: 'Waiting for this controller to be ready.' });
    await g.b.api.receive(g.a.self, g.b.self.agentId, env2.cause, env2.envelope);
    expect(g.b.file().requests[0].promptState).toBe('accepted');
    expect(g.b.deps.present).toHaveBeenCalledTimes(2);
    // Once accepted, another duplicate does not re-present.
    await g.b.api.receive(g.a.self, g.b.self.agentId, env2.cause, env2.envelope);
    expect(g.b.deps.present).toHaveBeenCalledTimes(2);
  });

  it('covers presentIncoming rollback/faults, showNotice multi-prompt/revocation, sendPending reply states, and reconcile delivery transitions', async () => {
    // 1. createLocal failure rolls promptState back to pending; FederationInputNotReady skips fault(); generic error invokes fault().
    const f = fixture();
    const fault = f.b.deps.fault = vi.fn();
    const s = await f.offer();
    vi.mocked(f.b.deps.createLocal).mockRejectedValueOnce(new Error('local-db-down'));
    await f.pump();
    expect(f.b.file().requests[0].promptState).toBe('pending');
    fault.mockClear();

    vi.mocked(f.b.deps.present).mockRejectedValueOnce(new FederationInputNotReady('busy'));
    await f.b.api.reconcile();
    expect(f.b.file().requests[0]).toMatchObject({ promptState: 'pending', reason: 'Waiting for this controller to be ready.' });
    expect(fault).not.toHaveBeenCalled();

    vi.mocked(f.b.deps.present).mockRejectedValueOnce(new Error('unknown-crash'));
    await f.b.api.reconcile();
    expect(f.b.file().requests[0]).toMatchObject({ promptState: 'claimed', reason: 'Controller input acceptance is unconfirmed. Inspect this request before continuing.' });
    expect(fault).toHaveBeenCalledTimes(1);

    // 2. showNotice with multiple replyPrompts (1 accepted, 1 pending -> FederationInputNotReady keeps noticePending).
    const g = fixture();
    const gs = await g.offer();
    await g.pump();
    await g.b.api.report(g.b.self.agentId, gs.id, 'under_way', 'Step 1');
    await g.pump();
    vi.mocked(g.a.deps.present).mockRejectedValueOnce(new FederationInputNotReady('busy-on-step-2'));
    await g.b.api.report(g.b.self.agentId, gs.id, 'answered', 'Step 2');
    await g.pump();
    expect(g.a.file().requests[0].noticePending).toBe('reply');
    expect(g.a.file().requests[0].replyPrompts?.map((p) => p.state)).toEqual(['accepted', 'pending']);
    // While unauthorized, showNotice skips presenting the pending reply prompt.
    g.revoke();
    const presentCallsBefore = vi.mocked(g.a.deps.present).mock.calls.length;
    await g.a.api.reconcile();
    expect(vi.mocked(g.a.deps.present).mock.calls.filter((c) => c[1] === 'reply')).toHaveLength(
      vi.mocked(g.a.deps.present).mock.calls.slice(0, presentCallsBefore).filter((c) => c[1] === 'reply').length,
    );

    // 3. sendPending: indeterminate on initial send sets deliveryUncertain; reply refused/delivered/unadmitted-expired/fallback error.
    const h = fixture();
    vi.mocked(h.a.deps.send).mockImplementationOnce(async (_c, _m, _t, _e, _ca, key) => {
      h.statuses.set(key, { callId: key, callerId: h.a.self.agentId, targetId: h.b.self.agentId, tool: 'hand_off_request', state: 'indeterminate', queuedAt: '', updatedAt: '', attempts: 1 });
      return { deliveryId: key, error: 'Uncertain transport' };
    });
    const unc = await h.offer();
    expect(unc).toMatchObject({ delivery: 'refused', deliveryUncertain: true });

    // Non-indeterminate refusal does NOT set deliveryUncertain.
    vi.mocked(h.a.deps.send).mockResolvedValueOnce({ deliveryId: 'clean-refusal', error: 'Clean refusal' });
    const cleanRef = await h.a.api.offer(h.a.self.agentId, 'Laptop', h.b.self.agentId, 'local-clean-ref', 'Work');
    expect(cleanRef).toMatchObject({ delivery: 'refused' });
    expect(cleanRef.deliveryUncertain).toBeUndefined();

    // Exact expiry boundary prevents sendPending from sending an unsent outgoing request.
    const h2 = fixture();
    vi.mocked(h2.a.deps.send).mockRejectedValueOnce(new Error('offline-first'));
    const unsent = await h2.offer();
    expect(unsent.deliveryId).toBeUndefined();
    h2.advance(FEDERATED_REQUEST_LIMITS.ttl);
    vi.mocked(h2.a.deps.send).mockClear();
    await h2.a.api.reconcile();
    expect(h2.a.deps.send).not.toHaveBeenCalled();
    expect(h2.a.file().requests[0].delivery).toBe('expired');

    // Reply delivery states: unadmitted fallback error, unadmitted exact-expiry, refused status, delivered status.
    const r = fixture();
    const rs = await r.offer();
    await r.pump();
    vi.mocked(r.b.deps.send).mockResolvedValueOnce({ deliveryId: '' });
    await r.b.api.report(r.b.self.agentId, rs.id, 'under_way', 'Step 1');
    expect(r.b.file().requests[0].replies![0].error).toContain('retry pending');
    // Unadmitted reply expires at exact reply.expiresAt.
    r.advance(FEDERATED_REQUEST_LIMITS.ttl);
    // Keep request alive by extending request.expiresAt so we isolate unadmitted reply expiry.
    await r.b.deps.store.update((file) => { file.requests[0].expiresAt = r.b.deps.now() + 10_000; });
    await r.b.api.reconcile();
    expect(r.b.file().requests[0].replies![0]).toMatchObject({ delivery: 'expired', error: expect.stringContaining('expired while waiting for durable admission') });

    // Reply with refused delivery status marks reply 'refused' (not 'expired') and shows failure notice.
    await r.b.api.report(r.b.self.agentId, rs.id, 'answered', 'Final');
    const finalReplyId = r.b.file().requests[0].replies![1].deliveryId!;
    r.statuses.get(finalReplyId)!.state = 'refused';
    r.statuses.get(finalReplyId)!.reason = 'Peer rejected';
    await r.b.api.reconcile();
    expect(r.b.file().requests[0].replies![1]).toMatchObject({ delivery: 'refused', error: expect.stringContaining('Peer rejected') });

    // Reply with delivered status marks reply 'delivered' (and does not mark while still 'queued').
    const r2 = fixture();
    const rs2 = await r2.offer();
    await r2.pump();
    await r2.b.api.report(r2.b.self.agentId, rs2.id, 'answered', 'Done');
    await r2.b.api.reconcile();
    expect(r2.b.file().requests[0].replies![0].delivery).toBe('accepted');
    await r2.pump();
    await r2.b.api.reconcile();
    expect(r2.b.file().requests[0].replies![0].delivery).toBe('delivered');

    // Non-backpressure error in reportOutcome (report limit) does NOT call recordLimit.
    const rl = fixture();
    const rls = await rl.offer();
    await rl.pump();
    await rl.b.deps.store.update((file) => {
      file.requests[0].replies = Array.from({ length: 64 }, (_, i) => ({ revision: i + 1, outcome: 'under_way', text: 'p', delivery: 'delivered', rateAdmitted: true }));
    });
    await expect(rl.b.api.report(rl.b.self.agentId, rls.id, 'under_way', '65th')).rejects.toThrow('report limit');
    expect(rl.b.deps.recordLimit).not.toHaveBeenCalled();

    // Reconcile outgoing status transitions: refused, expired, indeterminate, awaitingController+expired, and preserving final report reason on late delivered confirmation.
    for (const statusState of ['refused', 'expired', 'indeterminate'] as const) {
      const k = fixture();
      const ks = await k.offer();
      k.statuses.get(ks.id)!.state = statusState;
      k.statuses.get(ks.id)!.reason = `outbox-${statusState}`;
      await k.a.api.reconcile();
      expect(k.a.file().requests[0]).toMatchObject({
        delivery: statusState === 'expired' ? 'expired' : 'refused',
        reason: `outbox-${statusState}`,
        ...(statusState === 'indeterminate' ? { deliveryUncertain: true } : {}),
      });
      if (statusState !== 'indeterminate') expect(k.a.file().requests[0].deliveryUncertain).toBeUndefined();
      expect(k.a.deps.present).toHaveBeenCalledWith(expect.objectContaining({ id: ks.id }), 'failure');
    }

    // awaitingController + outbox expired -> delivery: 'expired' (not 'refused').
    const aw = fixture();
    const aws = await aw.offer();
    aw.revoke();
    aw.a.deps.awaitingController = () => true;
    aw.statuses.get(aws.id)!.state = 'expired';
    aw.statuses.get(aws.id)!.reason = 'Outbox TTL elapsed';
    await aw.a.api.reconcile();
    expect(aw.a.file().requests[0]).toMatchObject({ delivery: 'expired', reason: 'Outbox TTL elapsed' });

    // Confirming delivered after a final report arrived must preserve the final report reason and NOT trigger a failure notice.
    const lateDel = fixture();
    const lds = await lateDel.offer();
    await lateDel.pump();
    await lateDel.b.api.report(lateDel.b.self.agentId, lds.id, 'answered', 'Preserved answer explanation');
    // Keep outgoing request in delivery: 'accepted' while delivering the reply first.
    lateDel.statuses.get(lds.id)!.state = 'queued';
    await lateDel.pump();
    vi.mocked(lateDel.a.deps.present).mockClear();
    lateDel.statuses.get(lds.id)!.state = 'delivered';
    lateDel.statuses.get(lds.id)!.reason = 'Transport detail';
    await lateDel.a.api.reconcile();
    expect(lateDel.a.file().requests[0]).toMatchObject({ delivery: 'delivered', outcome: 'answered', reason: 'Preserved answer explanation' });
    expect(lateDel.a.deps.present).not.toHaveBeenCalledWith(expect.anything(), 'failure');

    // Reconcile rethrows non-backpressure errors during incoming expiry when still non-terminal.
    const errRec = fixture();
    await errRec.offer();
    await errRec.pump();
    errRec.advance(FEDERATED_REQUEST_LIMITS.ttl);
    errRec.b.deps.store.update = async () => { throw new Error('disk-io-failed'); };
    await expect(errRec.b.api.reconcile()).rejects.toThrow('disk-io-failed');
    expect(s.id).toBeTruthy();
  });

  it('verifies rate-limit exact 60s window, retryAfterMs min timestamp, strict authorized agent checks, report/triage notice boundaries, and rate-limited expiry reply flushes', async () => {
    // 1. Exact 60_000ms crossing expiry boundary & Math.min retryAfterMs across staggered timestamps.
    const f = fixture();
    const t0 = f.a.deps.now();
    await f.a.api.crossing('Laptop', undefined, { message: 'first' }, 'send_message');
    f.advance(10_000);
    for (let i = 1; i < FEDERATED_REQUEST_LIMITS.perMinute; i++) {
      await f.a.api.crossing('Laptop', undefined, { message: `m-${i}` }, 'send_message');
    }
    // At t0 + 10_000, oldest crossing is t0 -> retryAfterMs must be 50_000 (not 60_000 from Math.max).
    await expect(f.a.api.crossing('Laptop', undefined, { message: 'over' }, 'send_message')).rejects.toMatchObject({ code: 'rate_limited', retryAfterMs: 50_000 });
    // At exact t0 + 60_000 (now - t0 === 60_000), the t0 crossing expires and a new crossing is admitted.
    f.advance(50_000);
    expect(f.a.deps.now()).toBe(t0 + 60_000);
    await f.a.api.crossing('Laptop', undefined, { message: 'at-exact-60s' }, 'send_message');

    // 2. Strict authorized() agent argument check: incoming uses origin.agentId, outgoing uses targetId.
    const a2 = fixture();
    a2.a.deps.authorized = vi.fn((_m, agent) => agent === a2.b.self.agentId);
    a2.b.deps.authorized = vi.fn((_m, agent) => agent === a2.a.self.agentId);
    const req2 = await a2.offer();
    await a2.pump();
    // Non-triage, non-expiry report must NOT set triage, record 'triage', set noticePending, or present needs_user/failure.
    vi.mocked(a2.b.deps.record).mockClear();
    vi.mocked(a2.b.deps.present).mockClear();
    await a2.b.api.report(a2.b.self.agentId, req2.id, 'under_way', 'Progress only');
    expect(a2.b.file().requests[0].triage).toBeUndefined();
    expect(a2.b.file().requests[0].noticePending).toBeUndefined();
    expect(vi.mocked(a2.b.deps.record).mock.calls.filter((c) => c[1] === 'triage')).toHaveLength(0);
    expect(a2.b.deps.present).not.toHaveBeenCalled();

    // Non-needs_user triage ('now') records 'triage' but does NOT set noticePending or present needs_user.
    await a2.b.api.triage(a2.b.self.agentId, req2.id, 'now', 'Working now');
    expect(a2.b.file().requests[0].noticePending).toBeUndefined();
    expect(a2.b.deps.present).not.toHaveBeenCalled();

    // 3. Reconciling an already refused/expired reply skips re-sending and re-presenting failure.
    await a2.b.deps.store.update((file) => {
      file.requests[0].replies = [
        { revision: 1, outcome: 'under_way', text: 'r1', deliveryId: 'ref-id', delivery: 'refused', rateAdmitted: true },
        { revision: 2, outcome: 'under_way', text: 'r2', deliveryId: 'exp-id', delivery: 'expired', rateAdmitted: true },
      ];
    });
    a2.statuses.set('ref-id', { callId: 'ref-id', callerId: a2.b.self.agentId, targetId: a2.a.self.agentId, tool: 'hand_off_request', state: 'refused', queuedAt: '', updatedAt: '', attempts: 1 });
    a2.statuses.set('exp-id', { callId: 'exp-id', callerId: a2.b.self.agentId, targetId: a2.a.self.agentId, tool: 'hand_off_request', state: 'expired', queuedAt: '', updatedAt: '', attempts: 1 });
    vi.mocked(a2.b.deps.send).mockClear();
    vi.mocked(a2.b.deps.present).mockClear();
    await a2.b.api.reconcile();
    expect(a2.b.deps.send).not.toHaveBeenCalled();
    expect(a2.b.deps.present).not.toHaveBeenCalled();

    // 4. Rate-limited incoming expiry records limit ONCE per machine, skips repeated expiry attempts for same machine, and flushes existing unsent replies.
    const rlExp = fixture();
    const e1 = await rlExp.a.api.offer(rlExp.a.self.agentId, 'Laptop', rlExp.b.self.agentId, 'e1', 'Work 1');
    const e2 = await rlExp.a.api.offer(rlExp.a.self.agentId, 'Laptop', rlExp.b.self.agentId, 'e2', 'Work 2');
    await rlExp.pump();
    await rlExp.b.deps.store.update((file) => {
      for (const req of file.requests) {
        req.replies = [{ revision: 1, outcome: 'under_way', text: 'pending-reply', rateAdmitted: true, expiresAt: rlExp.b.deps.now() + FEDERATED_REQUEST_LIMITS.ttl * 2 }];
      }
      file.crossings.Desktop = Array(FEDERATED_REQUEST_LIMITS.perMinute).fill(rlExp.b.deps.now() + FEDERATED_REQUEST_LIMITS.ttl);
    });
    rlExp.advance(FEDERATED_REQUEST_LIMITS.ttl);
    vi.mocked(rlExp.b.deps.recordLimit).mockClear();
    vi.mocked(rlExp.b.deps.send).mockClear();
    await rlExp.b.api.reconcile();
    // recordLimit called only once for the machine (second expired request skipped reportOutcome via rateLimitedExpiries),
    // and BOTH requests still flushed their already-rate-admitted pending replies!
    expect(rlExp.b.deps.recordLimit).toHaveBeenCalledTimes(1);
    expect(rlExp.b.deps.send).toHaveBeenCalledTimes(2);
    expect(e1.id).not.toBe(e2.id);

    // 5. Expiry report sets noticePending: 'failure' and presents failure notice; rate-limited report calls recordLimit.
    const expNotice = fixture();
    const en = await expNotice.offer();
    await expNotice.pump();
    vi.mocked(expNotice.b.deps.present).mockClear();
    expNotice.advance(FEDERATED_REQUEST_LIMITS.ttl);
    await expNotice.b.api.reconcile();
    expect(expNotice.b.deps.present).toHaveBeenCalledWith(expect.objectContaining({ id: en.id, outcome: 'failed' }), 'failure');

    // 6. showNotice for non-reply preserves noticePending if receivedRevision or noticePending changed while present() ran.
    const race = fixture();
    const rs = await race.offer();
    await race.pump();
    let mutated = false;
    vi.mocked(race.b.deps.present).mockImplementationOnce(async () => {
      if (!mutated) {
        mutated = true;
        await race.b.deps.store.update((file) => { file.requests[0].receivedRevision = 99; });
      }
    });
    await race.b.api.triage(race.b.self.agentId, rs.id, 'needs_user', 'Ask user');
    expect(race.b.file().requests[0].noticePending).toBe('needs_user');

    // Also if noticePending changed to 'failure' while 'needs_user' was presenting, keep 'failure'.
    const race2 = fixture();
    const rs2 = await race2.offer();
    await race2.pump();
    vi.mocked(race2.b.deps.present).mockImplementationOnce(async () => {
      await race2.b.deps.store.update((file) => { file.requests[0].noticePending = 'failure'; });
    });
    await race2.b.api.triage(race2.b.self.agentId, rs2.id, 'needs_user', 'Ask user');
    expect(race2.b.file().requests[0].noticePending).toBe('failure');
  });

  it('retains non-terminal claimed prompts, pending/claimed replyPrompts, and unsent replies across admission sweeps', async () => {
    const f = fixture();
    const base = await f.offer();
    await f.pump();
    const oldTime = f.a.deps.now() - FEDERATED_REQUEST_LIMITS.ttl - 2 * 24 * 60 * 60_000;
    const cause = { rootId: 'r', depth: 1, parentId: 'p' };
    await f.a.deps.store.update((file) => {
      const seed = file.requests[0];
      file.requests = [
        { ...structuredClone(seed), id: 'keep-claimed-live', direction: 'incoming', outcome: 'under_way', promptState: 'claimed', createdAt: oldTime, expiresAt: oldTime },
        { ...structuredClone(seed), id: 'drop-claimed-done', direction: 'incoming', outcome: 'answered', promptState: 'claimed', createdAt: oldTime, expiresAt: oldTime },
        { ...structuredClone(seed), id: 'keep-reply-prompt-claimed', outcome: 'under_way', delivery: 'refused', createdAt: oldTime, expiresAt: oldTime,
          replyPrompts: [{ revision: 1, outcome: 'under_way', text: 'x', cause, state: 'accepted' }, { revision: 2, outcome: 'under_way', text: 'y', cause, state: 'claimed' }] },
        { ...structuredClone(seed), id: 'keep-unsent-reply', outcome: 'answered', delivery: 'refused', createdAt: oldTime, expiresAt: oldTime,
          replies: [{ revision: 1, outcome: 'under_way', text: 'sent', delivery: 'delivered' }, { revision: 2, outcome: 'answered', text: 'pending' }] },
        { ...structuredClone(seed), id: 'keep-live-delivered', outcome: 'under_way', delivery: 'delivered', createdAt: oldTime, expiresAt: oldTime },
      ];
    });
    await f.a.api.offer(f.a.self.agentId, 'Laptop', f.b.self.agentId, 'sweep-trigger', 'Fresh');
    const keptIds = f.a.file().requests.map((r) => r.id);
    expect(keptIds).toContain('keep-claimed-live');
    expect(keptIds).not.toContain('drop-claimed-done');
    expect(keptIds).toContain('keep-reply-prompt-claimed');
    expect(keptIds).toContain('keep-unsent-reply');
    expect(keptIds).toContain('keep-live-delivered');
    expect(base.id).toBeTruthy();
  });
});

describe('createFederationRequestStore schema validation, caps, and depth repair boundaries', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    if (storeFixture.dir) {
      removeTestTempDirSync(storeFixture.dir);
      storeFixture.dir = '';
    }
  });

  const validRecord = (id = 'req-1'): FederatedRequest => ({
    id,
    direction: 'incoming',
    machineId: 'laptop',
    callerId: 'controller',
    targetId: 'controller',
    origin: { machineId: 'laptop', machineName: 'Laptop', agentId: 'peer', agentName: 'Dispatcher' },
    originRequestId: 'orig-1',
    localRequestId: 'local-1',
    text: 'Check build',
    cause: { rootId: 'root-1', depth: 0 },
    epoch: { sender: 's1', receiver: 'r1' },
    createdAt: 1000,
    expiresAt: 2000,
    delivery: 'delivered',
    outcome: 'under_way',
    revision: 0,
    receivedRevision: 0,
    duplicates: 0,
  });

  it('does not treat MAX_SAFE_INTEGER depth as overflow and skips unnecessary rewrite in ready()', async () => {
    storeFixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fed-req-store-bounds-'));
    const file = path.join(storeFixture.dir, 'dispatcher-federation-requests.json');
    const rec = validRecord();
    rec.cause.depth = Number.MAX_SAFE_INTEGER;
    const raw = JSON.stringify({ version: 1, requests: [rec], paused: {}, crossings: {} });
    fs.writeFileSync(file, raw);

    vi.mocked(appLog).mockClear();
    const store = createFederationRequestStore();
    expect(store.get().requests[0].cause.depth).toBe(Number.MAX_SAFE_INTEGER);
    await store.ready?.();
    // File bytes stay untouched (no unnecessary rewrite) and no repair log is emitted.
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    expect(vi.mocked(appLog).mock.calls.filter((c) => c[2] === 'Dispatcher tracing depth metadata repaired')).toEqual([]);
  });

  it('rejects every invalid top-level and per-record field across requests, news, and pendingNews', () => {
    storeFixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fed-req-store-valid-'));
    const file = path.join(storeFixture.dir, 'dispatcher-federation-requests.json');
    const writeAndExpectFail = (payload: unknown) => {
      fs.writeFileSync(file, JSON.stringify(payload));
      expect(() => createFederationRequestStore().get()).toThrow('unreadable');
    };

    // Top-level structural fields.
    writeAndExpectFail({ version: 2, requests: [], paused: {}, crossings: {} });
    writeAndExpectFail({ version: 1, requests: 'bad', paused: {}, crossings: {} });
    writeAndExpectFail({ version: 1, requests: [], paused: null, crossings: {} });
    writeAndExpectFail({ version: 1, requests: [], paused: {}, crossings: null });

    // Per-field corruption alongside a valid record (proves .every, not .some).
    const base = validRecord('good');
    const badMutations: Array<(r: Record<string, unknown>) => void> = [
      (r) => { r.id = 123; },
      (r) => { r.machineId = 123; },
      (r) => { r.callerId = 123; },
      (r) => { r.targetId = 123; },
      (r) => { r.text = 123; },
      (r) => { r.originRequestId = 123; },
      (r) => { r.origin = null; },
      (r) => { r.origin = { agentId: 123, machineId: 'laptop' }; },
      (r) => { r.origin = { agentId: 'a', machineId: 123 }; },
      (r) => { r.epoch = null; },
      (r) => { r.epoch = { sender: 123, receiver: 'r1' }; },
      (r) => { r.epoch = { sender: 's1', receiver: 123 }; },
      (r) => { r.cause = null; },
      (r) => { r.cause = { rootId: 123, depth: 0 }; },
      (r) => { r.cause = { rootId: 'r', depth: -1 }; },
      (r) => { r.cause = { rootId: 'r', depth: 1.5 }; },
      (r) => { r.createdAt = 'bad'; },
      (r) => { r.expiresAt = 'bad'; },
      (r) => { r.direction = 'sideways'; },
      (r) => { r.delivery = 'mystery'; },
      (r) => { r.outcome = 'mystery'; },
    ];
    for (const mutate of badMutations) {
      const bad = structuredClone(validRecord('bad')) as unknown as Record<string, unknown>;
      mutate(bad);
      writeAndExpectFail({ version: 1, requests: [base, bad], paused: {}, crossings: {} });
    }
    const badNews = structuredClone(validRecord('bad-news')) as unknown as Record<string, unknown>;
    badNews.outcome = 'invalid';
    writeAndExpectFail({ version: 1, requests: [base], paused: {}, crossings: {}, news: { good: base, bad: badNews } });
    writeAndExpectFail({ version: 1, requests: [base], paused: {}, crossings: {}, pendingNews: { good: base, bad: badNews } });
  });

  it('enforces the exact record-count cap on store updates', async () => {
    storeFixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fed-req-store-cap-'));
    const store = createFederationRequestStore();
    await store.update((f) => {
      f.requests = Array.from({ length: FEDERATED_REQUEST_LIMITS.records }, (_, i) => validRecord(`r-${i}`));
    });
    expect(store.get().requests).toHaveLength(FEDERATED_REQUEST_LIMITS.records);
    await expect(store.update((f) => {
      f.requests.push(validRecord('overflow'));
    })).rejects.toThrow('Federated request records are full.');
    expect(store.get().requests).toHaveLength(FEDERATED_REQUEST_LIMITS.records);
  });
});
