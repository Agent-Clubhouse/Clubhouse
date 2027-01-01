import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ base: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => state.base } }));
state.base = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-delivery-store-'));

import {
  createAnnexDeliveryStore, deliveryHash, deliveryFailure, deliveryLane, boundedDeliveryResult, readDeliveries,
  DELIVERY_MAX_AGE_MS, DELIVERY_MAX_BYTES, DELIVERY_MAX_RECORDS, DELIVERY_MAX_RESULT_BYTES, DELIVERY_RETENTION_MS,
  type DeliveryFile, type DeliveryOutboxItem, type ReceiverDelivery, type SenderDelivery,
  agentCallPayloadHash, validGroupAgentCallIntent, type DurableAgentCall,
} from './annex-delivery-store';

afterEach(() => vi.restoreAllMocks());
const machine = Array(16).fill('aa').join(':');
const receipt = (id: number, at: number): ReceiverDelivery => ({
  key: `peer/${id}`, payloadHash: deliveryHash(id), state: 'delivered',
  createdAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString(),
  result: { content: [{ type: 'text', text: 'runtime accepted' }] },
});

function validHeldInbox(at: number, overrides: Partial<ReceiverDelivery> = {}): ReceiverDelivery {
  const createdAt = new Date(at).toISOString();
  const expiresAt = new Date(at + 24 * 60 * 60_000).toISOString();
  const body: DurableAgentCall = {
    v: 1, callId: 'call-1', from: { agentId: 'sender', name: 'Sender' }, to: 'receiver', tool: 'send_message',
    args: { message: 'hello', hold_if_sleeping: true }, epoch: { sender: 'ep-s', receiver: 'ep-r' },
    heldMessage: { version: 1, issuedAt: createdAt },
  };
  const key = `${machine}/${deliveryHash({ sender: body.epoch!.receiver, receiver: body.epoch!.sender })}/${body.callId}`;
  return {
    key, payloadHash: agentCallPayloadHash(body), createdAt, updatedAt: createdAt, state: 'retry_later',
    heldCall: { callerId: 'sender', targetId: 'receiver', expiresAt },
    heldMessage: {
      version: 1, machine, body,
      target: { projectPath: '/proj', identity: 'agent-1', namespace: 'ns-1' },
      authorityHash: deliveryHash('auth'), expiresAt,
    },
    ...overrides,
  };
}

function validHeldOutbox(at: number, overrides: Partial<DeliveryOutboxItem> = {}): DeliveryOutboxItem {
  const queuedAt = new Date(at).toISOString();
  const body: DurableAgentCall = {
    v: 1, callId: 'out-1', from: { agentId: 'sender', name: 'Sender' }, to: 'receiver', tool: 'send_message',
    args: { message: 'hello', hold_if_sleeping: true }, epoch: { sender: 'ep-s', receiver: 'ep-r' },
    heldMessage: { version: 1, issuedAt: queuedAt },
  };
  return {
    id: 'out-1', machine, body, queuedAt,
    heldSender: { projectPath: '/proj', identity: 'sender-id', namespace: 'sender-ns' },
    ...overrides,
  };
}

function expectUnreadable(filePath: string, filename: string, raw: unknown) {
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  fs.writeFileSync(filePath, text);
  try {
    const store = createAnnexDeliveryStore(filename);
    expect(() => store.get()).toThrow('durable delivery store is unreadable');
    expect(fs.readFileSync(filePath, 'utf8')).toBe(text);
  } finally {
    fs.rmSync(`${filePath}.unreadable`, { force: true });
  }
}

describe('durable Annex delivery store', () => {
  it('preserves golden legacy bytes/hash, binds all scoped intents, and validates group host identity', () => {
    expect(DELIVERY_RETENTION_MS).toBe(DELIVERY_MAX_AGE_MS + 24 * 60 * 60_000);
    const body: DurableAgentCall = { v: 1, callId: 'call', from: { agentId: 'sender', name: 'Sender' }, to: 'receiver', tool: 'sleep_agent', args: { force: false }, context: { rootId: 'root', depth: 0 }, epoch: { sender: 'a', receiver: 'b' } };
    expect(JSON.stringify(body)).toBe('{"v":1,"callId":"call","from":{"agentId":"sender","name":"Sender"},"to":"receiver","tool":"sleep_agent","args":{"force":false},"context":{"rootId":"root","depth":0},"epoch":{"sender":"a","receiver":"b"}}');
    expect(agentCallPayloadHash(body)).toBe('8da7f2c3ee5f480474ea466f4cec0c50edd032f48de41a0b7c48c118cea4abaa');
    // Omitting optional context/epoch matches legacy digest without undefined keys.
    const minimal: DurableAgentCall = { v: 1, callId: 'call', from: { agentId: 'sender', name: 'Sender' }, to: 'receiver', tool: 'sleep_agent', args: { force: false } };
    expect(agentCallPayloadHash(minimal)).toBe(deliveryHash({ from: 'sender', to: 'receiver', tool: 'sleep_agent', args: { force: false } }));
    expect(agentCallPayloadHash({ ...minimal, context: body.context })).not.toBe(agentCallPayloadHash(minimal));
    expect(agentCallPayloadHash({ ...minimal, epoch: body.epoch })).not.toBe(agentCallPayloadHash(minimal));

    const group = { version: 1 as const, id: 'gp_original', createdAt: 'original', host: machine };
    expect(agentCallPayloadHash({ ...body, group })).not.toBe(agentCallPayloadHash(body));
    expect(agentCallPayloadHash({ ...body, group })).not.toBe(agentCallPayloadHash({ ...body, group: { ...group, id: 'gp_other' } }));
    expect(agentCallPayloadHash({ ...body, group, groupApproval: ['opaque'] })).toBe(agentCallPayloadHash({ ...body, group }));
    const groupIssuedAt = '2026-01-01T00:00:00Z';
    expect(agentCallPayloadHash({ ...body, group, groupIssuedAt })).toBe(deliveryHash({ from: body.from.agentId, to: body.to, tool: body.tool, args: body.args, context: body.context, epoch: body.epoch, group, groupIssuedAt }));
    const wake = { version: 1 as const, issuedAt: '2026-01-01T00:00:00Z' };
    expect(agentCallPayloadHash({ ...body, wake })).toBe(deliveryHash({ from: body.from.agentId, to: body.to, tool: body.tool, args: body.args, context: body.context, epoch: body.epoch, wake }));
    const withHeld: DurableAgentCall = { ...body, heldMessage: { version: 1, issuedAt: '2026-01-01T00:00:00Z' } };
    expect(agentCallPayloadHash(withHeld)).not.toBe(agentCallPayloadHash(body));
    expect(agentCallPayloadHash({ ...withHeld, from: { agentId: 'sender', name: 'Renamed' } })).not.toBe(agentCallPayloadHash(withHeld));

    expect(validGroupAgentCallIntent(group)).toBe(true);
    expect(validGroupAgentCallIntent({ ...group, role: 'lead' })).toBe(false);
    expect(validGroupAgentCallIntent({ ...group, host: 123 })).toBe(false);
    expect(validGroupAgentCallIntent({ ...group, host: 'not-a-fingerprint' })).toBe(false);
    expect(validGroupAgentCallIntent({ ...group, host: machine.toUpperCase() })).toBe(false);
  });

  it('bounds oversized delivery results and extracts terminal delivery failures', () => {
    const exactResult = { content: [{ type: 'text' as const, text: '' }] };
    exactResult.content[0].text = 'a'.repeat(DELIVERY_MAX_RESULT_BYTES - Buffer.byteLength(JSON.stringify(exactResult)));
    expect(Buffer.byteLength(JSON.stringify(exactResult))).toBe(DELIVERY_MAX_RESULT_BYTES);
    expect(boundedDeliveryResult(exactResult)).toBe(exactResult);

    const overOk = { content: [{ type: 'text' as const, text: `${exactResult.content[0].text}b` }] };
    const boundedOk = boundedDeliveryResult(overOk);
    expect(boundedOk.content[0].text).toContain('too large to retain');
    expect('isError' in boundedOk).toBe(false);

    const boundedErr = boundedDeliveryResult({ ...overOk, isError: true });
    expect(boundedErr.content[0].text).toContain('too large to retain');
    expect(boundedErr.isError).toBe(true);

    const base: SenderDelivery = {
      callId: 'c1', callerId: 's', targetId: 't@m', tool: 'send_message',
      state: 'delivered', queuedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', attempts: 1, payloadHash: 'h',
    };
    expect(deliveryFailure({ ...base, state: 'queued' })).toBeUndefined();
    expect(deliveryFailure({ ...base, state: 'delivered' })).toBeUndefined();
    expect(deliveryFailure({ ...base, state: 'retry_later' })).toBeUndefined();
    for (const s of ['refused', 'expired', 'indeterminate'] as const) {
      const noReason = deliveryFailure({ ...base, state: s });
      expect(noReason).toEqual({ callId: 'c1', callerId: 's', targetId: 't@m', tool: 'send_message', state: s, queuedAt: base.queuedAt, updatedAt: base.updatedAt, attempts: 1 });
      expect('reason' in noReason!).toBe(false);
      expect(deliveryFailure({ ...base, state: s, reason: 'denied' })).toMatchObject({ state: s, reason: 'denied' });
      expect('reason' in deliveryFailure({ ...base, state: s, reason: '' })!).toBe(false);
    }
  });

  it('validates persisted held records, heldCall identities, inbox/delivery/outbox schemas, and fails closed', () => {
    const now = Date.parse('2026-06-01T12:00:00.000Z');
    const filename = 'schema-validation.json';
    const filePath = path.join(state.base, filename);

    // Valid store covering all 5 inbox states, heldMessage + heldCall, heldCall-only, deliveries, and held outbox with cancellation reasons.
    const validFile: DeliveryFile = {
      version: 1,
      inbox: [
        validHeldInbox(now, { state: 'retry_later' }),
        validHeldInbox(now, { state: 'claimed' }),
        { ...receipt(1, now), state: 'delivered', heldCall: { callerId: 'a'.repeat(200), targetId: 'b'.repeat(200), expiresAt: new Date(now + 24 * 60 * 60_000).toISOString() } },
        { ...receipt(2, now), state: 'refused' },
        { ...receipt(3, now), state: 'indeterminate' },
      ],
      deliveries: [{ callId: 'd1', callerId: 's', targetId: 't@m', tool: 'send_message', state: 'queued', queuedAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), attempts: 0, payloadHash: 'h' }],
      outbox: [
        validHeldOutbox(now, { heldCancellation: true, heldCancellationReason: 'sender_cancelled' }),
        validHeldOutbox(now, { id: 'out-2', body: { ...validHeldOutbox(now).body, callId: 'out-2' }, heldCancellation: true, heldCancellationReason: 'authorization_revoked' }),
        validHeldOutbox(now, { id: 'out-3', body: { ...validHeldOutbox(now).body, callId: 'out-3' }, heldCancellation: true, heldCancellationReason: 'held_message_expired' }),
      ],
    };
    fs.writeFileSync(filePath, JSON.stringify(validFile));
    expect(createAnnexDeliveryStore(filename).get().inbox).toHaveLength(5);

    // Boundary: callId length === 200 and body === 512 KiB are accepted.
    const maxHeld = validHeldInbox(now);
    maxHeld.heldMessage!.body.callId = 'c'.repeat(200);
    const overhead = Buffer.byteLength(JSON.stringify({ ...maxHeld.heldMessage!.body, args: { ...maxHeld.heldMessage!.body.args, message: '' } }));
    maxHeld.heldMessage!.body.args.message = 'm'.repeat(512 * 1024 - overhead);
    maxHeld.payloadHash = agentCallPayloadHash(maxHeld.heldMessage!.body);
    maxHeld.key = `${machine}/${deliveryHash({ sender: 'ep-r', receiver: 'ep-s' })}/${maxHeld.heldMessage!.body.callId}`;
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, outbox: [], inbox: [maxHeld], deliveries: [] }));
    expect(createAnnexDeliveryStore(filename).get().inbox).toHaveLength(1);
    fs.rmSync(filePath, { force: true });

    try {
      // Top-level structure failures.
      for (const bad of [
        { version: 2, outbox: [], inbox: [], deliveries: [] },
        { version: 1, outbox: null, inbox: [], deliveries: [] },
        { version: 1, outbox: [], inbox: null, deliveries: [] },
        { version: 1, outbox: [], inbox: [], deliveries: null },
      ]) expectUnreadable(filePath, filename, bad);

      // Invalid inbox/deliveries/outbox entries.
      const badStores: unknown[] = [
        { version: 1, outbox: [], inbox: [null], deliveries: [] },
        { version: 1, outbox: [], inbox: [{ ...receipt(1, now), key: 1 }], deliveries: [] },
        { version: 1, outbox: [], inbox: [{ ...receipt(1, now), payloadHash: 1 }], deliveries: [] },
        { version: 1, outbox: [], inbox: [{ ...receipt(1, now), updatedAt: 'bad' }], deliveries: [] },
        { version: 1, outbox: [], inbox: [{ ...receipt(1, now), state: 'bogus' }], deliveries: [] },
        { version: 1, outbox: [], inbox: [], deliveries: [null] },
        { version: 1, outbox: [], inbox: [], deliveries: [{ callId: 1, payloadHash: 'h', updatedAt: new Date(now).toISOString() }] },
        { version: 1, outbox: [], inbox: [], deliveries: [{ callId: 'c', payloadHash: 1, updatedAt: new Date(now).toISOString() }] },
        { version: 1, outbox: [], inbox: [], deliveries: [{ callId: 'c', payloadHash: 'h', updatedAt: 'bad' }] },
        { version: 1, outbox: [null], inbox: [], deliveries: [] },
        { version: 1, outbox: [{ ...validHeldOutbox(now), id: 1, body: { ...validHeldOutbox(now).body, callId: 1 } }], inbox: [], deliveries: [] },
        { version: 1, outbox: [{ ...validHeldOutbox(now), body: null }], inbox: [], deliveries: [] },
        { version: 1, outbox: [{ ...validHeldOutbox(now), id: 'mismatch' }], inbox: [], deliveries: [] },
        { version: 1, outbox: [{ ...validHeldOutbox(now), machine: 1 }], inbox: [], deliveries: [] },
        { version: 1, outbox: [{ ...validHeldOutbox(now), queuedAt: 'bad' }], inbox: [], deliveries: [] },
        { version: 1, outbox: [{ ...validHeldOutbox(now), heldApprovalSpent: false }], inbox: [], deliveries: [] },
        { version: 1, outbox: [{ ...validHeldOutbox(now), heldCancellation: false }], inbox: [], deliveries: [] },
        { version: 1, outbox: [{ ...validHeldOutbox(now), body: { ...validHeldOutbox(now).body, heldMessage: undefined }, heldCancellation: true }], inbox: [], deliveries: [] },
        { version: 1, outbox: [{ ...validHeldOutbox(now), heldCancellationReason: 'sender_cancelled' }], inbox: [], deliveries: [] },
        { version: 1, outbox: [{ ...validHeldOutbox(now), heldCancellation: true, heldCancellationReason: 'bogus' }], inbox: [], deliveries: [] },
        { version: 1, outbox: [{ ...validHeldOutbox(now), heldSender: undefined }], inbox: [], deliveries: [] },
        { version: 1, outbox: [{ ...validHeldOutbox(now), heldSender: { projectPath: '', identity: 'i', namespace: 'n' } }], inbox: [], deliveries: [] },
        { version: 1, outbox: [{ ...validHeldOutbox(now), heldSender: { projectPath: '/p', identity: 1, namespace: 'n' } }], inbox: [], deliveries: [] },
        { version: 1, outbox: [{ ...validHeldOutbox(now), heldSender: { projectPath: '/p', identity: 'i', namespace: 'bad\0ns' } }], inbox: [], deliveries: [] },
      ];
      for (const s of badStores) expectUnreadable(filePath, filename, s);

      // Every validHeldRecord guard on disk, isolated from payloadHash/key/heldCall mismatches.
      const syncHeldEnvelopes = (rec: ReceiverDelivery) => {
        const held = rec.heldMessage;
        if (!held?.body) return;
        if (held.body.from) {
          try { rec.payloadHash = agentCallPayloadHash(held.body); } catch { /* intentional bad body */ }
        }
        if (held.body.epoch) {
          rec.key = `${held.machine}/${deliveryHash({ sender: held.body.epoch.receiver, receiver: held.body.epoch.sender })}/${held.body.callId}`;
        }
        delete rec.heldCall;
      };
      const mutateHeld = (fn: (rec: ReceiverDelivery) => void, sync = true) => {
        const rec = validHeldInbox(now);
        fn(rec);
        if (sync) syncHeldEnvelopes(rec);
        return { version: 1, outbox: [], inbox: [rec], deliveries: [] };
      };
      const badHeldMutators: Array<[(rec: ReceiverDelivery) => void, boolean?]> = [
        [r => { (r as unknown as Record<string, unknown>).heldMessage = null; }, false],
        [r => { r.heldMessage!.version = 2 as 1; }],
        [r => { r.heldMessage!.machine = 'not-a-fp'; }],
        [r => { r.heldMessage!.machine = machine.toUpperCase(); }],
        [r => { (r.heldMessage as unknown as Record<string, unknown>).authorityHash = 123; }],
        [r => { r.heldMessage!.authorityHash = 'ZZ'.repeat(32); }],
        [r => { (r.heldMessage as unknown as Record<string, unknown>).target = null; }],
        [r => { r.heldMessage!.target.projectPath = ''; }],
        [r => { (r.heldMessage!.target as unknown as Record<string, unknown>).identity = 1; }],
        [r => { r.heldMessage!.target.namespace = 'ns\0bad'; }],
        [r => { r.createdAt = 'bad'; }],
        [r => { r.heldMessage!.expiresAt = 'bad'; }],
        [r => { (r.heldMessage as unknown as Record<string, unknown>).body = null; }],
        [r => { r.heldMessage!.body.tool = 'wake_agent'; }],
        [r => { r.heldMessage!.body.group = { version: 1, id: 'g', createdAt: r.createdAt, host: machine }; }],
        [r => { r.heldMessage!.body.wake = { version: 1, issuedAt: r.createdAt }; }],
        [r => { delete r.heldMessage!.body.heldMessage; }],
        [r => { r.heldMessage!.body.heldMessage!.version = 2 as 1; }],
        [r => { r.heldMessage!.body.heldMessage!.issuedAt = 'bad'; }],
        [r => { (r.heldMessage!.body as unknown as Record<string, unknown>).args = null; }],
        [r => { r.heldMessage!.body.args.hold_if_sleeping = false; }],
        [r => { r.heldMessage!.body.args.message = 42; }],
        [r => { r.heldMessage!.body.args.message = ''; }],
        [r => { (r.heldMessage!.body as unknown as Record<string, unknown>).callId = 1; }],
        [r => { r.heldMessage!.body.callId = ''; }],
        [r => { r.heldMessage!.body.callId = 'c'.repeat(201); }],
        [r => { (r.heldMessage!.body as unknown as Record<string, unknown>).from = null; }],
        [r => { (r.heldMessage!.body.from as unknown as Record<string, unknown>).agentId = 1; }],
        [r => { r.heldMessage!.body.from.agentId = ''; }],
        [r => { r.heldMessage!.body.from.agentId = 'a@b'; }],
        [r => { (r.heldMessage!.body as unknown as Record<string, unknown>).to = 1; }],
        [r => { r.heldMessage!.body.to = ''; }],
        [r => { r.heldMessage!.body.to = 'a@b'; }],
        [r => { delete r.heldMessage!.body.epoch; }],
        [r => { (r.heldMessage!.body.epoch as unknown as Record<string, unknown>).sender = 1; }],
        [r => { (r.heldMessage!.body.epoch as unknown as Record<string, unknown>).receiver = 1; }],
        [r => { r.heldMessage!.body.args.message = 'x'.repeat(512 * 1024); }],
        [r => { r.payloadHash = deliveryHash('wrong'); }, false],
        [r => { r.heldMessage!.body.heldMessage!.issuedAt = new Date(now + 10_000).toISOString(); r.heldMessage!.expiresAt = new Date(now + 24 * 60 * 60_000 + 1).toISOString(); }],
        [r => { r.heldMessage!.body.heldMessage!.issuedAt = new Date(now - 1).toISOString(); }],
        [r => { r.state = 'delivered'; }],
        [r => { r.key = 'wrong/key'; }, false],
      ];
      for (const [fn, sync] of badHeldMutators) expectUnreadable(filePath, filename, mutateHeld(fn, sync));

      // Every validHeldCallIdentity guard on disk.
      const badHeldCallMutators: Array<(rec: ReceiverDelivery) => void> = [
        r => { delete r.heldMessage; (r as unknown as Record<string, unknown>).heldCall = null; },
        r => { delete r.heldMessage; (r.heldCall as unknown as Record<string, unknown>).callerId = 1; },
        r => { delete r.heldMessage; r.heldCall!.callerId = ''; },
        r => { delete r.heldMessage; r.heldCall!.callerId = 'x'.repeat(201); },
        r => { delete r.heldMessage; r.heldCall!.callerId = 'a@b'; },
        r => { delete r.heldMessage; (r.heldCall as unknown as Record<string, unknown>).targetId = 1; },
        r => { delete r.heldMessage; r.heldCall!.targetId = ''; },
        r => { delete r.heldMessage; r.heldCall!.targetId = 'x'.repeat(201); },
        r => { delete r.heldMessage; r.heldCall!.targetId = 'a@b'; },
        r => { delete r.heldMessage; r.createdAt = 'bad'; },
        r => { delete r.heldMessage; r.heldCall!.expiresAt = 'bad'; },
        r => { delete r.heldMessage; r.heldCall!.expiresAt = new Date(now + 24 * 60 * 60_000 + 1).toISOString(); },
        r => { delete r.heldMessage; (r.heldCall as unknown as Record<string, unknown>).extra = 1; },
        r => { r.heldCall!.callerId = 'other'; },
        r => { r.heldCall!.targetId = 'other'; },
        r => { r.heldCall!.expiresAt = new Date(now + 1000).toISOString(); },
      ];
      for (const fn of badHeldCallMutators) expectUnreadable(filePath, filename, mutateHeld(fn, false));
    } finally {
      fs.rmSync(filePath, { force: true });
      fs.rmSync(`${filePath}.unreadable`, { force: true });
    }

    // Non-ENOENT filesystem error on load fails closed.
    const dirName = 'unreadable-dir.json';
    const dirPath = path.join(state.base, dirName);
    fs.mkdirSync(dirPath, { recursive: true });
    try {
      expect(() => createAnnexDeliveryStore(dirName).get()).toThrow('durable delivery store is unreadable');
    } finally {
      fs.rmSync(dirPath, { recursive: true, force: true });
    }
  }, 30_000); // ~40 sequential real-disk write/read/remove cycles incl. a 512 KiB boundary file; Windows NTFS + Defender CI measured 23.9 s against the 15 s default

  it('prunes deliveries and heldCall identities on exact retention/expiry boundaries and supports clearForTesting', async () => {
    const now = Date.parse('2026-06-01T12:00:00.000Z');
    const filename = 'retention-and-clear.json';
    const filePath = path.join(state.base, filename);
    const reservePath = path.join(state.base, 'reserve-budget.json');
    const badPath = path.join(state.base, 'clear-load-error.json');
    try {
      const store = createAnnexDeliveryStore(filename);
      const makeDelivery = (callId: string, updatedAt: number, extra: Partial<SenderDelivery> = {}): SenderDelivery => ({
        callId, callerId: 's', targetId: 't@m', tool: 'send_message', state: 'delivered',
        queuedAt: new Date(updatedAt).toISOString(), updatedAt: new Date(updatedAt).toISOString(), attempts: 1, payloadHash: 'h', ...extra,
      });
      const oldAt = now - DELIVERY_RETENTION_MS;
      const held1 = validHeldInbox(now, { state: 'delivered', heldMessage: undefined, heldCall: { callerId: 's', targetId: 't', expiresAt: new Date(now + 1000).toISOString() } });
      const held2 = { ...receipt(99, now), heldCall: { callerId: 's', targetId: 't2', expiresAt: new Date(now + 2000).toISOString() } };
      await store.update(file => {
        file.outbox.push(validHeldOutbox(oldAt, { id: 'waiting-old', body: { ...validHeldOutbox(oldAt).body, callId: 'waiting-old' } }));
        file.deliveries.push(
          makeDelivery('waiting-old', oldAt),
          makeDelivery('unnotified-old', oldAt, { state: 'refused', failureNotified: false }),
          makeDelivery('notified-old', oldAt, { state: 'refused', failureNotified: true }),
          makeDelivery('exact-boundary', oldAt),
          makeDelivery('just-unexpired', oldAt + 1),
        );
        file.inbox.push(held1, held2);
      }, now);

      // At now: waiting-old, unnotified-old, and just-unexpired survive; notified-old and exact-boundary are pruned.
      await store.update(() => {}, now);
      expect(store.get().deliveries.map(d => d.callId)).toEqual(['waiting-old', 'unnotified-old', 'just-unexpired']);
      // 1ms before held1 expiry: both heldCall identities remain.
      await store.update(() => {}, now + 999);
      expect(store.get().inbox.map(r => !!r.heldCall)).toEqual([true, true]);
      // At exact held1 expiry: only held1's heldCall is deleted.
      await store.update(() => {}, now + 1000);
      expect(store.get().inbox.map(r => !!r.heldCall)).toEqual([false, true]);

      // Reserved budget: 1024 * 64 KiB === 64 MiB, so 1025 tiny in-flight records (claimed or held retry_later)
      // overflow DELIVERY_MAX_BYTES via outcome reserves without needing a 64 MiB payload, while 1025 non-held retry_later fit.
      const reserveStore = createAnnexDeliveryStore('reserve-budget.json');
      const tinyClaimed = Array.from({ length: 1025 }, (_, i): ReceiverDelivery => ({ ...receipt(i, now), state: 'claimed', result: undefined }));
      const tinyHeld = Array.from({ length: 1025 }, (_, i): ReceiverDelivery => validHeldInbox(now, { key: `${machine}/h/${i}`, state: 'retry_later' }));
      const tinyPlainRetry = Array.from({ length: 1025 }, (_, i): ReceiverDelivery => ({ ...receipt(i, now), state: 'retry_later', result: undefined }));
      await expect(reserveStore.update(file => { file.inbox = tinyClaimed; }, now)).rejects.toMatchObject({ code: 'delivery_store_full' });
      await expect(reserveStore.update(file => { file.inbox = tinyHeld; }, now)).rejects.toMatchObject({ code: 'delivery_store_full' });
      await reserveStore.update(file => { file.inbox = tinyPlainRetry; }, now);
      expect(reserveStore.get().inbox).toHaveLength(1025);

      // clearForTesting waits for an in-flight update, recovers after a rejected update, resets persisted disk, and clears loadError.
      let releasePending!: () => void, hitPending!: () => void;
      const gatePending = new Promise<void>(r => { releasePending = r; });
      const enteredPending = new Promise<void>(r => { hitPending = r; });
      const pending = store.update(file => { file.inbox.push(receipt(555, now)); }, now, {
        prepare: async () => { hitPending(); await gatePending; },
        check: () => {},
      });
      await enteredPending;
      let cleared = false;
      const clearing = store.clearForTesting().then(() => { cleared = true; });
      await Promise.resolve();
      expect(cleared).toBe(false);
      releasePending();
      await pending;
      await clearing;
      expect(store.get()).toEqual({ version: 1, outbox: [], inbox: [], deliveries: [] });
      expect(createAnnexDeliveryStore(filename).get()).toEqual({ version: 1, outbox: [], inbox: [], deliveries: [] });

      await expect(store.update(() => { throw new Error('boom'); }, now)).rejects.toThrow('boom');
      await store.clearForTesting();
      expect(store.get()).toEqual({ version: 1, outbox: [], inbox: [], deliveries: [] });

      fs.writeFileSync(badPath, '{');
      const broken = createAnnexDeliveryStore('clear-load-error.json');
      expect(() => broken.get()).toThrow('durable delivery store is unreadable');
      await broken.clearForTesting();
      expect(broken.get()).toEqual({ version: 1, outbox: [], inbox: [], deliveries: [] });
    } finally {
      fs.rmSync(filePath, { force: true });
      fs.rmSync(reservePath, { force: true });
      fs.rmSync(badPath, { force: true });
      fs.rmSync(`${badPath}.unreadable`, { force: true });
    }
  });

  it('checks sender approval at the atomic admission barrier and rolls back a revoked write', async () => {
    const store = createAnnexDeliveryStore('revoked-admission.json');
    let current = true;
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => { const file = await open(...args); current = false; return file; });
    await expect(store.update((file) => { file.inbox.push(receipt(1, Date.now())); }, Date.now(), { prepare: async () => {}, check: () => { if (!current) throw new Error('sender approval revoked'); } })).rejects.toThrow('sender approval revoked');
    expect(readDeliveries(store).receiver('peer/1')).toBeUndefined();
    expect(store.get().inbox).toEqual([]);
    expect(createAnnexDeliveryStore('revoked-admission.json').get().inbox).toEqual([]);
  });

  it.each([[null], [7], [[]], [{ version: 1, outbox: [], inbox: null, deliveries: [] }]])('refuses raw non-store JSON %j without overwriting it', async (raw) => {
    const filename = 'raw-non-store.json';
    const filePath = path.join(state.base, filename);
    const original = JSON.stringify(raw);
    fs.writeFileSync(filePath, original);
    try {
      const store = createAnnexDeliveryStore(filename);
      expect(() => store.get()).toThrow('durable delivery store is unreadable');
      await expect(store.update(() => {})).rejects.toMatchObject({ code: 'delivery_store_unreadable' });
      expect(fs.readFileSync(filePath, 'utf8')).toBe(original);
      fs.writeFileSync(filePath, JSON.stringify({ version: 1, outbox: [], inbox: [], deliveries: [] }));
      expect(() => store.get()).toThrow('durable delivery store is unreadable');
      expect(createAnnexDeliveryStore(filename).get().inbox).toEqual([]);
    } finally {
      fs.rmSync(filePath, { force: true });
      fs.rmSync(`${filePath}.unreadable`, { force: true });
    }
  });

  it('fails closed on unreadable or incomplete state instead of losing receiver dedupe', async () => {
    for (const [filename, body] of [['torn.json', '{'], ['incomplete.json', '{}'], ['invalid.json', '{"version":1,"inbox":[{}],"outbox":[],"deliveries":[]}']]) {
      fs.writeFileSync(path.join(state.base, filename), body);
      const store = createAnnexDeliveryStore(filename);
      expect(() => store.get()).toThrow('durable delivery store is unreadable');
      await expect(store.update(() => {})).rejects.toMatchObject({ code: 'delivery_store_unreadable' });
      expect(fs.readFileSync(path.join(state.base, filename), 'utf8')).toBe(body);
    }
  });

  it('returns detached matching records and follows the latest committed state', async () => {
    const store = createAnnexDeliveryStore('selected-reads.json');
    const reads = readDeliveries(store);
    const now = Date.now();
    const item = validHeldOutbox(now);
    await store.update(file => {
      file.outbox.push(item);
      file.inbox.push(receipt(1, now));
      file.deliveries.push({
        callId: item.id, callerId: 'sender', targetId: 'target', tool: 'send_message', state: 'queued',
        queuedAt: item.queuedAt, updatedAt: item.queuedAt, attempts: 0, payloadHash: 'hash', context: { rootId: 'one', depth: 0 },
        idempotencyKeyHash: 'key',
      }, {
        callId: 'key', callerId: 'sender', targetId: 'target', tool: 'send_message', state: 'refused',
        queuedAt: item.queuedAt, updatedAt: item.queuedAt, attempts: 1, payloadHash: 'other', failureNotified: false,
        result: { content: [{ type: 'text', text: 'refused' }] },
      });
    });
    const before = store.get();
    expect(reads.ownedSender('other', item.id)).toBeUndefined();
    expect(reads.ownedSender('sender', 'other')).toBeUndefined();
    expect(reads.receiver('peer/2')).toBeUndefined();
    expect(reads.waitingFor('other')).toEqual([]);
    expect(reads.keyedCallId('key')).toBe(item.id); // First match wins, including a legacy call ID.
    expect(reads.keyedCallId(item.id)).toBe(item.id);
    expect(reads.keyedCallId('missing')).toBeUndefined();
    expect(reads.hasWaiting('other')).toBe(false);
    expect(reads.hasWaiting(machine, deliveryLane(item.body))).toBe(true);
    expect(reads.hasWaiting(machine, deliveryLane({ ...item.body, to: 'other' }))).toBe(false);
    expect(reads.heldIssueTimes(machine)).toEqual([now]);
    expect(reads.heldIssueTimes('other')).toEqual([]);
    expect(reads.hasPendingFailures()).toBe(true);
    expect(reads.pendingFailures().map(r => r.callId)).toEqual(['key']);
    reads.pendingFailures()[0].result!.content.length = 0;
    reads.queued(item.id)!.body.args.message = 'changed';
    reads.nextWaiting(machine, new Set(), new Set())!.body.args.message = 'changed';
    reads.sender(item.id)!.context!.depth = 100;
    reads.ownedSender('sender', item.id)!.context!.depth = 100;
    reads.receiver('peer/1')!.result!.content.length = 0;
    reads.waitingFor(machine)[0].body.args.message = 'changed';
    expect(store.get()).toEqual(before);
    await store.clearForTesting();
    expect(reads.sender(item.id)).toBeUndefined();
    expect(reads.queued(item.id)).toBeUndefined();
    expect(reads.nextWaiting(machine, new Set(), new Set())).toBeUndefined();
    expect(reads.hasPendingFailures()).toBe(false);
    expect(reads.ownedSender('sender', item.id)).toBeUndefined();
    expect(reads.receiver('peer/1')).toBeUndefined();
    expect(reads.waitingFor(machine)).toEqual([]);
  });

  it('publishes neither a claim nor terminal receipt until the atomic write commits', async () => {
    const store = createAnnexDeliveryStore('commit.json');
    await store.update(() => {});
    const original = fs.promises.rename;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => { enter(); await gate; return original(from, to); });
    const saving = store.update((file) => { file.inbox.push(receipt(1, Date.now())); });
    try {
      await Promise.race([entered, saving.then(() => { throw new Error('write settled without reaching rename'); })]);
      expect(readDeliveries(store).receiver('peer/1')).toBeUndefined();
      expect(store.get().inbox).toHaveLength(0);
      expect(createAnnexDeliveryStore('commit.json').get().inbox).toHaveLength(0);
    } finally {
      release();
      await Promise.allSettled([saving]);
    }
    await saving;
    expect(readDeliveries(store).receiver('peer/1')).toMatchObject({ state: 'delivered' });
    expect(store.get().inbox).toHaveLength(1);
    expect(createAnnexDeliveryStore('commit.json').get().inbox).toHaveLength(1);
  });

  it('migrates the old persisted outbox in place without changing its call id or order', async () => {
    const queuedAt = new Date().toISOString();
    fs.writeFileSync(path.join(state.base, 'legacy.json'), JSON.stringify({ version: 1, items: ['first', 'second'].map((id) => ({
      id, machine: 'peer', queuedAt, body: { v: 1, callId: id, from: { agentId: 'sender', name: 'Sender' }, to: 'receiver', tool: 'send_message', args: { message: id } },
    })) }));
    const store = createAnnexDeliveryStore('legacy.json');
    expect(store.get().outbox.map((r) => r.id)).toEqual(['first', 'second']);
    expect(store.get().deliveries.map((r) => r.state)).toEqual(['queued', 'queued']);
    await store.update(() => {});
    expect(createAnnexDeliveryStore('legacy.json').get().deliveries.map((r) => r.callId)).toEqual(['first', 'second']);
  });

  it('retains all 10k unexpired dedupe receipts across inbox+deliveries and refuses admission rather than evicting one', async () => {
    const now = Date.now();
    const store = createAnnexDeliveryStore('bounded.json');
    const half = DELIVERY_MAX_RECORDS / 2;
    await store.update((file) => {
      file.inbox = Array.from({ length: half }, (_, i) => receipt(i, now));
      file.deliveries = Array.from({ length: half }, (_, i) => ({
        callId: `d-${i}`, callerId: 's', targetId: 't@m', tool: 'send_message', state: 'delivered',
        queuedAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), attempts: 1, payloadHash: 'h',
      }));
    }, now);
    await expect(store.update((file) => { file.inbox.push(receipt(DELIVERY_MAX_RECORDS, now)); }, now)).rejects.toMatchObject({ code: 'delivery_store_full' });
    const restarted = createAnnexDeliveryStore('bounded.json');
    expect(restarted.get().inbox).toHaveLength(half);
    expect(restarted.get().inbox[0].key).toBe('peer/0');
    await restarted.update((file) => { file.inbox.push(receipt(DELIVERY_MAX_RECORDS, now + DELIVERY_RETENTION_MS)); }, now + DELIVERY_RETENTION_MS);
    expect(restarted.get().inbox.map((r) => r.key)).toEqual([`peer/${DELIVERY_MAX_RECORDS}`]);
    expect(restarted.get().deliveries).toEqual([]);
  });

  it('admits only the actual persisted byte budget including in-flight outcome reserves and rejects oversized files on load', async () => {
    const now = Date.now();
    const filename = 'actual-persisted-budget.json';
    const filePath = path.join(state.base, filename);
    const store = createAnnexDeliveryStore(filename);
    const largeResult = { content: [{ type: 'text' as const, text: '' }] };
    largeResult.content[0].text = 'x'.repeat(65_530 - Buffer.byteLength(JSON.stringify(largeResult)));
    expect(Buffer.byteLength(JSON.stringify(largeResult))).toBeLessThanOrEqual(DELIVERY_MAX_RESULT_BYTES);
    const candidate: DeliveryFile = {
      version: 1, outbox: [], deliveries: [],
      inbox: Array.from({ length: 1020 }, (_, i) => ({ ...receipt(i, now), result: largeResult })),
    };
    const persistedBytes = () => Buffer.byteLength(JSON.stringify(candidate, null, 2));
    expect(Buffer.byteLength(JSON.stringify(candidate))).toBeLessThan(DELIVERY_MAX_BYTES);
    expect(persistedBytes()).toBeGreaterThan(DELIVERY_MAX_BYTES);
    try {
      await store.update((file) => { file.inbox.push(receipt(0, now)); }, now);
      const prior = fs.readFileSync(filePath);
      await expect(store.update((file) => { file.inbox = candidate.inbox; }, now)).rejects.toMatchObject({ code: 'delivery_store_full' });
      expect(fs.readFileSync(filePath).equals(prior)).toBe(true);
      expect(createAnnexDeliveryStore(filename).get().inbox).toHaveLength(1);

      while (persistedBytes() > DELIVERY_MAX_BYTES) candidate.inbox.pop();
      const padding = { ...receipt(2000, now), result: { content: [{ type: 'text' as const, text: '' }] } };
      candidate.inbox.push(padding);
      padding.result.content[0].text = 'x'.repeat(DELIVERY_MAX_BYTES - persistedBytes());
      expect(Buffer.byteLength(JSON.stringify(padding.result))).toBeLessThanOrEqual(DELIVERY_MAX_RESULT_BYTES);
      expect(persistedBytes()).toBe(DELIVERY_MAX_BYTES);
      await store.update((file) => { file.inbox = candidate.inbox; }, now);
      const atLimit = fs.readFileSync(filePath);
      expect(atLimit.byteLength).toBe(DELIVERY_MAX_BYTES);
      expect(createAnnexDeliveryStore(filename).get().inbox).toHaveLength(candidate.inbox.length);
      await expect(store.update((file) => {
        file.inbox[file.inbox.length - 1].result!.content[0].text += 'x';
      }, now)).rejects.toMatchObject({ code: 'delivery_store_full' });
      expect(fs.readFileSync(filePath).equals(atLimit)).toBe(true);
      expect(createAnnexDeliveryStore(filename).get().inbox).toHaveLength(candidate.inbox.length);

      // Oversized raw file on disk (> DELIVERY_MAX_BYTES) fails closed on load (in-place 1-byte append avoids rewriting 64 MiB).
      fs.appendFileSync(filePath, ' ');
      expect(() => createAnnexDeliveryStore(filename).get()).toThrow('durable delivery store is unreadable');
      fs.truncateSync(filePath, DELIVERY_MAX_BYTES);
    } finally { fs.rmSync(filePath, { force: true }); }
  }, 30_000); // serializes a ~64 MiB delivery store several times, durably writes it to real disk and re-reads it to check
});
