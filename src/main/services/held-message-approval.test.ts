import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const disk = vi.hoisted(() => ({ base: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => disk.base } }));
vi.mock('./read-only-agent-target-witness', () => ({ readReadOnlyLaunchAgentPrimary: () => ({ rootNamespace: 'namespace', raw: [{ id: 'sender', parentAgentId: 'parent' }] }) }));
import { createAnnexDeliveryStore, deliveryHash, type AnnexDeliveryStore } from './annex-delivery-store';
import { consumeHeldMessageApproval, heldMessageApprovalFactory, heldMessageApprovalMatches, validHeldMessageApprovalFields, type HeldApprovalOutboxItem } from './held-message-approval';
import { HeldAgentDeliveryQueue, HELD_MESSAGE_TTL_MS } from './annex-held-delivery';
import type { Grant } from '../../shared/agent-grants';

const machine = Array(16).fill('ab').join(':');
let store: AnnexDeliveryStore, live: boolean;
const grants: Grant[] = [{ action: 'agent.message', target: { kind: 'connected' }, mode: 'ask' }];
const policy = () => ({ grants, revision: 'original-revision', connection: { link: { createdAt: 'original' }, disabledTools: [] } });
const current = () => { if (!live) throw new Error('authority retired'); };
function message(): HeldApprovalOutboxItem {
  const issuedAt = new Date().toISOString();
  return { id: 'held-original', machine, queuedAt: issuedAt, heldSender: { projectPath: '/saved', identity: 'sender-identity', namespace: 'namespace' },
    body: { v: 1, callId: 'held-original', from: { agentId: 'sender', name: 'Sender' }, to: 'recipient', tool: 'send_message',
      args: { message: 'Exact message', hold_if_sleeping: true }, epoch: { sender: 'original-sender-pair', receiver: 'original-recipient-pair' }, heldMessage: { version: 1, issuedAt } } };
}
function factory(item = message(), context = 'exact-private-scope') {
  return heldMessageApprovalFactory({ approval: { requestId: 'human-answer', scope: { context, asks: [{ action: 'agent.message', where: 'connected' }] } },
    context: 'exact-private-scope', callerId: 'sender', projectPath: '/saved', targetId: `recipient@${machine}`, args: item.body.args,
    current: () => live, policy: async () => policy() });
}
async function admit() {
  const item = message(), make = await factory(item); item.heldApprovalReceipt = make(item);
  await store.update(file => { file.outbox.push(item); }); return item;
}
beforeEach(() => {
  disk.base = fs.mkdtempSync(path.join(os.tmpdir(), 'held-approval-')); live = true; store = createAnnexDeliveryStore();
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); fs.rmSync(disk.base, { recursive: true, force: true }); });

describe('private exact-intent held approval receipts', () => {
  it('persists through restart in the existing owner-only store, without scope text or message copies', async () => {
    const item = await admit();
    const saved = createAnnexDeliveryStore().get().outbox[0] as HeldApprovalOutboxItem;
    expect(heldMessageApprovalMatches(saved, policy())).toBe(true);
    expect(saved.heldApprovalReceipt).toEqual(item.heldApprovalReceipt);
    expect(JSON.stringify(saved.heldApprovalReceipt)).not.toMatch(/Exact message|exact-private-scope|human-answer/);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(disk.base, 'annex-agent-outbox.json')).mode & 0o777).toBe(0o600);
  });
  it.each(['target', 'content', 'call', 'policy', 'revision', 'connection', 'pairing', 'sender'] as const)('refuses a changed %s binding', async field => {
    const item = await admit(), changed = structuredClone(item), p = structuredClone(policy());
    if (field === 'target') changed.body.to = 'other';
    if (field === 'content') changed.body.args.message = 'Other';
    if (field === 'call') { changed.id = 'other'; changed.body.callId = 'other'; }
    if (field === 'policy') p.grants = [{ action: 'agent.message', target: { kind: 'connected' }, mode: 'allow' }];
    if (field === 'revision') p.revision = 'revoke-then-restore';
    if (field === 'connection') p.connection.link.createdAt = 'recreated';
    if (field === 'pairing') changed.body.epoch!.sender = 'repaired';
    if (field === 'sender') changed.heldSender!.identity = 'recreated';
    expect(heldMessageApprovalMatches(changed, p)).toBe(false);
  });
  it('consumes atomically exactly once under duplicated concurrent callbacks and after restart', async () => {
    const item = await admit();
    expect(await Promise.all([consumeHeldMessageApproval(store, item, current), consumeHeldMessageApproval(store, item, current)])).toEqual([true, false]);
    const reopened = createAnnexDeliveryStore(), spent = reopened.get().outbox[0] as HeldApprovalOutboxItem;
    expect(spent.heldApprovalReceipt).toBeUndefined(); expect(spent.heldApprovalSpent).toBe(true);
    expect(heldMessageApprovalMatches(spent, policy())).toBe(false);
    expect(await consumeHeldMessageApproval(reopened, item, current)).toBe(false);
  });
  it('bounds local policy preparation outside the delivery lock while independent writes continue', async () => {
    vi.useFakeTimers();
    const item = message();
    const pending = heldMessageApprovalFactory({ approval: { requestId: 'human-answer', scope: { context: 'exact-private-scope', asks: [{ action: 'agent.message', where: 'connected' }] } },
      context: 'exact-private-scope', callerId: 'sender', projectPath: '/saved', targetId: `recipient@${machine}`, args: item.body.args,
      current: () => live, policy: () => new Promise(() => {}) });
    const refused = expect(pending).rejects.toThrow('held_approval_policy_unavailable');
    await store.update(() => {});
    expect(store.get().outbox).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000); await refused;
  });

  it('consumes once only after the receiver durable claim and delivers without another source callback', async () => {
    const item = await admit(), receiver = createAnnexDeliveryStore('held-receiver.json');
    let ready = false;
    const authorize = vi.fn(async () => {
      expect(receiver.get().inbox[0].state).toBe('claimed');
      return await consumeHeldMessageApproval(store, item, current) ? 'allow' as const : 'refused' as const;
    });
    const run = vi.fn(async (_record, beforeInput) => { beforeInput(); return { content: [{ type: 'text' as const, text: 'runtime accepted' }] }; });
    const queue = new HeldAgentDeliveryQueue(receiver, { capture: () => current, ready: () => ready, authorize, run });
    const key = `${machine}/${deliveryHash({ sender: item.body.epoch!.receiver, receiver: item.body.epoch!.sender })}/${item.id}`;
    await queue.enqueue(key, item.body, { version: 1, machine, body: item.body, target: { projectPath: '/target', identity: 'target', namespace: 'namespace' }, authorityHash: deliveryHash('connection'), expiresAt: new Date(Date.parse(item.body.heldMessage!.issuedAt) + HELD_MESSAGE_TTL_MS).toISOString() }, current);
    await queue.drain(); expect(authorize).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
    ready = true; await Promise.all([queue.drain(), queue.drain()]);
    expect(authorize).toHaveBeenCalledOnce(); expect(run).toHaveBeenCalledOnce();
    expect(receiver.get().inbox[0].state).toBe('delivered'); expect(store.get().outbox[0].heldApprovalReceipt).toBeUndefined();
    await queue.drain(); expect(run).toHaveBeenCalledOnce();
  });

  it('refuses expiry during native fsync before publishing a consumption', async () => {
    const item = await admit(), open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const file = await open(...args), sync = file.sync.bind(file);
      file.sync = async () => { await sync(); vi.spyOn(Date, 'now').mockReturnValue(Date.parse(item.heldApprovalReceipt!.expiresAt)); };
      return file;
    });
    await expect(consumeHeldMessageApproval(store, item, current)).rejects.toThrow('held_approval_expired');
    expect(store.get().outbox[0].heldApprovalSpent).toBeUndefined();
  });
  it('does not consume at a revoked commit boundary', async () => {
    const item = await admit(); live = false;
    await expect(consumeHeldMessageApproval(store, item, current)).rejects.toThrow('authority retired');
    expect(store.get().outbox[0]).toHaveProperty('heldApprovalReceipt');
  });
  it('refuses expired and cancelled receipts and cannot mint from a changed approval context', async () => {
    const item = await admit();
    vi.useFakeTimers(); vi.setSystemTime(Date.parse(item.heldApprovalReceipt!.expiresAt));
    expect(heldMessageApprovalMatches(item, policy())).toBe(false);
    expect(await consumeHeldMessageApproval(store, item, current)).toBe(false);
    vi.useRealTimers(); item.heldCancellation = true;
    expect(heldMessageApprovalMatches(item, policy())).toBe(false);
    await expect(factory(item, 'different-context')).rejects.toThrow('held_approval_changed');
  });
  it('factory is one-use and does not permit a target or argument substitution before durable admission', async () => {
    const item = message(), make = await factory(item);
    make(item); expect(() => make(item)).toThrow('held_approval_changed');
    const other = message(); other.body.args.message = 'Substituted';
    const otherFactory = await factory(item);
    expect(() => otherFactory(other)).toThrow('held_approval_changed');
  });
  it('validates storage shape and forbids a receipt plus a spent marker', async () => {
    const item = await admit(); expect(validHeldMessageApprovalFields(item)).toBe(true);
    expect(validHeldMessageApprovalFields({ ...item, heldApprovalSpent: true })).toBe(false);
    expect(validHeldMessageApprovalFields({ ...item, heldApprovalReceipt: { ...item.heldApprovalReceipt!, policyHash: deliveryHash('invalid') + 'extra' } })).toBe(false);
  });
});
