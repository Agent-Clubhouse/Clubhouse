import type { IncomingMessage, ServerResponse } from 'http';
import { Readable } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HANDOFF_ARTIFACT_LIMITS } from '../../shared/handoff-artifacts';
import { HandoffTransferBusy } from '../../shared/handoff-transfer';
import type { AnnexPeer } from '../../shared/types';
import { createAnnexCallers } from './annex-caller';
import {
  agentCallRoutePattern, CONNECTION_DIRECTIONS_ROUTE, createNetworkRoutes,
  FEDERATION_CONTROLLER_ROUTE, LINKED_PROJECT_STATE_ROUTE, PROJECT_LINKS_ROUTE,
} from './annex-network-routes';
import { freshSavedPairing } from './annex-pairing-incarnation';
import type { AnnexRouteContext } from './annex-route';
import { HandoffArtifactError } from './handoff-artifact-errors';

const calls = vi.hoisted(() => ({
  AGENT_CALL_MAX_BYTES: 512 * 1024, isNetworkComputer: vi.fn(), guardedGroupAgentCallEnvelope: vi.fn(),
  receiveAgentCall: vi.fn(), receiveDirectCallReceipt: vi.fn(), heldMessageStatusForPeer: vi.fn(),
  DirectCallReceiptStoreError: class extends Error { code = 'delivery_store_unavailable'; },
  agentDeliveryCapabilities: vi.fn(), parseHeldMessageQuery: vi.fn(), checkHeldMessageForPeer: vi.fn(),
  cancelHeldMessageFromPeer: vi.fn(), heldMessageReceiptForPeer: vi.fn(),
  captureConnectionDirectionsReplicaCurrent: vi.fn(), receiveConnectionDirectionsReplica: vi.fn(),
  captureConnectionDirectionsPublication: vi.fn(), directionSyncPaused: vi.fn(), receiveDirections: vi.fn(),
  shareForAnswer: vi.fn(), federationControllerForShare: () => 'controller',
}));
const groups = vi.hoisted(() => ({
  groupWriteIncarnation: vi.fn(), receiveGroupProjectSync: vi.fn(), receiveGroupProjectWrites: vi.fn(),
  receiveGroupProjectCreate: vi.fn(), groupProjectCreateCapabilities: vi.fn(), receiveGroupProjectRoster: vi.fn(),
  receiveGroupProjectChanged: vi.fn(),
}));
const host = vi.hoisted(() => ({
  peer: vi.fn(), identity: vi.fn(), enabled: vi.fn(), exception: vi.fn(), failed: vi.fn(),
  links: vi.fn(), linked: vi.fn(), validate: vi.fn(), federation: vi.fn(),
  load: vi.fn(), receiveNetworkHandoff: vi.fn(), receiveHandoffTransfer: vi.fn(), network: vi.fn(), transfer: vi.fn(),
}));
vi.mock('./annex-agent-calls', () => calls);
vi.mock('./group-project-network', () => groups);
vi.mock('./annex-identity', () => ({ getIdentity: host.identity }));
vi.mock('./annex-settings', () => ({ networkEnabled: host.enabled }));
vi.mock('./annex-peers', () => ({
  getPeer: host.peer, trustOf: (peer: AnnexPeer) => peer.tlsCertificateFingerprint, peerNeedsPairing: () => false,
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: host.failed }));
vi.mock('../telemetry/facade', () => ({ tel: { exception: host.exception } }));
vi.mock('./main-stall-monitor', () => ({ trackOperation: (_label: string, run: () => unknown) => run() }));
vi.mock('./agent-runtime/chat-attachments', () => ({ STAGED_TTL_MS: 1000 }));
vi.mock('./mobile-control', () => ({}));
vi.mock('./connection-directions-network', () => ({
  CONNECTION_DIRECTIONS_PAUSED: 'connection_directions_paused',
  connectionDirectionsCapabilities: () => ({ directions: 1 }), validateConnectionDirectionsCapabilities: host.validate,
}));
vi.mock('./dispatcher-federation-network', () => ({
  federationControllerCapabilities: () => ({ federation: 1 }), validateFederationControllerCapabilities: host.validate,
  captureFederationControllerReplicaCurrent: () => () => true, receiveFederationController: host.federation,
}));
vi.mock('./project-links-network', () => ({ projectLinksCapabilities: () => ({ links: 1 }), receiveProjectLinks: host.links }));
vi.mock('./linked-project-state-network', () => ({ linkedProjectStateCapabilities: () => ({ state: 1 }), receiveLinkedProjectState: host.linked }));
vi.mock('./handoff-route-registry', () => ({
  loadHandoffHost: host.load, loadHandoffArtifactHost: async () => ({ artifactHost: () => host }),
}));

const query = { callId: 'id', callerId: 'from', targetId: 'to', epoch: { sender: 's', receiver: 'r' }, payloadHash: 'hash' };
const params = '?callId=id&callerId=from&targetId=to&sender=s&receiver=r&payloadHash=hash';
const privateError = new Error('private/path/to/document');
let peer: AnnexPeer;

beforeEach(() => {
  peer = freshSavedPairing({
    fingerprint: 'machine', publicKey: 'key', alias: 'Peer', icon: 'computer', color: 'blue', pairedAt: 'then',
    lastSeen: 'now', role: 'member', kind: 'desktop', tlsCertificateFingerprint: 'cert', pairingId: 'pair',
  });
  host.peer.mockReturnValue(peer);
  host.load.mockResolvedValue(host);
  host.identity.mockReturnValue({ fingerprint: 'local' });
  host.enabled.mockReturnValue(true);
  calls.isNetworkComputer.mockReturnValue(true);
  calls.captureConnectionDirectionsReplicaCurrent.mockReturnValue(() => true);
  calls.parseHeldMessageQuery.mockReturnValue(query);
  groups.groupWriteIncarnation.mockReturnValue(1);
});
afterEach(() => { vi.restoreAllMocks(); });

// Keep the real caller checks, capped body reader and private JSON publication fence.
function setup(body: unknown = {}, method = 'POST', url = '/') {
  const read = vi.fn();
  const stream = Readable.from((function* () {
    read();
    yield Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  })());
  const resume = vi.spyOn(stream, 'resume');
  const subscribe = vi.spyOn(stream, 'on');
  const req = Object.assign(stream, { headers: {}, method, url }) as unknown as IncomingMessage;
  const response = {
    statusCode: 0, setHeader: vi.fn(), end: vi.fn(), write: vi.fn(),
    writeHead(status: number) { this.statusCode = status; },
  };
  const principal = { via: 'direct', role: 'member', fingerprint: 'machine', pin: 'cert' } as const;
  const mtls = vi.fn(() => false);
  const prior = vi.fn();
  const ctx: AnnexRouteContext = {
    req, res: response as unknown as ServerResponse, url, method, mobilePrincipal: 'machine', principal: { ...principal },
    requireMtls: mtls, reauthorize: () => ({ ok: true, fingerprint: 'machine', principal, peer }), assertRecoveryCurrent: prior,
  };
  const fence = vi.fn();
  const deps = {
    controls: vi.fn(() => true), requestLive: vi.fn(() => true), serverRun: vi.fn<() => number | null>(() => 1),
    isSessionPeer: vi.fn(() => false), findPeer: host.peer, pairingFence: () => fence,
  };
  const callerOf = createAnnexCallers({ ...deps, pairing: () => ({ key: 'original', current: () => true }) });
  const routes = createNetworkRoutes({ ...deps, callerOf });
  function reply() {
    expect(response.end).toHaveBeenCalledTimes(1);
    return { status: response.statusCode, body: JSON.parse(response.write.mock.calls[0]?.[0] ?? response.end.mock.calls[0][0]) };
  }
  return { ctx, routes, deps, callerOf, reply, read, resume, subscribe, response, mtls, fence, prior };
}

describe('network admission', () => {
  const endpoints = {
    receipt: ({ routes, ctx }) => routes.handleNetworkAgentReceiptRoute(ctx),
    delivery: ({ routes, ctx }) => routes.handleNetworkAgentDeliveryCapabilitiesRoute(ctx),
    held: ({ routes, ctx }) => routes.handleHeldMessageRoute(ctx),
    replica: ({ routes, ctx }) => routes.handleReplicaNetworkRoute(ctx, PROJECT_LINKS_ROUTE, false),
    write: ({ routes, ctx }) => routes.handleGroupProjectNetworkRoute(ctx, 'write'),
  } satisfies Record<string, (r: ReturnType<typeof setup>) => Promise<void>>;

  it.each(Object.entries(endpoints))('respects an existing mTLS refusal on %s without consuming a body', async (name, run) => {
    const r = setup();
    r.mtls.mockReturnValue(true);
    await run(r);
    expect(r.resume).toHaveBeenCalled();
    expect(r.subscribe).not.toHaveBeenCalledWith('data', expect.any(Function));
    expect(r.response.end).not.toHaveBeenCalled();
    if (name !== 'write') expect(calls.isNetworkComputer).not.toHaveBeenCalled();
  });

  it.each(Object.entries(endpoints))('excludes session peers from %s', async (name, run) => {
    const r = setup();
    r.deps.isSessionPeer.mockReturnValue(true);
    await run(r);
    expect(r.reply()).toMatchObject({ status: 403, body: { error: name === 'held' ? 'held_message_unavailable' : 'not_a_computer' } });
    expect(r.subscribe).not.toHaveBeenCalledWith('data', expect.any(Function));
  });

  it.each(['replica', 'probe', 'connections', 'group', 'transfer'])('stops %s on loss of mTLS while reading', async kind => {
    const r = setup();
    const probe = vi.fn();
    r.read.mockImplementation(() => r.mtls.mockReturnValue(true));
    if (kind === 'replica') await r.routes.handleReplicaNetworkRoute(r.ctx, PROJECT_LINKS_ROUTE, false);
    if (kind === 'probe') await r.routes.networkProbeRoute(probe, 'unavailable')(r.ctx);
    if (kind === 'connections') await r.routes.handleNetworkConnectionsRoute(r.ctx);
    if (kind === 'group') await r.routes.handleGroupProjectNetworkRoute(r.ctx, 'sync');
    if (kind === 'transfer') await r.routes.handleNetworkHandoffTransferRoute(r.ctx);
    expect(r.response.end).not.toHaveBeenCalled();
    for (const operation of [host.links, probe, calls.receiveDirections, groups.receiveGroupProjectSync, host.load]) {
      expect(operation).not.toHaveBeenCalled();
    }
  });
});

describe('agent calls and delivery', () => {
  it('matches the exact agent call path', () => {
    const path = '/api/v1/network/agent-call';
    expect(agentCallRoutePattern.test(path)).toBe(true);
    for (const other of [path + '/', path + '?id=x', '/prefix' + path]) expect(agentCallRoutePattern.test(other)).toBe(false);
  });

  it.each(['missing', 'session', 'non-member'])('refuses a %s caller before reading private data', async kind => {
    const r = setup();
    if (kind === 'missing') r.ctx.mobilePrincipal = undefined;
    if (kind === 'session') r.deps.isSessionPeer.mockReturnValue(true);
    if (kind === 'non-member') calls.isNetworkComputer.mockReturnValue(false);
    await r.routes.handleNetworkAgentCallRoute(r.ctx);
    expect(r.resume).toHaveBeenCalled();
    expect(r.subscribe).not.toHaveBeenCalledWith('data', expect.any(Function));
    expect(r.reply()).toMatchObject({ status: 403, body: { error: 'not_a_computer' } });
    expect(calls.receiveAgentCall).not.toHaveBeenCalled();
  });

  it('separates invalid JSON, oversized requests and mTLS revocation during body read', async () => {
    const aborted = setup();
    aborted.ctx.req.destroy();
    await aborted.routes.handleNetworkAgentCallRoute(aborted.ctx);
    expect(aborted.reply()).toEqual({ status: 400, body: { error: 'invalid_json' } });
    const broken = setup('{');
    await broken.routes.handleNetworkAgentCallRoute(broken.ctx);
    expect(broken.reply()).toEqual({ status: 400, body: { error: 'invalid_json' } });
    const big = setup('{}'.padEnd(512 * 1024 + 1));
    await big.routes.handleNetworkAgentCallRoute(big.ctx);
    expect(big.response.statusCode).toBe(413);
    expect(JSON.parse(big.response.write.mock.calls[0][0]).error).toBe('too_large');
    const revoked = setup();
    revoked.read.mockImplementation(() => revoked.mtls.mockReturnValue(true));
    await revoked.routes.handleNetworkAgentCallRoute(revoked.ctx);
    expect(revoked.response.end).not.toHaveBeenCalled();
    expect(calls.receiveAgentCall).not.toHaveBeenCalled();
  });

  it('routes an ordinary call as the authenticated machine and forwards only public failure fields', async () => {
    const body = { sender: 'spoofed', tool: 'read' };
    const r = setup(body);
    calls.receiveAgentCall.mockResolvedValue({ status: 409, error: 'conflict', message: 'retry', delivery: 'held', secret: 'private' });
    await r.routes.handleNetworkAgentCallRoute(r.ctx);
    expect(calls.receiveAgentCall).toHaveBeenCalledWith('machine', body);
    expect(r.ctx.assertRecoveryCurrent).toBe(r.prior);
    expect(r.reply()).toEqual({ status: 409, body: { error: 'conflict', message: 'retry', delivery: 'held' } });
  });

  it.each([{ group: 'g' }, { heldMessage: 'id' }, { tool: 'wake_agent' }])('checks authority before accepting %j', async body => {
    const r = setup(body);
    r.read.mockImplementation(() => calls.isNetworkComputer.mockReturnValue(false));
    await r.routes.handleNetworkAgentCallRoute(r.ctx);
    expect(r.reply()).toMatchObject({ status: 403, body: { error: 'authorization_revoked' } });
    expect(calls.receiveAgentCall).not.toHaveBeenCalled();
  });

  it('keeps operation trust separate from the request and withholds a result after link loss', async () => {
    const r = setup({ group: 'group' });
    calls.guardedGroupAgentCallEnvelope.mockReturnValue(true);
    calls.receiveAgentCall.mockImplementation(async () => {
      r.deps.requestLive.mockReturnValue(false);
      return { result: 'private' };
    });
    await r.routes.handleNetworkAgentCallRoute(r.ctx);
    const authority = calls.receiveAgentCall.mock.calls[0][3];
    expect(authority.key).toBe('original');
    expect(authority.assertOperation).not.toThrow();
    expect(authority.assertRequest).toThrow('group_call_request_retired');
    expect(r.reply()).toMatchObject({ status: 403, body: { error: 'authorization_revoked', message: expect.stringContaining('outcome') } });
  });

  it('preserves delivery metadata and the prior recovery fence on a protected failure', async () => {
    const r = setup({ heldMessage: 'id' });
    calls.guardedGroupAgentCallEnvelope.mockReturnValue(true);
    calls.receiveAgentCall.mockResolvedValue({ status: 409, error: 'busy', message: 'wait', delivery: 'held', private: true });
    await r.routes.handleNetworkAgentCallRoute(r.ctx);
    expect(r.reply()).toEqual({ status: 409, body: { error: 'busy', message: 'wait', delivery: 'held' } });
    r.prior.mockImplementation(() => { throw privateError; });
    expect(r.ctx.assertRecoveryCurrent).toThrow(privateError);
  });

  it('applies the operation publication witness to both native and later recovery reads', async () => {
    const r = setup({ group: 'g' });
    calls.guardedGroupAgentCallEnvelope.mockReturnValue(true);
    calls.receiveAgentCall.mockImplementation(async (_machine, _body, _unused, auth) => {
      auth.bindPublication(() => { throw privateError; });
      return { result: 'secret' };
    });
    await r.routes.handleNetworkAgentCallRoute(r.ctx);
    expect(r.reply()).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(r.ctx.assertRecoveryCurrent).toThrow(privateError);
    expect(r.prior).toHaveBeenCalled();
  });

  it.each([params + '&extra=bad', params.replace('receiver=r', 'sender=s'), '?callId=id'])(
    'rejects malformed receipt and held checks %s', async url => {
      const r = setup({}, 'GET', url);
      await r.routes.handleNetworkAgentReceiptRoute(r.ctx);
      expect(r.reply()).toEqual({ status: 400, body: { error: 'invalid_receipt' } });
      const h = setup({}, 'GET', url);
      await h.routes.handleHeldMessageRoute(h.ctx);
      expect(h.reply()).toEqual({ status: 400, body: { error: 'invalid_held_message' } });
      expect(calls.receiveDirectCallReceipt).not.toHaveBeenCalled();
      expect(calls.checkHeldMessageForPeer).not.toHaveBeenCalled();
    },
  );

  it('checks receipt authority again at publication, including held fallback and recovery', async () => {
    const r = setup({}, 'GET', params);
    calls.receiveDirectCallReceipt.mockReturnValueOnce({ state: 'delivered' });
    await r.routes.handleNetworkAgentReceiptRoute(r.ctx);
    expect(calls.receiveDirectCallReceipt).toHaveBeenCalledWith('machine', query);
    expect(calls.heldMessageStatusForPeer).toHaveBeenCalledWith('machine', query);
    expect(r.reply()).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(r.ctx.assertRecoveryCurrent).toThrow('delivery_receipt_authority_retired');
  });

  it('retires the held receipt fallback when the caller loses membership', async () => {
    const r = setup({}, 'GET', params);
    calls.heldMessageStatusForPeer.mockReturnValue({ state: 'held' });
    await r.routes.handleNetworkAgentReceiptRoute(r.ctx);
    expect(r.reply()).toEqual({ status: 200, body: { state: 'held' } });
    calls.isNetworkComputer.mockReturnValue(false);
    expect(r.ctx.assertRecoveryCurrent).toThrow('delivery_receipt_request_retired');
  });

  it('distinguishes missing receipts, unavailable storage and unexpected errors', async () => {
    const r = setup({}, 'GET', params);
    await r.routes.handleNetworkAgentReceiptRoute(r.ctx);
    expect(r.reply()).toEqual({ status: 404, body: { error: 'receipt_unknown' } });
    const failed = setup({}, 'GET', params);
    calls.receiveDirectCallReceipt.mockImplementationOnce(() => { throw new calls.DirectCallReceiptStoreError('private'); });
    await failed.routes.handleNetworkAgentReceiptRoute(failed.ctx);
    expect(failed.reply()).toEqual({ status: 503, body: { error: 'delivery_store_unavailable' } });
    calls.receiveDirectCallReceipt.mockImplementationOnce(() => { throw privateError; });
    const unexpected = setup({}, 'GET', params);
    await expect(unexpected.routes.handleNetworkAgentReceiptRoute(unexpected.ctx)).rejects.toBe(privateError);
  });

  it('checks held messages on GET and cancels on POST without caching either reply', async () => {
    const get = setup({}, 'GET', params);
    calls.checkHeldMessageForPeer.mockResolvedValue(true);
    await get.routes.handleHeldMessageRoute(get.ctx);
    expect(calls.parseHeldMessageQuery).toHaveBeenCalledWith(query);
    expect(get.reply()).toEqual({ status: 200, body: { version: 1, allowed: true, callId: 'id', payloadHash: 'hash' } });
    const post = setup(query);
    calls.cancelHeldMessageFromPeer.mockResolvedValue('cancelled');
    calls.heldMessageReceiptForPeer.mockReturnValue({ state: 'held' });
    await post.routes.handleHeldMessageRoute(post.ctx);
    expect(calls.cancelHeldMessageFromPeer).toHaveBeenCalledWith('machine', query, expect.any(Function));
    expect(post.reply()).toEqual({ status: 200, body: { version: 1, state: 'cancelled', delivery: { state: 'held' } } });
    for (const r of [get, post]) expect(r.response.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  it('honors a held-message publication check even when the lookup itself allowed delivery', async () => {
    const r = setup({}, 'GET', params);
    calls.checkHeldMessageForPeer.mockImplementation(async (_machine, _query, _current, bind) => {
      bind(() => { throw privateError; });
      return true;
    });
    await r.routes.handleHeldMessageRoute(r.ctx);
    expect(r.reply()).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(r.ctx.assertRecoveryCurrent).toThrow(privateError);
  });

  it('keeps held cancellation failures opaque, distinguishing revocation from storage failure', async () => {
    const failed = setup(query);
    calls.cancelHeldMessageFromPeer.mockRejectedValueOnce(privateError);
    await failed.routes.handleHeldMessageRoute(failed.ctx);
    expect(failed.reply()).toEqual({ status: 503, body: { error: 'held_message_unavailable' } });
    const revoked = setup(query);
    revoked.read.mockImplementation(() => revoked.deps.requestLive.mockReturnValue(false));
    await revoked.routes.handleHeldMessageRoute(revoked.ctx);
    expect(revoked.reply()).toEqual({ status: 403, body: { error: 'held_message_unavailable' } });
    expect(calls.cancelHeldMessageFromPeer).toHaveBeenCalledOnce();
  });

  it('limits cancellation to 4096 bytes and distinguishes invalid queries from denied reads', async () => {
    const big = setup('{}'.padEnd(4097));
    await big.routes.handleHeldMessageRoute(big.ctx);
    expect(big.reply()).toEqual({ status: 503, body: { error: 'held_message_unavailable' } });
    expect(calls.parseHeldMessageQuery).not.toHaveBeenCalled();
    const invalid = setup('{}'.padEnd(4096));
    calls.parseHeldMessageQuery.mockReturnValueOnce(null);
    await invalid.routes.handleHeldMessageRoute(invalid.ctx);
    expect(invalid.reply()).toEqual({ status: 400, body: { error: 'invalid_held_message' } });
    expect(calls.cancelHeldMessageFromPeer).not.toHaveBeenCalled();
    const denied = setup({}, 'GET', params);
    calls.checkHeldMessageForPeer.mockResolvedValue(false);
    await denied.routes.handleHeldMessageRoute(denied.ctx);
    expect(denied.reply()).toEqual({ status: 403, body: { error: 'held_message_unavailable' } });
  });

  it('does not retrieve a receipt when the request ends while cancelling', async () => {
    const r = setup(query);
    calls.cancelHeldMessageFromPeer.mockImplementation(async () => { r.deps.requestLive.mockReturnValue(false); return 'cancelled'; });
    await r.routes.handleHeldMessageRoute(r.ctx);
    expect(r.reply()).toEqual({ status: 403, body: { error: 'held_message_unavailable' } });
    expect(calls.heldMessageReceiptForPeer).not.toHaveBeenCalled();
  });

  it('sanitizes delivery capability failures in the response and telemetry', async () => {
    const r = setup();
    calls.agentDeliveryCapabilities.mockImplementation(() => { throw privateError; });
    await r.routes.handleNetworkAgentDeliveryCapabilitiesRoute(r.ctx);
    expect(r.reply()).toEqual({ status: 503, body: { error: 'delivery_store_unavailable' } });
    expect(host.exception.mock.calls[0][0]).toMatchObject({ message: 'annex_delivery_capabilities_unavailable', stack: undefined });
  });
});

describe('replicas, probes and connections', () => {
  it('skips unused capability bodies, validates required ones and permits federation during a pause', async () => {
    const links = setup('bad');
    await links.routes.handleReplicaNetworkRoute(links.ctx, PROJECT_LINKS_ROUTE, true);
    expect(links.reply()).toEqual({ status: 200, body: { links: 1 } });
    host.enabled.mockReturnValue(false);
    const blocked = setup();
    await blocked.routes.handleReplicaNetworkRoute(blocked.ctx, CONNECTION_DIRECTIONS_ROUTE, true);
    expect(blocked.reply()).toEqual({ status: 403, body: { error: 'connection_directions_paused' } });
    const allowed = setup({ version: 2 });
    await allowed.routes.handleReplicaNetworkRoute(allowed.ctx, FEDERATION_CONTROLLER_ROUTE, true);
    expect(host.validate).toHaveBeenCalledWith({ version: 2 });
    expect(allowed.reply()).toEqual({ status: 200, body: { federation: 1 } });
  });

  it.each(['certificate', 'pairing', 'replica', 'paused', 'session'])('fences a changed %s during body read', async change => {
    const r = setup();
    let current = true;
    calls.captureConnectionDirectionsReplicaCurrent.mockReturnValue(() => current);
    r.read.mockImplementation(() => {
      if (change === 'certificate') peer.tlsCertificateFingerprint = 'other';
      if (change === 'pairing') peer.pairingId = 'other';
      if (change === 'replica') current = false;
      if (change === 'paused') host.enabled.mockReturnValue(false);
      if (change === 'session') r.deps.isSessionPeer.mockReturnValue(true);
    });
    await r.routes.handleReplicaNetworkRoute(r.ctx, CONNECTION_DIRECTIONS_ROUTE, false);
    expect(r.reply()).toEqual({ status: 403, body: { error: change === 'paused' ? 'connection_directions_paused' : 'not_a_computer' } });
    expect(calls.receiveConnectionDirectionsReplica).not.toHaveBeenCalled();
  });

  it('rechecks membership after receive and sanitizes replica diagnostics', async () => {
    const r = setup();
    host.links.mockImplementation(async () => { peer.pairingId = 'other'; return { private: true }; });
    await r.routes.handleReplicaNetworkRoute(r.ctx, PROJECT_LINKS_ROUTE, false);
    expect(r.reply()).toEqual({ status: 403, body: { error: 'not_a_computer' } });
    const failed = setup();
    host.linked.mockRejectedValue(privateError);
    await failed.routes.handleReplicaNetworkRoute(failed.ctx, LINKED_PROJECT_STATE_ROUTE, false);
    expect(failed.reply()).toEqual({ status: 400, body: { error: 'linked_project_state_refused' } });
    const retired = setup();
    host.linked.mockImplementationOnce(async () => { peer.pairingId = 'replaced'; throw privateError; });
    await retired.routes.handleReplicaNetworkRoute(retired.ctx, LINKED_PROJECT_STATE_ROUTE, false);
    expect(retired.reply()).toEqual({ status: 403, body: { error: 'linked_project_state_refused' } });
  });

  it('publishes a probe only to the original computer and hides native errors', async () => {
    const r = setup({ resource: 1 });
    const answer = vi.fn(async () => { r.ctx.mobilePrincipal = 'different'; return { private: true }; });
    await r.routes.networkProbeRoute(answer, 'unavailable')(r.ctx);
    expect(answer).toHaveBeenCalledWith('machine', { resource: 1 });
    expect(r.reply()).toEqual({ status: 403, body: { error: 'not_a_computer' } });
    const failed = setup();
    await failed.routes.networkProbeRoute(vi.fn().mockRejectedValue(privateError), 'unavailable')(failed.ctx);
    expect(failed.reply()).toEqual({ status: 503, body: { error: 'unavailable' } });
  });

  it('forwards a rejected connection update without adding private share data', async () => {
    const r = setup();
    calls.receiveDirections.mockResolvedValue({ status: 409, error: 'changed', message: 'retry', private: true });
    await r.routes.handleNetworkConnectionsRoute(r.ctx);
    expect(r.reply()).toEqual({ status: 409, body: { error: 'changed', message: 'retry' } });
    expect(calls.shareForAnswer).not.toHaveBeenCalled();
  });

  it.each(['normal', 'changed', 'removed', 'paused', 'local pause', 'late pause', 'late removal'])('guards the returned connection share (%s)', async situation => {
    const r = setup({ input: 1 });
    let member = situation !== 'removed';
    const publication = { epoch: 'epoch', current: () => situation !== 'changed', membershipCurrent: () => member };
    calls.captureConnectionDirectionsPublication.mockReturnValue(publication);
    calls.directionSyncPaused.mockReturnValue(situation === 'local pause');
    calls.receiveDirections.mockResolvedValue({ applied: 1, ...(situation === 'paused' && { directionsPaused: true }) });
    calls.shareForAnswer.mockImplementation(async () => {
      if (situation === 'late pause') calls.directionSyncPaused.mockReturnValue(true);
      if (situation === 'late removal') member = false;
      return ['private'];
    });
    await r.routes.handleNetworkConnectionsRoute(r.ctx);
    expect(calls.receiveDirections).toHaveBeenCalledWith('machine', { input: 1 }, expect.any(Number), publication);
    if (['changed', 'removed', 'paused', 'local pause'].includes(situation)) expect(calls.shareForAnswer).not.toHaveBeenCalled();
    if (['changed', 'removed', 'late removal'].includes(situation)) {
      expect(r.reply()).toEqual({ status: 403, body: { error: 'pairing_changed' } });
    } else {
      const paused = situation !== 'normal';
      expect(r.reply()).toEqual({ status: 200, body: {
        applied: 1, controller: 'controller', epoch: 'epoch', directions: paused ? [] : ['private'], ...(paused && { directionsPaused: true }),
      } });
    }
  });
});

describe('group projects', () => {
  it('binds a successful write to the local identity, caller and write incarnation', async () => {
    const r = setup({ sender: 'spoofed' });
    groups.receiveGroupProjectWrites.mockResolvedValue({ accepted: 1 });
    await r.routes.handleGroupProjectNetworkRoute(r.ctx, 'write');
    expect(r.reply()).toEqual({ status: 200, body: { accepted: 1 } });
    const [machine, body, authority] = groups.receiveGroupProjectWrites.mock.calls[0];
    expect(machine).toBe('machine');
    expect(body).toEqual({ sender: 'spoofed' });
    expect(JSON.parse(authority.key)).toEqual(['local', r.callerOf(r.ctx).owner, 1]);
    r.fence.mockImplementation(() => { throw new Error('pairing_request_retired'); });
    expect(authority.assertRequest).toThrow('pairing_request_retired');
    expect(authority.assertOperation).not.toThrow();
  });

  it.each([
    ['sync', groups.receiveGroupProjectSync], ['create', groups.receiveGroupProjectCreate],
    ['changed', groups.receiveGroupProjectChanged], ['roster', groups.receiveGroupProjectRoster],
  ] as const)('attributes %s to the authenticated computer', async (kind, receive) => {
    const r = setup({ sender: 'spoofed' });
    receive.mockResolvedValue({ accepted: true });
    await r.routes.handleGroupProjectNetworkRoute(r.ctx, kind);
    expect(receive).toHaveBeenCalledWith('machine', { sender: 'spoofed' });
    expect(r.reply()).toEqual({ status: 200, body: kind === 'changed' ? { ok: true } : { accepted: true } });
  });

  it.each(['incarnation', 'identity', 'member', 'request'])('checks the original %s before writing', async change => {
    const r = setup();
    r.read.mockImplementation(() => {
      if (change === 'incarnation') groups.groupWriteIncarnation.mockReturnValue(2);
      if (change === 'identity') host.identity.mockReturnValue({ fingerprint: 'other' });
      if (change === 'member') calls.isNetworkComputer.mockReturnValue(false);
      if (change === 'request') r.fence.mockImplementation(() => { throw new Error('pairing_request_retired'); });
    });
    await r.routes.handleGroupProjectNetworkRoute(r.ctx, 'write');
    expect(groups.receiveGroupProjectWrites).not.toHaveBeenCalled();
    expect(r.reply()).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
  });

  it('blocks a private write result after revocation and gives reconciliation advice on unknown outcomes', async () => {
    const r = setup();
    groups.receiveGroupProjectWrites.mockImplementationOnce(async () => { r.deps.controls.mockReturnValue(false); return 'private'; });
    await r.routes.handleGroupProjectNetworkRoute(r.ctx, 'write');
    expect(r.reply()).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    const failed = setup();
    groups.receiveGroupProjectWrites.mockRejectedValueOnce(privateError);
    await failed.routes.handleGroupProjectNetworkRoute(failed.ctx, 'write');
    expect(failed.reply()).toEqual({ status: 500, body: { error: 'failed', message: expect.stringContaining('do not submit it again') } });
    expect(host.failed).not.toHaveBeenCalled();
  });

  it.each([true, false])('omits all roster failure messages (invalid %s)', async invalid => {
    const r = setup();
    groups.receiveGroupProjectRoster.mockRejectedValue(invalid ? Object.assign(new Error('private'), { name: 'GroupProjectNetworkError' }) : privateError);
    await r.routes.handleGroupProjectNetworkRoute(r.ctx, 'roster');
    expect(r.reply()).toEqual({ status: invalid ? 400 : 500, body: { error: invalid ? 'invalid_request' : 'failed' } });
  });
});

describe('handoffs and human file offers', () => {
  it('delivers an authorized direct transfer with a pre-read check and no reverse-link dependency', async () => {
    const r = setup({ op: 'manifest' });
    r.deps.requestLive.mockReturnValue(false);
    host.receiveHandoffTransfer.mockImplementation(async (_machine, _body, beforeRead) => {
      beforeRead();
      return { entries: [] };
    });
    await r.routes.handleNetworkHandoffTransferRoute(r.ctx);
    expect(host.receiveHandoffTransfer).toHaveBeenCalledWith('machine', { op: 'manifest' }, expect.any(Function));
    expect(r.reply()).toEqual({ status: 200, body: { entries: [] } });
  });

  it('rejects a reverse handoff when the server was already stopped', async () => {
    const r = setup();
    r.ctx.principal.via = 'reverse';
    r.deps.serverRun.mockReturnValue(null);
    await r.routes.handleNetworkHandoffsRoute(r.ctx);
    expect(host.receiveNetworkHandoff).not.toHaveBeenCalled();
    expect(r.reply()).toEqual({ status: 400, body: { error: 'handoff_refused' } });
  });

  it.each(['record', 'transfer'])('withholds direct handoff %s after membership loss during receipt', async kind => {
    const r = setup();
    const receive = kind === 'record' ? host.receiveNetworkHandoff : host.receiveHandoffTransfer;
    receive.mockImplementation(async () => { calls.isNetworkComputer.mockReturnValue(false); return 'private'; });
    if (kind === 'record') await r.routes.handleNetworkHandoffsRoute(r.ctx);
    else await r.routes.handleNetworkHandoffTransferRoute(r.ctx);
    expect(receive).toHaveBeenCalledOnce();
    expect(r.reply()).toEqual({ status: 403, body: { error: 'not_a_computer' } });
  });

  it.each(['run', 'link', 'controls', 'computer', 'certificate', 'kind'])('retires reverse handoffs on a change to %s', async change => {
    const r = setup();
    r.ctx.principal.via = 'reverse';
    r.read.mockImplementation(() => {
      if (change === 'run') r.deps.serverRun.mockReturnValue(2);
      if (change === 'link') r.deps.requestLive.mockReturnValue(false);
      if (change === 'controls') r.deps.controls.mockReturnValue(false);
      if (change === 'computer') calls.isNetworkComputer.mockReturnValue(false);
      if (change === 'certificate') peer.tlsCertificateFingerprint = 'different';
      if (change === 'kind') peer.kind = 'phone';
    });
    await r.routes.handleNetworkHandoffsRoute(r.ctx);
    expect(host.receiveNetworkHandoff).not.toHaveBeenCalled();
    expect(r.reply()).toEqual({ status: 400, body: { error: 'handoff_refused' } });
  });

  it('keeps reverse retirement sticky even if the link comes back during receipt', async () => {
    const r = setup();
    r.ctx.principal.via = 'reverse';
    host.receiveNetworkHandoff.mockImplementation(async (_machine, _body, live) => {
      r.deps.requestLive.mockReturnValueOnce(false);
      if (!live() && !live()) throw privateError;
      return 'private';
    });
    await r.routes.handleNetworkHandoffsRoute(r.ctx);
    expect(host.receiveNetworkHandoff).toHaveBeenCalledWith('machine', {}, expect.any(Function));
    expect(r.reply()).toEqual({ status: 400, body: { error: 'handoff_refused' } });
  });

  it.each(['busy', 'link', 'controls', 'computer', 'native'])('returns a bounded transfer diagnostic for %s', async failure => {
    const r = setup({ op: 'read' });
    r.ctx.principal.via = 'reverse';
    host.receiveHandoffTransfer.mockImplementation(async (_machine, _body, beforeRead) => {
      if (failure === 'busy') throw new HandoffTransferBusy();
      if (failure === 'native') throw privateError;
      if (failure === 'link') r.deps.requestLive.mockReturnValue(false);
      if (failure === 'controls') r.deps.controls.mockReturnValue(false);
      if (failure === 'computer') calls.isNetworkComputer.mockReturnValue(false);
      beforeRead();
      return 'private';
    });
    await r.routes.handleNetworkHandoffTransferRoute(r.ctx);
    expect(r.reply()).toEqual({ status: failure === 'busy' ? 503 : 400, body: {
      error: 'handoff_transfer_refused', reason: ['native', 'busy'].includes(failure) ? 'unknown' : 'peer_or_link',
    } });
  });

  it('requires a saved desktop owner and rejects invalid UTF-8 and oversize bodies before host access', async () => {
    const invalid = setup(Buffer.from([34, 0xff, 34]));
    await invalid.routes.handleNetworkArtifactRoute(invalid.ctx, false);
    expect(invalid.reply()).toEqual({ status: 400, body: { error: 'artifact_invalid' } });
    const big = setup(Buffer.alloc(HANDOFF_ARTIFACT_LIMITS.bodyBytes + 1, 32));
    await big.routes.handleNetworkArtifactRoute(big.ctx, true);
    expect(big.reply()).toEqual({ status: 413, body: { error: 'artifact_bounds_exceeded' } });
    const missing = setup();
    host.peer.mockReturnValue({ ...peer });
    await missing.routes.handleNetworkArtifactRoute(missing.ctx, false);
    expect(missing.reply()).toEqual({ status: 403, body: { error: 'artifact_refused' } });
    expect(host.network).not.toHaveBeenCalled();
    expect(host.transfer).not.toHaveBeenCalled();
  });

  it.each(['identity', 'owner', 'computer'])('blocks file offers after the %s changes', async change => {
    const r = setup();
    r.read.mockImplementation(() => {
      if (change === 'identity') host.identity.mockReturnValue({ fingerprint: 'new' });
      if (change === 'owner') host.peer.mockReturnValue(freshSavedPairing(peer));
      if (change === 'computer') calls.isNetworkComputer.mockReturnValue(false);
    });
    await r.routes.handleNetworkArtifactRoute(r.ctx, false);
    expect(r.reply()).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(host.network).not.toHaveBeenCalled();
  });

  it('honors the transfer witness on publication and recovery', async () => {
    const r = setup();
    host.transfer.mockResolvedValue({ body: 'secret', current: () => { throw privateError; } });
    await r.routes.handleNetworkArtifactRoute(r.ctx, true);
    expect(r.reply()).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(r.ctx.assertRecoveryCurrent).toThrow(privateError);
  });

  it.each([
    [privateError, 400, { error: 'artifact_filesystem_failed' }],
    [new HandoffArtifactError('busy'), 503, { error: 'artifact_busy' }],
    [new HandoffArtifactError('outcome_unknown'), 500, { error: 'artifact_outcome_unknown' }],
    [new HandoffArtifactError('secret_blocked', [{ rule: 'token' }]), 400, { error: 'artifact_secret_blocked', findingClasses: ['token'] }],
  ] as const)('exposes only the public artifact failure for %s', async (error, status, body) => {
    const r = setup();
    host.network.mockRejectedValue(error);
    await r.routes.handleNetworkArtifactRoute(r.ctx, false);
    expect(r.reply()).toEqual({ status, body });
  });
});
