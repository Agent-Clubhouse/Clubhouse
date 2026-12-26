import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ControlMethod } from '../../shared/annex-control-protocol';
import type { AnnexRouteContext } from './annex-route';
import { reverseIncomingMessage, ReverseResponse } from './annex-reverse-io';
import { AgentWaitingError } from './agent-runtime/agent-waiting';
import * as routes from './annex-group-project-routes';
import { HumanGroupRolesError } from './human-group-roles';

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
vi.mock('./mobile-control', () => ({
  MobileControlError: class extends Error {
    constructor(readonly code: string, readonly statusCode: number) { super(code); }
  },
}));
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
  const trackOperation = vi.fn((op: Promise<unknown>) => { operations.push(op); });
  const ctx: AnnexRouteContext = {
    req, res: res as unknown as AnnexRouteContext['res'], method, url: path, requireMtls, reauthorize,
    principal: { fingerprint: 'peer', pin: 'pin', role: 'member', via: 'direct' },
    trackOperation,
  };
  return {
    ctx, res, live, requireMtls, reauthorize,
    async answer() {
      await Promise.all(operations);
      const { status, body, complete } = res.result();
      expect(complete).toBe(true);
      return { status, body: JSON.parse(body.toString()) };
    },
  };
}

const host = vi.hoisted(() => ({
  readDigest: vi.fn(), readAll: vi.fn(), readTopic: vi.fn(), update: vi.fn(), post: vi.fn(), setTopicProtected: vi.fn(),
  get: vi.fn(), resolveMembers: vi.fn(), deleteMessage: vi.fn(), deleteTopic: vi.fn(),
}));
const roles = vi.hoisted(() => ({ read: vi.fn(), outcome: vi.fn(), submit: vi.fn() }));
const deps = vi.hoisted(() => ({
  member: vi.fn(), lookup: vi.fn(), emit: vi.fn(), changed: vi.fn(), legacy: vi.fn(), bindings: vi.fn(), running: vi.fn(),
  registry: vi.fn(), runtime: vi.fn(), inject: vi.fn(), deliver: vi.fn(), provider: vi.fn(),
}));
vi.mock('./group-project-host', () => ({ groupProjectHost: host }));
vi.mock('./annex-details-routes', () => ({ isDesktopNetworkMember: deps.member }));
vi.mock('./annex-event-bus', () => ({ emitBulletinMessage: deps.emit, emitGroupProjectChanged: deps.changed }));
vi.mock('./group-project-legacy-message', () => ({ postLegacyGroupMessage: deps.legacy }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getAllBindings: deps.bindings } }));
vi.mock('./annex-agent-status', () => ({ isAgentRunning: deps.running }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: deps.registry } }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: deps.runtime }));
vi.mock('./agent-runtime/pty-input', () => ({ injectPtyText: deps.inject }));
vi.mock('./agent-runtime/terminal-input-guard', () => import('./agent-runtime/agent-waiting'));
vi.mock('../orchestrators', () => ({ getProvider: deps.provider }));
vi.mock('./deliver-with-runtime', () => ({ deliverWithRuntime: deps.deliver }));
vi.mock('./group-project-roles', () => ({}));
vi.mock('./agent-grants-store', () => ({}));
vi.mock('./group-project-write-authority', () => ({}));
vi.mock('./human-group-roles', async importOriginal => ({
  ...await importOriginal<typeof import('./human-group-roles')>(), humanGroupRoles: roles,
}));
vi.mock('./annex-agent-lookup', () => ({
  routeGroupProject: deps.lookup,
  answerFailure: async (_ctx: AnnexRouteContext, _fallback: string, work: () => Promise<void>) => work(),
}));

const group: [string, string] = ['', 'my%20group'];
const topic: [string, string, string] = [...group, 'a%2Fb'];
const author = { author: { label: 'user' } };
beforeEach(() => {
  deps.member.mockReturnValue(true);
  deps.lookup.mockResolvedValue({ id: 'my group' });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('group project routes', () => {
  it.each([
    routes.handleGroupProjectPatchRoute, routes.handleGroupProjectBulletinProtectionRoute, routes.handleGroupProjectPostMessageRoute,
    routes.handleGroupProjectRolesRoute, routes.handleGroupProjectInjectRoute, routes.handleGroupProjectDeleteRoute,
    routes.handleGroupProjectShoulderTapRoute, routes.handleGroupProjectPollingRoute,
  ])('requires mTLS before decoding or acting in route %#', async handler => {
    const r = request('POST', '{}');
    r.requireMtls.mockReturnValue(true);
    await handler(r.ctx, ['', '%']);
    expect(r.requireMtls).toHaveBeenCalledOnce();
    expect(deps.lookup).not.toHaveBeenCalled();
    expect(auth.capture).not.toHaveBeenCalled();
    expect(r.reauthorize).not.toHaveBeenCalled();
    expect(r.res.headersSent).toBe(false);
  });

  it('limits patches to supplied editable fields and publishes the saved version', async () => {
    const r = request('PATCH', JSON.stringify({ description: '', name: 'A', id: 'other', author: 'admin' }));
    const updated = { id: 'my group', name: 'A' };
    host.update.mockResolvedValue(updated);
    await routes.handleGroupProjectPatchRoute(r.ctx, group);
    expect(await r.answer()).toEqual({ status: 200, body: updated });
    expect(host.update).toHaveBeenCalledExactlyOnceWith('my group', { name: 'A', description: '' }, author);
    expect(deps.changed).toHaveBeenCalledWith('updated', updated);
  });

  it('refuses invalid channel cutoffs without touching the board', async () => {
    const r = request('GET', '', '/?sinceChannels=%7B');
    await routes.handleGroupProjectDigestRoute(r.ctx, group);
    expect(await r.answer()).toEqual({ status: 400, body: { error: 'invalid_since' } });
    expect(host.readDigest).not.toHaveBeenCalled();
  });

  it('withholds messages if the original link retires during a topic read', async () => {
    const r = request('GET', '', '/?since=then&limit=12');
    host.readTopic.mockImplementation(async () => { r.live.mockReturnValue(false); return ['private']; });
    await routes.handleGroupProjectMessagesRoute(r.ctx, topic, false);
    expect(host.readTopic).toHaveBeenCalledWith('my group', 'a/b', 'then', 12);
    expect(await r.answer()).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
  });

  it.each([false, true])('publishes human messages only once confirmed (pending %s)', async pending => {
    const r = request('POST', JSON.stringify({ sender: 'Pat', topic: 'general', body: 'hello' }));
    const message = { id: 'm', pending };
    host.post.mockResolvedValue(message);
    await routes.handleGroupProjectPostMessageRoute(r.ctx, group);
    expect(await r.answer()).toEqual({ status: 201, body: message });
    expect(host.post).toHaveBeenCalledWith('my group', 'Pat', 'general', 'hello', author);
    expect(deps.emit.mock.calls).toEqual(pending ? [] : [['my group', message]]);
  });
});

const change = { version: 1, groupProjectId: 'my group', agentId: 'a', role: 'admin', mode: 'ask', operation: 'a'.repeat(36), revision: 'b'.repeat(64) };

describe('human role authority', () => {
  it('binds a valid role change to the original desktop and tracks work beyond the response', async () => {
    const r = request('POST', JSON.stringify(change));
    roles.submit.mockResolvedValue({ accepted: true });
    await routes.handleGroupProjectRolesRoute(r.ctx, group);
    expect(await r.answer()).toEqual({ status: 202, body: { accepted: true } });
    expect(roles.submit).toHaveBeenCalledWith(owner, change, r.ctx.assertRecoveryCurrent, r.ctx.trackOperation);
    expect(auth.surface).toHaveBeenCalledWith('annex_desktop', 'peer', expect.any(Function));
    expect(r.res.getHeader('Cache-Control')).toBe('no-store');
    deps.member.mockReturnValue(false);
    expect(r.ctx.assertRecoveryCurrent).toThrow('group_roles_authorization_revoked');
  });

  it('rechecks pairing after serialization, before publishing private data', async () => {
    const r = request();
    roles.read.mockResolvedValue({ toJSON() { auth.paired.mockReturnValue(false); return 'private'; } });
    await routes.handleGroupProjectRolesRoute(r.ctx, group);
    expect(await r.answer()).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
  });
});

describe('project lookup and bulletin access', () => {
  it('leaves missing project responses to the lookup helper', async () => {
    deps.lookup.mockResolvedValue(undefined);
    const patch = request('PATCH', '{"name":"update"}');
    await routes.handleGroupProjectPatchRoute(patch.ctx, group);
    expect(patch.ctx.trackOperation).not.toHaveBeenCalled();
    const read = request();
    await routes.handleGroupProjectDigestRoute(read.ctx, group);
    expect(host.readDigest).not.toHaveBeenCalled();
    expect(host.update).not.toHaveBeenCalled();
  });

  it('rejects a patch with no editable fields and never announces a vanished project', async () => {
    const empty = request('PATCH', '{"owner":"x"}');
    await routes.handleGroupProjectPatchRoute(empty.ctx, group);
    expect(await empty.answer()).toEqual({ status: 400, body: { error: 'no_fields_to_update' } });
    expect(host.update).not.toHaveBeenCalled();
    const gone = request('PATCH', '{"name":"updated"}');
    host.update.mockResolvedValue(null);
    await routes.handleGroupProjectPatchRoute(gone.ctx, group);
    expect(await gone.answer()).toEqual({ status: 404, body: { error: 'group_project_not_found' } });
    expect(deps.changed).not.toHaveBeenCalled();
  });

  it('accepts an explicit false protection flag but rejects a string', async () => {
    const bad = request('PATCH', '{"isProtected":"false"}');
    await routes.handleGroupProjectBulletinProtectionRoute(bad.ctx, topic);
    expect((await bad.answer()).status).toBe(400);
    const good = request('PATCH', '{"isProtected":false}');
    await routes.handleGroupProjectBulletinProtectionRoute(good.ctx, topic);
    expect(await good.answer()).toEqual({ status: 200, body: { ok: true } });
    expect(host.setTopicProtected).toHaveBeenCalledExactlyOnceWith('my group', 'a/b', false, author);
  });

  it('only publishes agent bindings to this exact group', async () => {
    const binding = { targetKind: 'group-project', targetId: 'my group', agentId: 'one', agentName: 'Pat' };
    deps.bindings.mockReturnValue([binding, { ...binding, agentId: 'two', agentName: '' },
      { ...binding, targetId: 'another' }, { ...binding, targetKind: 'agent' }]);
    deps.running.mockImplementation(id => id === 'one');
    const r = request();
    await routes.handleGroupProjectGetRoute(r.ctx, group);
    expect(await r.answer()).toEqual({ status: 200, body: { id: 'my group', members: [
      { agentId: 'one', agentName: 'Pat', status: 'connected' },
      { agentId: 'two', agentName: 'two', status: 'sleeping' },
    ] } });
  });

  it('prefers the per-channel map, then rechecks the reader after digest I/O', async () => {
    const r = request('GET', '', '/?since=old&sinceChannels=' + encodeURIComponent('{"general":"new"}'));
    host.readDigest.mockImplementation(async () => { await Promise.resolve(); auth.paired.mockReturnValue(false); return 'private'; });
    await routes.handleGroupProjectDigestRoute(r.ctx, group);
    expect(host.readDigest).toHaveBeenCalledWith('my group', { general: 'new' });
    expect(await r.answer()).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
  });

  it('reads across all topics without inventing a limit', async () => {
    const r = request();
    host.readAll.mockResolvedValue([{ text: 'ok' }]);
    await routes.handleGroupProjectMessagesRoute(r.ctx, group, true);
    expect(host.readAll).toHaveBeenCalledWith('my group', undefined, undefined);
    expect(await r.answer()).toEqual({ status: 200, body: [{ text: 'ok' }] });
  });

  it.each([{ sender: '', topic: 'general' }, { sender: 'Pat', topic: 'system' }])('blocks a forbidden post %#', async input => {
    const r = request('POST', JSON.stringify({ ...input, body: 'hi' }));
    await routes.handleGroupProjectPostMessageRoute(r.ctx, group);
    expect((await r.answer()).status).toBe(400);
    expect(host.post).not.toHaveBeenCalled();
    expect(deps.emit).not.toHaveBeenCalled();
  });

  it('never broadens a single-message deletion into a whole-topic deletion', async () => {
    host.deleteMessage.mockResolvedValue(1);
    host.deleteTopic.mockResolvedValue(3);
    const one = request('DELETE'), all = request('DELETE');
    await routes.handleGroupProjectDeleteRoute(one.ctx, [...topic, 'm%201']);
    await routes.handleGroupProjectDeleteRoute(all.ctx, topic);
    expect(host.deleteMessage).toHaveBeenCalledExactlyOnceWith('my group', 'a/b', 'm 1', author);
    expect(host.deleteTopic).toHaveBeenCalledExactlyOnceWith('my group', 'a/b', author);
    expect((await one.answer()).body).toEqual({ deleted: 1 });
    expect((await all.answer()).body).toEqual({ deleted: 3 });
  });
});

describe('role reads and writes', () => {
  it('admits a paired phone only over a direct request', async () => {
    auth.peer.mockReturnValue({ kind: 'phone' });
    deps.member.mockReturnValue(false);
    roles.outcome.mockReturnValue({ state: 'settled' });
    const direct = request();
    await routes.handleGroupProjectRolesRoute(direct.ctx, topic);
    expect(await direct.answer()).toEqual({ status: 200, body: { state: 'settled' } });
    expect(roles.outcome).toHaveBeenCalledWith(owner, 'my group', 'a/b', direct.ctx.assertRecoveryCurrent);
    const reverse = request();
    reverse.ctx.principal.via = 'reverse';
    await routes.handleGroupProjectRolesRoute(reverse.ctx, group);
    expect(await reverse.answer()).toEqual({ status: 403, body: { error: 'group_roles_authorization_revoked' } });
    expect(roles.read).not.toHaveBeenCalled();
  });

  it.each(['request', 'link'])('rejects a retired %s before reading roles', async reason => {
    const r = request();
    if (reason === 'request') r.reauthorize.mockReturnValue({ ok: false });
    else r.live.mockReturnValue(false);
    await routes.handleGroupProjectRolesRoute(r.ctx, group);
    expect((await r.answer()).status).toBe(403);
    expect(roles.read).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'])('suppresses a private host %s on revocation during read', async outcome => {
    const r = request();
    const serialize = vi.fn(() => 'private');
    roles.read.mockImplementation(async () => {
      deps.member.mockReturnValue(false);
      if (outcome === 'failure') throw new HumanGroupRolesError('group_roles_busy');
      return { toJSON: serialize };
    });
    await routes.handleGroupProjectRolesRoute(r.ctx, group);
    expect(await r.answer()).toEqual({ status: 403, body: { error: 'group_roles_authorization_revoked' } });
    expect(serialize).not.toHaveBeenCalled();
  });

  it('rechecks the original authority between body read and role submission', async () => {
    const r = request('POST', JSON.stringify(change));
    r.ctx.req.once('end', () => auth.paired.mockReturnValue(false));
    await routes.handleGroupProjectRolesRoute(r.ctx, group);
    expect((await r.answer()).status).toBe(403);
    expect(roles.submit).not.toHaveBeenCalled();
  });

  it.each([
    { raw: JSON.stringify({ ...change, groupProjectId: 'other' }), status: 400 },
    { raw: JSON.stringify({ ...change, mode: 'bad' }), status: 400 },
    { raw: '{', status: 400 },
    { raw: JSON.stringify(change).padEnd(4097), status: 413 },
  ])('rejects invalid or oversized role input %#', async ({ raw, status }) => {
    const r = request('POST', raw);
    await routes.handleGroupProjectRolesRoute(r.ctx, group);
    expect(await r.answer()).toEqual({ status, body: { error: 'group_roles_invalid' } });
    expect(roles.submit).not.toHaveBeenCalled();
  });

  it.each([
    ['group_roles_busy', 429], ['group_roles_outcome_unknown', 404], ['group_roles_target_unavailable', 404], ['group_roles_changed', 409],
  ] as const)('maps %s without exposing host diagnostics', async (error, status) => {
    const r = request();
    roles.read.mockRejectedValue(new HumanGroupRolesError(error));
    await routes.handleGroupProjectRolesRoute(r.ctx, group);
    expect(await r.answer()).toEqual({ status, body: { error } });
  });
});

describe('legacy input and announcements', () => {
  const input = '{"agentId":"agent","message":"hello"}';
  it('refuses unknown destinations before runtime access', async () => {
    const r = request('POST', input);
    await routes.handleGroupProjectInjectRoute(r.ctx);
    expect(await r.answer()).toEqual({ status: 404, body: { error: 'agent_not_found' } });
    expect(deps.runtime).not.toHaveBeenCalled();
  });

  it('surfaces a waiting terminal without falling back to chat delivery', async () => {
    const r = request('POST', input);
    deps.registry.mockReturnValue({ orchestrator: 'cli' });
    deps.runtime.mockReturnValue({ kind: 'pty' });
    const timing = { initialDelayMs: 5 };
    deps.provider.mockReturnValue({ getPasteSubmitTiming: () => timing });
    const error = new AgentWaitingError('agent');
    deps.inject.mockRejectedValue(error);
    await routes.handleGroupProjectInjectRoute(r.ctx);
    expect(await r.answer()).toEqual({ status: 409, body: { error: error.code, message: error.message } });
    expect(deps.inject).toHaveBeenCalledWith('agent', 'hello', timing);
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('captures the original pin and pairing for chat restart independently of request liveness', async () => {
    const r = request('POST', input);
    deps.registry.mockReturnValue({});
    const runtime = { kind: 'chat' };
    deps.runtime.mockReturnValue(runtime);
    await routes.handleGroupProjectInjectRoute(r.ctx);
    expect(await r.answer()).toEqual({ status: 200, body: { ok: true } });
    expect(deps.deliver).toHaveBeenCalledWith(runtime, 'hello', {
      asleep: 'refuse', busy: 'send', options: { source: 'annex', stillAllowed: expect.any(Function) },
    }, expect.any(Function));
    const allowed = deps.deliver.mock.calls[0][2].options.stillAllowed;
    r.ctx.principal.pin = 'replacement';
    r.live.mockReturnValue(false);
    expect(allowed).not.toThrow();
    expect(auth.trusted).toHaveBeenCalledWith(expect.objectContaining({ pin: 'pin' }), expect.anything());
    auth.paired.mockReturnValueOnce(false);
    expect(allowed).toThrow('authorization_revoked');
    auth.trusted.mockReturnValue(false);
    expect(allowed).toThrow('authorization_revoked');
  });

  it('never authorizes a restart without a pairing key', () => {
    auth.capture.mockReturnValue({ key: undefined, current: () => true });
    expect(routes.captureRestartSender(request().ctx.principal)).toThrow('authorization_revoked');
  });

  it.each([true, false])('announces legacy messages only after confirmation (pending %s)', async pending => {
    const r = request('POST', '{"message":"hello"}');
    const message = { id: 'one', pending };
    deps.legacy.mockResolvedValue(message);
    await routes.handleGroupProjectShoulderTapRoute(r.ctx, group);
    expect(await r.answer()).toEqual({ status: 200, body: { taskId: 'one', delivered: [], failed: [], message, deprecated: true } });
    expect(deps.legacy).toHaveBeenCalledWith(host, { id: 'my group' }, 'remote', null, 'hello', author.author);
    expect(deps.emit.mock.calls).toEqual(pending ? [] : [['my group', message]]);
  });

  it('refuses a legacy tap for a missing member', async () => {
    const r = request('POST', '{"message":"hello","targetAgentId":"gone"}');
    deps.legacy.mockResolvedValue(null);
    await routes.handleGroupProjectShoulderTapRoute(r.ctx, group);
    expect(await r.answer()).toEqual({ status: 404, body: { error: 'group_project_member_not_found' } });
    expect(deps.emit).not.toHaveBeenCalled();
  });

  it('validates legacy polling requests without ever restarting polling', async () => {
    const invalid = request('POST', '{"enabled":1}');
    await routes.handleGroupProjectPollingRoute(invalid.ctx, group);
    expect((await invalid.answer()).status).toBe(400);
    expect(host.get).not.toHaveBeenCalled();
    const missing = request('POST', '{"enabled":true}');
    await routes.handleGroupProjectPollingRoute(missing.ctx, group);
    expect((await missing.answer()).status).toBe(404);
    expect(host.resolveMembers).not.toHaveBeenCalled();
    host.get.mockResolvedValue({ id: 'my group' });
    host.resolveMembers.mockResolvedValue(['a']);
    const r = request('POST', '{"enabled":true}');
    await routes.handleGroupProjectPollingRoute(r.ctx, group);
    expect(await r.answer()).toEqual({ status: 200, body: { pollingEnabled: false, mode: 'notices', members: ['a'], deprecated: true } });
  });
});
