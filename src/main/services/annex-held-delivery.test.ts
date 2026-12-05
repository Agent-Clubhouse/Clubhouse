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
  hooks = { capture: () => check, ready: () => ready, authorize: vi.fn(async () => source),
    run: vi.fn(async (record, beforeInput) => { beforeInput(); effects.push(record.heldMessage.body.callId); return { content: [{ type: 'text', text: 'accepted by runtime' }] }; }) };
  queue = new HeldAgentDeliveryQueue(store, hooks, () => now);
});
afterEach(() => { vi.restoreAllMocks(); removeTestTempDirSync(disk.base); });

describe('receiver-owned held messages', () => {
  it('persists asleep, then delivers once after an ordinary wake, including duplicate submissions and restarts', async () => {
    const m = await enqueue('first');
    await queue.drain(); expect(effects).toEqual([]);
    const reopened = createAnnexDeliveryStore();
    queue = new HeldAgentDeliveryQueue(reopened, hooks, () => now);
    await queue.enqueue(m.key, m.body, m.held, check);
    ready = true;
    await Promise.all([queue.drain(), queue.drain()]);
    await queue.enqueue(m.key, m.body, m.held, check);
    queue = new HeldAgentDeliveryQueue(createAnnexDeliveryStore(), hooks, () => now);
    await queue.drain();
    expect(effects).toEqual(['first']);
    expect(reopened.get().inbox[0]).toMatchObject({ state: 'delivered' });
    expect(reopened.get().inbox[0].heldMessage).toBeUndefined();
    if (process.platform !== 'win32') expect(fs.statSync(path.join(disk.base, 'annex-agent-outbox.json')).mode & 0o777).toBe(0o600);
  });

  it('retains only bounded state identity after input and removes it at the original hold deadline', async () => {
    const m = await enqueue('one'); ready = true; await queue.drain();
    const saved = store.get().inbox[0];
    expect(saved.heldMessage).toBeUndefined();
    expect(saved.heldCall).toEqual({ callerId: 'sender', targetId: 'recipient', expiresAt: m.held.expiresAt });
    expect(Object.keys(saved.heldCall!)).toEqual(['callerId', 'targetId', 'expiresAt']);
    now += HELD_MESSAGE_TTL_MS;
    await queue.drain();
    expect(createAnnexDeliveryStore().get().inbox[0].heldCall).toBeUndefined();
  });

  it('expires without waking or reading a grant, retaining an honest sender-visible disposition', async () => {
    await enqueue('expired'); now += HELD_MESSAGE_TTL_MS;
    await queue.drain();
    expect(effects).toEqual([]); expect(hooks.authorize).not.toHaveBeenCalled();
    expect(store.get().inbox[0]).toMatchObject({ state: 'refused', reason: 'held_message_expired', result: { isError: true } });
    expect(JSON.stringify(store.get().inbox[0].result)).toContain('Not delivered: expired.');
    expect(store.get().inbox[0].heldMessage).toBeUndefined();
    expect(store.get().inbox[0].heldCall).toBeUndefined();
  });

  it.each(['refused', 'unavailable'] as const)('rechecks sender Allow at delivery (%s)', async mode => {
    await enqueue('one'); ready = true; source = mode; await queue.drain();
    expect(effects).toEqual([]);
    expect(store.get().inbox[0].state).toBe('refused');
    expect(store.get().inbox[0].heldMessage).toBeUndefined();
    source = 'allow'; await queue.drain(); expect(effects).toEqual([]);
  });

  it('keeps an offline source unclaimed and pending, then checks its current grant after reconnect', async () => {
    await enqueue('offline'); ready = true;
    hooks.available = () => false;
    await queue.drain(); expect(hooks.authorize).not.toHaveBeenCalled();
    expect(store.get().inbox[0].state).toBe('retry_later');
    hooks.available = () => true; await queue.drain(); expect(effects).toEqual(['offline']);
  });

  it('refuses a changed receiver pairing or connection while asleep, without input', async () => {
    await enqueue('one'); live = false; await queue.drain();
    expect(effects).toEqual([]);
    expect(store.get().inbox[0]).toMatchObject({ state: 'refused', reason: 'authorization_revoked' });
  });

  it('cancels only the original peer’s exact held message and never delivers it', async () => {
    const m = await enqueue('one');
    expect(await queue.cancel('other-peer', m.key, agentCallPayloadHash(m.body), check)).toBe('too_late');
    expect(await queue.cancel(machine, m.key, deliveryHash('wrong'), check)).toBe('unknown');
    expect(await queue.cancel(machine, m.key, agentCallPayloadHash(m.body), check)).toBe('cancelled');
    expect(await queue.cancel(machine, m.key, agentCallPayloadHash(m.body), check)).toBe('cancelled');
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
    await store.update(file => { file.inbox[0].state = 'claimed'; });
    ready = true; queue = new HeldAgentDeliveryQueue(createAnnexDeliveryStore(), hooks, () => now);
    await queue.drain();
    await queue.enqueue(m.key, m.body, m.held, check); await queue.drain();
    expect(effects).toEqual([]);
    expect(createAnnexDeliveryStore().get().inbox[0]).toMatchObject({ state: 'indeterminate', reason: 'held_delivery_unconfirmed' });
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
    hooks.authorize = async () => { live = false; return 'allow'; };
    await queue.drain(); await queue.drain(); expect(effects).toEqual([]);
    expect(store.get().inbox[0].state).toBe('refused');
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
});
