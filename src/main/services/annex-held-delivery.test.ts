import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const disk = vi.hoisted(() => ({ base: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => disk.base } }));
import { createAnnexDeliveryStore, deliveryHash, agentCallPayloadHash, type ReceiverDelivery, type DurableAgentCall } from './annex-delivery-store';
import { HeldAgentDeliveryQueue, HELD_MESSAGE_PER_AGENT, HELD_MESSAGE_PER_HOST, HELD_MESSAGE_TTL_MS, type HeldMessageHooks } from './annex-held-delivery';

const machine = Array(16).fill('ab').join(':');
let now: number, live: boolean, ready: boolean, source: 'allow' | 'refused' | 'unavailable';
let effects: string[];
let hooks: HeldMessageHooks;
let store: ReturnType<typeof createAnnexDeliveryStore>;
let queue: HeldAgentDeliveryQueue;
const epoch = { sender: 'original-source-pair', receiver: 'original-recipient-pair' };
function message(id: string, to = 'recipient', from = 'sender') {
  const body: DurableAgentCall = { v: 1, callId: id, from: { agentId: from, name: 'Sender' }, to, tool: 'send_message', args: { message: id, hold_if_sleeping: true }, epoch,
    heldMessage: { version: 1, issuedAt: new Date(now).toISOString() } };
  const key = `${machine}/${deliveryHash({ sender: epoch.receiver, receiver: epoch.sender })}/${id}`;
  const held: NonNullable<ReceiverDelivery['heldMessage']> = { version: 1, machine, body, target: { projectPath: '/saved', identity: 'original-saved-agent', namespace: 'original-project' }, authorityHash: deliveryHash('original-connection'), expiresAt: new Date(now + HELD_MESSAGE_TTL_MS).toISOString() };
  return { body, key, held };
}
const check = () => { if (!live) throw new Error('authority retired'); };
async function enqueue(id: string, to?: string, from?: string) { const m = message(id, to, from); await queue.enqueue(m.key, m.body, m.held, check); return m; }
beforeEach(() => {
  disk.base = fs.mkdtempSync(path.join(os.tmpdir(), 'held-agent-delivery-'));
  now = Date.now(); live = true; ready = false; source = 'allow'; effects = [];
  store = createAnnexDeliveryStore();
  hooks = { capture: () => check, ready: () => ready, authorize: vi.fn<HeldMessageHooks['authorize']>(async () => source),
    run: vi.fn<HeldMessageHooks['run']>(async (record, beforeInput) => { beforeInput(); effects.push(record.heldMessage.body.callId); return { content: [{ type: 'text', text: 'accepted by runtime' }] }; }) };
  queue = new HeldAgentDeliveryQueue(store, hooks, () => now);
});
afterEach(() => { vi.restoreAllMocks(); removeTestTempDirSync(disk.base); });

describe('receiver-owned held messages', () => {
  it('persists asleep, then delivers once after an ordinary wake, including duplicate submissions and restarts', async () => {
    const m = await enqueue('first');
    expect(m.body.callId).toBe('first');
    const admitted = await queue.enqueue(m.key, m.body, m.held, check);
    expect(admitted).toMatchObject({ key: m.key, state: 'retry_later', reason: 'sleeping_held' });
    expect(admitted.result?.isError).toBeUndefined();
    expect(JSON.parse(admitted.result!.content[0].text)).toMatchObject({ status: 'held', deliveryId: 'first' });
    const other = await enqueue('second', 'other-recipient');
    expect((await queue.enqueue(other.key, other.body, other.held, check)).key).toBe(other.key);
    await queue.drain(); expect(effects).toEqual([]);
    const reopened = createAnnexDeliveryStore();
    queue = new HeldAgentDeliveryQueue(reopened, hooks, () => now);
    await queue.enqueue(m.key, m.body, m.held, check);
    ready = true;
    await Promise.all([queue.drain(), queue.drain()]);
    await queue.enqueue(m.key, m.body, m.held, check);
    queue = new HeldAgentDeliveryQueue(createAnnexDeliveryStore(), hooks, () => now);
    await queue.drain();
    expect(effects).toEqual(['first', 'second']);
    expect(reopened.get().inbox[0]).toMatchObject({ state: 'delivered', reason: 'held_message_delivered' });
    expect(reopened.get().inbox[0].heldMessage).toBeUndefined();
    expect(reopened.get().inbox[0].runtimeQueueSession).toBeUndefined();
    if (process.platform !== 'win32') expect(fs.statSync(path.join(disk.base, 'annex-agent-outbox.json')).mode & 0o777).toBe(0o600);
  });

  it('retains only bounded state identity after input and removes it at the original hold deadline', async () => {
    const m1 = await enqueue('one');
    now += 10_000;
    const m2 = await enqueue('two', 'other');
    ready = true; await queue.drain();
    const saved = store.get().inbox[0];
    expect(saved.heldMessage).toBeUndefined();
    expect(saved.heldCall).toEqual({ callerId: 'sender', targetId: 'recipient', expiresAt: m1.held.expiresAt });
    expect(Object.keys(saved.heldCall!)).toEqual(['callerId', 'targetId', 'expiresAt']);
    // 1ms before m1's deadline: both heldCall identities remain.
    now = Date.parse(m1.held.expiresAt) - 1;
    await queue.drain();
    expect(createAnnexDeliveryStore().get().inbox.map(r => !!r.heldCall)).toEqual([true, true]);
    // At exact m1 deadline: only m1's heldCall is removed, m2's remains.
    now = Date.parse(m1.held.expiresAt);
    await queue.drain();
    expect(createAnnexDeliveryStore().get().inbox[0].heldCall).toBeUndefined();
    expect(createAnnexDeliveryStore().get().inbox[1].heldCall).toEqual({ callerId: 'sender', targetId: 'other', expiresAt: m2.held.expiresAt });
  });

  it('expires without waking or reading a grant, retaining an honest sender-visible disposition', async () => {
    const captureSpy = vi.spyOn(hooks, 'capture');
    await enqueue('expired'); now += HELD_MESSAGE_TTL_MS;
    await queue.drain();
    expect(effects).toEqual([]); expect(hooks.authorize).not.toHaveBeenCalled();
    expect(captureSpy).not.toHaveBeenCalled();
    expect(store.get().inbox[0]).toMatchObject({ state: 'refused', reason: 'held_message_expired', result: { isError: true } });
    expect(JSON.stringify(store.get().inbox[0].result)).toContain('Not delivered: expired.');
    expect(store.get().inbox[0].heldMessage).toBeUndefined();
    expect(store.get().inbox[0].heldCall).toBeUndefined();
  });

  it.each(['refused', 'unavailable'] as const)('rechecks sender Allow at delivery (%s)', async mode => {
    await enqueue('one'); ready = true; source = mode; await queue.drain();
    expect(effects).toEqual([]);
    const saved = store.get().inbox[0];
    expect(saved).toMatchObject({
      state: 'refused',
      reason: mode === 'refused' ? 'authorization_revoked' : 'held_source_unavailable',
      result: { isError: true },
    });
    expect(JSON.parse(saved.result!.content[0].text)).toMatchObject({
      status: 'not_delivered',
      reason: mode === 'refused'
        ? 'Not delivered: sender permission revoked.'
        : 'Not delivered: current sender authorization could not be confirmed.',
    });
    expect(saved.heldMessage).toBeUndefined();
    source = 'allow'; await queue.drain(); expect(effects).toEqual([]);
  });

  it('keeps an offline source unclaimed and pending, then checks its current grant after reconnect', async () => {
    await enqueue('offline'); ready = true;
    hooks.available = () => false;
    const updateSpy = vi.spyOn(store, 'update');
    await queue.drain(); expect(hooks.authorize).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(store.get().inbox[0].state).toBe('retry_later');
    hooks.available = () => true; await queue.drain(); expect(effects).toEqual(['offline']);
  });

  it('refuses a changed receiver pairing or connection while asleep, without input', async () => {
    await enqueue('one'); await enqueue('two');
    ready = true;
    hooks.capture = record => () => { if (record.heldMessage.body.callId === 'one') throw new Error('authority retired'); };
    await queue.drain();
    expect(effects).toEqual(['two']);
    expect(store.get().inbox[0]).toMatchObject({ state: 'refused', reason: 'authorization_revoked', result: { isError: true } });
  });

  it('cancels only the original peer’s exact held message and never delivers it', async () => {
    const m = await enqueue('one');
    expect(await queue.cancel(machine, 'missing-key', agentCallPayloadHash(m.body), check)).toBe('unknown');
    expect(await queue.cancel('other-peer', m.key, agentCallPayloadHash(m.body), check)).toBe('too_late');
    expect(await queue.cancel(machine, m.key, deliveryHash('wrong'), check)).toBe('unknown');
    expect(await queue.cancel(machine, m.key, agentCallPayloadHash(m.body), check)).toBe('cancelled');
    expect(store.get().inbox[0].result?.isError).toBeUndefined();
    expect(JSON.parse(store.get().inbox[0].result!.content[0].text)).toMatchObject({ status: 'cancelled', deliveryId: 'one' });
    expect(await queue.cancel(machine, m.key, agentCallPayloadHash(m.body), check)).toBe('cancelled');
    // A record refused for a different reason is not reported as sender-cancelled.
    const m2 = await enqueue('revoked', 'other');
    live = false; await queue.drain(); live = true;
    expect(await queue.cancel(machine, m2.key, agentCallPayloadHash(m2.body), check)).toBe('too_late');
    // Post-commit authority check on cancel: throw only after cancel has committed to store.
    const m3 = await enqueue('post-check', 'other2');
    await expect(queue.cancel(machine, m3.key, agentCallPayloadHash(m3.body), () => {
      if (store.get().inbox.find(r => r.key === m3.key)?.state === 'refused') throw new Error('post_cancel_retired');
    })).rejects.toThrow('post_cancel_retired');
    // Non-held retry_later record cannot be cancelled as a held message.
    await store.update(file => {
      file.inbox.push({ key: 'non-held-retry', payloadHash: deliveryHash('nhr'), createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), state: 'retry_later' });
    }, now);
    expect(await queue.cancel(machine, 'non-held-retry', deliveryHash('nhr'), check)).toBe('too_late');
    ready = true; await queue.drain(); expect(effects).toEqual([]);
    expect(store.get().inbox[0].heldMessage).toBeUndefined();
  });

  it('serializes concurrent admissions at the per-recipient cap without dropping older messages', async () => {
    const outcomes = await Promise.allSettled(Array.from({ length: 21 }, (_, i) => enqueue(`m${i}`)));
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(20);
    expect(outcomes[20]).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: 'held_message_capacity' }) });
    expect(store.get().inbox.map(record => record.heldMessage?.body.callId)).toEqual(Array.from({ length: 20 }, (_, i) => `m${i}`));
  }, 30_000);

  it('refuses over the host cap even across different recipients', async () => {
    // Each admission is a durable save of the whole growing store, so the production cap of 200 cost
    // ~30s on hosted Windows. A smaller injected host cap runs the same check, still above the per-recipient cap.
    expect(HELD_MESSAGE_PER_HOST).toBe(200);
    const perHost = HELD_MESSAGE_PER_AGENT + 5;
    queue = new HeldAgentDeliveryQueue(store, hooks, () => now, perHost);
    for (let i = 0; i < perHost; i++) await enqueue(`m${i}`, `recipient${i}`);
    await expect(enqueue('over', 'another')).rejects.toThrow('held_message_capacity');
    expect(store.get().inbox).toHaveLength(perHost);
  }, 30_000);

  it('keeps each sender/recipient lane ordered while an independent lane proceeds', async () => {
    await enqueue('one'); await enqueue('two'); await enqueue('independent', 'other'); ready = true;
    hooks.available = record => record.heldMessage.body.callId !== 'one';
    await queue.drain(); expect(effects).toEqual(['independent']);
    hooks.available = () => true; await queue.drain(); expect(effects).toEqual(['independent', 'one', 'two']);
  });

  it('never replays uncertain acceptance, including a crash after the durable claim', async () => {
    const m = await enqueue('one');
    await enqueue('two', 'other');
    await store.update(file => {
      file.inbox[0].state = 'claimed';
      file.inbox.push({ key: 'non-held-claimed', payloadHash: deliveryHash('nhc'), createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), state: 'claimed' });
    });
    ready = true; queue = new HeldAgentDeliveryQueue(createAnnexDeliveryStore(), hooks, () => now);
    await queue.drain();
    await queue.enqueue(m.key, m.body, m.held, check); await queue.drain();
    expect(effects).toEqual(['two']);
    const inbox = createAnnexDeliveryStore().get().inbox;
    expect(inbox[0]).toMatchObject({ state: 'indeterminate', reason: 'held_delivery_unconfirmed', result: { isError: true } });
    expect(JSON.parse(inbox[0].result!.content[0].text)).toMatchObject({ status: 'unknown', deliveryId: 'one' });
    expect(inbox.find(r => r.key === 'non-held-claimed')!.state).toBe('claimed');
  });

  it('retains authority at native temp fsync and pre-rename admission', async () => {
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const file = await open(...args); const sync = file.sync.bind(file);
      file.sync = async () => { await sync(); live = false; };
      return file;
    });
    await expect(enqueue('one')).rejects.toThrow('authority retired');
    expect(createAnnexDeliveryStore().get().inbox).toEqual([]);
  });

  it('stops revoked input after source authorization yielded, and later independent work is not wedged', async () => {
    await enqueue('one'); ready = true;
    let stateDuringAuth: string | undefined;
    hooks.authorize = async () => { stateDuringAuth = store.get().inbox[0].state; live = false; return 'allow'; };
    await queue.drain(); await queue.drain(); expect(effects).toEqual([]);
    expect(stateDuringAuth).toBe('claimed');
    const saved = store.get().inbox[0];
    expect(saved).toMatchObject({ state: 'refused', reason: 'authorization_revoked', result: { isError: true } });
    expect(JSON.parse(saved.result!.content[0].text)).toMatchObject({ status: 'not_delivered', reason: 'Not delivered: authorization revoked.' });
    live = true; hooks.authorize = async () => 'allow';
    await enqueue('later'); await queue.drain(); expect(effects).toEqual(['later']);
  });

  it('rechecks authority after waiting behind an earlier native commit', async () => {
    let release!: () => void, reached!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { reached = resolve; });
    const earlier = store.update(() => {}, now, { prepare: async () => { reached(); await blocked; }, check: () => {} });
    await entered;
    const admitted = enqueue('queued');
    live = false; release();
    await earlier;
    await expect(admitted).rejects.toThrow('authority retired');
    expect(createAnnexDeliveryStore().get().inbox).toEqual([]);
  });

  it('retains a live claim until acceptance settles and never runs it twice', async () => {
    const m = await enqueue('pending'); ready = true;
    let release!: () => void, reached!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { reached = resolve; });
    hooks.run = vi.fn(async (record, beforeInput) => { reached(); await blocked; beforeInput(); effects.push(record.heldMessage.body.callId); return { content: [] }; });
    const draining = queue.drain(); await entered;
    expect(queue.isInFlight(m.key)).toBe(true);
    expect(await queue.cancel(machine, m.key, agentCallPayloadHash(m.body), check)).toBe('too_late');
    const second = queue.drain(); release(); await Promise.all([draining, second]);
    expect(effects).toEqual(['pending']); expect(hooks.run).toHaveBeenCalledTimes(1);
    expect(queue.isInFlight(m.key)).toBe(false);
    expect(createAnnexDeliveryStore().get().inbox[0].heldMessage).toBeUndefined();
  });

  it('rejects idempotency conflicts, invalid held payloads, and counts claimed holds toward capacity', async () => {
    // Pre-update authority check fails fast without touching the store.
    const updateSpy = vi.spyOn(store, 'update');
    live = false;
    await expect(enqueue('unauth')).rejects.toThrow('authority retired');
    expect(updateSpy).not.toHaveBeenCalled();
    live = true;
    updateSpy.mockRestore();

    // Idempotency conflict: same key with different payload.
    const m = await enqueue('idem');
    const tampered = { ...m.body, args: { ...m.body.args, message: 'tampered' } };
    await expect(queue.enqueue(m.key, tampered, { ...m.held, body: tampered }, check)).rejects.toThrow('idempotency_conflict');

    // Post-commit authority check on enqueue: throw only after record has committed to store.
    const postM = message('post-enqueue', 'other');
    await expect(queue.enqueue(postM.key, postM.body, postM.held, () => {
      if (store.get().inbox.some(r => r.key === postM.key)) throw new Error('post_enqueue_retired');
    })).rejects.toThrow('post_enqueue_retired');

    // All invalid_held_message admission guards + exact 512 KiB boundary.
    const valid = (id: string) => message(id, 'val-target');
    const invalidCases: Array<() => ReturnType<typeof message>> = [
      () => { const x = valid('bad-ver'); x.held = { ...x.held, version: 2 as 1 }; return x; },
      () => { const x = valid('bad-tool'); x.body.tool = 'wake_agent'; return x; },
      () => { const x = valid('no-intent'); delete x.body.heldMessage; return x; },
      () => { const x = valid('has-group'); x.body.group = { version: 1, id: 'g1', createdAt: new Date(now).toISOString(), host: machine }; return x; },
      () => { const x = valid('has-wake'); x.body.wake = { version: 1, issuedAt: new Date(now).toISOString() }; return x; },
      () => { const x = valid('too-big'); x.body.args.message = 'x'.repeat(512 * 1024); return x; },
      () => { const x = valid('no-flag'); x.body.args.hold_if_sleeping = false; return x; },
      () => { const x = valid('non-str'); x.body.args.message = 42; return x; },
      () => { const x = valid('empty-msg'); x.body.args.message = ''; return x; },
      () => { const x = valid('bad-date'); x.held.expiresAt = 'not-a-date'; return x; },
      () => { const x = valid('at-now'); x.held.expiresAt = new Date(now).toISOString(); return x; },
      () => { const x = valid('over-ttl'); x.held.expiresAt = new Date(now + HELD_MESSAGE_TTL_MS + 1).toISOString(); return x; },
    ];
    for (const make of invalidCases) {
      const x = make();
      await expect(queue.enqueue(x.key, x.body, x.held, check)).rejects.toThrow('invalid_held_message');
    }
    // Exact 512 KiB body boundary is admitted.
    const exactMax = valid('exact-512k');
    const overhead = Buffer.byteLength(JSON.stringify({ ...exactMax.body, args: { ...exactMax.body.args, message: '' } }));
    exactMax.body.args.message = 'a'.repeat(512 * 1024 - overhead);
    exactMax.held.body = exactMax.body;
    expect(Buffer.byteLength(JSON.stringify(exactMax.body))).toBe(512 * 1024);
    await expect(queue.enqueue(exactMax.key, exactMax.body, exactMax.held, check)).resolves.toMatchObject({ key: exactMax.key });

    // Capacity counts claimed + retry_later holds, ignores non-held and settled records.
    const capStore = createAnnexDeliveryStore('cap-claimed.json');
    const capQueue = new HeldAgentDeliveryQueue(capStore, hooks, () => now, 2);
    await capStore.update(file => {
      file.inbox.push(
        { key: 'non-held', payloadHash: deliveryHash('nh'), createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), state: 'retry_later' },
        { key: 'settled', payloadHash: deliveryHash('st'), createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), state: 'delivered' },
      );
    }, now);
    const c1 = message('c1', 'r1');
    const c2 = message('c2', 'r2');
    const c3 = message('c3', 'r3');
    await capQueue.enqueue(c1.key, c1.body, c1.held, check);
    await capStore.update(file => { file.inbox.find(r => r.key === c1.key)!.state = 'claimed'; }, now);
    await capQueue.enqueue(c2.key, c2.body, c2.held, check);
    await expect(capQueue.enqueue(c3.key, c3.body, c3.held, check)).rejects.toThrow('held_message_capacity');
  });

  it('classifies runtime outcomes: runtime_queued session, target_not_ready release, refusal, and error/throw indeterminacy', async () => {
    hooks.runtimeQueueSession = 'runtime-sess-1';
    ready = true;

    // 1. Delivered with runtime_queued records runtimeQueueSession; ordinary delivered does not.
    const mQueued = await enqueue('rt-queued', 't1');
    const mPlain = await enqueue('rt-plain', 't1b');
    hooks.run = vi.fn<HeldMessageHooks['run']>(async (rec) => rec.heldMessage.body.callId === 'rt-queued'
      ? { content: [{ type: 'text', text: 'queued' }], annexDelivery: { state: 'delivered', reason: 'runtime_queued' } }
      : { content: [{ type: 'text', text: 'ok' }] });
    await queue.drain();
    expect(store.get().inbox.find(r => r.key === mQueued.key)).toMatchObject({
      state: 'delivered', reason: 'runtime_queued', runtimeQueueSession: 'runtime-sess-1',
    });
    expect(store.get().inbox.find(r => r.key === mPlain.key)!.runtimeQueueSession).toBeUndefined();

    // 2. Refused (even with reason runtime_queued) never sets runtimeQueueSession, regardless of isError.
    const mRefused = await enqueue('rt-refused', 't2');
    hooks.run = vi.fn<HeldMessageHooks['run']>(async () => ({ content: [{ type: 'text', text: 'denied' }], annexDelivery: { state: 'refused', reason: 'runtime_queued' } }));
    await queue.drain();
    const savedRefused = store.get().inbox.find(r => r.key === mRefused.key)!;
    expect(savedRefused).toMatchObject({ state: 'refused', reason: 'runtime_queued' });
    expect(savedRefused.runtimeQueueSession).toBeUndefined();

    // 3. isError without annexDelivery, and isError contradicting delivered, both settle indeterminate.
    const mErr = await enqueue('rt-err', 't3');
    const mErrDelivered = await enqueue('rt-err-deliv', 't4');
    hooks.run = vi.fn<HeldMessageHooks['run']>(async (rec) => rec.heldMessage.body.callId === 'rt-err'
      ? { content: [{ type: 'text', text: 'boom' }], isError: true }
      : { content: [{ type: 'text', text: 'boom' }], isError: true, annexDelivery: { state: 'delivered' } });
    await queue.drain();
    expect(store.get().inbox.find(r => r.key === mErr.key)).toMatchObject({ state: 'indeterminate', reason: 'held_delivery_unconfirmed' });
    expect(store.get().inbox.find(r => r.key === mErrDelivered.key)).toMatchObject({ state: 'indeterminate', reason: 'held_delivery_unconfirmed' });

    // 4. retry_later with target_not_ready releases claim back to retry_later/sleeping_held and blocks lane.
    const mRetry1 = await enqueue('retry-1', 't5');
    const mRetry2 = await enqueue('retry-2', 't5');
    let attempts = 0;
    hooks.run = vi.fn<HeldMessageHooks['run']>(async (rec) => {
      attempts++;
      if (rec.heldMessage.body.callId === 'retry-1' && attempts === 1) {
        return { content: [{ type: 'text', text: 'not ready' }], annexDelivery: { state: 'retry_later', reason: 'target_not_ready' } };
      }
      effects.push(rec.heldMessage.body.callId);
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    await queue.drain();
    expect(effects).toEqual([]);
    expect(store.get().inbox.find(r => r.key === mRetry1.key)).toMatchObject({ state: 'retry_later', reason: 'sleeping_held' });
    expect(store.get().inbox.find(r => r.key === mRetry1.key)!.heldMessage).toBeDefined();
    expect(store.get().inbox.find(r => r.key === mRetry2.key)).toMatchObject({ state: 'retry_later' });
    await queue.drain();
    expect(effects).toEqual(['retry-1', 'retry-2']);

    // 5. retry_later with any reason other than target_not_ready settles indeterminate instead of releasing.
    const mBadRetry = await enqueue('bad-retry', 't6');
    hooks.run = vi.fn<HeldMessageHooks['run']>(async () => ({ content: [{ type: 'text', text: 'no' }], annexDelivery: { state: 'retry_later', reason: 'busy_other' } }));
    await queue.drain();
    expect(store.get().inbox.find(r => r.key === mBadRetry.key)).toMatchObject({ state: 'indeterminate', reason: 'held_delivery_unconfirmed' });

    // 6. Exception after started=true settles indeterminate with status=unknown, isError=true, and blocks lane.
    const mThrow1 = await enqueue('throw-1', 't7');
    const mThrow2 = await enqueue('throw-2', 't7');
    hooks.run = vi.fn<HeldMessageHooks['run']>(async (rec) => {
      if (rec.heldMessage.body.callId === 'throw-1') throw new Error('transport_dropped');
      effects.push(rec.heldMessage.body.callId);
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    await queue.drain();
    const savedThrow1 = store.get().inbox.find(r => r.key === mThrow1.key)!;
    expect(savedThrow1).toMatchObject({ state: 'indeterminate', reason: 'held_delivery_unconfirmed', result: { isError: true } });
    expect(JSON.parse(savedThrow1.result!.content[0].text)).toMatchObject({
      status: 'unknown', deliveryId: 'throw-1', reason: 'Input acceptance is unknown; this message will not be retried.',
    });
    expect(effects).not.toContain('throw-2');
    expect(store.get().inbox.find(r => r.key === mThrow2.key)).toMatchObject({ state: 'retry_later' });
  });

  it('handles expiry during authorization, mid-claim races, coalesced drainAgain, and dispose retirement', async () => {
    ready = true;

    // 1. Message expires at exact deadline while awaiting authorize -> refused/held_message_expired.
    const mExp = await enqueue('exp-mid-auth', 'e1');
    hooks.authorize = vi.fn<HeldMessageHooks['authorize']>(async () => { now = Date.parse(mExp.held.expiresAt); return 'allow'; });
    await queue.drain();
    const savedExp = store.get().inbox.find(r => r.key === mExp.key)!;
    expect(savedExp).toMatchObject({ state: 'refused', reason: 'held_message_expired', result: { isError: true } });
    expect(JSON.parse(savedExp.result!.content[0].text)).toMatchObject({ status: 'not_delivered', reason: 'Not delivered: expired.' });

    // 2. Mid-claim races: readiness flip, availability flip, pre-claim cancellation, and pre-claim throw.
    hooks.authorize = vi.fn<HeldMessageHooks['authorize']>(async () => 'allow');
    const mRace1 = await enqueue('race-1', 'r1');
    const mRace2 = await enqueue('race-2', 'r1');
    let readyChecks = 0;
    // Outer check (1) returns true, inside-lock check (2) returns false, later check for race-2 returns true -> lane must stay blocked.
    hooks.ready = target => target !== 'r1' || (++readyChecks !== 2);
    await queue.drain();
    expect(hooks.authorize).not.toHaveBeenCalled();
    expect(store.get().inbox.find(r => r.key === mRace1.key)).toMatchObject({ state: 'retry_later' });
    expect(store.get().inbox.find(r => r.key === mRace2.key)).toMatchObject({ state: 'retry_later' });
    hooks.ready = () => ready;

    // Availability flips false inside lock.
    const mAvail = await enqueue('avail-race', 'r-avail');
    let availChecks = 0;
    hooks.available = rec => rec.heldMessage.body.callId !== 'avail-race' || (++availChecks !== 2);
    await queue.drain();
    expect(store.get().inbox.find(r => r.key === mAvail.key)).toMatchObject({ state: 'retry_later' });
    hooks.available = undefined;

    // Cancelled before claim lock runs -> must not claim or call authorize.
    const mCancelRace = await enqueue('cancel-race', 'r-cancel');
    let releaseLock!: () => void, lockEntered!: () => void;
    const lockGate = new Promise<void>(r => { releaseLock = r; });
    const lockHit = new Promise<void>(r => { lockEntered = r; });
    const blocker = store.update(() => {}, now, { prepare: async () => { lockEntered(); await lockGate; }, check: () => {} });
    await lockHit;
    const drainDuringCancel = queue.drain();
    // Queue a cancel directly after blocker by cancelling before drain's update runs? Even simpler: mutate saved inside capture hook!
    releaseLock(); await blocker; await drainDuringCancel;
    const mCancel2 = await enqueue('cancel-in-capture', 'r-cancel2');
    const origCapture = hooks.capture;
    let cancelPromise: Promise<unknown> | undefined;
    hooks.capture = rec => {
      if (rec.heldMessage.body.callId === 'cancel-in-capture') {
        cancelPromise = queue.cancel(machine, mCancel2.key, agentCallPayloadHash(mCancel2.body), check);
      }
      return origCapture(rec);
    };
    hooks.authorize = vi.fn<HeldMessageHooks['authorize']>(async () => 'allow');
    await queue.drain();
    await cancelPromise;
    expect(hooks.authorize).not.toHaveBeenCalled();
    expect(store.get().inbox.find(r => r.key === mCancel2.key)).toMatchObject({ state: 'refused', reason: 'sender_cancelled' });
    expect(store.get().inbox.find(r => r.key === mCancelRace.key)).toMatchObject({ state: 'delivered' });
    hooks.capture = origCapture;

    // If authority fails inside claim before claimed=true commits, record stays retry_later (unsettled).
    const mPreFail = await enqueue('pre-claim-fail', 'r-prefail');
    let checkCalls = 0;
    hooks.capture = rec => () => {
      if (rec.heldMessage.body.callId === 'pre-claim-fail' && ++checkCalls === 2) throw new Error('transient_preclaim');
    };
    await queue.drain();
    expect(store.get().inbox.find(r => r.key === mPreFail.key)).toMatchObject({ state: 'retry_later' });
    hooks.capture = origCapture;

    // 3. Coalesced drainAgain: enqueueing and draining while an earlier drain is running executes a second pass.
    let release!: () => void, reached!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { reached = resolve; });
    hooks.run = vi.fn<HeldMessageHooks['run']>(async (rec, beforeInput) => {
      if (rec.heldMessage.body.callId === 'coalesce-1') { reached(); await blocked; }
      beforeInput();
      effects.push(rec.heldMessage.body.callId);
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    const mC1 = await enqueue('coalesce-1', 'c1');
    const d1 = queue.drain();
    await entered;
    const mC2 = await enqueue('coalesce-2', 'c2');
    const d2 = queue.drain();
    expect(d2).toBe(d1);
    release();
    await d1;
    expect(effects).toContain('coalesce-1');
    expect(effects).toContain('coalesce-2');
    expect(store.get().inbox.find(r => r.key === mC1.key)).toMatchObject({ state: 'delivered' });
    expect(store.get().inbox.find(r => r.key === mC2.key)).toMatchObject({ state: 'delivered' });

    // 4. dispose() retires inFlight reporting, rejects in-progress current(), halts drain loop, and makes drain() a no-op.
    let releaseDisp!: () => void, reachedDisp!: () => void;
    const blockedDisp = new Promise<void>(resolve => { releaseDisp = resolve; });
    const enteredDisp = new Promise<void>(resolve => { reachedDisp = resolve; });
    let beforeInputErr: unknown;
    const captureSpy = vi.spyOn(hooks, 'capture');
    hooks.run = vi.fn<HeldMessageHooks['run']>(async (rec, beforeInput) => {
      if (rec.heldMessage.body.callId === 'disp-1') {
        reachedDisp(); await blockedDisp;
        try { beforeInput(); } catch (e) { beforeInputErr = e; throw e; }
      }
      effects.push(rec.heldMessage.body.callId);
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    const mD1 = await enqueue('disp-1', 'd1');
    const mD2 = await enqueue('disp-2', 'd2');
    const drainingDisp = queue.drain();
    await enteredDisp;
    captureSpy.mockClear();
    expect(queue.isInFlight(mD1.key)).toBe(true);
    queue.dispose();
    expect(queue.isInFlight(mD1.key)).toBe(false);
    releaseDisp();
    await drainingDisp;
    expect(beforeInputErr).toMatchObject({ message: 'held_delivery_service_retired' });
    expect(captureSpy).not.toHaveBeenCalled();
    expect(effects).not.toContain('disp-2');
    expect(store.get().inbox.find(r => r.key === mD2.key)).toMatchObject({ state: 'retry_later' });
    // Subsequent drain on disposed queue is a no-op (never inspects store).
    const getSpy = vi.spyOn(store, 'get');
    await queue.drain();
    expect(getSpy).not.toHaveBeenCalled();
  });
});
