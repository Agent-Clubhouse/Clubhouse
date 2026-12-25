import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { limits, RATE_LIMIT } from './annex-agent-call-limits';
import { AGENT_CALL_MAX_BYTES, CLOCK_SKEW_MS } from './annex-agent-call-peers';
import { deliveries, nextLifecycle, runWith, savedMemberPairings, useDeliveryStore, type AgentCallTransport } from './annex-agent-call-state';
import { DELIVERY_MAX_AGE_MS, type AnnexDeliveryStore, type DeliveryFile, type DurableAgentCall } from './annex-delivery-store';
import type { GroupCallAdmission } from './annex-group-agent-calls';
import { clearGroupCalls, forwardGroupAgentCall, groupCallFollowUpRefusal, receiveGroupAgentCall } from './annex-group-calls';
import { currentRemoteCaller } from './annex-remote-caller';
import { compactResult, textResult } from './clubhouse-mcp/tool-result';
import type { McpToolResult } from './clubhouse-mcp/types';

const peers = vi.hoisted(() => ({ list: vi.fn(), identity: vi.fn(), surface: vi.fn() }));
vi.mock('./annex-identity', () => ({ getIdentity: peers.identity }));
vi.mock('./annex-network-membership', () => ({ ownPairing: () => ({ id: 'here' }) }));
vi.mock('./annex-peers', () => ({ listPeers: peers.list, trustOf: (peer: { pin: string }) => peer.pin }));
vi.mock('./settings-store', () => ({ createSettingsStore: () => ({}) }));
vi.mock('./settings-audit', () => ({ withSettingsSurface: peers.surface }));
vi.mock('./held-message-approval', () => ({}));
vi.mock('./clubhouse-mcp/grant-check', () => ({}));
vi.mock('./connection-grants-store', () => ({}));
vi.mock('./dispatcher-federation-policy', () => ({}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const machine = 'aa:'.repeat(15) + 'aa';
const target = 'agent@' + machine;
const group = { version: 1, host: machine, id: 'project', createdAt: '2026-01-01' } as const;
const originalStore = deliveries;
const now = Date.parse('2026-02-01T00:00:00Z');
const date = (offset = 0) => new Date(now + offset).toISOString();
const answer = textResult('private answer');
const post = vi.fn<AgentCallTransport['post']>();
const supports = vi.fn();
const authorize = vi.fn();
const dispose = vi.fn();
const run = vi.fn<GroupCallAdmission['run']>();
const current = vi.fn();
const capture = vi.fn();
const authority = { key: 'pair', assertOperation: vi.fn(), assertRequest: vi.fn(), bindPublication: vi.fn() };
const update = vi.fn<AnnexDeliveryStore['update']>();
let file: DeliveryFile;
let beforeCommit: () => void;
let afterCommit: () => void;

function body(): DurableAgentCall {
  return {
    v: 1, callId: 'id', from: { name: 'Pat', agentId: 'caller' }, to: 'agent', tool: 'sleep_agent',
    args: {}, group, epoch: { sender: 'there', receiver: 'here' }, groupIssuedAt: date(),
  };
}
function send(options: Partial<Parameters<typeof forwardGroupAgentCall>[5]> = {}, args = {}) {
  return forwardGroupAgentCall('caller', target, group, 'sleep_agent', args, { authorize, dispose, ...options });
}
function receipt(callId: unknown, result = answer, state = 'delivered', reason?: string) {
  return { status: 200, body: { result, delivery: { callId, state, reason, receiptAt: date() } } };
}
function detail(result: McpToolResult) {
  return JSON.parse(result.content[0].text!);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  peers.identity.mockReturnValue({ fingerprint: 'self' });
  peers.list.mockReturnValue([{ fingerprint: machine, role: 'member', kind: 'desktop', pairingId: 'there', alias: 'Other', pin: 'pin' }]);
  peers.surface.mockImplementation((_surface, _caller, operation) => operation());
  file = { version: 1, deliveries: [], inbox: [], outbox: [] };
  beforeCommit = afterCommit = () => {};
  // Publish only after the asynchronous preparation and final commit check both pass.
  update.mockImplementation(async (change, _at, fence) => {
    const next = structuredClone(file);
    change(next);
    await fence?.prepare();
    beforeCommit();
    fence?.check();
    file = next;
    afterCommit();
  });
  useDeliveryStore({ get: () => file, update, clearForTesting: vi.fn() });
  authorize.mockResolvedValue(true);
  supports.mockResolvedValue(true);
  post.mockImplementation(async (_machine, _path, request) => receipt(request.callId));
  run.mockResolvedValue({ kind: 'completed', result: answer });
  capture.mockReturnValue({ current, run });
  runWith({
    transport: { post, supportsGroupCalls: supports, connected: () => true, supportsDurableDelivery: vi.fn(), machineName: vi.fn(), onConnected: vi.fn() },
    nameOfLocalSender: () => 'Pat', groupReceiver: { capture },
  });
});
afterEach(() => {
  clearGroupCalls();
  limits.clear();
  savedMemberPairings.renew(machine);
  runWith({});
  useDeliveryStore(originalStore);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('one-shot group forwarding', () => {
  it('snapshots input before the first await, claims before post, and replays only disposition', async () => {
    const args = { nested: { name: 'original' } };
    let claim;
    post.mockImplementation(async (_machine, _path, request) => {
      claim = structuredClone(file.deliveries);
      return receipt(request.callId);
    });
    const result = send({}, args);
    args.nested.name = 'changed';
    expect(await result).toEqual(answer);
    const { callId } = file.deliveries[0];
    expect(post).toHaveBeenCalledExactlyOnceWith(machine, '/api/v1/network/agent-call', {
      ...body(), callId, epoch: { sender: 'here', receiver: 'there' }, args: { nested: { name: 'original' } },
    });
    expect(claim).toMatchObject([{ callId, attempts: 1, state: 'indeterminate', groupCall: { machine, intent: group } }]);
    expect(dispose).toHaveBeenCalledOnce();
    expect(detail(await send({ callId }, { nested: { name: 'original' } }))).toEqual({ callId, status: 'delivered', error: 'group_result_not_replayed' });
    expect(detail(await send({ callId }, args))).toMatchObject({ error: 'idempotency_conflict' });
    expect(post).toHaveBeenCalledOnce();
    expect(JSON.stringify(file)).not.toContain('private answer');
  });

  it('blocks revoked callers before negotiating a capability', async () => {
    authorize.mockResolvedValue(false);
    expect(detail(await send())).toMatchObject({ status: 'not_sent', error: 'authorization_changed' });
    expect(supports).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('never retries a timed out post', async () => {
    post.mockRejectedValue(new Error('timeout'));
    const failure = detail(await send());
    expect(failure).toMatchObject({ status: 'unknown', error: 'group_outcome_unconfirmed' });
    expect(detail(await send({ callId: failure.callId }))).toMatchObject({ status: 'unknown', error: 'group_call_not_replayed' });
    expect(post).toHaveBeenCalledOnce();
    expect(file.outbox).toEqual([]);
  });

  it('resumes the original lease only for the exact approval set', async () => {
    pendingReply({ requestIds: ['a', 'b'] });
    const { callId } = detail(await send());
    expect(groupCallFollowUpRefusal('caller', callId)).toBeUndefined();
    expect(dispose).not.toHaveBeenCalled();
    expect(detail(await send({ callId, requestIds: ['a'], dispose: undefined }))).toMatchObject({ error: 'group_follow_up_unavailable' });
    expect(detail(await send({ callId, dispose: undefined }))).toMatchObject({ status: 'needs_approval' });
    expect(post).toHaveBeenCalledOnce();
    const release = vi.fn();
    expect(await send({ callId, requestIds: ['b', 'a'], dispose: release })).toEqual(answer);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][2]).toMatchObject({ callId, groupApproval: ['b', 'a'], groupIssuedAt: date() });
    expect(file.deliveries[0]).toMatchObject({ state: 'delivered', attempts: 2 });
    expect(dispose).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });
});

describe('group recipient', () => {
  it('binds the native caller to the claim and never returns private results twice', async () => {
    let caller, claim;
    run.mockImplementation(async () => {
      caller = currentRemoteCaller();
      claim = structuredClone(file.inbox);
      return { kind: 'completed', result: answer };
    });
    const result = await receiveGroupAgentCall(machine, body(), authority);
    expect(result).toMatchObject({ result: answer, delivery: { state: 'delivered' } });
    expect(claim).toMatchObject([{ state: 'claimed', groupCall: { authorityKey: 'pair' } }]);
    expect(caller).toEqual({ machineId: machine, machineName: 'Other', agentId: 'caller', name: 'Pat', deliveryId: 'id', context: { rootId: 'id', depth: 0 } });
    expect(currentRemoteCaller()).toBeUndefined();
    expect(peers.surface).toHaveBeenCalledWith('mcp', 'caller@' + machine, expect.any(Function));
    expect(capture).toHaveBeenCalledWith(machine, body(), authority.assertOperation);
    expect(await receiveGroupAgentCall(machine, body(), authority)).toMatchObject({
      result: compactResult({ status: 'delivered', callId: 'id', error: 'group_result_not_replayed' }),
    });
    expect(await receiveGroupAgentCall(machine, body(), { ...authority, key: 'other' })).toMatchObject({ status: 403, error: 'group_authority_changed' });
    expect(await receiveGroupAgentCall(machine, { ...body(), args: { changed: true } }, authority)).toMatchObject({ status: 400, error: 'idempotency_conflict' });
    expect(run).toHaveBeenCalledOnce();
  });

  it('distinguishes an interrupted effect from a pre-claim store failure', async () => {
    update.mockRejectedValueOnce(new Error('disk'));
    expect(await receiveGroupAgentCall(machine, body(), authority)).toMatchObject({ status: 503, error: 'delivery_store_unavailable' });
    expect(run).not.toHaveBeenCalled();
    run.mockRejectedValueOnce(new Error('interrupted'));
    expect(await receiveGroupAgentCall(machine, body(), authority)).toMatchObject({ delivery: { state: 'indeterminate' } });
    expect(await receiveGroupAgentCall(machine, body(), authority)).toMatchObject({ delivery: { state: 'indeterminate', reason: 'receiver_interrupted' } });
    expect(run).toHaveBeenCalledOnce();
  });
});

describe('authorization and transport boundaries', () => {
  it('rejects locally addressed and unverified calls without negotiating', async () => {
    const local = await forwardGroupAgentCall('caller', 'agent', group, 'sleep_agent', {}, { authorize });
    expect(detail(local)).toMatchObject({ error: 'invalid_group_call' });
    expect(detail(await send({ requestIds: [] }))).toMatchObject({ error: 'invalid_group_approval' });
    expect(detail(await send({ callId: 'unknown' }))).toMatchObject({ error: 'unknown_group_call' });
    peers.list.mockReturnValue([{ fingerprint: machine, kind: 'desktop', role: 'member', pin: 'pin' }]);
    expect(detail(await send())).toMatchObject({ error: 'pairing_unverified' });
    expect(supports).not.toHaveBeenCalled();
  });

  it('bounds the actual serialized envelope including the UUID and multibyte input', async () => {
    const empty = { ...body(), callId: 'x'.repeat(36), epoch: { sender: 'here', receiver: 'there' }, args: { text: 'é' } };
    const text = 'é' + 'x'.repeat(AGENT_CALL_MAX_BYTES - Buffer.byteLength(JSON.stringify(empty)));
    expect(await send({}, { text })).toEqual(answer);
    expect(detail(await send({}, { text: text + '!' }))).toMatchObject({ status: 'not_sent', error: 'too_large' });
    expect(post).toHaveBeenCalledOnce();
  });

  it('awaits capability and refuses unsupported or failed negotiation without a claim', async () => {
    supports.mockResolvedValueOnce(false);
    expect(detail(await send())).toMatchObject({ error: 'group_calls_unsupported' });
    supports.mockRejectedValueOnce(new Error('offline'));
    expect(detail(await send())).toMatchObject({ error: 'group_negotiation_unavailable' });
    expect(update).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it.each(['unconfirmed membership', 're-paired', 'grant withdrawn'])('rechecks after negotiation on %s', async reason => {
    supports.mockImplementation(async () => {
      if (reason === 're-paired') savedMemberPairings.renew(machine);
      if (reason === 'grant withdrawn') authorize.mockResolvedValue(false);
      if (reason === 'unconfirmed membership') peers.list.mockReturnValue([{ ...peers.list()[0], networkPending: true }]);
      return true;
    });
    expect(detail(await send())).toMatchObject({ status: 'not_sent', error: 'authorization_changed' });
    expect(update).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it.each(['prepare', 'commit'])('fences the sender claim at %s', async stage => {
    if (stage === 'prepare') authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
    else beforeCommit = () => savedMemberPairings.renew(machine);
    expect(detail(await send())).toMatchObject({ status: 'not_sent', error: 'group_admission_unavailable' });
    expect(file.deliveries).toEqual([]);
    expect(post).not.toHaveBeenCalled();
  });

  it('settles revocation after commit as a proven non-dispatch', async () => {
    afterCommit = () => authorize.mockResolvedValue(false);
    const result = await send();
    expect(detail(result)).toMatchObject({ status: 'not_sent', error: 'authorization_changed' });
    expect(file.deliveries).toMatchObject([{ state: 'refused', reason: 'authorization_changed', result }]);
    expect(post).not.toHaveBeenCalled();
  });

  it('withholds a successful reply on loss of authority during post', async () => {
    post.mockImplementation(async (_machine, _path, { callId }) => {
      savedMemberPairings.renew(machine);
      return receipt(callId);
    });
    expect(detail(await send())).toMatchObject({ status: 'unknown', error: 'authorization_changed' });
    expect(file.deliveries[0].state).toBe('indeterminate');
  });

  it.each(['http', 'indeterminate', 'foreign receipt', 'persistence'])('treats an unconfirmed result as unknown (%s)', async kind => {
    post.mockImplementation(async (_machine, _path, { callId }) => {
      if (kind === 'persistence') update.mockRejectedValueOnce(new Error('full'));
      const reply = receipt(kind === 'foreign receipt' ? 'other' : callId, answer, kind === 'indeterminate' ? kind : 'delivered');
      return { ...reply, status: kind === 'http' ? 503 : 200 };
    });
    expect(detail(await send())).toMatchObject({ status: 'unknown', error: 'group_outcome_unconfirmed' });
    expect(file.deliveries[0].state).toBe('indeterminate');
    expect(dispose).toHaveBeenCalledOnce();
  });
});

function pendingReply(overrides: Record<string, unknown>) {
  post.mockImplementationOnce(async (_machine, _path, { callId }) => receipt(callId,
    compactResult({ status: 'needs_approval', callId, requestIds: ['ask'], expiresAt: date(100), ...overrides }, true),
    'retry_later', 'group_approval_pending'));
}

describe('approval lifetime', () => {
  it.each([
    { callId: 'wrong' }, { requestIds: [] }, { requestIds: ['a', 'b', 'c'] }, { requestIds: ['x'.repeat(201)] }, { expiresAt: date() },
  ])('retires a malformed pending receipt %#', async invalid => {
    pendingReply(invalid);
    expect(detail(await send())).toMatchObject({ status: 'unknown', error: 'invalid_group_approval_reply' });
    expect(dispose).toHaveBeenCalledOnce();
    expect(file.deliveries[0].state).toBe('indeterminate');
  });

  it('caps a host approval at the original delivery lifetime and refuses it at expiry', async () => {
    const requestIds = ['x'.repeat(200)];
    pendingReply({ requestIds, expiresAt: date(DELIVERY_MAX_AGE_MS + 1) });
    const { callId } = detail(await send());
    expect(groupCallFollowUpRefusal('caller', callId)).toBeUndefined();
    expect(groupCallFollowUpRefusal('other', callId)?.refuse).toBe(true);
    vi.setSystemTime(now + DELIVERY_MAX_AGE_MS);
    expect(groupCallFollowUpRefusal('caller', callId)?.refuse).toBe(true);
    expect(detail(await send({ callId, requestIds, dispose: undefined }))).toMatchObject({ error: 'group_follow_up_unavailable' });
    expect(post).toHaveBeenCalledOnce();
    clearGroupCalls();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it.each(['original', 'follow-up'])('requires both grants if the %s grant was withdrawn', async which => {
    pendingReply({});
    const { callId } = detail(await send());
    authorize.mockResolvedValue(which !== 'original');
    const result = await send({ callId, requestIds: ['ask'], authorize: async () => which !== 'follow-up', dispose: undefined });
    expect(detail(result)).toMatchObject({ error: 'authorization_changed' });
    expect(post).toHaveBeenCalledOnce();
  });
});

describe('recipient admission and settlement', () => {
  it.each([date(-DELIVERY_MAX_AGE_MS), date(CLOCK_SKEW_MS + 1), 'invalid'])('rejects an invalid issue time %s before capture', async groupIssuedAt => {
    expect(await receiveGroupAgentCall(machine, { ...body(), groupIssuedAt }, authority)).toMatchObject({ status: 403, error: 'group_call_expired' });
    expect(capture).not.toHaveBeenCalled();
  });

  it('accepts the exact clock skew limit under a direct epoch and live request only', async () => {
    const call = { ...body(), groupIssuedAt: date(CLOCK_SKEW_MS) };
    expect(await receiveGroupAgentCall(machine, { ...call, epoch: undefined }, authority)).toMatchObject({ error: 'group_calls_unavailable' });
    authority.assertRequest.mockImplementationOnce(() => { throw new Error('revoked'); });
    expect(await receiveGroupAgentCall(machine, call, authority)).toMatchObject({ error: 'authorization_revoked' });
    expect(capture).not.toHaveBeenCalled();
    expect(await receiveGroupAgentCall(machine, call, authority)).toMatchObject({ delivery: { state: 'delivered' } });
  });

  it('bounds new claims per direction without blocking receipts or another agent', async () => {
    for (let i = 0; i < RATE_LIMIT.calls; i++) {
      const outcome = await receiveGroupAgentCall(machine, { ...body(), callId: String(i) }, authority);
      expect(outcome).toMatchObject({ delivery: { state: 'delivered' } });
    }
    expect(await receiveGroupAgentCall(machine, body(), authority)).toMatchObject({ status: 429, error: 'rate_limited' });
    expect(await receiveGroupAgentCall(machine, { ...body(), callId: '0' }, authority)).toMatchObject({ delivery: { state: 'delivered' } });
    expect(await receiveGroupAgentCall(machine, { ...body(), to: 'other' }, authority)).toMatchObject({ delivery: { state: 'delivered' } });
    expect(run).toHaveBeenCalledTimes(RATE_LIMIT.calls + 1);
  });

  it('does not share a running private result with another request for the same id', async () => {
    const first = receiveGroupAgentCall(machine, body(), authority);
    const duplicate = receiveGroupAgentCall(machine, body(), authority);
    const conflict = receiveGroupAgentCall(machine, { ...body(), args: { different: true } }, authority);
    expect(await Promise.all([first, duplicate, conflict])).toMatchObject([
      { result: answer }, { delivery: { state: 'indeterminate' }, result: compactResult({ status: 'unknown', callId: 'id', error: 'group_call_in_flight' }, true) },
      { status: 400, error: 'idempotency_conflict' },
    ]);
    expect(run).toHaveBeenCalledOnce();
  });

  it('stops before the native effect if the service retires during the durable claim', async () => {
    afterCommit = nextLifecycle;
    expect(await receiveGroupAgentCall(machine, body(), authority)).toMatchObject({ delivery: { state: 'indeterminate' } });
    expect(file.inbox[0].state).toBe('claimed');
    expect(run).not.toHaveBeenCalled();
  });

  it('binds final publication to the original admission even after execution finishes', async () => {
    await receiveGroupAgentCall(machine, body(), authority);
    const publish = authority.bindPublication.mock.calls[0][0];
    current.mockImplementation(() => { throw new Error('retired'); });
    expect(publish).toThrow('retired');
  });

  it.each([false, true])('separates definite refusal from an uncertain native failure (before effect %s)', async before => {
    run.mockResolvedValue({ kind: 'completed', result: textResult('private failure', true), ...(before && { refusedBeforeEffect: true }) });
    const state = before ? 'refused' : 'indeterminate';
    expect(await receiveGroupAgentCall(machine, body(), authority)).toMatchObject({ delivery: { state } });
    expect(file.inbox[0].state).toBe(state);
    expect(JSON.stringify(file)).not.toContain('private failure');
  });

  it.each([99, 100])('only resumes the captured operation before its deadline (%i ms)', async elapsed => {
    run.mockResolvedValueOnce({ kind: 'pending', requestIds: ['ask'], expiresAt: date(100) });
    expect(await receiveGroupAgentCall(machine, body(), authority)).toMatchObject({ delivery: { state: 'retry_later', reason: 'group_approval_pending' } });
    vi.setSystemTime(now + elapsed);
    const resumed = await receiveGroupAgentCall(machine, { ...body(), groupApproval: ['ask'] }, authority);
    if (elapsed < 100) {
      expect(resumed).toMatchObject({ result: answer, delivery: { state: 'delivered' } });
      expect(run).toHaveBeenLastCalledWith(expect.any(Function), ['ask']);
      expect(file.inbox[0].reason).toBeUndefined();
    } else {
      expect(resumed).toMatchObject({ delivery: { state: 'indeterminate' } });
      expect(run).toHaveBeenCalledOnce();
    }
    expect(capture).toHaveBeenCalledOnce();
  });
});
