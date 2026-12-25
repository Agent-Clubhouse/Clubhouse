/** MCP router → real request service; all transport/runtime/settings effects are inert. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FederatedRequest } from '../../shared/dispatcher-federation-requests';
import type { Handoff } from '../../shared/handoffs';
import type { FederationRequestFile } from './dispatcher-federation-requests';
const h = vi.hoisted(() => ({
  file: undefined as unknown as FederationRequestFile,
  selfPairing: 'local-pair',
  pairing: 'remote-pair',
  guardCurrent: true,
  guardSender: 'local-pair',
  guardReceiver: 'remote-pair',
  machine: Array(16).fill('bb').join(':'),
  enabled: true,
  controllerId: 'controller' as string | null,
  isNetwork: true,
  direction: {} as Record<string, unknown> | undefined,
  remoteController: { agentId: 'remote-controller', name: 'Laptop Dispatcher' } as { agentId: string | null; name?: string } | undefined,
  remoteLabel: undefined as string | undefined,
  requestsById: {} as Record<string, { id: string; federationInputs?: FederatedRequest[] }>,
  onDispatcherChangedCb: undefined as (() => void) | undefined,
  ancestryKnown: true,
  ancestryEpoch: 0,
  ancestryGeneration: 0,
  inputs: new Array<FederatedRequest>(),
  send: vi.fn(),
  delivery: vi.fn(),
  startTracking: vi.fn(),
  stopTracking: vi.fn(),
  deliverToDispatcher: vi.fn(),
  deliverToChat: vi.fn(),
  beginRemoteRequest: vi.fn(),
  noteHandedOff: vi.fn(),
  recordFederationHandoff: vi.fn(),
}));
vi.mock('./dispatcher-federation-requests', async original => ({ ...await original<typeof import('./dispatcher-federation-requests')>(),
  createFederationRequestStore: () => ({ get: () => structuredClone(h.file), update: async (change: (file: FederationRequestFile) => void, current = () => true) => {
    const next = structuredClone(h.file); change(next); if (!current()) throw new Error('retired'); h.file = next;
  } }),
}));
vi.mock('./dispatcher-federation-context', () => ({
  onFederationTurnInput: vi.fn(), federationTurnInputs: () => h.inputs,
  requireKnownFederationTurnInputs: () => { if (!h.ancestryKnown) throw new Error('Causal input ancestry is unknown'); return h.inputs; },
  captureKnownFederationTurnInputs: () => {
    if (!h.ancestryKnown) throw new Error('Causal input ancestry is unknown');
    const epoch = h.ancestryEpoch, generation = h.ancestryGeneration, inputs = JSON.stringify(h.inputs);
    return () => {
      if (epoch !== h.ancestryEpoch || generation !== h.ancestryGeneration || inputs !== JSON.stringify(h.inputs)) throw new Error('The causal input session or ancestry changed');
      if (!h.ancestryKnown) throw new Error('Causal input ancestry is unknown');
      return h.inputs;
    };
  },
  startFederationTurnTracking: (id: string) => { h.startTracking(id); return () => { h.stopTracking(id); }; },
  withFederationInput: vi.fn((_input: unknown, fn: () => unknown) => fn()),
}));
vi.mock('./annex-agent-calls', () => ({
  captureControllerPublication: () => ({
    current: () => h.guardCurrent,
    epoch: { get sender() { return h.guardSender; }, get receiver() { return h.guardReceiver; } },
  }),
  forwardPreparedAgentCall: h.send, flushOutbox: vi.fn(), getDelivery: h.delivery, isNetworkComputer: () => h.isNetwork,
}));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: 'LOCAL' }) }));
vi.mock('./annex-network-membership', () => ({ ownPairing: () => ({ id: h.selfPairing }) }));
vi.mock('./annex-peers', () => ({
  listPeers: () => [
    { fingerprint: '00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00', alias: 'WrongPeer', pairingId: 'other-pair' },
    { fingerprint: h.machine.toUpperCase(), alias: 'Host', pairingId: h.pairing },
  ],
}));
vi.mock('./dispatcher-federation', () => ({ controllerDirection: () => h.direction, remoteFederationController: () => h.remoteController }));
vi.mock('./dispatcher/dispatcher-service', () => ({
  dispatcherDisplayName: () => 'Dispatcher',
  getDispatcherAgentId: () => h.controllerId,
  isDispatcherEnabled: () => h.enabled,
  onDispatcherChanged: (cb: () => void) => { h.onDispatcherChangedCb = cb; return () => { if (h.onDispatcherChangedCb === cb) h.onDispatcherChangedCb = undefined; }; },
}));
vi.mock('./dispatcher/dispatcher-requests', () => ({
  getRequest: (id: string) => h.requestsById[id],
  beginRemoteRequest: h.beginRemoteRequest,
  noteHandedOff: h.noteHandedOff,
  settleFederatedRequest: vi.fn(),
  workTurnMark: () => 'mark-1',
}));
vi.mock('./clubhouse-mcp/tools/dispatcher-delivery', () => ({ deliverToDispatcher: h.deliverToDispatcher }));
vi.mock('./dispatcher/dispatcher-channel', () => ({ deliverToChat: h.deliverToChat }));
vi.mock('./dispatcher/dispatcher-memory-timeline', () => ({ appendTimeline: vi.fn() }));
vi.mock('./dispatcher-federation-handoffs', () => ({ recordFederationHandoff: h.recordFederationHandoff }));
vi.mock('./dispatcher-presence', () => ({ remoteDispatcherLabelFor: () => h.remoteLabel }));
vi.mock('./dispatcher-federation-telemetry', () => ({ watchFederationTelemetry: () => () => {} }));
vi.mock('../telemetry/dispatcher-telemetry', () => ({ recordFederatedRequest: vi.fn(), recordFederationLimit: vi.fn() }));
vi.mock('../telemetry/facade', () => ({ tel: { exception: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import {
  countFederatedDuplicate,
  federatedRequests,
  receiveFederatedNewsCause,
  receiveFederatedRequest,
  startFederatedRequests,
} from './dispatcher-federation-runtime';
import { federationRequestRouter, publishFederationHandoff } from './dispatcher-federation-policy';
let stop: () => void;
const args = { request_id: 'local-request', request: 'Inspect fixture only' };
const offer = (extra = {}, caller = 'controller', target = `remote-controller@${h.machine}`) => federationRequestRouter()!.offer(caller, target, { ...args, ...extra });
const body = (reply: Awaited<ReturnType<typeof offer>>) => JSON.parse(reply.content[0].text!);
beforeEach(() => {
  vi.useFakeTimers();
  h.file = { version: 1, requests: [], paused: {}, crossings: {} };
  h.selfPairing = 'local-pair';
  h.pairing = 'remote-pair';
  h.guardCurrent = true;
  h.guardSender = 'local-pair';
  h.guardReceiver = 'remote-pair';
  h.enabled = true;
  h.controllerId = 'controller';
  h.isNetwork = true;
  h.direction = {};
  h.remoteController = { agentId: 'remote-controller', name: 'Laptop Dispatcher' };
  h.remoteLabel = undefined;
  h.requestsById = { 'local-request': { id: 'local-request' } };
  h.onDispatcherChangedCb = undefined;
  h.ancestryKnown = true;
  h.ancestryEpoch = 0;
  h.ancestryGeneration = 0;
  h.inputs.length = 0;
  h.startTracking.mockClear();
  h.stopTracking.mockClear();
  h.deliverToDispatcher.mockReset().mockResolvedValue({ delivery: 'prompt', woke: false });
  h.deliverToChat.mockReset().mockResolvedValue({ outcome: 'delivered' });
  h.beginRemoteRequest.mockReset().mockImplementation(async (id: string) => ({ id }));
  h.noteHandedOff.mockReset();
  h.recordFederationHandoff.mockReset().mockResolvedValue(undefined);
  h.delivery.mockReset();
  h.send.mockReset().mockImplementation(async (_caller, _target, _name, _tool, _args, _now, _cause, prepared) => { prepared('inert-delivery'); return { content: [{ type: 'text', text: 'Mock host refusal' }], isError: true }; });
  stop = startFederatedRequests();
});
afterEach(() => { stop(); vi.useRealTimers(); vi.restoreAllMocks(); });
it('returns truthful refusal, preserves it on repeated calls and sends an explicit new intent only once', async () => {
  const first = await offer(); const old = body(first).request;
  expect(first.isError).toBe(true); expect(body(first).message).toContain('Delivery to Host is refused'); expect(body(first).message).not.toContain('Waiting');
  expect(body(first).nextIntent.retry_of).toBe(old.id);
  expect(body(await offer()).request.id).toBe(old.id); expect(h.send).toHaveBeenCalledTimes(1);
  const nextArgs = { retry_of: old.id, new_intent_id: 'explicit-new-intent' };
  h.send.mockResolvedValueOnce({ content: [{ type: 'text', text: 'Queued only' }] });
  const next = body(await offer(nextArgs));
  expect(next.request.id).not.toBe(old.id); expect(next.request.outcome).toBe('under_way');
  expect(next.message).toContain('recipient acceptance and completion are unconfirmed');
  expect(body(await offer(nextArgs)).request.id).toBe(next.request.id); expect(h.send).toHaveBeenCalledTimes(2);
  expect(h.file.requests[0]).toMatchObject({ id: old.id, delivery: 'refused', reason: 'Mock host refusal' });
});
it('requires both explicit intent fields and the existing local request/controller, without sending', async () => {
  for (const extra of [{ retry_of: 'old' }, { new_intent_id: 'new' }, { retry_of: '', new_intent_id: 'new' }, { request_id: 'other-request' }]) expect((await offer(extra)).isError).toBe(true);
  expect((await offer({}, 'unrelated-agent')).isError).toBe(true);
  expect(h.send).not.toHaveBeenCalled();
});
it('does not adopt a new pairing for a successor', async () => {
  const old = body(await offer()).request;
  h.pairing = 'replacement'; expect((await offer({ retry_of: old.id, new_intent_id: 'new' })).isError).toBe(true);
  expect(h.send).toHaveBeenCalledTimes(1);
});
it.each(['delivered', 'expired'] as const)('describes %s delivery without claiming receiver completion', async delivery => {
  const old = body(await offer()).request; h.file.requests[0].delivery = delivery;
  const reply = await offer(); expect(body(reply).request.id).toBe(old.id);
  expect(body(reply).message).toContain(delivery === 'delivered' ? 'Delivery does not confirm completion' : 'is expired');
  expect(reply.isError).toBe(delivery === 'expired' ? true : undefined);
  expect(h.send).toHaveBeenCalledTimes(1);
});

it('surfaces an indeterminate host effect as unknown and never automatically creates a new intent', async () => {
  h.delivery.mockReturnValue({ state: 'indeterminate' });
  const first = body(await offer());
  expect(first.request.deliveryUncertain).toBe(true);
  expect(first.message).toContain('Delivery outcome on Host is unknown');
  expect(first.message).toContain('may have started work');
  expect(body(await offer()).request.id).toBe(first.request.id);
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.send).toHaveBeenCalledTimes(1);
  expect(h.file.requests).toHaveLength(1);
});

it('lets an explicit answered report outrank earlier uncertain delivery and offers no successor', async () => {
  const old = body(await offer()).request;
  Object.assign(h.file.requests[0], { outcome: 'answered', deliveryUncertain: true, reason: 'Receiver finished this task' });
  const reply = await offer();
  expect(body(reply).request.id).toBe(old.id);
  expect(body(reply).message).toContain('Host reports answered');
  expect(body(reply).nextIntent).toBeUndefined(); expect(reply.isError).toBeUndefined();
  expect(h.send).toHaveBeenCalledTimes(1);
});

it('reports queued sender admission with the actual selected peer and never claims receiver acceptance or completion', async () => {
  h.send.mockImplementationOnce(async (_caller, _target, _name, _tool, _args, _now, _cause, prepared) => {
    prepared('inert-offline-delivery'); return { content: [{ type: 'text', text: 'Offline; queued at sender' }] };
  });
  const offered = await offer(); const receipt = body(offered);
  expect(offered.isError).toBeUndefined();
  expect(receipt.request).toMatchObject({ direction: 'outgoing', callerId: 'controller', machineId: h.machine, targetId: 'remote-controller',
    originRequestId: args.request_id, localRequestId: args.request_id, text: args.request,
    delivery: 'accepted', deliveryId: 'inert-offline-delivery', outcome: 'under_way' });
  expect(receipt.message).toBe('Queued for Host; recipient acceptance and completion are unconfirmed. Explicit work outcome: under_way.');
  expect(h.send).toHaveBeenCalledTimes(1);
  expect(h.send.mock.calls[0][1]).toBe(`remote-controller@${h.machine}`);
  expect(body(await offer()).request.id).toBe(receipt.request.id);
  expect(h.send).toHaveBeenCalledTimes(1);
});

it('refuses an unknown ancestry before admitting a new root or forwarding, while known-empty ordinary work remains allowed', async () => {
  h.send.mockClear();
  h.ancestryKnown = false;
  const refused = await offer();
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain('Causal input ancestry is unknown');
  expect(h.file.requests).toEqual([]);
  expect(h.send).not.toHaveBeenCalled();
  expect(() => federationRequestRouter()!.cause('controller')).toThrow('Causal input ancestry is unknown');
  await expect(federationRequestRouter()!.before('controller', h.machine, 'remote-controller', undefined, { message: 'synthetic news' }, 'send_message'))
    .rejects.toThrow('Causal input ancestry is unknown');
  expect(h.file.news).toBeUndefined();
  expect(h.file.requests).toEqual([]);
  expect(h.send).not.toHaveBeenCalled();
  h.ancestryKnown = true;
  await offer();
  expect(h.file.requests).toHaveLength(1);
  expect(h.send).toHaveBeenCalledTimes(1);
});

it.each(['session', 'generation', 'ancestry', 'known-empty'] as const)('refuses a stale cause before any outgoing news write after %s changes', async (change) => {
  const incoming = (id: string): FederatedRequest => ({
    id, direction: 'incoming', callerId: 'controller', targetId: 'controller', machineId: h.machine,
    origin: { machineId: h.machine, machineName: 'Synthetic host', agentId: 'remote-controller', agentName: 'Synthetic controller' },
    originRequestId: id, localRequestId: `local-${id}`, text: 'Synthetic cause', cause: { rootId: `root-${id}`, depth: 2 },
    epoch: { sender: 'local-pair', receiver: h.pairing }, createdAt: Date.now(), expiresAt: Date.now() + 60_000,
    delivery: 'delivered', outcome: 'under_way', revision: 0, receivedRevision: 0, duplicates: 0,
  });
  h.send.mockClear();
  h.inputs = change === 'known-empty' ? [] : [incoming('synthetic-A')];
  const router = federationRequestRouter()!;
  const args = { message: 'synthetic old news' };
  const old = router.cause('controller', args);
  if (change === 'known-empty') expect(old).toBeUndefined();
  else expect(old?.rootId).toBe('root-synthetic-A');
  if (change === 'session' || change === 'known-empty') h.ancestryEpoch++;
  if (change === 'generation') h.ancestryGeneration++;
  h.inputs = [incoming('synthetic-B')];
  const before = structuredClone(h.file);
  await expect(router.before('controller', h.machine, 'remote-controller', old, args, 'send_message')).rejects.toThrow('The causal input');
  expect(h.file).toEqual(before);
  expect(h.send).not.toHaveBeenCalled();
  const freshArgs = structuredClone(args);
  const fresh = router.cause('controller', freshArgs);
  await router.before('controller', h.machine, 'remote-controller', fresh, freshArgs, 'send_message');
  expect(h.file.news?.[h.machine]?.cause.rootId).toBe('root-synthetic-B');
});


it('keeps known-empty selection proofs separate for independently cloned identical arguments', async () => {
  const router = federationRequestRouter()!;
  const input = { message: 'synthetic identical news' };
  const firstArgs = structuredClone(input), secondArgs = structuredClone(input);
  expect(router.cause('controller', firstArgs)).toBeUndefined();
  h.ancestryEpoch++;
  expect(router.cause('controller', secondArgs)).toBeUndefined();
  await expect(router.before('controller', h.machine, 'remote-controller', undefined, firstArgs, 'send_message'))
    .rejects.toThrow('The causal input session or ancestry changed');
  expect(h.file.news).toBeUndefined();
  await router.before('controller', h.machine, 'remote-controller', undefined, secondArgs, 'send_message');
  expect(h.file.news?.[h.machine]).toMatchObject({ callerId: 'controller', direction: 'outgoing' });
  // Refreshing the independent second clone cannot refresh the first proof.
  await expect(router.before('controller', h.machine, 'remote-controller', undefined, firstArgs, 'send_message'))
    .rejects.toThrow('The causal input session or ancestry changed');
});

const incomingSample = (id: string, depth = 2): FederatedRequest => ({
  id,
  direction: 'incoming',
  callerId: 'controller',
  targetId: 'controller',
  machineId: h.machine,
  origin: { machineId: h.machine, machineName: 'Host', agentId: 'remote-controller', agentName: 'Laptop Dispatcher' },
  originRequestId: `origin-${id}`,
  localRequestId: 'local-request',
  text: 'Synthetic task',
  cause: { rootId: `root-${id}`, depth },
  epoch: { sender: 'local-pair', receiver: 'remote-pair' },
  createdAt: Date.now(),
  expiresAt: Date.now() + 60_000,
  delivery: 'delivered',
  outcome: 'under_way',
  revision: 0,
  receivedRevision: 0,
  duplicates: 0,
});

it('tracks controller lifecycle changes and stops previous turn tracking when controller clears or changes', () => {
  stop();
  h.startTracking.mockClear();
  h.stopTracking.mockClear();
  h.controllerId = null;
  stop = startFederatedRequests();
  expect(h.startTracking).not.toHaveBeenCalled();

  h.controllerId = 'ctrl-1';
  h.onDispatcherChangedCb?.();
  expect(h.startTracking).toHaveBeenCalledExactlyOnceWith('ctrl-1');

  // Same controller firing again is a no-op.
  h.onDispatcherChangedCb?.();
  expect(h.startTracking).toHaveBeenCalledTimes(1);
  expect(h.stopTracking).not.toHaveBeenCalled();

  // Changing to null stops previous tracking without starting a new one.
  h.controllerId = null;
  h.onDispatcherChangedCb?.();
  expect(h.stopTracking).toHaveBeenCalledExactlyOnceWith('ctrl-1');
  expect(h.startTracking).toHaveBeenCalledTimes(1);
});

it('inherits persisted requestInputs only for the active controller and ignores non-string request_id', () => {
  const linked = incomingSample('linked-req', 4);
  h.requestsById['local-request'] = { id: 'local-request', federationInputs: [linked] };
  h.requestsById['123'] = { id: '123', federationInputs: [incomingSample('num-req', 6)] };
  const router = federationRequestRouter()!;
  expect(router.cause('controller', { request_id: 'local-request' })).toEqual({ rootId: 'root-linked-req', depth: 5, parentId: 'linked-req' });
  expect(router.cause('other-agent', { request_id: 'local-request' })).toBeUndefined();
  expect(router.cause('controller', { request_id: 123 })).toBeUndefined();
  // Omitting args entirely must succeed without attempting to attach a WeakMap proof to undefined.
  expect(router.cause('controller')).toBeUndefined();
});

it('rejects plain string errors verbatim (unquoted) and validates target machine, request fields, refusal and non-Error catches', async () => {
  const wrongCaller = await offer({}, 'other-agent');
  expect(wrongCaller.isError).toBe(true);
  expect(wrongCaller.content[0].text).toBe('Only this controller may hand off a remote request.');

  const noMachine = await offer({}, 'controller', 'local-agent-only');
  expect(noMachine.isError).toBe(true);
  expect(noMachine.content[0].text).toBe('Give request and the local request_id on a remote controller connection.');

  const badRequest = await offer({ request: 42 });
  expect(badRequest.isError).toBe(true);
  expect(badRequest.content[0].text).toBe('Give request and the local request_id on a remote controller connection.');

  const badReqId = await offer({ request_id: null });
  expect(badReqId.isError).toBe(true);
  expect(badReqId.content[0].text).toBe('Give request and the local request_id on a remote controller connection.');

  const badRetry = await offer({ retry_of: 123, new_intent_id: 'new' });
  expect(badRetry.isError).toBe(true);
  expect(badRetry.content[0].text).toBe('Give both retry_of and a stable new_intent_id for an explicit separate submission.');

  // Surface indeterminate from delivery store even when request.deliveryUncertain is false.
  h.send.mockImplementationOnce(async (_c, _t, _n, _tool, _a, _now, _cause, prepared) => {
    prepared('live-delivery');
    return { content: [{ type: 'text', text: 'Queued' }] };
  });
  h.delivery.mockReturnValue({ state: 'indeterminate' });
  const uncertainReply = await offer();
  expect(body(uncertainReply).request.deliveryUncertain).toBeUndefined();
  expect(body(uncertainReply).message).toContain('Delivery outcome on Host is unknown');

  // Catch FederationRefusal as structured JSON error details.
  h.file.crossings[h.machine] = Array(20).fill(Date.now());
  const rateRefused = await offer({ request_id: 'local-request' });
  // Use a fresh local request so it does not replay the previous outgoing request.
  h.requestsById['local-request-2'] = { id: 'local-request-2' };
  const rateRefusedNew = await offer({ request_id: 'local-request-2' });
  expect(rateRefused.isError).toBeUndefined();
  expect(rateRefusedNew.isError).toBe(true);
  expect(JSON.parse(rateRefusedNew.content[0].text!)).toEqual({
    error: expect.objectContaining({ code: 'rate_limited' }),
  });

  // Catch Error instance via err.message (no "Error: " prefix) and non-Error throw cleanly via String(err).
  h.file.crossings[h.machine] = [];
  h.requestsById['local-request-3'] = { id: 'local-request-3' };
  const origOffer = federatedRequests()!.offer;
  vi.spyOn(federatedRequests()!, 'offer').mockRejectedValueOnce(new Error('plain-error-message'));
  const plainErr = await offer({ request_id: 'local-request-3' });
  expect(plainErr.isError).toBe(true);
  expect(plainErr.content[0].text).toBe('plain-error-message');

  vi.spyOn(federatedRequests()!, 'offer').mockRejectedValueOnce('raw-string-failure');
  const rawErr = await offer({ request_id: 'local-request-3' });
  expect(rawErr.isError).toBe(true);
  expect(rawErr.content[0].text).toBe('raw-string-failure');
  expect(origOffer).toBeTypeOf('function');
});

it.each(['guard-retired', 'disabled', 'sender-epoch', 'receiver-epoch', 'no-direction', 'stopped'] as const)(
  'enforces every authorized() revocation predicate (%s) during reconciliation',
  async (mode) => {
    h.send.mockImplementationOnce(async (_c, _t, _n, _tool, _a, _now, _cause, prepared) => {
      prepared('d1');
      return { content: [{ type: 'text', text: 'Queued' }] };
    });
    await offer();
    const api = federatedRequests()!;
    // Ensure awaitingController does not hold the request accepted while testing authorized() failure.
    h.isNetwork = false;
    if (mode === 'guard-retired') h.guardCurrent = false;
    if (mode === 'disabled') h.enabled = false;
    if (mode === 'sender-epoch') h.guardSender = 'new-local-pair';
    if (mode === 'receiver-epoch') h.guardReceiver = 'new-remote-pair';
    if (mode === 'no-direction') h.direction = undefined;
    if (mode === 'stopped') stop();
    await api.reconcile();
    expect(h.file.requests[0].delivery).toBe('refused');
  },
);

it.each(['waiting', 'guard-retired', 'disabled', 'not-network', 'sender-epoch', 'receiver-epoch', 'controller-published', 'stopped'] as const)(
  'enforces every awaitingController() predicate (%s) when controller direction is absent',
  async (mode) => {
    h.send.mockImplementationOnce(async (_c, _t, _n, _tool, _a, _now, _cause, prepared) => {
      prepared('d1');
      return { content: [{ type: 'text', text: 'Queued' }] };
    });
    await offer();
    const api = federatedRequests()!;
    // Controller direction is absent, and remote controller has not published yet.
    h.direction = undefined;
    h.remoteController = { agentId: null };
    if (mode === 'guard-retired') h.guardCurrent = false;
    if (mode === 'disabled') h.enabled = false;
    if (mode === 'not-network') h.isNetwork = false;
    if (mode === 'sender-epoch') h.guardSender = 'changed-sender';
    if (mode === 'receiver-epoch') h.guardReceiver = 'changed-receiver';
    if (mode === 'controller-published') h.remoteController = { agentId: 'remote-controller' };
    if (mode === 'stopped') stop();
    await api.reconcile();
    expect(h.file.requests[0].delivery).toBe(mode === 'waiting' ? 'accepted' : 'refused');
  },
);

it.each(['guard-retired', 'sender-epoch', 'receiver-epoch', 'stopped'] as const)(
  'enforces authorizedNews() revocation predicates (%s) on incoming news',
  async (mode) => {
    const api = federatedRequests()!;
    const req = {
      origin: { machineId: h.machine, machineName: 'Host', agentId: 'remote-controller', agentName: 'Dispatcher' },
      targetId: 'controller',
      deliveryId: 'news-1',
      cause: { rootId: 'news-root', depth: 0 },
      tool: 'send_message',
      args: { message: 'hello' },
    };
    if (mode === 'guard-retired') h.guardCurrent = false;
    if (mode === 'sender-epoch') h.guardSender = 'changed-sender';
    if (mode === 'receiver-epoch') h.guardReceiver = 'changed-receiver';
    if (mode === 'stopped') {
      stop();
      await expect(api.news(req.origin, req.targetId, req.cause, req.args, req.tool, req.deliveryId)).rejects.toThrow('retired');
      return;
    }
    await expect(receiveFederatedNewsCause(req)).rejects.toThrow('retired');
  },
);

it('presents incoming triage with admission checks, readiness errors, queued race refusal, and woke/prompt handoff notes', async () => {
  const envelope = { v: 1, kind: 'request', id: 'inc-1', originRequestId: 'orig-1', text: 'Inspect remote repo' };
  const incomingReq = {
    origin: { machineId: h.machine, machineName: 'Host', agentId: 'remote-controller', agentName: 'Laptop Dispatcher' },
    targetId: 'controller',
    deliveryId: 'del-inc-1',
    cause: { rootId: 'inc-1', depth: 0 },
    tool: 'hand_off_request',
    args: { envelope },
  };

  // 1. Not ready when controller is null or disabled (leaves promptState pending).
  h.controllerId = null;
  await receiveFederatedRequest(incomingReq);
  expect(h.file.requests[0].promptState).toBe('pending');
  expect(h.deliverToDispatcher).not.toHaveBeenCalled();

  h.controllerId = 'controller';
  h.enabled = false;
  await federatedRequests()!.reconcile();
  expect(h.file.requests[0].promptState).toBe('pending');
  h.enabled = true;

  // 2. Delivery returning exact not-ready text throws FederationInputNotReady -> stays pending.
  h.deliverToDispatcher.mockResolvedValueOnce({ text: 'The receiving controller is not ready for remote input.' });
  await federatedRequests()!.reconcile();
  expect(h.file.requests[0].promptState).toBe('pending');

  // 3. Normal woke delivery calls noteHandedOff with 'woke', submit: true, routed text === r.text, and verifies admission() gates.
  // Use a distinct remoteLabel to prove triage uses origin (not remoteDispatcherLabelFor).
  h.remoteLabel = 'Remote Label Override';
  let capturedDelivery: { admission: () => boolean; submit: boolean; routed: { text: string; sender: { name: string } }[] } | undefined;
  h.deliverToDispatcher.mockImplementationOnce(async (opts: { admission: () => boolean; submit: boolean; routed: { text: string; sender: { name: string } }[] }) => {
    capturedDelivery = opts;
    return { woke: true, delivery: 'prompt' };
  });
  await federatedRequests()!.reconcile();
  expect(capturedDelivery).toBeDefined();
  expect(capturedDelivery!.submit).toBe(true);
  expect(capturedDelivery!.routed[0].text).toBe('Inspect remote repo');
  expect(capturedDelivery!.routed[0].sender.name).toBe('Laptop Dispatcher on Host');
  const capturedAdmission = capturedDelivery!.admission;
  expect(h.file.requests[0].promptState).toBe('accepted');
  expect(h.noteHandedOff).toHaveBeenCalledWith(h.file.requests[0].localRequestId, 'woke', 'mark-1');
  expect(capturedAdmission!()).toBe(true);
  h.guardCurrent = false; expect(capturedAdmission!()).toBe(false); h.guardCurrent = true;
  h.guardSender = 'other'; expect(capturedAdmission!()).toBe(false); h.guardSender = 'local-pair';
  h.guardReceiver = 'other'; expect(capturedAdmission!()).toBe(false); h.guardReceiver = 'remote-pair';
  h.enabled = false; expect(capturedAdmission!()).toBe(false); h.enabled = true;
  h.direction = undefined; expect(capturedAdmission!()).toBe(false); h.direction = {};

  // 4. Non-woke prompt delivery calls noteHandedOff with 'prompt'.
  const inc2 = { ...incomingReq, deliveryId: 'del-inc-2', args: { envelope: { ...envelope, id: 'inc-2' } } };
  h.deliverToDispatcher.mockResolvedValueOnce({ woke: false, delivery: 'prompt' });
  await receiveFederatedRequest(inc2);
  expect(h.noteHandedOff).toHaveBeenLastCalledWith(h.file.requests[1].localRequestId, 'prompt', 'mark-1');

  // 5. Runtime returning delivery: 'queued' during readiness race leaves promptState claimed (not accepted/pending).
  const inc3 = { ...incomingReq, deliveryId: 'del-inc-3', args: { envelope: { ...envelope, id: 'inc-3' } } };
  h.deliverToDispatcher.mockResolvedValueOnce({ delivery: 'queued' });
  await receiveFederatedRequest(inc3);
  expect(h.file.requests[2].promptState).toBe('claimed');

  // 6. Delivery returning another error text leaves promptState claimed (not pending).
  const inc4 = { ...incomingReq, deliveryId: 'del-inc-4', args: { envelope: { ...envelope, id: 'inc-4' } } };
  h.deliverToDispatcher.mockResolvedValueOnce({ text: 'Unexpected runtime error' });
  await receiveFederatedRequest(inc4);
  expect(h.file.requests[3].promptState).toBe('claimed');

  // After stop(), captured admission must return false.
  stop();
  expect(capturedAdmission!()).toBe(false);
});

it('presents reply, needs_user, and failure notices with exact sender formatting, request linkage, and chat outcome checks', async () => {
  // Create an outgoing request so we can receive a reply and test reply + failure presentation.
  h.send.mockImplementationOnce(async (_c, _t, _n, _tool, _a, _now, _cause, prepared) => {
    prepared('out-del-1');
    return { content: [{ type: 'text', text: 'Queued' }] };
  });
  const sent = body(await offer()).request;
  h.beginRemoteRequest.mockClear();
  h.noteHandedOff.mockClear();

  // Reply presentation: uses fallback sender with peer alias from listPeers (distinct from origin), routed text === reply text, no beginRemoteRequest/noteHandedOff.
  let replyDelivery: { routed: { text: string; sender: { name: string } }[] } | undefined;
  h.deliverToDispatcher.mockImplementationOnce(async (opts: { routed: { text: string; sender: { name: string } }[] }) => {
    replyDelivery = opts;
    return { delivery: 'prompt', woke: false };
  });
  await receiveFederatedRequest({
    origin: { machineId: h.machine, machineName: 'Host', agentId: 'remote-controller', agentName: 'Origin Agent Name' },
    targetId: 'controller',
    deliveryId: 'reply-del-1',
    cause: { rootId: sent.cause.rootId, depth: 1, parentId: sent.id },
    tool: 'hand_off_request',
    args: { envelope: { v: 1, kind: 'reply', id: sent.id, originRequestId: 'local-request', revision: 1, outcome: 'answered', text: 'Subtask complete' } },
  });
  expect(replyDelivery).toBeDefined();
  expect(replyDelivery!.routed[0].sender.name).toBe('Laptop Dispatcher on Host');
  expect(replyDelivery!.routed[0].text).toBe('Subtask complete');
  expect(h.beginRemoteRequest).not.toHaveBeenCalled();
  expect(h.noteHandedOff).not.toHaveBeenCalled();

  // needs_user presentation on an incoming request: from is origin, message has "asks:", no local outgoing request field.
  await receiveFederatedRequest({
    origin: { machineId: h.machine, machineName: 'Host', agentId: 'remote-controller', agentName: 'Laptop Dispatcher' },
    targetId: 'controller',
    deliveryId: 'inc-nu',
    cause: { rootId: 'inc-nu', depth: 0 },
    tool: 'hand_off_request',
    args: { envelope: { v: 1, kind: 'request', id: 'inc-nu', originRequestId: 'orig-nu', text: 'Need decision' } },
  });
  h.deliverToChat.mockResolvedValueOnce({ outcome: 'started' });
  await federatedRequests()!.triage('controller', 'inc-nu', 'needs_user', 'Please approve');
  expect(h.deliverToChat).toHaveBeenCalledWith('controller', {
    message: 'Laptop Dispatcher on Host asks: Need decision\nPlease approve',
    from: 'Laptop Dispatcher on Host',
    kind: 'needs_user',
  });
  expect(h.file.requests.find((r) => r.id === 'inc-nu')?.noticePending).toBeUndefined();

  // failure presentation on an outgoing request: includes request linkage when getRequest finds it, retains noticePending if chat fails.
  h.requestsById['local-request-fail'] = { id: 'local-request-fail' };
  h.send.mockImplementationOnce(async (_c, _t, _n, _tool, _a, _now, _cause, prepared) => {
    prepared('out-del-fail');
    return { content: [{ type: 'text', text: 'Queued' }] };
  });
  const failReq = body(await offer({ request_id: 'local-request-fail' })).request;
  h.delivery.mockImplementation((_c: string, id: string) => (id === 'out-del-fail' ? { state: 'refused', reason: 'Rejected' } : undefined));

  // Chat failure keeps noticePending durable.
  h.deliverToChat.mockResolvedValueOnce({ outcome: 'failed', error: 'chat unavailable' });
  await federatedRequests()!.reconcile();
  expect(h.file.requests.find((r) => r.id === failReq.id)?.noticePending).toBe('failure');
  expect(h.deliverToChat).toHaveBeenLastCalledWith('controller', {
    message: `Request local-request-fail to Host: refused. Rejected`,
    from: "Host's Dispatcher",
    kind: 'needs_user',
    request: 'local-request-fail',
  });

  // When chat delivers and getRequest no longer has local-request-fail, request field is omitted and notice clears.
  delete h.requestsById['local-request-fail'];
  h.deliverToChat.mockResolvedValueOnce({ outcome: 'delivered' });
  await federatedRequests()!.reconcile();
  expect(h.deliverToChat).toHaveBeenLastCalledWith('controller', {
    message: `Request local-request-fail to Host: refused. Rejected`,
    from: "Host's Dispatcher",
    kind: 'needs_user',
  });
  expect(h.file.requests.find((r) => r.id === failReq.id)?.noticePending).toBeUndefined();
});

it('records federation handoffs only when active, enabled, and sent from this machine', async () => {
  const handoff = {
    id: 'h-1',
    from: { machine: 'local', agentId: 'a1' },
    to: { machine: h.machine, via: 'dispatcher' },
  } as unknown as Handoff;

  h.remoteLabel = 'Concierge on Host';
  await publishFederationHandoff(handoff);
  expect(h.recordFederationHandoff).toHaveBeenCalledExactlyOnceWith(handoff, 'Concierge on Host');

  h.recordFederationHandoff.mockClear();
  h.enabled = false;
  await publishFederationHandoff(handoff);
  expect(h.recordFederationHandoff).not.toHaveBeenCalled();

  h.enabled = true;
  await publishFederationHandoff({ ...handoff, from: { machine: 'other-machine', agentId: 'a1' } } as unknown as Handoff);
  expect(h.recordFederationHandoff).not.toHaveBeenCalled();

  stop();
  await publishFederationHandoff(handoff);
  expect(h.recordFederationHandoff).not.toHaveBeenCalled();
});

it('detects conflicting or cross-caller causal proofs on shared args and cause objects', async () => {
  const router = federationRequestRouter()!;
  // 0. Repeating cause() for the same caller with unchanged ancestry on the same args object stays valid.
  const consistentArgs = { message: 'consistent' };
  router.cause('controller', consistentArgs);
  router.cause('controller', consistentArgs);
  await router.before('controller', h.machine, 'remote-controller', undefined, consistentArgs, 'send_message');

  // 1. Conflicting caller on the same args object marks BOTH previous (attached to cause1) and new proof conflicted.
  h.inputs = [incomingSample('conflict-1', 1)];
  const sharedArgs = { message: 'shared' };
  const firstCause = router.cause('controller', sharedArgs);
  expect(firstCause).toBeDefined();
  router.cause('other-agent', sharedArgs);
  await expect(router.before('other-agent', h.machine, 'remote-controller', undefined, sharedArgs, 'send_message'))
    .rejects.toThrow('Causal input selection is ambiguous');
  // The original proof attached to firstCause must also be marked conflicted even with fresh args.
  await expect(router.before('controller', h.machine, 'remote-controller', firstCause, { message: 'fresh' }, 'send_message'))
    .rejects.toThrow('Causal input selection is ambiguous');

  // 2. Same caller re-selecting on same args after ancestry changed marks proof conflicted.
  const staleSharedArgs = { message: 'stale-shared' };
  router.cause('controller', staleSharedArgs);
  h.ancestryEpoch++;
  router.cause('controller', staleSharedArgs);
  await expect(router.before('controller', h.machine, 'remote-controller', undefined, staleSharedArgs, 'send_message'))
    .rejects.toThrow('Causal input selection is ambiguous');

  // 3. Proof attached to cause object still triggers even when a fresh untracked args object is passed, and rejects wrong caller.
  h.inputs = [incomingSample('cause-only', 1)];
  const cause = router.cause('controller', { message: 'orig' });
  expect(cause).toBeDefined();
  await expect(router.before('wrong-caller', h.machine, 'remote-controller', cause, { message: 'untracked' }, 'send_message'))
    .rejects.toThrow('Causal input selection is ambiguous');
  h.ancestryEpoch++;
  await expect(router.before('controller', h.machine, 'remote-controller', cause, { message: 'untracked' }, 'send_message'))
    .rejects.toThrow('The causal input session or ancestry changed');
});

it('handles startup retry_later, refusal error formatting, second-instance stop safety, and tool-filtered duplicate counting', async () => {
  // Duplicate counting only runs for hand_off_request.
  const envelope = { v: 1, kind: 'request', id: 'dup-1', originRequestId: 'orig-dup', text: 'Work' };
  await receiveFederatedRequest({
    origin: { machineId: h.machine, machineName: 'Host', agentId: 'remote-controller', agentName: 'Dispatcher' },
    targetId: 'controller',
    deliveryId: 'del-dup',
    cause: { rootId: 'dup-1', depth: 0 },
    tool: 'hand_off_request',
    args: { envelope },
  });
  await countFederatedDuplicate({ machineId: h.machine, agentId: 'remote-controller' }, { envelope }, 'send_message');
  expect(h.file.requests[0].duplicates).toBe(0);
  await countFederatedDuplicate({ machineId: h.machine, agentId: 'remote-controller' }, { envelope }, 'hand_off_request');
  expect(h.file.requests[0].duplicates).toBe(1);

  // receiveFederatedRequest formats FederationRefusal vs plain Error vs non-Error accurately.
  const refusalRes = await receiveFederatedRequest({
    origin: { machineId: h.machine, machineName: 'Host', agentId: 'remote-controller', agentName: 'Dispatcher' },
    targetId: 'controller',
    deliveryId: 'bad-depth',
    cause: { rootId: 'bad-depth', depth: Number.MAX_SAFE_INTEGER + 1 },
    tool: 'hand_off_request',
    args: { envelope: { ...envelope, id: 'bad-depth' } },
  });
  expect(refusalRes).toMatchObject({ isError: true, annexDelivery: { state: 'refused', reason: 'depth_unrepresentable' } });
  expect(JSON.parse(refusalRes.content[0].text!)).toEqual({
    error: { code: 'depth_unrepresentable', message: expect.any(String) },
  });

  const malformedRes = await receiveFederatedRequest({
    origin: { machineId: h.machine, machineName: 'Host', agentId: 'remote-controller', agentName: 'Dispatcher' },
    targetId: 'controller',
    deliveryId: 'malformed',
    cause: { rootId: 'malformed', depth: 0 },
    tool: 'hand_off_request',
    args: { envelope: { v: 99 } },
  });
  expect(malformedRes).toMatchObject({ isError: true, annexDelivery: { state: 'refused', reason: 'request_refused' } });
  expect(malformedRes.content[0].text).toBe('Malformed federated request envelope.');

  vi.spyOn(federatedRequests()!, 'receive').mockRejectedValueOnce('raw-receive-error');
  const rawRes = await receiveFederatedRequest({
    origin: { machineId: h.machine, machineName: 'Host', agentId: 'remote-controller', agentName: 'Dispatcher' },
    targetId: 'controller',
    deliveryId: 'raw',
    cause: { rootId: 'raw', depth: 0 },
    tool: 'hand_off_request',
    args: { envelope },
  });
  expect(rawRes).toMatchObject({ isError: true, annexDelivery: { state: 'refused', reason: 'request_refused' } });
  expect(rawRes.content[0].text).toBe('raw-receive-error');

  // Starting a newer instance prevents an older stop() from clearing the active requests singleton.
  const firstStop = stop;
  const secondStop = startFederatedRequests();
  const secondInstance = federatedRequests();
  firstStop();
  expect(federatedRequests()).toBe(secondInstance);
  secondStop();
  stop = () => {};
  expect(federatedRequests()).toBeUndefined();

  // Before startup (or after stop), receiveFederatedRequest replies retry_later with isError: true.
  const startingRes = await receiveFederatedRequest({
    origin: { machineId: h.machine, machineName: 'Host', agentId: 'remote-controller', agentName: 'Dispatcher' },
    targetId: 'controller',
    deliveryId: 'during-stop',
    cause: { rootId: 'during-stop', depth: 0 },
    tool: 'hand_off_request',
    args: { envelope },
  });
  expect(startingRes).toEqual({
    content: [{ type: 'text', text: 'Federated requests are starting. Retry shortly.' }],
    isError: true,
    annexDelivery: { state: 'retry_later', reason: 'starting' },
  });
});
