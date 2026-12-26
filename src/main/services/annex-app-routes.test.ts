import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ControlMethod } from '../../shared/annex-control-protocol';
import type { AnnexRouteContext } from './annex-route';
import { reverseIncomingMessage, ReverseResponse } from './annex-reverse-io';
import * as routes from './annex-app-routes';
import { AnnexActionsError } from './annex-actions';
import { HelperSettingsError } from './annex-helper-settings';
import { MarketplaceRefusal } from './annex-marketplace';
import { HostAvailabilityError } from './host-availability';
import { RemoteAppSettingsError } from './remote-app-settings';

const auth = vi.hoisted(() => ({
  trusted: vi.fn(), peer: vi.fn(), capture: vi.fn(), paired: vi.fn(), surface: vi.fn(),
}));
vi.mock('./annex-sockets', () => ({
  tlsServer: {}, serverGeneration: 1, humanPairings: { capture: auth.capture },
  authorizerDeps: {}, mobileCommands: { epoch: 'first' }, findPairedPeer: auth.peer,
  controllerSurface: () => 'annex_desktop',
}));
vi.mock('./annex-authorizer', async importOriginal => ({
  ...await importOriginal<typeof import('./annex-authorizer')>(), stillAuthorized: auth.trusted,
}));
vi.mock('./annex-peers', () => ({ trustOf: (peer: unknown) => peer }));
vi.mock('./annex-network-membership', () => ({}));
vi.mock('./annex-tls', () => ({}));
vi.mock('./agent-runtime/chat-attachments', () => ({ STAGED_TTL_MS: 1000 }));
vi.mock('./mobile-control', () => ({}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./settings-audit', () => ({ withSettingsSurface: auth.surface }));

const owner = JSON.stringify(['peer', 'pin', 'member', 'pair', 1]);
beforeEach(() => {
  auth.paired.mockReturnValue(true);
  auth.trusted.mockReturnValue(true);
  auth.capture.mockReturnValue({ key: 'pair', current: auth.paired });
  auth.peer.mockReturnValue({ kind: 'desktop' });
  auth.surface.mockImplementation((_surface, _id, run) => run());
});

function request(method: ControlMethod = 'GET', body = '', path = '/') {
  const live = vi.fn(() => true);
  const signal = new AbortController().signal;
  const req = reverseIncomingMessage({ method, path }, Buffer.from(body), { remoteAddress: undefined, signal, deadline: signal, linkOpen: live });
  const res = new ReverseResponse();
  const operations: Promise<unknown>[] = [];
  const requireMtls = vi.fn(() => false);
  const reauthorize = vi.fn().mockReturnValue({ ok: true });
  const ctx: AnnexRouteContext = {
    req, res: res as unknown as AnnexRouteContext['res'], method, url: path, requireMtls, reauthorize,
    principal: { fingerprint: 'peer', pin: 'pin', role: 'member', via: 'direct' },
    trackOperation: op => operations.push(op),
  };
  return {
    ctx, res, live, requireMtls, settled: () => Promise.all(operations),
    async answer() {
      await Promise.all(operations);
      const { status, body, complete } = res.result();
      expect(complete).toBe(true);
      return { status, body: JSON.parse(body.toString()) };
    },
  };
}

const actions = vi.hoisted(() => ({ catalog: vi.fn(), history: vi.fn(), status: vi.fn(), admission: vi.fn(), submit: vi.fn() }));
const helpers = vi.hoisted(() => ({ read: vi.fn(), status: vi.fn(), admission: vi.fn(), submit: vi.fn() }));
const marketplace = vi.hoisted(() => ({ catalog: vi.fn(), status: vi.fn(), submit: vi.fn() }));
const host = vi.hoisted(() => ({
  peer: vi.fn(), status: vi.fn(), startup: vi.fn(), patch: vi.fn(), settings: vi.fn(),
  availability: vi.fn(), change: vi.fn(), relationships: vi.fn(), policy: vi.fn(),
}));
vi.mock('./annex-actions-host', () => ({ annexActions: actions }));
vi.mock('./annex-helper-settings-host', () => ({ annexHelperSettings: helpers }));
vi.mock('./annex-marketplace-host', () => ({ annexMarketplace: marketplace }));
vi.mock('./annex-route-sets', () => ({ agentCallPeer: host.peer }));
vi.mock('./annex-status', () => ({ getAnnexStatus: host.status }));
vi.mock('./startup-status', () => ({ readStartupStatus: host.startup }));
vi.mock('./host-availability-host', () => ({ hostAvailability: { read: host.availability }, changeHostAvailability: host.change }));
vi.mock('./remote-handoff-policy-host', () => ({ remoteHandoffPolicy: {} }));
vi.mock('./remote-handoff-policy-routes', () => ({ dispatchHandoffPolicyRoute: host.policy }));
vi.mock('./remote-relationships-host', () => ({ HostRelationshipDependencies: class {} }));
vi.mock('./remote-relationships-routes', () => ({ dispatchRelationshipRoute: host.relationships }));
vi.mock('./remote-app-settings', async importOriginal => ({
  ...await importOriginal<typeof import('./remote-app-settings')>(), patchRemoteAppSettings: host.patch, readRemoteAppSettings: host.settings,
}));
vi.mock('./remote-app-settings-host', () => ({}));
vi.mock('../orchestrators', () => ({}));
vi.mock('../telemetry/feature-events', () => ({}));
vi.mock('./chat-runtime-settings', () => ({}));
vi.mock('./orchestrator-settings', () => ({}));
vi.mock('./annex-settings', () => ({}));
vi.mock('./experimental-settings', () => ({}));

afterEach(() => {
  routes.incomingSockets.clear();
  routes.appSettingsShutdownGraceSockets.clear();
  vi.restoreAllMocks();
});

describe('computer status', () => {
  it('checks computer membership again after loading status', async () => {
    const r = request('GET', '', '/?debug=1');
    host.peer.mockReturnValueOnce(true).mockReturnValue(false);
    await routes.handleAnnexStatusRoute(r.ctx);
    expect(await r.answer()).toEqual({ status: 403, body: { error: 'not_a_computer' } });
    expect(host.status).not.toHaveBeenCalled();
  });

  it.each(['debug=0', 'other=1'])('refuses unsupported status query %s', async query => {
    const r = request('GET', '', '/?' + query);
    host.peer.mockReturnValue(true);
    await routes.handleAnnexStatusRoute(r.ctx);
    expect(await r.answer()).toEqual({ status: 400, body: { error: 'invalid_arguments' } });
    expect(host.status).not.toHaveBeenCalled();
  });

  it('checks startup access after encoding, before returning diagnostics', async () => {
    const r = request();
    host.startup.mockReturnValue({ toJSON() { r.live.mockReturnValue(false); return 'private'; } });
    await routes.handleStartupStatusRoute(r.ctx);
    expect(await r.answer()).toEqual({ status: 403, body: { error: 'startup_status_unauthorized' } });
    expect(r.res.getHeader('Cache-Control')).toBe('no-store');
  });
});

describe('human operations', () => {
  it.each([
    routes.handleHumanActionsRoute, routes.handleHumanHelperSettingsRoute, routes.handleAppSettingsRoute,
    routes.handleHostAvailabilityRoute,
    (ctx: AnnexRouteContext) => routes.handleRelationshipsRoute(ctx, 'view', ['']),
    (ctx: AnnexRouteContext) => routes.handleHandoffPolicyRoute(ctx, 'read', ['']),
  ])('drains a refused private request before reaching the host in route %#', async handler => {
    const r = request('POST', '{}');
    const resume = vi.spyOn(r.ctx.req, 'resume');
    r.requireMtls.mockReturnValue(true);
    await handler(r.ctx, ['']);
    expect(r.res.getHeader('cache-control')).toBe('no-store');
    expect(r.requireMtls).toHaveBeenCalledBefore(resume);
    expect(auth.capture).not.toHaveBeenCalled();
    expect(r.res.headersSent).toBe(false);
  });

  it.each([
    { handler: routes.handleHumanActionsRoute, service: actions, limit: 512 * 1024, error: 'invalid_action_intent' },
    { handler: routes.handleHumanHelperSettingsRoute, service: helpers, limit: 4096, error: 'invalid_helper_settings_intent' },
  ])('bounds $error by bytes even without Content-Length', async ({ handler, service, limit, error }) => {
    const raw = JSON.stringify('é' + 'x'.repeat(limit - 4));
    service.submit.mockResolvedValue({ accepted: true });
    const ok = request('POST', raw);
    await handler(ok.ctx, ['']);
    expect(await ok.answer()).toEqual({ status: 200, body: { accepted: true } });
    expect(service.submit).toHaveBeenCalledWith(owner, JSON.parse(raw), expect.any(Function));
    const large = request('POST', raw + ' ');
    delete large.ctx.req.headers['content-length'];
    await handler(large.ctx, ['']);
    expect(await large.answer()).toEqual({ status: 413, body: { error } });
    expect(service.submit).toHaveBeenCalledOnce();
  });

  it('rejects extra marketplace keys before accepting an operation', async () => {
    const r = request('POST', '{"operation":"one","review":{},"admin":true}');
    await routes.handleMarketplaceRoute(r.ctx, ['']);
    expect(await r.answer()).toEqual({ status: 400, body: { error: 'invalid_marketplace_intent' } });
    expect(marketplace.submit).not.toHaveBeenCalled();
  });

  it('checks mTLS again after reading the marketplace intent', async () => {
    const r = request('POST', '{"operation":"one","review":{}}');
    r.requireMtls.mockReturnValueOnce(false).mockReturnValue(true);
    await routes.handleMarketplaceRoute(r.ctx, ['']);
    expect(marketplace.submit).not.toHaveBeenCalled();
    expect(r.res.headersSent).toBe(false);
  });

  it('withholds private availability after the requester leaves', async () => {
    const r = request();
    host.availability.mockImplementation(() => { r.live.mockReturnValue(false); return 'private'; });
    await routes.handleHostAvailabilityRoute(r.ctx);
    expect(await r.answer()).toEqual({ status: 403, body: { error: 'availability_authorization_changed' } });
  });

  it('redacts committed settings after a pairing change', async () => {
    const r = request('PATCH', '{"key":1}');
    host.patch.mockImplementation(async () => {
      auth.peer.mockReturnValue({ kind: 'desktop', pin: 'new' });
      return { result: { status: 'completed' }, private: 'secret' };
    });
    await routes.handleAppSettingsRoute(r.ctx);
    expect(await r.answer()).toEqual({ status: 409, body: { error: 'settings_committed_connection_changed', committed: true } });
    expect(auth.surface).toHaveBeenCalledWith('annex_desktop', 'peer', expect.any(Function));
  });
});

describe('status and authentication order', () => {
  it.each([routes.handleAnnexStatusRoute, routes.handleStartupStatusRoute, routes.handleMarketplaceRoute])(
    'does not probe peers or read host state when mTLS fails (route %#)', async handler => {
      const r = request();
      r.requireMtls.mockReturnValue(true);
      await handler(r.ctx, ['']);
      expect(r.requireMtls).toHaveBeenCalledOnce();
      expect(host.peer).not.toHaveBeenCalled();
      expect(auth.capture).not.toHaveBeenCalled();
      expect(r.res.headersSent).toBe(false);
    });

  it('stops if mTLS fails while loading the status provider', async () => {
    const r = request();
    host.peer.mockReturnValue(true);
    r.requireMtls.mockReturnValueOnce(false).mockReturnValue(true);
    await routes.handleAnnexStatusRoute(r.ctx);
    expect(host.status).not.toHaveBeenCalled();
    expect(r.res.headersSent).toBe(false);
  });

  it('returns debug status only on explicit opt-in', async () => {
    host.peer.mockReturnValue(true);
    host.status.mockImplementation(options => options);
    for (const debug of [false, true]) {
      const r = request('GET', '', debug ? '/?debug=1' : '/');
      await routes.handleAnnexStatusRoute(r.ctx);
      expect(await r.answer()).toEqual({ status: 200, body: { debug } });
    }
  });

  it('writes the encoded startup size in bytes and drains unused input', async () => {
    const r = request();
    const resume = vi.spyOn(r.ctx.req, 'resume');
    const body = { step: 'réseau' };
    host.startup.mockReturnValue(body);
    await routes.handleStartupStatusRoute(r.ctx);
    expect(resume).toHaveBeenCalled();
    expect(await r.answer()).toEqual({ status: 200, body });
    expect(r.res.getHeader('content-length')).toBe(String(Buffer.byteLength(JSON.stringify(body))));
  });
});

describe('paired intent dispatch', () => {
  it('refuses a retired action before reading the upload', async () => {
    const r = request('POST', '{}');
    auth.paired.mockReturnValue(false);
    await routes.handleHumanActionsRoute(r.ctx, ['']);
    expect(await r.answer()).toEqual({ status: 403, body: { error: 'action_authorization_revoked' } });
    expect(r.ctx.req.readableEnded).toBe(false);
  });

  const submissions = [
    { handler: routes.handleHumanActionsRoute, service: actions, error: 'action_authorization_revoked' },
    { handler: routes.handleHumanHelperSettingsRoute, service: helpers, error: 'helper_settings_authorization_revoked' },
    { handler: routes.handleMarketplaceRoute, service: marketplace, error: 'marketplace_authorization_revoked' },
  ];
  it.each(submissions)('blocks $error between upload and dispatch', async ({ handler, service, error }) => {
    const r = request('POST', '{}');
    r.ctx.req.once('end', () => auth.paired.mockReturnValue(false));
    await handler(r.ctx, ['']);
    expect(await r.answer()).toEqual({ status: 403, body: { error } });
    expect(service.submit).not.toHaveBeenCalled();
  });
  it.each(submissions)('withholds the answer on $error during submit', async ({ handler, service, error }) => {
    const r = request('POST', '{}');
    service.submit.mockImplementation(async () => { auth.paired.mockReturnValue(false); return 'private'; });
    await handler(r.ctx, ['']);
    expect(service.submit).toHaveBeenCalledWith(owner, {}, expect.any(Function));
    expect(await r.answer()).toEqual({ status: 403, body: { error } });
  });

  it('accepts a 4096-byte marketplace review, rejects one extra byte as an invalid intent', async () => {
    const raw = '{"operation":"one","review":"é"}';
    const body = raw + ' '.repeat(4096 - Buffer.byteLength(raw));
    marketplace.submit.mockResolvedValue({ id: 'one' });
    const ok = request('POST', body);
    await routes.handleMarketplaceRoute(ok.ctx, ['']);
    expect(await ok.answer()).toEqual({ status: 202, body: { id: 'one' } });
    const large = request('POST', body + ' ');
    await routes.handleMarketplaceRoute(large.ctx, ['']);
    expect(await large.answer()).toEqual({ status: 400, body: { error: 'invalid_marketplace_intent' } });
    expect(marketplace.submit).toHaveBeenCalledExactlyOnceWith(owner, JSON.parse(raw), expect.any(Function));
  });

  it('does not publish a marketplace catalog to a retired pairing', async () => {
    const r = request();
    marketplace.catalog.mockImplementation(async () => { auth.paired.mockReturnValue(false); return 'private'; });
    await routes.handleMarketplaceRoute(r.ctx, ['']);
    expect(await r.answer()).toEqual({ status: 403, body: { error: 'marketplace_authorization_revoked' } });
  });

  it.each([
    { handler: routes.handleHumanActionsRoute, service: actions, error: new AnnexActionsError('action_intent_conflict'), status: 409 },
    { handler: routes.handleHumanHelperSettingsRoute, service: helpers, error: new HelperSettingsError('helper_settings_outcome_unknown'), status: 404 },
    { handler: routes.handleMarketplaceRoute, service: marketplace, error: new MarketplaceRefusal('marketplace_review_expired'), status: 409 },
  ])('maps $error.code on an owner-scoped status lookup', async ({ handler, service, error, status }) => {
    const r = request();
    service.status.mockImplementation(() => { throw error; });
    await handler(r.ctx, ['', 'a%2Fb']);
    expect(service.status.mock.calls[0].slice(0, 2)).toEqual([owner, 'a/b']);
    expect(await r.answer()).toEqual({ status, body: { error: error.code } });
  });
});

describe('private response limits', () => {
  const relationship = (ctx: AnnexRouteContext) => routes.handleRelationshipsRoute(ctx, 'status', ['', 'a%2Fb']);
  const policy = (ctx: AnnexRouteContext) => routes.handleHandoffPolicyRoute(ctx, 'status', ['', 'epoch', 'op']);
  it.each([
    { call: (ctx: AnnexRouteContext) => routes.handleHumanActionsRoute(ctx, ['']), read: actions.catalog, limit: 3 * 1024 * 1024, error: 'actions_response_too_large', status: 400 },
    { call: (ctx: AnnexRouteContext) => routes.handleHumanHelperSettingsRoute(ctx, ['']), read: helpers.read, limit: 256 * 1024, error: 'helper_settings_response_too_large', status: 400 },
    { call: relationship, read: host.relationships, limit: 2 * 1024 * 1024, error: 'relationship_response_too_large', status: 413 },
    { call: policy, read: host.policy, limit: 128 * 1024, error: 'handoff_policy_response_too_large', status: 413 },
  ])('rejects $error only above the UTF-8 boundary', async ({ call, read, limit, error, status }) => {
    const value = 'é' + 'x'.repeat(limit - 4);
    for (const body of [value, value + '!']) {
      read.mockResolvedValue(call === relationship || call === policy ? { status: 200, body } : body);
      const r = request();
      await call(r.ctx);
      if (body === value) {
        expect(r.res.statusCode).toBe(200);
        expect(r.res.result().body.byteLength).toBe(limit);
      } else expect(await r.answer()).toEqual({ status, body: { error } });
    }
  });

  it.each([
    { call: relationship, dispatch: host.relationships, args: { operation: 'status', id: 'a/b' }, error: 'relationship_authorization_revoked' },
    { call: policy, dispatch: host.policy, args: { kind: 'status', intent: { epoch: 'epoch', id: 'op' } }, error: 'handoff_policy_authorization_changed' },
  ])('rechecks the original request after dispatch on $error', async ({ call, dispatch, args, error }) => {
    const r = request();
    dispatch.mockImplementation(async () => { r.live.mockReturnValue(false); return { status: 200, body: 'private' }; });
    await call(r.ctx);
    expect(dispatch.mock.calls[0][1]).toMatchObject(args);
    const scope = dispatch.mock.calls[0][2]();
    expect(scope.owner).toBe(owner);
    expect(scope.current).toThrow(error);
    expect(await r.answer()).toEqual({ status: 403, body: { error } });
  });
});

describe('settings and host changes', () => {
  it('requires a live request before reading settings', async () => {
    const r = request();
    r.live.mockReturnValue(false);
    await expect(routes.handleAppSettingsRoute(r.ctx)).rejects.toThrow('authorization_changed');
    expect(host.settings).not.toHaveBeenCalled();
  });

  it('drains a streamed oversized PATCH and closes the connection with a readable 413', async () => {
    const r = request('PATCH', 'x'.repeat(1024 * 1024 + 1));
    delete r.ctx.req.headers['content-length'];
    await routes.handleAppSettingsRoute(r.ctx);
    expect(await r.answer()).toEqual({ status: 413, body: { error: 'too_large', maxBytes: 1024 * 1024 } });
    expect(r.ctx.req.readableEnded).toBe(true);
    expect(r.res.getHeader('Connection')).toBe('close');
    expect(host.patch).not.toHaveBeenCalled();
  });

  it('holds a tracked parent through both concurrent PATCH replies and closes only after the last', async () => {
    const first = request('PATCH', '{}'), second = request('PATCH', '{}');
    const parent = first.ctx.req.socket;
    const end = vi.fn(), parentEnd = vi.fn();
    Object.assign(second.ctx.req.socket, { _parent: parent, end });
    Object.assign(parent, { end: parentEnd });
    routes.incomingSockets.add(parent);
    const releases: Array<() => void> = [];
    const bothStarted = new Promise<void>(ready => {
      host.patch.mockImplementation(() => new Promise(resolve => {
        releases.push(() => resolve({ saved: true }));
        if (releases.length === 2) ready();
      }));
    });
    await routes.handleAppSettingsRoute(first.ctx);
    await routes.handleAppSettingsRoute(second.ctx);
    await bothStarted;
    const grace = routes.appSettingsShutdownGraceSockets.get(parent);
    const count = grace?.count;
    if (grace) grace.deferred = true;
    releases[0]();
    const reply = await first.answer();
    const midway = { count: grace?.count, closed: end.mock.calls.length };
    releases[1]();
    const last = await second.answer();
    expect(count).toBe(2);
    expect(midway).toEqual({ count: 1, closed: 0 });
    expect(reply).toEqual({ status: 200, body: { saved: true } });
    expect(last).toEqual(reply);
    expect(second.res.getHeader('connection')).toBe('close');
    expect(routes.appSettingsShutdownGraceSockets.size).toBe(0);
    expect(end).toHaveBeenCalledOnce();
    expect(parentEnd).not.toHaveBeenCalled();
  });

  it('does not rewrite headers if a failed settings write outlives the response', async () => {
    const r = request('PATCH', '{}');
    host.patch.mockImplementation(async () => { r.res.flushHeaders(); throw new RemoteAppSettingsError('settings_changed'); });
    await routes.handleAppSettingsRoute(r.ctx);
    await r.settled();
    expect(host.patch).toHaveBeenCalledOnce();
    expect(r.res.writableEnded).toBe(false);
  });

  it('checks availability authority after the dynamic import', async () => {
    const r = request();
    const operation = routes.handleHostAvailabilityRoute(r.ctx);
    r.live.mockReturnValue(false);
    await operation;
    expect(host.availability).not.toHaveBeenCalled();
    expect(await r.answer()).toEqual({ status: 403, body: { error: 'availability_authorization_changed' } });
  });

  it.each(['upload', 'write'])('checks the original availability caller after %s', async phase => {
    const r = request('PATCH', '{}');
    if (phase === 'upload') r.ctx.req.once('end', () => r.live.mockReturnValue(false));
    host.change.mockImplementation(async () => { r.live.mockReturnValue(false); return 'private'; });
    await routes.handleHostAvailabilityRoute(r.ctx);
    expect(await r.answer()).toEqual({ status: 403, body: { error: 'availability_authorization_changed' } });
    expect(host.change).toHaveBeenCalledTimes(phase === 'upload' ? 0 : 1);
  });

  it('distinguishes an unsupported OS change from a host failure', async () => {
    const r = request('PATCH', '{}');
    host.change.mockRejectedValue(new HostAvailabilityError('availability_unsupported'));
    await routes.handleHostAvailabilityRoute(r.ctx);
    expect(await r.answer()).toEqual({ status: 422, body: { error: 'availability_unsupported' } });
  });
});

it('refuses an Actions read whose pairing is retired during the cold host load', async () => {
  vi.resetModules();
  const { handleHumanActionsRoute } = await import('./annex-app-routes');
  const r = request();
  const pending = handleHumanActionsRoute(r.ctx, ['']);
  auth.paired.mockReturnValue(false);
  await pending;
  expect(await r.answer()).toEqual({ status: 403, body: { error: 'action_authorization_revoked' } });
  expect(actions.catalog).not.toHaveBeenCalled();
});

it('validates Actions uploads while cold and retries a failed host load without replaying a submission', async () => {
  vi.resetModules();
  const load = vi.fn(() => ({ annexActions: actions }));
  load.mockImplementationOnce(() => { throw new Error('/private/chunk'); });
  vi.doMock('./annex-actions-host', load);
  try {
    const { handleHumanActionsRoute: handle } = await import('./annex-app-routes');
    const invalid = request('POST', '{');
    await handle(invalid.ctx, ['']);
    expect(await invalid.answer()).toEqual({ status: 400, body: { error: 'invalid_action_intent' } });
    expect(load).not.toHaveBeenCalled();
    const submit = request('POST', '{"operation":"one"}');
    await handle(submit.ctx, ['']);
    expect(await submit.answer()).toEqual({ status: 400, body: { error: 'actions_unavailable' } });
    vi.doMock('./annex-actions-host', load);
    actions.admission.mockReturnValue({ operation: 'two' });
    for (const r of [request('GET', '', '/api/v1/actions/admission'), request('GET', '', '/api/v1/actions/admission')]) {
      await handle(r.ctx, ['']);
      expect(await r.answer()).toEqual({ status: 200, body: { operation: 'two' } });
    }
    expect(load).toHaveBeenCalledTimes(2);
    expect(actions.submit).not.toHaveBeenCalled();
  } finally {
    vi.doMock('./annex-actions-host', () => ({ annexActions: actions }));
  }
});
