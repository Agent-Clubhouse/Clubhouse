import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexRouteContext } from './annex-route';
import { _forgetReviewedForTest, FULL_EVENT_MAX_BYTES, fullEventDigest, queuedPermissionReview, wasReviewed } from './annex-full-events';
import { MobileUploadError } from './mobile-attachments';
import * as routes from './annex-agent-routes';

const host = vi.hoisted(() => ({
  list: vi.fn(), listDurable: vi.fn(), createDurable: vi.fn(), getWorktreeStatus: vi.fn(),
  routeProject: vi.fn(), findProjectById: vi.fn(), findMobileAgent: vi.fn(), catalog: vi.fn(), map: vi.fn(),
  readJsonBody: vi.fn(), readCappedBody: vi.fn(), stillAuthorized: vi.fn(), waiting: vi.fn(), reverseLive: vi.fn(),
  registry: vi.fn(), readRuntime: vi.fn(), switchRuntime: vi.fn(), log: vi.fn(),
  pending: vi.fn(), resolve: vi.fn(), truncated: vi.fn(), helper: vi.fn(), refuseHelper: vi.fn(), ended: vi.fn(),
  status: new Map(), broadcast: vi.fn(), changed: vi.fn(), refresh: vi.fn(), fence: vi.fn(),
  deleteAgent: vi.fn(), bindings: vi.fn(), owner: vi.fn(), refusal: vi.fn(), operation: vi.fn(),
  sockets: { serverGeneration: 1, tlsServer: {}, authorizerDeps: {}, mobileCommands: { epoch: 'run' } },
}));
vi.mock('./agent-config', () => host);
vi.mock('./agent-delete', () => ({ deleteAgent: host.deleteAgent, isAgentDeleteMode: (mode: string) => ['force', 'save-patch', 'unregister'].includes(mode) }));
vi.mock('./agent-runtime-switch', () => ({
  RuntimeSwitchError: class extends Error { constructor(readonly code: string, message: string, readonly status = 409) { super(message); } },
  readAgentRuntimeInfo: host.readRuntime, switchDurableAgentRuntime: host.switchRuntime,
}));
vi.mock('./agent-system', () => ({ getAvailableOrchestrators: () => ['one', 'two'] }));
vi.mock('./annex-agent-lookup', () => ({
  ...host, liveChatSessionId: vi.fn(), answerFailure: (_ctx: unknown, _code: string, work: () => Promise<void>) => work(),
}));
vi.mock('./annex-agent-status', () => ({ detailedStatusCache: host.status }));
vi.mock('./annex-authorizer', () => host);
vi.mock('./annex-chat-bounds', () => ({ boundToolInput: (input: unknown) => ({ toolInputTruncated: host.truncated(input) }) }));
vi.mock('./annex-full-events', async original => ({ ...await original<typeof import('./annex-full-events')>(), FULL_EVENT_MAX_BYTES: 512 }));
vi.mock('./annex-git-operation-routes', () => ({ operationOwner: host.owner, sendOperationRefusal: host.refusal }));
vi.mock('./annex-live-frames', () => ({ broadcastAndBuffer: host.broadcast }));
vi.mock('./annex-peer-auth', () => ({ readCallerOf: () => ({ waiting: host.waiting }), readJsonBody: host.readJsonBody, refuseIfAccessEnded: host.ended }));
vi.mock('./annex-permission-queue', () => ({ listPending: host.pending, resolvePermissionDetailed: host.resolve }));
vi.mock('./annex-reverse-io', () => ({ reverseRequestLive: host.reverseLive }));
vi.mock('./annex-route-sets', () => ({ replyToOperation: host.operation }));
vi.mock('./annex-settings', () => ({ getSettings: () => ({ deviceName: 'Mac' }) }));
vi.mock('./annex-snapshot', () => ({ broadcastAgentChange: host.changed, broadcastSnapshotRefresh: host.refresh, fenceRemovedAgents: host.fence }));
vi.mock('./annex-snapshot-fields', () => ({ catalogOrchestration: host.catalog, mapDurableAgent: host.map }));
vi.mock('./annex-sockets', () => host.sockets);
vi.mock('./annex-terminals', () => ({ refusedAsDispatcherHelper: host.refuseHelper }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getAllBindings: host.bindings } }));
vi.mock('./log-service', () => ({ appLog: host.log }));
vi.mock('./mobile-attachments', () => ({ readCappedBody: host.readCappedBody, MobileUploadError: class extends Error { code = 'too_large'; } }));
vi.mock('./mobile-dispatcher-helpers', () => ({ dispatcherHelperIdentity: host.helper }));
vi.mock('./project-store', () => ({ list: host.list, projectRegistryMutationState: host.registry }));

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

const project = { id: 'p1', path: '/repo' };
const other = { id: 'p2', path: '/other' };
const agent: RegExpMatchArray = ['', 'a%31'];
const target: RegExpMatchArray = ['', 'p%31', 'a%31'];
const queued = { agentId: 'a1', requestId: 'r1', toolInput: { text: 'secret' }, toolName: 'Write', createdAt: 1, timeoutMs: 1000 };
const event = queuedPermissionReview(queued);
const digest = fullEventDigest(event);

// These handlers register async callbacks with the transport. Await the whole callback before checking effects.
async function post(handler: typeof routes.handlePermissionResponseRoute, match: RegExpMatchArray, body: unknown) {
  const r = request('/', 'POST');
  await handler(r.ctx, match);
  expect(host.readJsonBody).toHaveBeenLastCalledWith(r.ctx, expect.any(Function));
  await host.readJsonBody.mock.calls.at(-1)![1](body);
  return r;
}

beforeEach(() => {
  host.sockets.serverGeneration = 1;
  host.sockets.tlsServer = {};
  host.sockets.mobileCommands.epoch = 'run';
  host.list.mockResolvedValue([project, other]);
  host.routeProject.mockResolvedValue(project);
  host.createDurable.mockResolvedValue({ id: 'new' });
  host.findProjectById.mockResolvedValue(project);
  host.findMobileAgent.mockResolvedValue({ project });
  host.stillAuthorized.mockReturnValue(true);
  host.waiting.mockReturnValue(true);
  host.reverseLive.mockReturnValue(true);
  host.registry.mockReturnValue({ generation: 1, pending: false });
  host.pending.mockReturnValue([queued]);
  host.resolve.mockReturnValue({ status: 'resolved' });
  host.helper.mockResolvedValue({ ids: new Set() });
  host.owner.mockReturnValue('owner');
  host.bindings.mockReturnValue([]);
  host.deleteAgent.mockResolvedValue({ ok: true });
});
afterEach(() => {
  host.status.clear();
  _forgetReviewedForTest();
  vi.restoreAllMocks();
});

describe('paired agent reads and creation', () => {
  it('counts and projects only visible live agents across projects', async () => {
    const live = { id: 'a1' };
    host.listDurable.mockImplementation(path => path === project.path
      ? [live, { disposedAt: 1 }, { controllerHelper: true }] : [{ id: 'b' }, { id: 'c' }]);
    const status = request();
    await routes.handleStatusRoute(status.ctx);
    status.reply(200, { version: '1', deviceName: 'Mac', agentCount: 3, orchestratorCount: 2 });
    const agents = request();
    host.catalog.mockResolvedValue('policy');
    host.map.mockReturnValue({ public: true });
    await routes.handleProjectAgentsRoute(agents.ctx, target);
    expect(host.routeProject).toHaveBeenCalledWith(agents.ctx, 'p1');
    expect(host.catalog).toHaveBeenCalledWith('/repo', [live]);
    expect(host.map).toHaveBeenCalledWith(live, 'p1', 'policy', '/repo');
    agents.reply(200, [{ public: true }]);
  });

  it.each(['handleProjectsRoute', 'handleWorktreeStatusRoute'] as const)('withholds %s after revocation', async name => {
    host.waiting.mockReturnValue(false);
    host.getWorktreeStatus.mockResolvedValue({ private: true });
    const r = request();
    await routes[name](r.ctx, target);
    r.reply(403, { error: 'authorization_revoked' });
    expect(r.headers.ETag).toBeUndefined();
  });

  it('passes the decoded worktree identity and returns its status', async () => {
    const r = request();
    host.getWorktreeStatus.mockResolvedValue({ dirty: true });
    await routes.handleWorktreeStatusRoute(r.ctx, target);
    expect(host.getWorktreeStatus).toHaveBeenCalledWith('/repo', 'a1');
    r.reply(200, { dirty: true, trashOnDelete: true });
  });

  it.each([{}, { name: 'a' }, { color: 'red' }, { name: '../bad', color: 'red' }])('rejects unsafe creation %j', async body => {
    const r = await post(routes.handleDurableCreationRoute, target, body);
    expect(r.res.statusCode).toBe(400);
    expect(host.createDurable).not.toHaveBeenCalled();
    expect(host.changed).not.toHaveBeenCalled();
  });

  it.each([[undefined, 'safe', 'yes', true, undefined], [false, '../display', false, false, false]] as const)(
    'derives worktree and boolean flags for useWorktree=%s', async (useWorktree, name, freeAgentMode, worktree, free) => {
      const r = await post(routes.handleDurableCreationRoute, target, { name, color: 'red', model: 'm', useWorktree, freeAgentMode, orchestrator: 'o', mcpIds: ['x'] });
      expect(host.createDurable).toHaveBeenCalledWith('/repo', name, 'red', 'm', worktree, 'o', free, ['x']);
      expect(host.changed).toHaveBeenCalledWith('p1', 'new');
      r.reply(201, { id: 'new' });
    });
});

describe('queued permissions', () => {
  const fetchMatch: RegExpMatchArray = ['', 'a%31', 'r%31'];
  async function fetchFull(match = fetchMatch) {
    const r = request();
    await routes.handleFullQueuedPermissionRoute(r.ctx, match);
    return r;
  }
  const allow = { decision: 'allow', requestId: 'r1', reviewedDigest: digest };

  it.each([[{}, 'invalid_decision'], [{ decision: 'always' }, 'invalid_decision'], [{ decision: 'deny' }, 'missing_request_id']] as const)(
    'refuses %j before touching the queue', async (body, error) => {
      (await post(routes.handlePermissionResponseRoute, agent, body)).reply(400, { error });
      expect(host.resolve).not.toHaveBeenCalled();
    });

  it.each([['%', 'r1', 400, 'invalid_path'], ['a1', 'other', 404, 'request_not_found'], ['other', 'r1', 404, 'request_not_found']] as const)(
    'matches both decoded identities %s/%s', async (id, rid, status, error) => {
      (await fetchFull(['', id, rid])).reply(status, { error });
      expect(wasReviewed('peer', 'run', event, digest)).toBe(false);
    });

  it('requires a pinned principal and authorization after ownership lookup', async () => {
    const r = request();
    r.ctx.mobilePrincipal = undefined;
    await routes.handleFullQueuedPermissionRoute(r.ctx, fetchMatch);
    r.reply(403, { error: 'client_certificate_required' });
    host.refuseHelper.mockResolvedValueOnce(true);
    expect((await fetchFull()).res.end).not.toHaveBeenCalled();
    host.ended.mockReturnValueOnce(true);
    expect((await fetchFull()).res.end).not.toHaveBeenCalled();
    expect(host.pending).not.toHaveBeenCalled();
    host.stillAuthorized.mockReturnValue(false);
    (await fetchFull()).reply(403, { error: 'authorization_revoked' });
    expect(wasReviewed('peer', 'run', event, digest)).toBe(false);
  });

  it.each([0, 1])('bounds the entire UTF-8 response at limit + %i before granting review', async extra => {
    const item = { ...queued, toolInput: { text: 'é' } };
    const body = () => ({ version: 1, request: item, digest: fullEventDigest(queuedPermissionReview(item)) });
    const bytes = FULL_EVENT_MAX_BYTES + extra;
    item.toolInput.text += 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(body())));
    host.pending.mockReturnValue([item]);
    const r = await fetchFull();
    if (extra) r.reply(413, { error: 'event_too_large', bytes, maximumBytes: FULL_EVENT_MAX_BYTES });
    else {
      r.reply(200, body());
      expect(r.headers).toMatchObject({ 'Content-Length': bytes, 'Cache-Control': 'no-store' });
    }
    expect(wasReviewed('peer', 'run', queuedPermissionReview(item), body().digest)).toBe(!extra);
  });

  it('requires the exact review for a truncated allow, then confirms and clears only its permission status', async () => {
    host.truncated.mockReturnValue(true);
    host.status.set('a1', { state: 'needs_permission' });
    const refused = async (body = allow) => {
      (await post(routes.handlePermissionResponseRoute, agent, body)).reply(409, { error: 'incomplete_representation' });
      expect(host.resolve).not.toHaveBeenCalled();
      expect(host.status.has('a1')).toBe(true);
    };
    await refused();
    (await fetchFull()).reply(200, { version: 1, request: queued, digest });
    await refused({ ...allow, reviewedDigest: 'old' });
    host.sockets.mobileCommands.epoch = 'restart';
    await refused();
    host.sockets.mobileCommands.epoch = 'run';
    host.pending.mockReturnValueOnce([{ ...queued, toolInput: { changed: true } }]);
    await refused();
    const r = await post(routes.handlePermissionResponseRoute, agent, allow);
    expect(host.truncated).toHaveBeenCalledWith(queued.toolInput);
    expect(host.resolve).toHaveBeenCalledWith('r1', 'allow', { expectedAgentId: 'a1', source: 'annex' });
    expect(host.broadcast).toHaveBeenCalledWith('permission:response', { requestId: 'r1', agentId: 'a1', decision: 'allow' });
    expect(host.status.has('a1')).toBe(false);
    r.reply(200, { ok: true, requestId: 'r1', decision: 'allow' });
  });

  it('never transfers another device’s review to the caller', async () => {
    const r = request();
    r.ctx.mobilePrincipal = 'different-peer';
    await routes.handleFullQueuedPermissionRoute(r.ctx, fetchMatch);
    r.reply(200, { version: 1, request: queued, digest });
    host.truncated.mockReturnValue(true);
    (await post(routes.handlePermissionResponseRoute, agent, allow)).reply(409, { error: 'incomplete_representation' });
    expect(host.resolve).not.toHaveBeenCalled();
  });

  it.each(['helper', 'unreadable', 'revoked'])('refuses a reviewed cut request when ownership is %s', async reason => {
    await fetchFull();
    host.truncated.mockReturnValue(true);
    if (reason === 'unreadable') host.helper.mockRejectedValue(new Error('/private/path'));
    if (reason === 'helper') host.helper.mockResolvedValue({ ids: new Set(['a1']) });
    if (reason === 'revoked') host.helper.mockImplementation(() => { host.ended.mockReturnValue(true); return { ids: new Set() }; });
    const r = await post(routes.handlePermissionResponseRoute, ['', 'other'], allow);
    if (reason === 'revoked') expect(r.res.end).not.toHaveBeenCalled();
    else r.reply(409, { error: 'incomplete_representation' });
    expect(host.resolve).not.toHaveBeenCalled();
    expect(host.broadcast).not.toHaveBeenCalled();
  });

  it.each([['deny', true], ['allow', false]] as const)('resolves %s without review and preserves running state', async (decision, truncated) => {
    host.truncated.mockReturnValue(truncated);
    host.status.set('a1', { state: 'running' });
    (await post(routes.handlePermissionResponseRoute, agent, { decision, requestId: 'r1' })).reply(200, { ok: true, requestId: 'r1', decision });
    expect(host.helper).not.toHaveBeenCalled();
    expect(host.status.get('a1')).toEqual({ state: 'running' });
  });

  it.each([['agent_mismatch', 403], ['request_not_found', 404]] as const)('does not confirm %s', async (reason, status) => {
    host.resolve.mockReturnValue({ status: 'rejected', reason });
    const r = await post(routes.handlePermissionResponseRoute, ['', 'other'], allow);
    expect(host.resolve).toHaveBeenCalledWith('r1', 'allow', { expectedAgentId: 'other', source: 'annex' });
    r.reply(status, { error: reason });
    expect(host.broadcast).not.toHaveBeenCalled();
  });
});

describe('remote deletion', () => {
  const remove = async (helpers?: string) => {
    const body = { mode: 'force', helpers };
    const r = await post(routes.handleDurableDeleteRoute, target, body);
    expect(host.findProjectById).toHaveBeenCalledWith('p1');
    expect(host.operation).toHaveBeenCalledWith(r.ctx, body, 'owner', expect.any(Function));
    return { ...r, dispatch: host.operation.mock.calls[0][3] };
  };

  it('rejects a missing project without reading the deletion body', async () => {
    host.findProjectById.mockResolvedValue(null);
    const r = request('/', 'POST');
    await routes.handleDurableDeleteRoute(r.ctx, target);
    r.reply(404, { error: 'project_not_found' });
    expect(host.readJsonBody).not.toHaveBeenCalled();
  });

  it.each([[{}, 'invalid_mode'], [{ mode: 'save-patch' }, 'save_patch_needs_file'], [{ mode: 'force', helpers: null }, 'invalid_helpers']] as const)(
    'rejects %j before admission', async (body, error) => {
      const r = await post(routes.handleDurableDeleteRoute, target, body);
      expect(host.refusal).toHaveBeenCalledWith(r.ctx, body, 'owner', 400, { error });
      expect(host.operation).not.toHaveBeenCalled();
    });

  it.each(['project', 'generation', 'server', 'owner', 'destroyed', 'reverse', 'current'])('does not dispatch after a change to %s', async change => {
    const r = await remove();
    if (change === 'project') host.list.mockResolvedValue([{ ...project, path: '/new' }]);
    if (change === 'generation') host.sockets.serverGeneration++;
    if (change === 'server') host.sockets.tlsServer = {};
    if (change === 'owner') host.owner.mockReturnValue('new');
    if (change === 'destroyed') r.res.destroyed = true;
    if (change === 'reverse') host.reverseLive.mockReturnValue(false);
    expect(await r.dispatch(change === 'current' ? () => false : undefined)).toEqual({
      status: 409, body: { error: 'operation_target_changed' }, notDispatched: true,
    });
    expect(host.deleteAgent).not.toHaveBeenCalled();
  });

  it('fences the deleted agent and only the helpers in their owning projects, without sending local paths', async () => {
    const { dispatch } = await remove('dispose');
    const helpers = { helperIds: ['h'], disposedAgents: [{ agentId: 'h', projectPath: '/other/.' }, { agentId: 'gone', projectPath: '/gone' }] };
    host.deleteAgent.mockResolvedValue({ ok: true, helpers });
    expect(await dispatch(() => true)).toEqual({ status: 200, body: { ok: true, helpers: { helperIds: ['h'] } } });
    expect(host.deleteAgent).toHaveBeenCalledWith('/repo', 'a1', { mode: 'force', helpers: 'dispose' });
    expect(host.fence.mock.calls).toEqual([
      [{ projectId: 'p1', agentIds: ['a1'], removed: true }], [{ projectId: 'p2', agentIds: ['h'], removed: true }],
    ]);
    expect(host.refresh).toHaveBeenCalledOnce();
    expect(host.fence.mock.invocationCallOrder[1]).toBeLessThan(host.refresh.mock.invocationCallOrder[0]);
    expect(host.changed).not.toHaveBeenCalled();
  });

  it('checks loaded helpers in every project even if their parent stayed', async () => {
    const { dispatch } = await remove('keep');
    const result = { ok: false, helpers: { helperIds: ['h'] } };
    host.deleteAgent.mockResolvedValue(result);
    expect(await dispatch()).toEqual({ status: 200, body: result });
    expect(host.fence.mock.calls).toEqual([[{ projectId: 'p1', agentIds: ['h'] }], [{ projectId: 'p2', agentIds: ['h'] }]]);
    expect(host.refresh).toHaveBeenCalledOnce();
    expect(host.changed).not.toHaveBeenCalled();
  });

  it.each(['member', 'unknown', 'unrelated'])('chooses the refresh scope for %s group bindings', async mode => {
    host.bindings.mockImplementation(() => {
      if (mode === 'unknown') throw new Error();
      return [{ agentId: mode === 'member' ? 'a1' : 'a2', targetKind: 'group-project' }, { agentId: 'a1', targetKind: 'agent' }];
    });
    const { dispatch } = await remove();
    expect(await dispatch()).toEqual({ status: 200, body: { ok: true } });
    expect(host.refresh).toHaveBeenCalledTimes(mode === 'unrelated' ? 0 : 1);
    expect(host.changed.mock.calls).toEqual(mode === 'unrelated' ? [['p1', 'a1']] : []);
  });

  it('bounds non-error failures and leaves snapshots alone', async () => {
    host.deleteAgent.mockRejectedValue('/private');
    expect(await (await remove()).dispatch()).toEqual({ status: 500, body: { error: 'delete_failed' } });
    expect(host.refresh).not.toHaveBeenCalled();
    expect(host.changed).not.toHaveBeenCalled();
    expect(host.fence).not.toHaveBeenCalled();
  });
});

describe('runtime control', () => {
  const run = async (raw: string, id = 'a%31', reverse = false) => {
    const r = request('/', 'POST');
    if (reverse) r.ctx.principal.via = 'reverse';
    host.readCappedBody.mockResolvedValue(Buffer.from(raw));
    await routes.handleAgentRuntimeRoute(r.ctx, ['', id]);
    return r;
  };
  it.each(['handleAgentRuntimeRoute', 'handleDurableCreationRoute', 'handleDurableDeleteRoute',
    'handlePermissionResponseRoute', 'handleFullQueuedPermissionRoute'] as const)('stops %s at mTLS', async name => {
    const r = request('/', 'POST');
    r.ctx.requireMtls = () => true;
    await routes[name](r.ctx, target);
    if (name === 'handleAgentRuntimeRoute') expect(r.req.resume).toHaveBeenCalledOnce();
    for (const call of [host.readCappedBody, host.readJsonBody, host.findProjectById, host.routeProject, host.refuseHelper]) expect(call).not.toHaveBeenCalled();
  });

  it('drains an oversized runtime body before any lookup', async () => {
    host.readCappedBody.mockRejectedValueOnce(new MobileUploadError('too_large', 413));
    const r = await run('{}');
    r.reply(413, { error: { code: 'too_large', message: 'Runtime request is too large.' } });
    expect(r.headers.Connection).toBe('close');
    expect(host.findMobileAgent).not.toHaveBeenCalled();
  });

  it.each(['null', '[]', '{', '{}', '{"mode":"other"}', '{"mode":"chat","unexpected":1}', '{"mode":"chat","expectedRuntime":null}'])(
    'refuses %s before lookup', async raw => {
      const r = await run(raw);
      r.reply(400, { error: { code: 'invalid_runtime', message: expect.any(String) } });
      expect(host.findMobileAgent).not.toHaveBeenCalled();
    });

  it.each(['', 'a'.repeat(241), '%'])('rejects invalid id %s', async id => {
    expect((await run('{}', id)).res.statusCode).toBe(400);
    expect(host.readCappedBody).not.toHaveBeenCalled();
  });

  it('reads the maximum id without switching and passes a live registry check', async () => {
    const r = request();
    host.readRuntime.mockResolvedValue({ mode: 'chat' });
    const id = 'a'.repeat(240);
    await routes.handleAgentRuntimeRoute(r.ctx, ['', id]);
    r.reply(200, { mode: 'chat' });
    expect(host.readRuntime).toHaveBeenCalledWith(project, id, expect.any(Function));
    host.registry.mockReturnValue({ generation: 1, pending: true });
    expect(host.readRuntime.mock.calls[0][2]).toThrow('project changed');
    expect(host.changed).not.toHaveBeenCalled();
    expect(host.readCappedBody).not.toHaveBeenCalled();
  });

  it.each([['terminal', 'chat'], ['chat', 'terminal'], ['chat', undefined]])('switches to %s from %s only on the original target', async (mode, expectedRuntime) => {
    host.reverseLive.mockReturnValue(false);
    host.switchRuntime.mockResolvedValue({ mode });
    const r = await run(JSON.stringify({ mode, expectedRuntime }));
    expect(host.readCappedBody).toHaveBeenCalledWith(r.req, 1024);
    expect(host.switchRuntime).toHaveBeenCalledWith(project, 'a1', mode, expect.any(Function), expectedRuntime);
    expect(host.changed).toHaveBeenCalledWith('p1', 'a1');
    r.reply(200, { mode });
    host.stillAuthorized.mockReturnValue(false);
    expect(host.switchRuntime.mock.calls[0][3]).toThrow('Control access changed');
  });

  it.each(['pending', 'registry', 'revoked', 'reverse', 'missing', 'failure'])('withholds switch on %s', async reason => {
    if (reason === 'pending') host.registry.mockReturnValue({ generation: 1, pending: true });
    host.findMobileAgent.mockImplementation(() => {
      if (reason === 'registry') host.registry.mockReturnValue({ generation: 2 });
      if (reason === 'revoked') host.stillAuthorized.mockReturnValue(false);
      if (reason === 'reverse') host.reverseLive.mockReturnValue(false);
      if (reason === 'failure') throw new Error('/secret');
      return reason === 'missing' ? null : { project };
    });
    const r = await run('{"mode":"chat"}', 'a1', true);
    const [status, code] = reason === 'pending' || reason === 'registry' ? [409, 'stale_state'] as const
      : reason === 'missing' ? [404, 'agent_not_found'] as const : reason === 'failure' ? [409, 'runtime_switch_failed'] as const : [403, 'authorization_revoked'] as const;
    r.reply(status, { error: { code, message: expect.not.stringContaining('/secret') } });
    if (reason === 'pending') expect(host.findMobileAgent).not.toHaveBeenCalled();
    expect(host.switchRuntime).not.toHaveBeenCalled();
    expect(host.changed).not.toHaveBeenCalled();
  });
});
