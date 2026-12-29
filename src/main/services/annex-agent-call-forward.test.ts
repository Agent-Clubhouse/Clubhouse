import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextFederationDepth } from '../../shared/dispatcher-federation-requests';
import { configCache, newCacheEntry } from './agent-config-cache';
import { forwardPreparedAgentCall as forward } from './annex-agent-call-forward';
import { limits, LOOP_LIMIT, LOOP_MESSAGE, pairKey } from './annex-agent-call-limits';
import { flushOutbox } from './annex-agent-call-outbox';
import { AGENT_CALL_MAX_BYTES } from './annex-agent-call-peers';
import { type AgentCallTransport, deliveries, nextLifecycle, runWith, service, useDeliveryStore } from './annex-agent-call-state';
import { type AnnexDeliveryStore, type DeliveryFile, deliveryHash } from './annex-delivery-store';
import { textResult } from './clubhouse-mcp/tool-result';
import type { McpToolResult } from './clubhouse-mcp/types';
import { setFederationLookup, setFederationRequestRouter } from './dispatcher-federation-policy';
import { heldAgentIdentityKey } from './held-agent-identity';

const env = vi.hoisted(() => ({
  self: Array(16).fill('aa').join(':'), machine: Array(16).fill('bb').join(':'),
  epoch: 'remote', member: true, pending: false, active: true, trust: true, direction: 1,
}));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: env.self }) }));
vi.mock('./annex-network-membership', () => ({ ownPairing: () => ({ id: 'local' }) }));
vi.mock('./annex-peers', () => ({
  trustOf: vi.fn(),
  listPeers: () => env.member ? [{ fingerprint: env.machine, pairingId: env.epoch, kind: 'desktop', role: 'member', networkPending: env.pending }] : [],
}));
vi.mock('./annex-remote-caller', () => ({ captureTrust: () => () => env.trust }));
vi.mock('./connection-grants-store', () => ({
  connectionAuthority: () => ({ revision: env.direction }), getConnectionDirection: () => ({}), connectionDirectionActive: () => env.active,
}));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: (id: string) => id === 'sender' ? { projectPath: 'project' } : undefined } }));
vi.mock('./agent-config-store', () => { throw new Error('Forwarding must not load disk-backed agent configuration'); });
vi.mock(import('./held-agent-identity'), async original => ({
  ...await original(), readHeldAgentIdentity: () => identity,
}));
vi.mock('./clubhouse-mcp/grant-check', () => ({
  isConfigurationReadTool: () => false, isRemoteDispatcherNewsTool: () => false,
  outgoingRemoteToolRefusal: (tool: string) => tool === 'blocked' ? 'Disabled by policy' : undefined,
}));
vi.mock('./pairing-bindings', () => ({ bindCreatedRecords: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./annex-agent-call-outbox', async importOriginal => ({
  ...await importOriginal<typeof import('./annex-agent-call-outbox')>(), flushOutbox: vi.fn(),
}));

const machine = env.machine, target = 'agent@' + machine;
const sender = { id: 'sender', name: 'Sender', color: 'blue', createdAt: 'original' };
const identity = { projectPath: 'project', identity: heldAgentIdentityKey(sender), namespace: 'ns' };
const self = env.self;
const initial = deliveries;
const post = vi.fn<AgentCallTransport['post']>();
const connected = vi.fn<AgentCallTransport['connected']>();
const transport: AgentCallTransport = { post, connected, machineName: () => 'Studio', onConnected: vi.fn(), supportsDurableDelivery: vi.fn() };
const undo: Array<() => void> = [];
const controller = () => undo.push(setFederationLookup((from, to) => ({ from, to, disabledTools: [], updatedAt: new Date(0).toISOString() })));
const parse = (answer: McpToolResult) => JSON.parse(answer.content[0].text);
const send = (tool: string, args: Record<string, unknown> = {}, authorize?: () => boolean) =>
  forward('sender', target, 'Agent', tool, args, undefined, undefined, undefined, undefined, undefined, authorize);
let afterCommit: (() => void) | undefined;

beforeEach(() => {
  Object.assign(env, { self, active: true, member: true, trust: true, direction: 1, pending: false, epoch: 'remote' });
  let file: DeliveryFile = { version: 1, inbox: [], deliveries: [], outbox: [] };
  const store: AnnexDeliveryStore = {
    get: () => structuredClone(file), clearForTesting: vi.fn(),
    update: async (edit, _now, guard) => {
      const draft = structuredClone(file);
      edit(draft);
      if (guard) { await guard.prepare(); guard.check(); }
      file = draft;
      afterCommit?.();
    },
  };
  useDeliveryStore(store);
  connected.mockReturnValue(true);
  post.mockResolvedValue({ status: 200, body: { result: textResult('done') } });
  vi.mocked(flushOutbox).mockResolvedValue(undefined);
  runWith({ transport, describeLocalAgent: async () => ({ name: 'Saved', projectName: 'Project' }), nameOfLocalSender: () => 'Display' });
});

afterEach(() => {
  configCache.delete('project');
  for (const restore of undo.splice(0)) restore();
  afterCommit = undefined;
  runWith({});
  useDeliveryStore(initial);
  limits.clear();
  vi.restoreAllMocks();
});

describe('preparing an authorized remote envelope', () => {
  it.each(['local', 'nonmember', 'stale', 'policy', 'direct', 'no identity'])('rejects %s before admission', async scenario => {
    if (scenario === 'nonmember') env.member = false;
    if (scenario === 'stale') env.active = false;
    if (scenario === 'direct') controller();
    const answer = await forward(scenario === 'no identity' ? 'unknown' : 'sender', scenario === 'local' ? 'agent' : target,
      'Agent', scenario === 'policy' ? 'blocked' : 'send_message', scenario === 'no identity' ? { hold_if_sleeping: true } : {},
      undefined, undefined, undefined, scenario === 'direct' ? { authorization: { policyHash: 'hash' }, current: () => false } : undefined);
    expect(answer.isError).toBe(true);
    if (scenario === 'policy') expect(answer).toEqual(textResult('Disabled by policy', true));
    expect(deliveries.get().deliveries).toEqual([]);
    expect(post).not.toHaveBeenCalled();
    expect(flushOutbox).not.toHaveBeenCalled();
  });

  it.each([-1, 0.5, NaN])('rejects invalid causal depth %s', async depth => {
    const answer = await forward('sender', target, 'Agent', 'send_message', {}, undefined, { rootId: 'root', depth });
    expect(answer.isError).toBe(true);
    expect(deliveries.get().outbox).toEqual([]);
  });

  it('propagates a controller depth overflow before charging the loop limit or preparing a delivery', async () => {
    controller();
    undo.push(setFederationRequestRouter({
      cause: vi.fn(), offer: vi.fn(), before: async (_from, _machine, _to, cause) => { nextFederationDepth(cause.depth); },
    }));
    const answer = await forward('sender', target, 'Agent', 'send_message', {}, undefined, { rootId: 'root', depth: Number.MAX_SAFE_INTEGER });
    expect(answer.isError).toBe(true);
    expect(answer.content[0].text).toContain('depth_unrepresentable');
    expect(limits.size).toBe(0);
    expect(deliveries.get().outbox).toEqual([]);
  });

  it('clones nested data and trusted ancestry before description yields and strips only the local selector', async () => {
    const args = { nested: { value: 1 }, caused_by: 'local' };
    const context = { rootId: 'root', parentId: 'parent', depth: 4 };
    const running = forward('sender', target, 'Agent', 'get_status', args, undefined, context);
    args.nested.value = 2;
    context.depth++;
    expect(await running).toEqual(textResult('done'));
    expect(args.caused_by).toBe('local');
    expect(post).toHaveBeenCalledExactlyOnceWith(machine, '/api/v1/network/agent-call', {
      v: 1, callId: expect.any(String), from: { agentId: 'sender', name: 'Display', projectName: 'Project' },
      to: 'agent', tool: 'get_status', args: { nested: { value: 1 } }, epoch: { sender: 'local', receiver: 'remote' },
      context: { rootId: 'root', parentId: 'parent', depth: 4 },
    });
    expect(deliveries.get().deliveries).toEqual([]);
  });

  it('bounds the encoded envelope in bytes', async () => {
    const answer = await send('send_message', { message: '世'.repeat(Math.ceil(AGENT_CALL_MAX_BYTES / 3)) });
    expect(answer.isError).toBe(true);
    expect(deliveries.get().outbox).toEqual([]);
  });

  it.each([123, '  ', 'a'.repeat(201)])('rejects invalid key %#', async idempotency_key => {
    expect((await send('send_message', { idempotency_key })).isError).toBe(true);
    expect(deliveries.get().deliveries).toEqual([]);
  });

  it('enforces the symmetric pair limit until the oldest entry leaves the window', async () => {
    const key = pairKey({ machine, agentId: 'agent' }, { machine: self, agentId: 'sender' });
    limits.set(key, Array(LOOP_LIMIT.messages).fill(0));
    const call = (now: number) => forward('sender', target, 'Agent', 'send_message', {}, now);
    expect(await call(LOOP_LIMIT.windowMs - 1)).toEqual(textResult(LOOP_MESSAGE, true));
    expect(deliveries.get().outbox).toEqual([]);
    expect(parse(await call(LOOP_LIMIT.windowMs)).status).toBe('queued');
  });
});

describe('queued admission', () => {
  it('replays a full-length key under the original context before rate limiting and rejects conflicting input', async () => {
    connected.mockReturnValue(false);
    const prepared = vi.fn((id: string) => expect(deliveries.get().deliveries[0].callId).toBe(id));
    const cause = vi.fn(() => ({ rootId: 'original', depth: 2 }));
    const key = 'a'.repeat(200);
    const request = (message: string) => forward('sender', target, 'Agent', 'send_message',
      { idempotency_key: key, message }, undefined, undefined, prepared, undefined, cause);
    const id = deliveryHash([self, 'sender', machine, 'agent', 'send_message', key, undefined, { sender: 'local', receiver: 'remote' }]);
    expect(parse(await request('one'))).toMatchObject({ status: 'queued', delivery_id: id });
    expect(parse(await request('one')).delivery_id).toBe(id);
    expect((await request('two')).content[0].text).toContain('idempotency_conflict');
    expect(prepared.mock.calls).toEqual([[id], [id]]);
    expect(cause).toHaveBeenCalledTimes(1);
    expect(deliveries.get().outbox).toHaveLength(1);
    expect([...limits.values()][0]).toHaveLength(1);
    expect(flushOutbox).not.toHaveBeenCalled();
  });

  it('reports queued work behind an older item even if the background drain fails', async () => {
    connected.mockReturnValueOnce(false);
    await send('send_message');
    vi.mocked(flushOutbox).mockRejectedValueOnce(new Error('offline'));
    expect(parse(await send('send_message')).status).toBe('queued');
    expect(flushOutbox).toHaveBeenCalledExactlyOnceWith(machine);
    expect(deliveries.get().outbox).toHaveLength(2);
  });

  it('refuses a held message when the cached sender no longer matches the saved identity', async () => {
    const records = [{ ...sender, createdAt: 'replacement' }];
    configCache.set('project', newCacheEntry(records, JSON.stringify(records), false));
    const result = await send('send_message', { hold_if_sleeping: true, message: 'hi' }, () => true);
    expect(result).toEqual(textResult('The saved sender changed; no held message was admitted.', true));
    expect(deliveries.get().outbox).toEqual([]);
    expect(flushOutbox).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it.each([true, false])('binds a held message to the saved sender and surfaces a confirmed immediate outcome (cached %s)', async cached => {
    if (cached) configCache.set('project', newCacheEntry([sender], JSON.stringify([sender]), false));
    vi.mocked(flushOutbox).mockImplementationOnce(async () => {
      await deliveries.update(file => {
        expect(file.outbox[0].heldSender).toEqual(identity);
        expect(file.outbox[0].body.heldMessage).toMatchObject({ version: 1 });
        Object.assign(file.deliveries[0], { state: 'delivered', result: textResult('accepted') });
        file.outbox = [];
      });
    });
    expect(await send('send_message', { hold_if_sleeping: true, message: 'hi' }, () => true)).toEqual(textResult('accepted'));
    expect(post).not.toHaveBeenCalled();
  });
});

describe('immediate calls', () => {
  it('keeps one provenance record and fixed root for management retries and rejects key reuse with changed data', async () => {
    controller();
    const request = (name: string) => send('update_agent', { name, idempotency_key: 'key' });
    expect(await request('first')).toEqual(textResult('done'));
    expect(await request('first')).toEqual(textResult('done'));
    const [record] = deliveries.get().deliveries;
    expect(parse(await request('changed'))).toMatchObject({ status: 'not_sent', error: 'idempotency_conflict', callId: record.callId });
    expect(post.mock.calls.map(c => c[2].context)).toEqual(Array(2).fill({ rootId: record.callId, depth: 0 }));
    expect(deliveries.get()).toMatchObject({ outbox: [], deliveries: [{
      attempts: 2, state: 'indeterminate', targetId: target, directCall: {
        localMachine: self, machine, callerId: 'sender', targetId: 'agent', tool: 'update_agent', epoch: { sender: 'local', receiver: 'remote' },
      },
    }] });
  });

  it.each(['lifecycle', 'owner', 'store', 'self', 'disconnect', 'member', 'epoch', 'direction', 'trust', 'grant'] as const)(
    'records the original attempt but sends nothing on %s change during persistence', async change => {
      let granted = true;
      const original = deliveries;
      afterCommit = () => {
        switch (change) {
          case 'lifecycle': nextLifecycle(); break;
          case 'owner': runWith({ ...service, transport: { ...transport } }); break;
          case 'store': useDeliveryStore({ ...original }); break;
          case 'self': env.self = Array(16).fill('cc').join(':'); break;
          case 'disconnect': connected.mockReturnValue(false); break;
          case 'member': env.pending = true; break;
          case 'epoch': env.epoch = 'renewed'; break;
          case 'direction': env.direction++; break;
          case 'trust': env.trust = false; break;
          case 'grant': granted = false; break;
        }
      };
      const answer = await send('sleep_agent', {}, () => granted);
      expect(parse(answer)).toEqual({ status: 'not_sent', error: 'authorization_changed', callId: original.get().deliveries[0].callId });
      expect(post).not.toHaveBeenCalled();
    });

  it('fails closed on legacy pairing, unreadable grants and a failed pre-dispatch commit', async () => {
    env.epoch = 'legacy';
    expect(parse(await send('sleep_agent')).error).toBe('pairing_unverified');
    env.epoch = 'remote';
    expect(parse(await send('sleep_agent', {}, () => { throw new Error('revoked'); })).error).toBe('authorization_changed');
    vi.spyOn(deliveries, 'update').mockRejectedValueOnce(new Error('disk'));
    expect(parse(await send('sleep_agent')).error).toBe('delivery_store_unavailable');
    expect(deliveries.get().deliveries).toEqual([]);
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps offline reads, management and other immediate calls out of the ledger', async () => {
    connected.mockReturnValue(false);
    expect(parse(await send('get_status'))).toMatchObject({ status: 'offline', running: false });
    expect((await send('sleep_agent')).isError).toBe(true);
    controller();
    expect(parse(await send('update_agent'))).toMatchObject({ status: 'offline', machine: { fingerprint: machine } });
    expect(post).not.toHaveBeenCalled();
    expect(deliveries.get().deliveries).toEqual([]);
  });

  it('distinguishes explicit refusals from uncertain mutations and unusable reads', async () => {
    const refusal = { error: 'denied', message: 'Not permitted' };
    post.mockResolvedValueOnce({ status: 403, body: refusal }).mockResolvedValueOnce({ status: 500, body: refusal })
      .mockResolvedValueOnce({ status: 200, body: { result: { content: 'bad' } } }).mockRejectedValueOnce(new Error('disconnected'));
    expect(await send('sleep_agent')).toEqual(textResult('Not permitted', true));
    expect(parse(await send('sleep_agent')).status).toBe('indeterminate');
    expect(parse(await send('sleep_agent')).status).toBe('indeterminate');
    expect((await send('get_status')).content[0].text).toContain('No usable reply');
    expect(post).toHaveBeenCalledTimes(4);
    expect(deliveries.get().outbox).toEqual([]);
  });
});
