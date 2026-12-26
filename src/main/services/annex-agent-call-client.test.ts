import { describe, expect, it, vi } from 'vitest';
import { agentCalls, type AgentCallHosts } from './annex-agent-call-client';
import type { AgentArtifactTransport } from './agent-artifact/annex';

// Load the real receipt error without initializing the remote call service.
vi.mock('./annex-agent-calls', () => import('./annex-direct-call-receipts'));
vi.mock('./annex-agent-call-peers', () => ({}));
vi.mock('./annex-agent-call-state', () => ({}));
vi.mock('./annex-remote-caller', () => ({}));
vi.mock('./annex-wake-calls', () => ({}));
vi.mock('./annex-agent-call-body', () => ({}));
vi.mock('./annex-agent-call-limits', () => ({}));
vi.mock('./annex-delivery-store', () => ({}));

// Exercise the client's transport boundary with routes the regular proxy would never generate.
const artifact = vi.hoisted(() => ({ bind: vi.fn<(send: AgentArtifactTransport) => void>(), negotiate: vi.fn() }));
vi.mock('./agent-artifact/annex', () => ({
  AgentArtifactAnnexProxy: class {
    constructor(_agent: string, _artifact: string, send: AgentArtifactTransport) { artifact.bind(send); }
    negotiate = artifact.negotiate;
  },
}));

const epoch = { sender: 'source', receiver: 'destination' };
const callerId = 'caller&one';
const query = { callerId, epoch, targetId: 'target', callId: 'call+1', payloadHash: 'a'.repeat(64) };
const supported = { deliveryVersion: 1, receiptBoundary: 'runtime-accepted', groupCallVersion: 1 };

function client() {
  const send = vi.fn<AgentCallHosts['send']>();
  const sendJson = vi.fn<AgentCallHosts['sendJson']>();
  const connectionOf = vi.fn<AgentCallHosts['connectionOf']>().mockReturnValue('first');
  return { ...agentCalls({ send, sendJson, connectionOf }), send, sendJson, connectionOf };
}

describe('Annex agent calls', () => {
  it('bounds a cancellable catalog read and binds the follow-up to both epochs', async () => {
    const c = client();
    const signal = new AbortController().signal;
    c.send.mockResolvedValue({ status: 403, body: Buffer.from('{"error":"denied"}') });
    const followUp = { operationId: 'op', requestId: 'req' };
    await expect(c.requestAgentProjectCatalog('host', { callerId, epoch, followUp }, { signal, maxResponseBytes: 900000 }))
      .resolves.toEqual({ status: 403, body: { error: 'denied' } });
    expect(c.send).toHaveBeenCalledWith('host', {
      method: 'GET', timeoutMs: 10000, maxResponseBytes: 524288, signal,
      path: '/api/v1/network/agent-project-catalog?callerId=caller%26one&sender=source&receiver=destination&operationId=op&requestId=req',
    });
  });

  it('shares a negotiation across features and casing until the pinned connection changes', async () => {
    const c = client();
    c.sendJson.mockResolvedValueOnce({ status: 200, body: supported }).mockResolvedValueOnce({ status: 404, body: supported });
    expect(await Promise.all([c.supportsDurableDelivery('Host'), c.supportsGroupAgentCalls('HOST'),
      c.supportsAgentWakeGrants('host'), c.supportsHeldAgentMessages('host')])).toEqual([true, true, false, false]);
    expect(c.sendJson.mock.calls).toEqual([['Host', 'POST', '/api/v1/network/agent-delivery-capabilities', {}, { maxResponseBytes: 4096 }]]);
    c.connectionOf.mockReturnValue('second');
    expect(await c.supportsDurableDelivery('host')).toBe(false);
    expect(await c.supportsGroupAgentCalls('host')).toBe(false);
    expect(c.sendJson).toHaveBeenCalledTimes(2);
  });

  it('retries a failed delivery negotiation only on the next request', async () => {
    const c = client();
    c.sendJson.mockResolvedValueOnce({ status: 503, body: supported }).mockResolvedValueOnce({ status: 200, body: supported });
    await expect(c.supportsDurableDelivery('host')).rejects.toThrow('503');
    expect(c.sendJson).toHaveBeenCalledOnce();
    expect(await c.supportsDurableDelivery('host')).toBe(true);
  });

  it('sends a reviewed permission decision exactly once to the encoded agent', async () => {
    const c = client();
    c.sendJson.mockResolvedValue({ status: 200, body: { ok: true } });
    await expect(c.respondPermission('host', 'a/#', 'req', 'allow', 'digest')).resolves.toEqual({ status: 'resolved' });
    expect(c.sendJson.mock.calls).toEqual([['host', 'POST', '/api/v1/agents/a%2F%23/permission-response',
      { requestId: 'req', decision: 'allow', reviewedDigest: 'digest' }, undefined]]);
  });

  it('uses the actions catalog without a follow-up and honors a tighter caller budget', async () => {
    const c = client();
    const options = { signal: new AbortController().signal, maxResponseBytes: 1000 };
    c.send.mockResolvedValue({ status: 200, body: Buffer.from('invalid JSON') });
    await expect(c.requestAgentActionsCatalog('host', { callerId, epoch }, options)).rejects.toThrow(SyntaxError);
    expect(c.send.mock.calls).toEqual([['host', {
      ...options, method: 'GET', timeoutMs: 10000,
      path: '/api/v1/network/agent-actions-catalog?callerId=caller%26one&sender=source&receiver=destination',
    }]]);
  });

  it('encodes dispatcher arguments as one JSON field and preserves cancellation', async () => {
    const c = client();
    const options = { signal: new AbortController().signal, maxResponseBytes: 4096 };
    const args = { nested: ['&sender=wrong', 'ü'] };
    const failure = new Error('cancelled');
    c.send.mockRejectedValue(failure);
    await expect(c.requestDispatcherRead('host', { callerId, epoch, targetId: 'dispatcher', tool: 'read', args }, options))
      .rejects.toBe(failure);
    expect(c.send).toHaveBeenCalledOnce();
    const [machine, input] = c.send.mock.calls[0];
    expect(machine).toBe('host');
    expect(input).toMatchObject({ method: 'GET', maxResponseBytes: 4096, timeoutMs: 10000 });
    expect(input.signal).toBe(options.signal);
    const url = new URL(input.path, 'https://host');
    expect(url.pathname).toBe('/api/v1/network/dispatcher-read');
    expect(Object.fromEntries(url.searchParams)).toEqual({ callerId, targetId: 'dispatcher', tool: 'read', args: JSON.stringify(args), ...epoch });
  });

  it('sends only receipt provenance to bounded receipt and held-message GETs', async () => {
    const c = client();
    const receipt = { state: 'pending' };
    c.sendJson.mockResolvedValue({ status: 200, body: receipt });
    c.send.mockResolvedValue({ status: 200, body: Buffer.from('{"held":true}') });
    const params = '?callId=call%2B1&callerId=caller%26one&targetId=target&sender=source&receiver=destination&payloadHash=' + query.payloadHash;
    await expect(c.requestDirectCallReceipt('host', query)).resolves.toEqual(receipt);
    await expect(c.requestHeldMessageCheck('host', query)).resolves.toEqual({ status: 200, body: { held: true } });
    expect(c.sendJson.mock.calls).toEqual([['host', 'GET', '/api/v1/network/agent-call-receipt' + params, undefined, { maxResponseBytes: 4096 }]]);
    expect(c.send.mock.calls).toEqual([['host', {
      method: 'GET', path: '/api/v1/network/held-message-check' + params, maxResponseBytes: 4096, timeoutMs: 10000,
    }]]);
  });

  it('distinguishes an unavailable receipt store from other failed lookups', async () => {
    const c = client();
    const body = { error: 'delivery_store_unavailable' };
    c.sendJson.mockResolvedValueOnce({ status: 503, body })
      .mockResolvedValueOnce({ status: 404, body }).mockResolvedValueOnce({ status: 503, body: null });
    await expect(c.requestDirectCallReceipt('host', query)).rejects.toMatchObject({ code: body.error, cause: body.error });
    await expect(c.requestDirectCallReceipt('host', query)).resolves.toBeUndefined();
    await expect(c.requestDirectCallReceipt('host', query)).resolves.toBeUndefined();
  });

  it.each([
    [{ deliveryVersion: 2 }, [false, false, false, false]],
    [{ receiptBoundary: 'queued' }, [false, false, false, false]],
    [{ wakeGrantVersion: 2 }, [true, true, false, true]],
    [{ groupCallVersion: 2, heldMessageVersion: 2 }, [true, false, true, false]],
  ] as const)('requires runtime acceptance and exact versions for %j', async (override, expected) => {
    const c = client();
    const body = { ...supported, wakeGrantVersion: 1, heldMessageVersion: 1, ...override };
    c.sendJson.mockResolvedValue({ status: 200, body });
    expect(await Promise.all([c.supportsDurableDelivery('host'), c.supportsGroupAgentCalls('host'),
      c.supportsAgentWakeGrants('host'), c.supportsHeldAgentMessages('host')])).toEqual(expected);
  });

  it('forgets a single machine case-insensitively or clears all negotiations', async () => {
    const c = client();
    c.sendJson.mockResolvedValue({ status: 200, body: supported });
    await c.supportsDurableDelivery('a');
    await c.supportsDurableDelivery('b');
    c.sendJson.mockResolvedValue({ status: 404, body: null });
    c.forgetDeliverySupport('A');
    expect(await c.supportsDurableDelivery('a')).toBe(false);
    expect(await c.supportsDurableDelivery('b')).toBe(true);
    c.forgetDeliverySupport();
    expect(await c.supportsDurableDelivery('b')).toBe(false);
  });

  it('does not evict the new connection’s answer when the old one fails late', async () => {
    const c = client();
    let rejectOld!: (error: Error) => void;
    c.sendJson.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }))
      .mockResolvedValue({ status: 200, body: supported });
    const old = c.supportsDurableDelivery('host');
    c.connectionOf.mockReturnValue('second');
    expect(await c.supportsDurableDelivery('host')).toBe(true);
    rejectOld(new Error('gone'));
    await expect(old).rejects.toThrow('gone');
    expect(await c.supportsGroupAgentCalls('host')).toBe(true);
    expect(c.sendJson).toHaveBeenCalledTimes(2);
  });

  it('checks freshness before creating an artifact proxy and again for each transport call', async () => {
    const c = client();
    const stale = () => { throw new Error('expired'); };
    await expect(c.agentArtifactsProxy('host', 'a/b', '#1', stale)).rejects.toThrow('expired');
    expect(artifact.bind).not.toHaveBeenCalled();

    const current = vi.fn();
    await c.agentArtifactsProxy('host', 'a/b', '#1', current);
    expect(artifact.negotiate).toHaveBeenCalledOnce();
    const [send] = artifact.bind.mock.calls[0];
    current.mockImplementation(stale);
    expect(() => send('/api/v1/agents/a%2Fb/agent-artifacts/%231/data', {})).toThrow('expired');
    expect(c.sendJson).not.toHaveBeenCalled();
  });

  it('confines artifact requests to the encoded agent, artifact and fixed actions, without retrying writes', async () => {
    const c = client();
    await c.agentArtifactsProxy('host', 'a/b', '#1', vi.fn());
    const [send] = artifact.bind.mock.calls[0];
    const prefix = '/api/v1/agents/a%2Fb/agent-artifacts/%231/';
    for (const invalid of [prefix.replace('231', '232') + 'data', prefix + 'data?other', prefix + 'delete']) {
      expect(() => send(invalid, {})).toThrow('agent-artifact:route');
    }
    c.sendJson.mockRejectedValue(new Error('link lost'));
    const body = { operation: { op: 'set', key: 'k', value: 'v' } };
    await expect(send(prefix + 'data', body)).rejects.toThrow('link lost');
    expect(c.sendJson.mock.calls).toEqual([['host', 'POST', prefix + 'data', body, { maxResponseBytes: 524288 }]]);
  });

  it.each([
    ['request_not_found', 'not_found'],
    ['agent_mismatch', 'agent_mismatch'],
  ])('maps permission refusal %s and omits an absent review digest', async (error, reason) => {
    const c = client();
    c.sendJson.mockResolvedValue({ status: 409, body: { error } });
    await expect(c.respondPermission('host', 'a', 'req', 'deny')).resolves.toEqual({ status: 'rejected', reason });
    expect(c.sendJson.mock.calls[0][3]).toStrictEqual({ requestId: 'req', decision: 'deny' });
  });

  it.each([
    [403, { ok: true }, 'refused'],
    [200, { ok: 'yes' }, 'refused'],
    [409, { error: 'incomplete_representation' }, 'only a preview'],
    [500, null, 'refused'],
  ] as const)('fails closed on permission response %i %j', async (status, body, message) => {
    const c = client();
    c.sendJson.mockResolvedValue({ status, body });
    await expect(c.respondPermission('host', 'a', 'req', 'allow')).rejects.toThrow(message);
    expect(c.sendJson).toHaveBeenCalledOnce();
  });
});
