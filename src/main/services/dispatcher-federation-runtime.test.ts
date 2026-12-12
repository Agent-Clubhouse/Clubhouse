/** MCP router → real request service; all transport/runtime/settings effects are inert. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FederatedRequest } from '../../shared/dispatcher-federation-requests';
import type { FederationRequestFile } from './dispatcher-federation-requests';
const h = vi.hoisted(() => ({ file: undefined as unknown as FederationRequestFile, pairing: 'remote-pair', machine: Array(16).fill('bb').join(':'), enabled: true, ancestryKnown: true, ancestryEpoch: 0, ancestryGeneration: 0, inputs: new Array<FederatedRequest>(), send: vi.fn(), delivery: vi.fn() }));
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
  startFederationTurnTracking: () => () => {}, withFederationInput: vi.fn(),
}));
vi.mock('./annex-agent-calls', () => ({ captureControllerPublication: () => ({ current: () => true, epoch: { sender: 'local-pair', receiver: h.pairing } }),
  forwardPreparedAgentCall: h.send, flushOutbox: vi.fn(), getDelivery: h.delivery, isNetworkComputer: () => true }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: 'local' }) }));
vi.mock('./annex-network-membership', () => ({ ownPairing: () => ({ id: 'local-pair' }) }));
vi.mock('./annex-peers', () => ({ listPeers: () => [{ fingerprint: h.machine, alias: 'Host', pairingId: h.pairing }] }));
vi.mock('./dispatcher-federation', () => ({ controllerDirection: () => ({}), remoteFederationController: () => ({ agentId: 'remote-controller' }) }));
vi.mock('./dispatcher/dispatcher-service', () => ({ dispatcherDisplayName: () => 'Dispatcher', getDispatcherAgentId: () => 'controller', isDispatcherEnabled: () => h.enabled, onDispatcherChanged: () => () => {} }));
vi.mock('./dispatcher/dispatcher-requests', () => ({ getRequest: (id: string) => id === 'local-request' ? { id } : undefined, beginRemoteRequest: vi.fn(), noteHandedOff: vi.fn(), settleFederatedRequest: vi.fn(), workTurnMark: vi.fn() }));
vi.mock('./clubhouse-mcp/tools/dispatcher-delivery', () => ({ deliverToDispatcher: vi.fn() }));
vi.mock('./dispatcher/dispatcher-channel', () => ({ deliverToChat: vi.fn() }));
vi.mock('./dispatcher/dispatcher-memory-timeline', () => ({ appendTimeline: vi.fn() }));
vi.mock('./dispatcher-federation-handoffs', () => ({ recordFederationHandoff: vi.fn() }));
vi.mock('./dispatcher-presence', () => ({ remoteDispatcherLabelFor: vi.fn() }));
vi.mock('./dispatcher-federation-telemetry', () => ({ watchFederationTelemetry: () => () => {} }));
vi.mock('../telemetry/dispatcher-telemetry', () => ({ recordFederatedRequest: vi.fn(), recordFederationLimit: vi.fn() }));
vi.mock('../telemetry/facade', () => ({ tel: { exception: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { startFederatedRequests } from './dispatcher-federation-runtime';
import { federationRequestRouter } from './dispatcher-federation-policy';
let stop: () => void;
const args = { request_id: 'local-request', request: 'Inspect fixture only' };
const offer = (extra = {}, caller = 'controller', target = `remote-controller@${h.machine}`) => federationRequestRouter()!.offer(caller, target, { ...args, ...extra });
const body = (reply: Awaited<ReturnType<typeof offer>>) => JSON.parse(reply.content[0].text!);
beforeEach(() => {
  vi.useFakeTimers(); h.file = { version: 1, requests: [], paused: {}, crossings: {} }; h.pairing = 'remote-pair'; h.enabled = true; h.ancestryKnown = true; h.ancestryEpoch = 0; h.ancestryGeneration = 0; h.inputs.length = 0;
  h.send.mockImplementation(async (_caller, _target, _name, _tool, _args, _now, _cause, prepared) => { prepared('inert-delivery'); return { content: [{ type: 'text', text: 'Mock host refusal' }], isError: true }; });
  stop = startFederatedRequests();
});
afterEach(() => { stop(); vi.useRealTimers(); });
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
it('does not adopt a new pairing or bypass a paused link for a successor', async () => {
  const old = body(await offer()).request;
  h.pairing = 'replacement'; expect((await offer({ retry_of: old.id, new_intent_id: 'new' })).isError).toBe(true);
  h.pairing = 'remote-pair'; h.file.paused[h.machine] = 'Human pause';
  expect((await offer({ retry_of: old.id, new_intent_id: 'new' })).isError).toBe(true);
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
