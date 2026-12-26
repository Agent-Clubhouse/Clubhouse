import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DISPATCHER_PARITY_LIMITS } from '../../shared/remote-dispatcher-parity';
import type { AnnexRouteContext } from './annex-route';
import * as routes from './annex-details-routes';

const api = vi.hoisted(() => ({
  getPeer: vi.fn(), paired: vi.fn(), network: vi.fn(), sessions: new Set<string>(), controls: vi.fn(),
  agentHostLoads: 0, makeAgentHost: vi.fn(),
  settings: vi.fn(), details: vi.fn(), changes: vi.fn(), selected: vi.fn(),
  library: vi.fn(), defaults: vi.fn(), preferences: vi.fn(), notifications: vi.fn(),
  machine: vi.fn(), published: vi.fn(), actions: vi.fn(), projects: vi.fn(), dispatcher: vi.fn(),
  readAgentCardForRemote: vi.fn(), saveAgentCardForRemote: vi.fn(), setOwnGrant: vi.fn(), body: vi.fn(),
}));
vi.mock('./annex-peers', () => ({ getPeer: api.getPeer }));
vi.mock('./annex-sockets', () => ({
  findPairedPeer: api.paired, mobileSessionPeers: api.sessions, controllerSurface: (peer: { kind: string }) => peer.kind,
}));
vi.mock('./annex-settings', () => ({ networkEnabled: api.network }));
vi.mock('./annex-peer-auth', async () => {
  const { createAnnexCallers } = await import('./annex-caller');
  return { callerOf: createAnnexCallers({
    serverRun: () => 1, pairing: () => ({ key: 'pairing', current: () => true }),
    controls: api.controls, requestLive: () => true,
  }) };
});
vi.mock('./annex-route-sets', async () => {
  const { createParityRoutes } = await import('./annex-parity-routes');
  const { callerOf } = await import('./annex-peer-auth');
  return { agentCallPeer: api.machine, parityRoutes: createParityRoutes<AnnexRouteContext>({
    callerOf: ctx => callerOf(ctx as AnnexRouteContext), asCaller: (_peer, run) => run(), failed: vi.fn(),
  }) };
});
vi.mock('./annex-agent-calls', () => ({
  AGENT_CALL_MAX_BYTES: 256, DISPATCHER_READ_ARGS_MAX_BYTES: 64,
  captureControllerPublication: () => ({ current: api.published }),
  receiveActionsCatalog: api.actions, receiveProjectCatalog: api.projects, receiveDispatcherRead: api.dispatcher,
}));
vi.mock('./annex-agent-app-defaults-host', () => ({ createAnnexAgentAppDefaultsRead: () => api.defaults }));
vi.mock('./annex-notification-settings-host', () => ({ createAnnexNotificationSettingsRead: () => api.notifications }));
vi.mock('./annex-other-app-preferences-host', () => ({ createAnnexOtherAppPreferencesRead: () => api.preferences }));
vi.mock('./annex-managed-library-host', () => ({ createAnnexManagedLibraryRead: () => api.library }));
vi.mock('./annex-agent-config-routes', () => ({ createAgentConfigRoutes: () => ({}) }));
vi.mock('./annex-agent-lookup', () => ({ findProjectById: vi.fn() }));
vi.mock('./annex-agent-parity', () => {
  api.agentHostLoads++;
  return { createDefaultAnnexAgentParityHost: api.makeAgentHost };
});
vi.mock('./annex-dispatcher-parity', () => ({ createDefaultAnnexDispatcherParityHost: () => api }));
vi.mock('./annex-group-parity', () => ({ createDefaultAnnexGroupParityHost: () => api }));
vi.mock('./annex-agent-reads-parity', () => ({}));
vi.mock('./annex-app-events', () => ({}));
vi.mock('./annex-app-parity', () => ({}));
vi.mock('./annex-connections-parity', () => ({}));
vi.mock('./annex-settings-parity', () => ({}));
vi.mock('./annex-snapshot', () => ({}));
vi.mock('./mobile-dispatcher', () => ({}));
vi.mock('./mobile-attachments', () => ({ readCappedBody: api.body, MobileUploadError: class extends Error {} }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({}));
vi.mock('./remote-agent-settings', () => ({ readRemoteAgentSettings: api.settings }));
vi.mock('./remote-agent-details', () => ({ readRemoteAgentDetails: api.details }));
vi.mock('./remote-agent-changes', () => ({ readRemoteAgentChanges: api.changes }));
vi.mock('./selected-dispatcher-details', () => ({ readSelectedDispatcherDetails: api.selected }));

function request(url = '/', method = 'GET') {
  const headers: Record<string, string | number> = {};
  const res = {
    statusCode: 0, destroyed: false,
    setHeader(name: string, value: string) { headers[name] = value; },
    writeHead(status: number, values: typeof headers) { res.statusCode = status; Object.assign(headers, values); },
    write: vi.fn(), end: vi.fn(),
  };
  const req = { resume: vi.fn(), readableEnded: true, headers: {} };
  const ctx = {
    req, res, url, method, requireMtls: vi.fn(() => false),
    principal: { fingerprint: 'peer', via: 'direct' }, mobilePrincipal: 'peer',
    reauthorize: vi.fn(() => ({ ok: true })), trackOperation: vi.fn(),
  } as unknown as AnnexRouteContext;
  function reply(status: number, body: unknown) {
    expect(res.statusCode).toBe(status);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(res.write.mock.calls[0]?.[0] ?? res.end.mock.calls[0][0]))).toEqual(body);
  }
  return { ctx, res, req, headers, reply };
}

const desktop = { kind: 'desktop', role: 'member' };
const mobile = { kind: 'mobile', role: 'member' };
const answer = { status: 200, body: { private: 'details' } };
const retired = () => { throw new Error('/secret'); };
const revision = 'e'.repeat(64);
const connections = 'card=connections&source=helpers&offset=0&projectOffset=4096';
const page = { card: 'connections', source: 'helpers', offset: 0, projectOffset: 4096 };

beforeEach(() => {
  api.controls.mockReturnValue(true);
  api.network.mockReturnValue(true);
  api.getPeer.mockReturnValue(desktop);
  api.paired.mockImplementation(() => api.getPeer('peer'));
  api.machine.mockReturnValue('machine');
  api.published.mockReturnValue(true);
  for (const read of [api.settings, api.details, api.changes, api.readAgentCardForRemote, api.saveAgentCardForRemote, api.setOwnGrant]) read.mockResolvedValue(answer);
  api.selected.mockResolvedValue({ ...answer, receipt: { current: () => true } });
});
afterEach(() => {
  api.sessions.clear();
  vi.restoreAllMocks();
});

it('loads only on an admitted read, shares a failed host attempt and retries once for concurrent callers', async () => {
  const run = vi.fn(async () => answer);
  const route = routes.agentParityReadRoute(run, 'agent_read_failed', routes.NO_QUERY);
  expect(api.agentHostLoads).toBe(0);
  const invalid = request('?extra=1');
  await route(invalid.ctx, ['/']);
  invalid.reply(400, { error: 'invalid_query' });
  expect(api.agentHostLoads).toBe(0);

  api.makeAgentHost.mockImplementationOnce(() => { throw new Error('/private/path'); }).mockReturnValue({});
  const pair = async () => {
    const calls = [request(), request()];
    await Promise.all(calls.map(r => route(r.ctx, ['/'])));
    return calls;
  };
  for (const r of await pair()) r.reply(500, { error: 'agent_read_failed' });
  expect(run).not.toHaveBeenCalled();
  expect(api.makeAgentHost).toHaveBeenCalledTimes(1);
  for (const r of await pair()) r.reply(200, answer.body);
  for (const r of await pair()) r.reply(200, answer.body);
  expect(api.agentHostLoads).toBe(1);
  expect(api.makeAgentHost).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenCalledTimes(4);
});

describe('desktop network membership', () => {
  it.each(['missing', 'session', 'disabled', 'unpaired', 'mobile', 'controller', 'desktop'])('classifies %s', kind => {
    if (kind === 'session') api.sessions.add('peer');
    if (kind === 'disabled') api.network.mockReturnValue(false);
    if (kind === 'unpaired') api.getPeer.mockReturnValue(undefined);
    if (kind === 'mobile') api.getPeer.mockReturnValue(mobile);
    if (kind === 'controller') api.getPeer.mockReturnValue({ ...desktop, role: 'controller' });
    expect(routes.isDesktopNetworkMember(kind === 'missing' ? undefined : 'peer')).toBe(kind === 'desktop');
  });
});

describe('agent settings, expanded details and changes', () => {
  const read = async (kind: string, query = '', id = 'a%31', r = request('?' + query)) => {
    await routes.handleAgentSettingsDetailsRoute(r.ctx, ['', id, kind]);
    return r;
  };

  it('stops before resolving the caller when mTLS refused the request', async () => {
    const r = request();
    r.ctx.requireMtls = () => true;
    await read('settings', '', 'a', r);
    expect(api.paired).not.toHaveBeenCalled();
    expect(api.settings).not.toHaveBeenCalled();
    expect(r.res.end).not.toHaveBeenCalled();
  });

  it.each(['session', 'pending', 'unpaired', 'revoked', 'non-desktop'])('blocks %s desktop access before disk reads', async reason => {
    const r = request();
    if (reason === 'session') api.sessions.add('peer');
    if (reason === 'pending') api.getPeer.mockReturnValue({ ...desktop, networkPending: true });
    if (reason === 'unpaired') api.getPeer.mockReturnValue(undefined);
    if (reason === 'revoked') r.ctx.reauthorize = () => ({ ok: false, status: 403, error: 'unauthorized', message: 'revoked' });
    if (reason === 'non-desktop') { api.paired.mockReturnValue(desktop); api.getPeer.mockReturnValue(mobile); }
    (await read('settings', '', 'a', r)).reply(403, { error: 'desktop_controller_required' });
    expect(api.settings).not.toHaveBeenCalled();
  });

  it.each(['settings', 'changes', 'reverse', 'pending', 'retired'])('denies phone %s', async reason => {
    const r = request();
    api.paired.mockReturnValue({ ...mobile, networkPending: reason === 'pending' });
    if (reason === 'reverse') r.ctx.principal.via = 'reverse';
    if (reason === 'retired') api.controls.mockReturnValue(false);
    const kind = reason === 'settings' || reason === 'changes' ? reason : 'details';
    (await read(kind, '', 'a', r)).reply(403, { error: 'desktop_controller_required' });
    for (const call of [api.settings, api.changes, api.details]) expect(call).not.toHaveBeenCalled();
  });

  it('does not begin a private read if the desktop is retired during import', async () => {
    const agent = request(), dispatcher = request();
    const pending = [routes.handleAgentSettingsDetailsRoute(agent.ctx, ['', 'a', 'details']), routes.handleSelectedDispatcherDetailsRoute(dispatcher.ctx)];
    api.getPeer.mockReturnValue(undefined);
    await Promise.all(pending);
    agent.reply(403, { error: 'settings_read_refused' });
    dispatcher.reply(403, { error: 'details_read_refused' });
    expect(api.details).not.toHaveBeenCalled();
    expect(api.selected).not.toHaveBeenCalled();
  });

  it('allows a direct phone only for expanded details and rechecks its surface', async () => {
    api.paired.mockReturnValue(mobile);
    api.sessions.add('peer');
    const r = await read('details', connections);
    r.reply(200, answer.body);
    expect(r.headers['Cache-Control']).toBe('no-store');
    expect(api.details).toHaveBeenCalledWith('a1', expect.any(Function), page);
    api.paired.mockReturnValue(desktop);
    expect(api.details.mock.calls[0][1]()).toBe(false);
  });

  it.each(['desktop', 'mobile'])('withholds a completed read on %s pairing change', async kind => {
    if (kind === 'mobile') api.paired.mockReturnValue(mobile);
    api.details.mockImplementation(() => {
      api.paired.mockReturnValue(undefined);
      api.getPeer.mockReturnValue(undefined);
      return answer;
    });
    (await read('details')).reply(403, { error: 'settings_read_refused' });
  });

  it('decodes the longest permitted agent ID and forwards throttling', async () => {
    api.settings.mockResolvedValue({ status: 429, body: { error: 'busy' } });
    const r = await read('settings', '', 'a'.repeat(239) + '%31');
    expect(api.settings).toHaveBeenCalledWith('a'.repeat(239) + '1', expect.any(Function));
    r.reply(429, { error: 'busy' });
    expect(r.headers).toMatchObject({ 'Retry-After': '1', 'Cache-Control': 'no-store' });
  });
  it.each(['%', '', 'x'.repeat(241)])('rejects bad agent id %s', async id => {
    (await read('settings', '', id)).reply(400, { error: 'invalid_agent_id' });
    expect(api.settings).not.toHaveBeenCalled();
  });

  it('passes the selected board without turning its member into an offset', async () => {
    const query = { card: 'canvases', source: 'selected-canvas-board', member: 'a'.repeat(64), selection: revision };
    (await read('details', new URLSearchParams(query).toString())).reply(200, answer.body);
    expect(api.details).toHaveBeenCalledWith('a1', expect.any(Function), query);
  });

  it.each([
    connections + '&member=x', connections + '&offset=0', connections.replace('offset=0', 'offset=00'),
    connections.replace('4096', '4097'), 'card=connections&source=invalid',
    'card=canvases&source=selected-canvas-board&member=' + revision + '&selection=' + revision + '&offset=1',
  ])('rejects invalid details page %s', async query => {
    (await read('details', query)).reply(400, { error: 'invalid_details_query' });
    expect(api.details).not.toHaveBeenCalled();
  });

  it('keeps changes separate from settings and preserves file identity', async () => {
    (await read('changes', 'scope=branch&offset=10000&fileKey=' + revision)).reply(200, answer.body);
    expect(api.changes).toHaveBeenCalledWith('a1', { scope: 'branch', offset: 10000, fileKey: revision }, expect.any(Function));
    expect(api.settings).not.toHaveBeenCalled();
  });
  it.each(['scope=all', 'scope=turn&path=x', 'scope=turn&scope=turn', 'scope=turn&offset=01', 'scope=turn&fileKey=x'])(
    'rejects changes query %s', async query => {
      (await read('changes', query)).reply(400, { error: 'invalid_changes_query' });
      expect(api.changes).not.toHaveBeenCalled();
      expect(api.settings).not.toHaveBeenCalled();
    });
});

describe('host-selected Dispatcher', () => {
  async function read(query = '') {
    const r = request('?' + query);
    await routes.handleSelectedDispatcherDetailsRoute(r.ctx);
    expect(r.headers['Cache-Control']).toBe('no-store');
    return r;
  }
  it.each(['missing', 'false', 'throws', 'truthy'])('requires a current role receipt even after success (%s)', async state => {
    api.selected.mockResolvedValue({ ...answer, receipt: state === 'missing' ? undefined : { current: state === 'throws' ? retired : () => state === 'truthy' ? 1 : false } });
    (await read()).reply(409, { error: 'dispatcher_role_changed' });
  });
  it('requires a desktop at both ends of the read', async () => {
    api.getPeer.mockReturnValue(mobile);
    (await read()).reply(403, { error: 'desktop_controller_required' });
    expect(api.selected).not.toHaveBeenCalled();
    api.getPeer.mockReturnValue(desktop);
    api.selected.mockImplementation(() => { api.sessions.add('peer'); return answer; });
    (await read()).reply(403, { error: 'details_read_refused' });
  });
  it('forwards throttling without requiring a success receipt', async () => {
    api.selected.mockResolvedValue({ status: 429, body: { error: 'busy' } });
    const r = await read();
    r.reply(429, { error: 'busy' });
    expect(r.headers['Retry-After']).toBe('1');
  });
  it.each([
    [connections, page],
    ['card=actions&source=selected-action-relationships&offset=0&selection=' + revision,
      { card: 'actions', source: 'selected-action-relationships', offset: 0, selection: revision }],
  ] as const)('forwards only the selected page %s', async (query, expected) => {
    (await read(query)).reply(200, answer.body);
    expect(api.selected).toHaveBeenCalledWith(expect.any(Function), expected);
  });
  it.each([connections + '&callerId=x', connections + '&source=helpers', connections.replace('4096', '01'),
    'card=actions&source=selected-action-relationships&projectOffset=0', 'card=actions&source=unknown', 'card=orchestrate&source=helpers'])(
    'refuses %s before reading the role', async query => {
      (await read(query)).reply(400, { error: 'invalid_dispatcher_details_query' });
      expect(api.selected).not.toHaveBeenCalled();
    });
});

describe('saved preferences', () => {
  it.each([
    ['handleNotificationSettingsRoute', api.notifications], ['handleAgentAppDefaultsRoute', api.defaults],
    ['handleOtherAppPreferencesRoute', api.preferences],
  ] as const)('keeps file and caller checks for %s through publication', async (name, reader) => {
    const handler = routes[name];
    const r = request();
    const file = vi.fn();
    reader.mockReturnValue({ data: { value: true }, assertRecoveryCurrent: file });
    await handler(r.ctx);
    expect(handler.privateRead).toBe(true);
    r.reply(200, { value: true });
    file.mockImplementation(retired);
    expect(r.ctx.assertRecoveryCurrent).toThrow();
    file.mockReset();
    api.controls.mockReturnValue(false);
    expect(r.ctx.assertRecoveryCurrent).toThrow();
  });

  it.each(['kind=x&kind=y', 'path=x', 'offset=01', 'offset=-1', 'offset=10000'])('refuses managed library query %s', async query => {
    const r = request('?' + query);
    await routes.handleManagedLibraryRoute(r.ctx);
    r.reply(400, { error: 'managed_library_invalid' });
    expect(api.library).not.toHaveBeenCalled();
  });

  it('parses selection and canonical offset, withholding data when the file changes', async () => {
    const r = request('?kind=skills&offset=9999&selection=x%2Fy');
    api.library.mockReturnValue({ data: 'secret', assertRecoveryCurrent: retired });
    await routes.handleManagedLibraryRoute(r.ctx);
    expect(api.library).toHaveBeenCalledWith({ kind: 'skills', offset: 9999, selection: 'x/y' }, expect.any(Function));
    r.reply(403, { error: 'authorization_revoked' });
  });

  it('does not send paths on a settings failure', async () => {
    const r = request();
    api.defaults.mockImplementation(retired);
    await routes.handleAgentAppDefaultsRoute(r.ctx);
    r.reply(403, { error: 'agent_app_defaults_unavailable' });
  });
});

describe('network reads', () => {
  const query = '?callerId=a&sender=s&receiver=r';
  const dispatcher = query + '&targetId=d&tool=list&args=';
  const epoch = { sender: 's', receiver: 'r' };
  const result = { result: { names: ['n'] }, assertCurrent: vi.fn() };

  it.each(['handleAgentProjectCatalogRoute', 'handleAgentActionsCatalogRoute', 'handleDispatcherReadRoute',
    'handleManagedLibraryRoute', 'handleSelectedDispatcherDetailsRoute'] as const)('drains unpinned %s before private reads', async name => {
    const r = request(query);
    r.ctx.requireMtls = () => true;
    await routes[name](r.ctx);
    expect(r.req.resume).toHaveBeenCalledOnce();
    expect(r.res.end).not.toHaveBeenCalled();
    expect(api.machine).not.toHaveBeenCalled();
    expect(api.library).not.toHaveBeenCalled();
    expect(api.selected).not.toHaveBeenCalled();
  });

  it('rejects a non-computer before consulting catalogs', async () => {
    api.machine.mockReturnValue(undefined);
    const r = request(query);
    await routes.handleAgentActionsCatalogRoute(r.ctx);
    r.reply(403, { error: 'not_a_computer' });
    expect(api.actions).not.toHaveBeenCalled();
  });

  it('requires every catalog key even when a duplicate preserves the parameter count', async () => {
    const r = request('?callerId=a&sender=s&sender=s');
    await routes.handleAgentProjectCatalogRoute(r.ctx);
    r.reply(400, { error: 'invalid_read' });
    expect(api.projects).not.toHaveBeenCalled();
  });

  it.each(['&operationId=o', '&requestId=q', '&extra=x', '&callerId=b'])('refuses ambiguous follow-up fields %s', async suffix => {
    const r = request(query + suffix);
    await routes.handleAgentActionsCatalogRoute(r.ctx);
    r.reply(400, { error: 'invalid_read' });
    expect(api.actions).not.toHaveBeenCalled();
  });

  it.each(['projects', 'actions'] as const)('binds %s operation lifetime to the original publication', async kind => {
    const projects = kind === 'projects';
    const r = request(query + (projects ? '&operationId=o&requestId=q' : ''));
    api[kind].mockResolvedValue(result);
    await (projects ? routes.handleAgentProjectCatalogRoute : routes.handleAgentActionsCatalogRoute)(r.ctx);
    r.reply(200, { result: result.result });
    const [, input, current, trusted] = api[kind].mock.calls[0];
    expect(api[kind].mock.calls[0][0]).toBe('machine');
    expect(input).toEqual({ callerId: 'a', epoch, ...(projects && { followUp: { operationId: 'o', requestId: 'q' } }) });
    r.ctx.reauthorize = () => ({ ok: false, status: 403, error: 'unauthorized', message: 'gone' });
    expect(current).toThrow();
    if (projects) expect(trusted).not.toThrow();
    else expect(trusted).toThrow();
    api.published.mockReturnValue(false);
    expect(trusted).toThrow();
  });

  it.each(['machine', 'publication', 'result', 'recovery', 'throw'])('withholds a retired %s', async reason => {
    const r = request(query);
    if (reason === 'recovery') r.ctx.assertRecoveryCurrent = retired;
    api.actions.mockImplementation(() => {
      if (reason === 'machine') api.machine.mockReturnValue('new');
      if (reason === 'publication') api.published.mockReturnValue(false);
      if (reason === 'throw') throw new Error('/secret');
      return { ...result, assertCurrent: reason === 'result' ? retired : vi.fn() };
    });
    await routes.handleAgentActionsCatalogRoute(r.ctx);
    r.reply(403, { error: 'authorization_revoked' });
    if (reason === 'recovery') expect(api.actions).not.toHaveBeenCalled();
  });

  it.each([0, 1])('caps the serialized UTF-8 result at limit + %i', async extra => {
    const r = request(query);
    const text = 'é' + 'x'.repeat(256 + extra - Buffer.byteLength('{"result":"é"}'));
    api.projects.mockResolvedValue({ result: text, assertCurrent: vi.fn() });
    await routes.handleAgentProjectCatalogRoute(r.ctx);
    if (extra) r.reply(503, { error: 'read_too_large' });
    else r.reply(200, { result: text });
  });

  it.each(['{', '"é' + 'x'.repeat(61) + '"', '{}&tool=list', '{}&other=x'])('refuses malformed or oversized Dispatcher args %s', async raw => {
    const r = request(dispatcher + raw);
    await routes.handleDispatcherReadRoute(r.ctx);
    r.reply(400, { error: 'invalid_read' });
    expect(api.dispatcher).not.toHaveBeenCalled();
  });

  it('decodes exactly the argument cap and relays only the public failure fields', async () => {
    const args = 'é' + 'x'.repeat(60);
    const r = request(dispatcher + encodeURIComponent(JSON.stringify(args)));
    api.dispatcher.mockResolvedValue({ status: 409, error: 'busy', message: 'retry', path: '/secret' });
    await routes.handleDispatcherReadRoute(r.ctx);
    expect(api.dispatcher).toHaveBeenCalledWith('machine', { callerId: 'a', targetId: 'd', tool: 'list', args, epoch }, expect.any(Function), expect.any(Function));
    r.reply(409, { error: 'busy', message: 'retry' });
  });
});

describe('Dispatcher cards and group grants', () => {
  it.each(['%', 'a%2Fb', '..'])('rejects unsafe card id %s for reads and saves', async id => {
    api.body.mockResolvedValue(Buffer.from('{}'));
    const get = request(), save = request('/', 'POST');
    await routes.handleDispatcherAgentCardGetRoute(get.ctx, ['', id]);
    await routes.handleDispatcherAgentCardSaveRoute(save.ctx, ['', id]);
    for (const r of [get, save]) r.reply(400, { error: 'invalid_id' });
    expect(api.readAgentCardForRemote).not.toHaveBeenCalled();
    expect(api.saveAgentCardForRemote).not.toHaveBeenCalled();
  });
  it('rejects a query and otherwise passes the decoded id and live authorization', async () => {
    const bad = request('?id=a');
    await routes.handleDispatcherAgentCardGetRoute(bad.ctx, ['', 'a']);
    bad.reply(400, { error: 'invalid_query' });
    expect(api.readAgentCardForRemote).not.toHaveBeenCalled();
    const r = request();
    await routes.handleDispatcherAgentCardGetRoute(r.ctx, ['', 'a%31']);
    r.reply(200, answer.body);
    expect(api.readAgentCardForRemote).toHaveBeenCalledWith('a1', expect.any(Function));
  });
  it('uses the card-specific cap for saves', async () => {
    const r = request('/', 'POST');
    api.body.mockResolvedValue(Buffer.from('{"text":"hello"}'));
    await routes.handleDispatcherAgentCardSaveRoute(r.ctx, ['', 'a%31']);
    expect(api.body).toHaveBeenCalledWith(r.req, DISPATCHER_PARITY_LIMITS.maxCardBodyBytes);
    expect(api.saveAgentCardForRemote).toHaveBeenCalledWith('a1', { text: 'hello' }, expect.any(Function));
    r.reply(200, answer.body);
  });
  it('binds a group grant to the user and reports an unknown outcome after a committed revocation', async () => {
    const r = request('/', 'POST');
    api.body.mockResolvedValue(Buffer.alloc(0));
    api.setOwnGrant.mockImplementation(() => { api.controls.mockReturnValue(false); return { ...answer, committed: true }; });
    await routes.handleGroupProjectOwnGrantRoute(r.ctx, ['', 'g']);
    expect(api.setOwnGrant).toHaveBeenCalledWith('g', undefined, { label: 'user' }, expect.any(Function));
    r.reply(409, { error: 'group_write_outcome_unknown', committed: true });
  });
});
