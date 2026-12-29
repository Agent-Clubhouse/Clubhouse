import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WAKE_TOOL } from '../../shared/connection-grants';
import { GRANT_REQUEST_TTL_MS } from '../../shared/grant-requests';
import type { AgentCallBody } from './annex-agent-call-body';
import { limits } from './annex-agent-call-limits';
import { seenCalls, type GroupCallRequestAuthority } from './annex-agent-call-once';
import { CLOCK_SKEW_MS } from './annex-agent-call-peers';
import {
  type AgentCallTransport, type AgentToolRunner, deliveries, nextLifecycle, runWith, service, useDeliveryStore,
} from './annex-agent-call-state';
import type { WakeGrantAdmission } from './annex-agent-wake-grants';
import { type AnnexDeliveryStore, type DeliveryFile, deliveryHash } from './annex-delivery-store';
import { remoteCallers, type RemoteCallAdmission } from './annex-remote-caller';
import {
  forwardWakeAgentCall, pendingWakeCalls, receiveWakeAgentCall, sourceWakeCalls, sweepWakeCalls, wakeCallFollowUpRefusal,
} from './annex-wake-calls';
import { textResult } from './clubhouse-mcp/tool-result';
import type { McpToolResult } from './clubhouse-mcp/types';
import { deferred } from './timing';

const peer = vi.hoisted(() => ({
  self: Array(16).fill('aa').join(':'), machine: Array(16).fill('bb').join(':'),
  pairing: 'peer', permitted: true,
}));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: peer.self }) }));
vi.mock('./annex-network-membership', () => ({ ownPairing: () => ({ id: 'local' }) }));
vi.mock('./annex-peers', () => ({
  trustOf: (value: unknown) => value,
  listPeers: () => [{ fingerprint: peer.machine, pairingId: peer.pairing, kind: 'desktop', role: 'member', alias: 'Studio' }],
}));
vi.mock('./connection-grants-store', () => ({ connectionAuthority: () => ({ revision: 1 }), getConnectionDirection: () => undefined }));
vi.mock('./clubhouse-mcp/grant-check', () => ({
  outgoingRemoteToolRefusal: () => undefined, remoteDirectionPermits: () => peer.permitted,
}));
vi.mock('./agent-registry', () => ({}));
vi.mock('./agent-config-queries', () => ({}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-agent-call-outbox', () => ({}));

const machine = peer.machine, target = 'agent@' + machine;
const args = { message: 'start here' };
const initial = deliveries;
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString();
const parse = (answer: McpToolResult) => JSON.parse(answer.content[0].text);
const post = vi.fn<AgentCallTransport['post']>();
const supports = vi.fn<NonNullable<AgentCallTransport['supportsWakeGrants']>>();
const run = vi.fn<AgentToolRunner>();
const prepare = vi.fn<WakeGrantAdmission['prepare']>();
const locate = vi.fn<NonNullable<WakeGrantAdmission['locate']>>();
const current = vi.fn<WakeGrantAdmission['current']>();
const dispose = vi.fn();
const capture = vi.fn(() => ({ prepare, current, dispose, locate }));
const authority = { key: 'original', assertOperation: vi.fn(), assertRequest: vi.fn(), bindPublication: vi.fn<(check: () => void) => void>() };
const lease = { authorize: vi.fn<() => boolean>(), current: vi.fn<() => boolean>(), dispose: vi.fn() };
let generation: number;
let beforeCheck: (() => void) | undefined;
let afterCommit: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  peer.pairing = 'peer';
  peer.permitted = true;
  generation = 1;
  let file: DeliveryFile = { version: 1, deliveries: [], inbox: [], outbox: [] };
  const store: AnnexDeliveryStore = {
    get: () => structuredClone(file), clearForTesting: vi.fn(),
    update: async (edit, _now, guard) => {
      const draft = structuredClone(file);
      edit(draft);
      if (guard) { await guard.prepare(); beforeCheck?.(); guard.check(); }
      file = draft;
      afterCommit?.();
    },
  };
  useDeliveryStore(store);
  lease.current.mockReturnValue(true);
  lease.authorize.mockReturnValue(true);
  supports.mockResolvedValue(true);
  prepare.mockResolvedValue({ kind: 'approved' });
  run.mockResolvedValue(textResult('started'));
  runWith({
    transport: {
      post, connected: () => true, supportsWakeGrants: supports, connectionGeneration: () => generation,
      machineName: () => 'Studio', supportsDurableDelivery: vi.fn(), onConnected: vi.fn(),
    },
    runTool: run, describeLocalAgent: async id => id === 'agent' ? { name: 'Builder' } : undefined, wakeReceiver: { capture },
  });
});

afterEach(() => {
  sweepWakeCalls(true);
  seenCalls.clear();
  limits.clear();
  runWith({});
  useDeliveryStore(initial);
  beforeCheck = afterCommit = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const send = (options: Parameters<typeof forwardWakeAgentCall>[4] = lease) =>
  forwardWakeAgentCall('sender', target, 'Builder', args, options);
const follow = (id: string, requestIds = ['wake', 'message']) => send({ callId: id, requestIds });
const reply = (callId: unknown, pending = false, changes = {}) => ({
  status: 200, body: {
    delivery: { callId, state: pending ? 'retry_later' : 'delivered', reason: pending ? 'wake_approval_pending' : undefined, receiptAt: iso() },
    result: pending ? textResult(JSON.stringify({
      status: 'needs_approval', callId, requestIds: ['wake', 'message'], expiresAt: iso(5000), ...changes,
    })) : textResult('started'),
  },
});
async function openAsk(changes = {}): Promise<string> {
  post.mockImplementationOnce(async (_machine, _path, body) => reply(body.callId, true, changes));
  const answer = parse(await send());
  expect(answer.status).toBe('needs_approval');
  return answer.callId;
}
const body = (offset = 0): AgentCallBody => ({
  callId: 'call', v: 1, tool: WAKE_TOOL, from: { agentId: 'sender', name: 'Scout', projectName: 'Atlas' },
  to: 'agent', args, epoch: { sender: 'peer', receiver: 'local' }, wake: { version: 1, issuedAt: iso(offset) },
});
const receive = (call = body(), route: GroupCallRequestAuthority = authority) => receiveWakeAgentCall(machine, call, route);
const ask = (ms: number) => prepare.mockResolvedValueOnce({ kind: 'pending', requestIds: ['wake'], expiresAt: iso(ms) });

describe('sender wake permission', () => {
  it.each([
    [{ callId: 'bad/id' }, 'invalid_wake_call'], [{ requestIds: [] }, 'invalid_wake_approval'],
    [{ callId: 'unknown' }, 'wake_follow_up_unavailable'], [{ requestIds: ['unknown'] }, 'wake_follow_up_unavailable'],
  ] as const)('refuses invalid continuation %# and disposes the offered lease', async (options, error) => {
    const answer = await send({ ...lease, ...options, requestIds: 'requestIds' in options ? [...options.requestIds] : undefined });
    expect(parse(answer)).toMatchObject({ status: 'not_sent', error });
    expect(post).not.toHaveBeenCalled();
    expect(lease.dispose).toHaveBeenCalledTimes(1);
    expect(sourceWakeCalls.size).toBe(0);
  });

  it.each(['legacy', 'current', 'grant', 'unreadable', 'unsupported', 'negotiation', 'reconnect', 'commit', 'after commit'])(
    'fails closed on %s before any wake POST', async stage => {
      if (stage === 'legacy') peer.pairing = 'legacy';
      if (stage === 'current') lease.current.mockReturnValue(false);
      if (stage === 'grant') lease.authorize.mockReturnValue(false);
      if (stage === 'unreadable') lease.authorize.mockImplementation(() => { throw new Error('revoked'); });
      if (stage === 'unsupported') supports.mockResolvedValue(false);
      if (stage === 'negotiation') supports.mockRejectedValue(new Error('lost'));
      if (stage === 'reconnect') supports.mockImplementation(async () => { generation++; return true; });
      if (stage === 'commit') beforeCheck = () => lease.authorize.mockReturnValue(false);
      if (stage === 'after commit') afterCommit = () => lease.authorize.mockReturnValue(false);
      const answer = await send();
      const error = stage === 'unsupported' ? 'wake_grants_unsupported' : stage === 'negotiation' ? 'wake_negotiation_unavailable'
        : stage === 'commit' ? 'wake_admission_unavailable' : 'authorization_changed';
      expect(parse(answer)).toMatchObject({ status: 'not_sent', error });
      expect(deliveries.get().deliveries).toHaveLength(stage === 'after commit' ? 1 : 0);
      expect(post).not.toHaveBeenCalled();
      expect(lease.dispose).toHaveBeenCalledTimes(1);
      expect(sourceWakeCalls.size).toBe(0);
    });

  it('accepts only an idle exact continuation, reuses the original lease and never replays the terminal result', async () => {
    const id = await openAsk();
    expect(lease.dispose).not.toHaveBeenCalled();
    expect(wakeCallFollowUpRefusal('sender', target, args, id)).toBeUndefined();
    expect(wakeCallFollowUpRefusal('other', target, args, id)).toBeTruthy();
    expect(wakeCallFollowUpRefusal('sender', 'other@' + machine, args, id)).toBeTruthy();
    expect(wakeCallFollowUpRefusal('sender', target, {}, id)).toBeTruthy();
    expect(parse(await follow(id, ['different'])).error).toBe('wake_follow_up_unavailable');
    const gate = deferred<void>();
    post.mockImplementationOnce(async () => { await gate.promise; return reply(id); });
    const continuing = follow(id, ['message', 'wake']);
    expect(wakeCallFollowUpRefusal('sender', target, args, id)).toBeTruthy();
    gate.resolve();
    expect(await continuing).toEqual(textResult('started'));
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]).toEqual([machine, '/api/v1/network/agent-call', { ...post.mock.calls[0][2], wakeApproval: ['message', 'wake'] }]);
    expect(parse(await follow(id)).error).toBe('wake_follow_up_unavailable');
    expect(deliveries.get()).toMatchObject({ outbox: [], deliveries: [{ callId: id, state: 'delivered', attempts: 2 }] });
    expect(parse(deliveries.get().deliveries[0].result).error).toBe('wake_result_not_replayed');
    expect(sourceWakeCalls.size).toBe(0);
    expect(lease.dispose).toHaveBeenCalledTimes(1);
  });

  it.each(['state', 'reason'])('does not continue a pending lease over a different durable %s', async field => {
    const id = await openAsk();
    await deliveries.update(file => {
      if (field === 'state') file.deliveries[0].state = 'delivered';
      else file.deliveries[0].reason = 'other';
    });
    expect(parse(await follow(id))).toMatchObject({ status: 'not_sent', error: 'wake_admission_unavailable' });
    expect(post).toHaveBeenCalledTimes(1);
    expect(sourceWakeCalls.size).toBe(0);
  });

  it('does not publish a continuation if permission lapses during the pending receipt write', async () => {
    post.mockImplementationOnce(async (_machine, _path, envelope) => {
      beforeCheck = () => lease.authorize.mockReturnValue(false);
      return reply(envelope.callId, true);
    });
    expect(parse(await send())).toMatchObject({ status: 'unknown', error: 'wake_outcome_unconfirmed' });
    expect(deliveries.get().deliveries).toMatchObject([{ state: 'indeterminate', attempts: 1 }]);
    expect(sourceWakeCalls.size).toBe(0);
    expect(lease.dispose).toHaveBeenCalledTimes(1);
  });

  it.each(['wrong call', 'too many', 'expired', 'http', 'retired', 'lost'])('keeps a %s reply uncertain without retry or follow-up', async fault => {
    post.mockImplementationOnce(async (_machine, _path, envelope) => {
      if (fault === 'lost') throw new Error('connection dropped');
      if (fault === 'retired') nextLifecycle();
      const changes = fault === 'wrong call' ? { callId: 'other' } : fault === 'too many' ? { requestIds: ['1', '2', '3'] }
        : fault === 'expired' ? { expiresAt: iso() } : {};
      return { ...reply(envelope.callId, true, changes), status: fault === 'http' ? 503 : 200 };
    });
    const error = fault === 'retired' ? 'authorization_changed' : ['lost', 'http'].includes(fault) ? 'wake_outcome_unconfirmed' : 'invalid_wake_approval_reply';
    expect(parse(await send())).toMatchObject({ status: 'unknown', error });
    expect(deliveries.get()).toMatchObject({ deliveries: [{ state: 'indeterminate', attempts: 1 }], outbox: [] });
    expect(sourceWakeCalls.size).toBe(0);
    expect(post).toHaveBeenCalledTimes(1);
    expect(lease.dispose).toHaveBeenCalledTimes(1);
  });
});

describe('wake lease bounds', () => {
  it('uses the earliest deadline across both sides and never extends the local approval window', async () => {
    const id = await openAsk({ expiresAt: iso(GRANT_REQUEST_TTL_MS * 2) });
    ask(1000);
    await receive();
    vi.advanceTimersByTime(999);
    expect(dispose).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(pendingWakeCalls.size).toBe(0);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(sourceWakeCalls.has(id)).toBe(true);
    vi.advanceTimersByTime(GRANT_REQUEST_TTL_MS - 1001);
    expect(lease.dispose).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(sourceWakeCalls.size).toBe(0);
    expect(lease.dispose).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(run).not.toHaveBeenCalled();
  });

  it('reserves 200 operations per side without evicting a live approval to make room', async () => {
    const id = await openAsk();
    ask(5000);
    await receive();
    const source = sourceWakeCalls.get(id)!;
    const [pending] = pendingWakeCalls.values();
    for (let i = 1; i < 200; i++) {
      sourceWakeCalls.set(String(i), { ...source, callId: String(i), dispose: undefined });
      pendingWakeCalls.set(String(i), { ...pending, admission: { ...pending.admission, dispose: vi.fn() } });
    }
    expect(parse(await send({ ...lease, dispose: vi.fn() })).error).toBe('wake_call_capacity');
    expect(await receive({ ...body(), callId: 'extra' })).toMatchObject({ status: 403, error: 'wake_call_capacity' });
    expect(sourceWakeCalls.get(id)).toBe(source);
    expect(post).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalled();
  });
});

describe('receiver authority and durable execution', () => {
  it('rejects missing route authority, unsolicited approvals and expired or excessively future-dated input before capture', async () => {
    expect(await receiveWakeAgentCall(machine, body())).toMatchObject({ status: 403, error: 'wake_grants_unavailable' });
    expect(await receive({ ...body(), wakeApproval: ['forged'] })).toMatchObject({ status: 403, error: 'unknown_wake_approval' });
    for (const offset of [-GRANT_REQUEST_TTL_MS, CLOCK_SKEW_MS + 1]) {
      expect(await receive(body(offset))).toMatchObject({ status: 403, error: 'wake_call_expired' });
    }
    expect(capture).not.toHaveBeenCalled();
    expect(deliveries.get().inbox).toEqual([]);
    expect(await receive(body(CLOCK_SKEW_MS))).toMatchObject({ delivery: { state: 'delivered' } });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('coalesces identical requests before the claim commits, rejects conflicting input and checks saved authority on replay', async () => {
    const first = receive();
    const joined = receive();
    const conflict = receive({ ...body(), args: { message: 'different' } });
    const [result, duplicate, rejected] = await Promise.all([first, joined, conflict]);
    expect(duplicate).toEqual(result);
    expect(rejected).toMatchObject({ status: 403, error: 'wake_call_in_flight' });
    expect(await receive()).toEqual(result);
    expect(await receive({ ...body(), args: {} })).toMatchObject({ status: 400, error: 'idempotency_conflict' });
    expect(await receive(body(), { ...authority, key: 'replacement' })).toMatchObject({ status: 403, error: 'wake_authority_changed' });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(pendingWakeCalls.size).toBe(0);
  });

  it('claims before preparation, retains the original Ask until a human approves and clears stale receipt fields on continuation', async () => {
    ask(1000);
    const pending = await receive();
    expect(pending).toMatchObject({ delivery: { state: 'retry_later', reason: 'wake_approval_pending' } });
    expect(run).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    let claim: DeliveryFile['inbox'][number];
    prepare.mockImplementationOnce(async () => {
      claim = deliveries.get().inbox[0];
      return { kind: 'approved' };
    });
    expect(await receive({ ...body(), wakeApproval: ['wake'] })).toMatchObject({ delivery: { state: 'delivered' } });
    expect(claim).toMatchObject({
      key: machine + '/' + deliveryHash({ sender: 'local', receiver: 'peer' }) + '/call',
      state: 'claimed', wakeCall: { authorityKey: 'original' }, directCall: {
        machine, localMachine: peer.self, targetId: 'agent', callerId: 'sender', tool: WAKE_TOOL, epoch: body().epoch,
      },
    });
    expect(claim.result).toBeUndefined();
    expect(claim.reason).toBeUndefined();
    expect(prepare.mock.calls).toEqual([[undefined], [['wake']]]);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(pendingWakeCalls.size).toBe(0);
  });

  it('does not reconstruct a missing in-memory permission from the durable Ask', async () => {
    ask(5000);
    await receive();
    sweepWakeCalls(true);
    expect(await receive({ ...body(), wakeApproval: ['wake'] })).toMatchObject({
      delivery: { state: 'indeterminate' }, result: { isError: true },
    });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
  });

  it('retires an Ask if the original network grant ends while saving the pending reply', async () => {
    prepare.mockImplementationOnce(async () => {
      beforeCheck = () => { peer.permitted = false; };
      return { kind: 'pending', requestIds: ['wake'], expiresAt: iso(5000) };
    });
    expect(await receive()).toMatchObject({ status: 503, error: 'delivery_store_unavailable' });
    expect(deliveries.get().inbox).toMatchObject([{ state: 'claimed' }]);
    expect(pendingWakeCalls.size).toBe(0);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
  });

  it.each(['request', 'network', 'commit', 'preparation', 'expiry', 'description', 'refusal'])(
    'prevents execution on %s failure, distinguishing pre-claim failure from durable refusal', async stage => {
      if (stage === 'request') authority.assertRequest.mockImplementation(() => { throw new Error('gone'); });
      if (stage === 'network') peer.permitted = false;
      if (stage === 'commit') beforeCheck = () => { peer.permitted = false; };
      if (stage === 'preparation') prepare.mockRejectedValue(new Error('revoked'));
      if (stage === 'expiry') prepare.mockImplementation(async () => {
        vi.advanceTimersByTime(GRANT_REQUEST_TTL_MS);
        return { kind: 'approved' };
      });
      if (stage === 'description') service.describeLocalAgent = async () => { nextLifecycle(); return undefined; };
      if (stage === 'refusal') prepare.mockResolvedValue({ kind: 'refused', code: 'wake_grants_upgrade_required' });
      const answer = await receive();
      if (['request', 'network', 'commit'].includes(stage)) {
        expect(answer).toMatchObject({ status: 403, error: stage === 'network' ? 'authorization_revoked' : 'wake_admission_unavailable' });
        expect(deliveries.get().inbox).toEqual([]);
        expect(prepare).not.toHaveBeenCalled();
      } else {
        const reason = stage === 'refusal' ? 'wake_grants_upgrade_required' : 'authorization_revoked';
        expect(answer).toMatchObject({ delivery: { state: 'refused', reason }, result: { isError: true } });
        expect(deliveries.get().inbox).toMatchObject([{ state: 'refused', reason }]);
        expect(dispose).toHaveBeenCalledTimes(1);
      }
      expect(pendingWakeCalls.size).toBe(0);
      expect(run).not.toHaveBeenCalled();
    });

  it('binds lookup to the original recipient and rechecks the returned location and response publication', async () => {
    const location = { projectPath: 'project', agentConfig: { id: 'agent', name: 'Builder', color: 'blue', createdAt: iso() } };
    locate.mockResolvedValue(location);
    let admission: RemoteCallAdmission;
    let caller: ReturnType<typeof remoteCallers.getStore>;
    let wrong: unknown, found: unknown, active: boolean;
    run.mockImplementation(async () => {
      caller = remoteCallers.getStore();
      admission = caller.admission;
      active = admission.current();
      wrong = await admission.locate('different').catch(error => error);
      found = await admission.locate('agent');
      return textResult('started');
    });
    expect(await receive()).toMatchObject({ delivery: { state: 'delivered' } });
    expect(caller).toMatchObject({
      machineId: machine, machineName: 'Studio', agentId: 'sender', name: 'Scout', projectName: 'Atlas',
      targetName: 'Builder', deliveryId: 'call', context: { rootId: 'call', depth: 0 },
    });
    expect(run).toHaveBeenCalledExactlyOnceWith(WAKE_TOOL, 'agent', 'sender@' + machine, args);
    expect(active).toBe(true);
    expect(wrong).toBeInstanceOf(Error);
    expect(locate).toHaveBeenCalledExactlyOnceWith('agent');
    expect(found).toBe(location);
    expect(current).toHaveBeenCalledWith(location);
    expect(remoteCallers.getStore()).toBeUndefined();
    expect(admission.current()).toBe(false);
    await expect(admission.locate('agent')).rejects.toThrow('wake_authorization_retired');
    const [publish] = authority.bindPublication.mock.calls[0];
    expect(publish).not.toThrow();
    peer.permitted = false;
    expect(publish).toThrow('wake_authorization_retired');
  });

  it.each(['throw', 'contradictory', 'retry'] as const)('quarantines a %s after a possible effect without another wake', async kind => {
    if (kind === 'throw') run.mockRejectedValue(new Error('lost'));
    else run.mockResolvedValue({ ...textResult('uncertain', kind === 'contradictory'), annexDelivery: { state: kind === 'retry' ? 'retry_later' : 'delivered' } });
    const answer = await receive();
    expect(answer).toMatchObject({ delivery: { state: 'indeterminate' } });
    expect(await receive()).toEqual(answer);
    expect(run).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('keeps the original claim when the effect succeeds but its receipt fails to commit', async () => {
    run.mockImplementationOnce(async () => {
      vi.spyOn(deliveries, 'update').mockRejectedValueOnce(new Error('disk full'));
      return textResult('started');
    });
    expect(await receive()).toMatchObject({ status: 503, error: 'delivery_store_unavailable' });
    expect(deliveries.get().inbox[0].state).toBe('claimed');
    expect(await receive()).toMatchObject({ delivery: { state: 'indeterminate', reason: 'receiver_interrupted' } });
    expect(run).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(pendingWakeCalls.size).toBe(0);
  });
});
