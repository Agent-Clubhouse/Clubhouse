import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MobileControlError } from './mobile-control';
import * as reverse from './annex-reverse-io';
import { reverseIncomingMessage, ReverseResponse } from './annex-reverse-io';
import type { AnnexRouteContext } from './annex-route';
import { createSessionRoutes, type SessionRouteDeps } from './annex-session-routes';

const host = vi.hoisted(() => ({
  list: vi.fn(), resume: vi.fn(), registry: vi.fn(), dispatcher: vi.fn(), folder: vi.fn(),
  config: vi.fn(), resolve: vi.fn(),
}));
vi.mock('./agent-session-resume', async importOriginal => ({
  ...await importOriginal<typeof import('./agent-session-resume')>(),
  listAgentResumeSessions: host.list, resumeSelectedAgentSession: host.resume,
}));
vi.mock('./agent-registry', () => ({}));
vi.mock('./agent-restart-fence', () => ({}));
vi.mock('./agent-config', () => ({ getDurableConfig: host.config }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: host.resolve }));
vi.mock('../orchestrators', () => import('../orchestrators/types'));
vi.mock('./project-store', () => ({ projectRegistryMutationState: host.registry }));
vi.mock('./mobile-dispatcher', () => ({ assertDispatcherCommand: host.dispatcher, dispatcherFolderProject: host.folder }));
vi.mock('./agent-runtime/chat-attachments', () => ({ STAGED_TTL_MS: 60000 }));
vi.mock('./deliver-to-agent', () => ({}));
vi.mock('./settings-audit', () => ({}));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const project = { id: 'p', name: 'Project', path: '/project' };
const config = { id: 'a b', name: 'Agent', color: 'red', createdAt: '', orchestrator: 'saved', worktreePath: '/work' };
const resumed = { version: 1, agentId: 'a b', sessionId: 's+1', resumed: true, started: true };

function request(query = 'projectId=p', body?: string) {
  const controller = new AbortController();
  const req = reverseIncomingMessage({ method: body === undefined ? 'GET' : 'POST', path: '/?' + query }, Buffer.from(body ?? ''), {
    signal: controller.signal, deadline: new AbortController().signal, linkOpen: () => true, remoteAddress: undefined,
  });
  const res = new ReverseResponse();
  const requireMtls = vi.fn(() => false);
  const ctx: AnnexRouteContext = {
    req, res: res as unknown as AnnexRouteContext['res'], url: '/', method: req.method!,
    requireMtls, principal: { fingerprint: 'peer', pin: 'cert', role: 'member', via: 'reverse' }, reauthorize: vi.fn(),
  };
  const deps = {
    controls: vi.fn<SessionRouteDeps['controls']>().mockReturnValue(true),
    findMobileAgent: vi.fn<SessionRouteDeps['findMobileAgent']>().mockResolvedValue({ project, config }),
    findProjectById: vi.fn<SessionRouteDeps['findProjectById']>().mockResolvedValue(project),
    refusedAsDispatcherHelper: vi.fn().mockResolvedValue(false), refuseIfAccessEnded: vi.fn().mockReturnValue(false),
    broadcastAgentChange: vi.fn(),
  };
  const routes = createSessionRoutes(deps);
  const match: RegExpMatchArray = ['', 'a%20b', 's%2B1'];
  host.registry.mockReturnValue({ generation: 3, pending: false });
  host.resume.mockResolvedValue(resumed);
  host.config.mockResolvedValue(config);
  const read = vi.fn().mockResolvedValue([{ type: 'user', message: 'one' }, { type: 'result', result: 'two' }]);
  host.resolve.mockResolvedValue({
    id: 'actual', getCapabilities: () => ({ sessionResume: true }), listSessions: vi.fn(), readSessionTranscript: read,
  });
  function answer(status: number) {
    expect(res.result()).toMatchObject({ status, complete: true });
    return JSON.parse(res.result().body.toString());
  }
  return { ctx, res, requireMtls, deps, routes, match, controller, read, answer };
}

describe('Annex session routes', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const guarded = ['handleSessionListRoute', 'handleSessionResumeRoute'] as const;
  it.each(guarded)('stops %s at the mTLS gate', async route => {
    const r = request('projectId=p', '{}');
    r.requireMtls.mockReturnValue(true);
    const drain = vi.spyOn(r.ctx.req, 'resume');
    await r.routes[route](r.ctx, r.match);
    expect(r.deps.findMobileAgent).not.toHaveBeenCalled();
    expect(r.res.headersSent).toBe(false);
    if (route === 'handleSessionResumeRoute') expect(drain).toHaveBeenCalled();
  });

  it('does not list another project’s agent', async () => {
    const r = request('projectId=other');
    await r.routes.handleSessionListRoute(r.ctx, r.match);
    expect(r.answer(404).error.code).toBe('agent_not_found');
    expect(host.list).not.toHaveBeenCalled();
  });

  it('passes the decoded selection, message and authority check to resume before broadcasting', async () => {
    const r = request('', '{"message":"continue"}');
    await r.routes.handleSessionResumeRoute(r.ctx, r.match);
    expect(host.dispatcher).toHaveBeenCalledWith('agent.start', 'a b');
    expect(host.resume).toHaveBeenCalledBefore(r.deps.broadcastAgentChange);
    expect(host.resume).toHaveBeenCalledWith(project, 'a b', 's+1', 'continue', expect.any(Function));
    expect(r.deps.broadcastAgentChange).toHaveBeenCalledWith('p', 'a b');
    expect(r.res.getHeader('Cache-Control')).toBe('no-store');
    expect(r.answer(200)).toEqual(resumed);
  });

  it('withholds a session list if the reverse request ends during the read', async () => {
    const r = request();
    host.list.mockImplementation(async () => { r.controller.abort(); return ['private']; });
    await r.routes.handleSessionListRoute(r.ctx, r.match);
    expect(r.answer(403).error.code).toBe('authorization_revoked');
  });

  it('pages normalized events from the selected provider and worktree', async () => {
    const r = request('projectId=p&offset=1&limit=1&orchestrator=cli');
    r.read.mockResolvedValue([{ type: 'user', message: 'one' }, { type: 'result', result: 'two' }, { type: 'user', message: 'three' }]);
    await r.routes.handleSessionTranscriptRoute(r.ctx, r.match);
    expect(r.deps.refusedAsDispatcherHelper).toHaveBeenCalledWith(r.res, 'a b', { sessionId: 's+1' }, r.ctx);
    expect(host.resolve).toHaveBeenCalledWith('/project', 'cli');
    expect(r.read).toHaveBeenCalledWith('s+1', '/work');
    expect(r.answer(200)).toMatchObject({ events: [{ type: 'result', text: 'two' }], totalEvents: 3 });
  });

  it('caps summary input and reports the actual provider', async () => {
    const r = request();
    await r.routes.handleSessionSummaryRoute(r.ctx, r.match);
    expect(host.resolve).toHaveBeenCalledWith('/project', 'saved');
    expect(r.read).toHaveBeenCalledWith('s+1', '/work', { maxBytes: 2 * 1024 * 1024 });
    expect(r.answer(200)).toMatchObject({ summary: 'two', eventCount: 2, orchestrator: 'actual' });
  });

  it('lists only the requested provider and keeps direct requests independent of reverse liveness', async () => {
    const r = request('projectId=p&orchestrator=cli');
    r.ctx.principal.via = 'direct';
    const live = vi.spyOn(reverse, 'reverseRequestLive').mockReturnValue(false);
    host.list.mockResolvedValue([{ sessionId: 's+1' }]);
    await r.routes.handleSessionListRoute(r.ctx, r.match);
    expect(live).not.toHaveBeenCalled();
    expect(host.list).toHaveBeenCalledWith(project, 'a b', expect.any(Function), 'cli');
    expect(r.res.getHeader('Cache-Control')).toBe('no-store');
    expect(r.answer(200)).toEqual([{ sessionId: 's+1' }]);
    r.deps.controls.mockReturnValue(false);
    expect(() => host.list.mock.calls[0][2]()).toThrow(expect.objectContaining({ code: 'authorization_revoked' }));
  });

  it.each(guarded)('checks control before looking up the agent in %s', async route => {
    const r = request('projectId=p', '{}');
    r.deps.controls.mockReturnValue(false);
    await r.routes[route](r.ctx, r.match);
    expect(r.deps.controls).toHaveBeenCalledWith(r.ctx.principal);
    expect(r.deps.findMobileAgent).not.toHaveBeenCalled();
    expect(r.answer(403).error.code).toBe('authorization_revoked');
  });

  it.each(guarded)('refuses a changed project after the agent lookup in %s', async route => {
    const r = request('projectId=p', '{}');
    r.deps.findMobileAgent.mockImplementation(async () => {
      host.registry.mockReturnValue({ generation: 4, pending: false });
      return { project, config };
    });
    await r.routes[route](r.ctx, r.match);
    expect(host.list).not.toHaveBeenCalled();
    expect(host.resume).not.toHaveBeenCalled();
    expect(r.answer(409).error.code).toBe('stale_state');
  });

  it('rejects a pending registry mutation even without a generation change', async () => {
    const r = request();
    host.registry.mockReturnValue({ generation: 3, pending: true });
    await r.routes.handleSessionListRoute(r.ctx, r.match);
    expect(r.answer(409).error.code).toBe('stale_state');
    expect(r.deps.findMobileAgent).not.toHaveBeenCalled();
  });

  it('does not broadcast a resume result after access ends', async () => {
    const r = request('', '{}');
    host.resume.mockImplementation(async () => { r.deps.controls.mockReturnValue(false); return resumed; });
    await r.routes.handleSessionResumeRoute(r.ctx, r.match);
    expect(r.answer(403).error.code).toBe('authorization_revoked');
    expect(r.deps.broadcastAgentChange).not.toHaveBeenCalled();
  });

  it('checks dispatcher state again inside resume and forwards the user-facing refusal', async () => {
    const r = request('', '{}');
    host.resume.mockImplementation(async (_project, _agent, _session, _message, current) => {
      host.dispatcher.mockImplementation(() => {
        throw new MobileControlError('dispatcher_off', 409, 'rejected', 'Dispatcher disabled.');
      });
      current();
    });
    await r.routes.handleSessionResumeRoute(r.ctx, r.match);
    expect(r.answer(409)).toEqual({ error: { code: 'dispatcher_off', message: 'Dispatcher disabled.' } });
    expect(r.deps.broadcastAgentChange).not.toHaveBeenCalled();
  });

  it.each(guarded)('redacts unexpected lookup errors in %s', async route => {
    const r = request('projectId=p', '{}');
    r.deps.findMobileAgent.mockRejectedValue(new Error('/private/user/session'));
    await r.routes[route](r.ctx, r.match);
    expect(r.answer(409)).toEqual({ error: {
      code: 'session_request_failed', message: 'The session request failed. Check the agent before trying again.',
    } });
  });

  it.each([
    ['a', '%', '{}', 'invalid_session'],
    ['a', '..%2Fescape', '{}', 'invalid_session'],
    ['a'.repeat(241), 's', '{}', 'invalid_session'],
    ['a', 's', '{', 'invalid_session'],
    ['a', 's', '[]', 'invalid_message'],
    ['a', 's', '{"message":false}', 'invalid_message'],
    ['a', 's', '{"message":"task","project":"override"}', 'invalid_message'],
  ])('rejects invalid selection or body before lookup (#%#)', async (agent, session, body, code) => {
    const r = request('', body);
    await r.routes.handleSessionResumeRoute(r.ctx, ['', agent, session]);
    expect(r.answer(400).error.code).toBe(code);
    expect(r.deps.findMobileAgent).not.toHaveBeenCalled();
  });

  it('accepts a 240-character agent id and a body exactly at the 128 KiB limit', async () => {
    const r = request('', '{}'.padEnd(128 * 1024));
    const id = 'a'.repeat(240);
    await r.routes.handleSessionResumeRoute(r.ctx, ['', id, 's']);
    expect(host.resume).toHaveBeenCalledWith(project, id, 's', undefined, expect.any(Function));
    expect(r.answer(200)).toEqual(resumed);
  });

  it('drains an oversized body and returns 413 without looking up the agent', async () => {
    const r = request('', '{}'.padEnd(128 * 1024 + 1));
    const drained = once(r.res, 'finish');
    await r.routes.handleSessionResumeRoute(r.ctx, r.match);
    await drained;
    expect(r.ctx.req.readableEnded).toBe(true);
    expect(r.answer(413).error.code).toBe('too_large');
    expect(r.deps.findMobileAgent).not.toHaveBeenCalled();
  });

  it('requires a project for both list and transcript requests', async () => {
    const list = request('');
    await list.routes.handleSessionListRoute(list.ctx, list.match);
    expect(list.answer(400).error.code).toBe('projectId_required');
    expect(list.deps.findMobileAgent).not.toHaveBeenCalled();
    const view = request('');
    await view.routes.handleSessionTranscriptRoute(view.ctx, view.match);
    expect(view.answer(400)).toEqual({ error: 'projectId_required' });
    expect(view.deps.findProjectById).not.toHaveBeenCalled();
  });

  it('stops after a dispatcher helper refusal without a second answer', async () => {
    const r = request();
    r.deps.refusedAsDispatcherHelper.mockResolvedValue(true);
    await r.routes.handleSessionSummaryRoute(r.ctx, r.match);
    expect(r.deps.findProjectById).not.toHaveBeenCalled();
    expect(r.res.headersSent).toBe(false);
  });

  const stages = ['helper', 'project', 'config', 'provider', 'read', 'failure'];
  it.each(stages)(
    'stops immediately if access ends during %s', async stage => {
      const r = request();
      const revoke = () => r.deps.refuseIfAccessEnded.mockReturnValue(true);
      const steps = [
        r.deps.refusedAsDispatcherHelper, r.deps.findProjectById, host.config, host.resolve, r.read,
      ];
      if (stage === 'helper') r.deps.refusedAsDispatcherHelper.mockImplementation(async () => { revoke(); return false; });
      if (stage === 'project') r.deps.findProjectById.mockImplementation(async () => { revoke(); return project; });
      if (stage === 'config') host.config.mockImplementation(async () => { revoke(); return config; });
      if (stage === 'provider') host.resolve.mockImplementation(async () => {
        revoke();
        return { getCapabilities: () => ({ sessionResume: false }) };
      });
      if (stage === 'read') r.read.mockImplementation(async () => { revoke(); return [{ type: 'user', message: 'private' }]; });
      if (stage === 'failure') r.read.mockImplementation(async () => { revoke(); throw new Error('private'); });
      await r.routes.handleSessionTranscriptRoute(r.ctx, r.match);
      const last = stages.indexOf(stage);
      for (const [i, step] of steps.entries()) expect(step).toHaveBeenCalledTimes(i <= last ? 1 : 0);
      expect(r.res.headersSent).toBe(false);
    },
  );

  it('defaults to the first hundred events and uses the dispatcher folder without a worktree', async () => {
    const r = request('projectId=dispatcher');
    host.folder.mockReturnValue({ ...project, path: '/dispatcher' });
    host.config.mockResolvedValue(null);
    r.read.mockResolvedValue(Array.from({ length: 101 }, (_, i) => ({ type: 'user', message: String(i) })));
    await r.routes.handleSessionTranscriptRoute(r.ctx, r.match);
    expect(host.folder).toHaveBeenCalledWith('dispatcher');
    expect(r.deps.findProjectById).not.toHaveBeenCalled();
    expect(host.config).toHaveBeenCalledWith('/dispatcher', 'a b');
    expect(r.read).toHaveBeenCalledWith('s+1', '/dispatcher');
    const page = r.answer(200);
    expect(page.totalEvents).toBe(101);
    expect(page.events).toHaveLength(100);
    expect(page.events[0].text).toBe('0');
  });

  it('returns 404 before reading any config for a missing project', async () => {
    const r = request();
    r.deps.findProjectById.mockResolvedValue(undefined);
    await r.routes.handleSessionSummaryRoute(r.ctx, r.match);
    expect(r.answer(404)).toEqual({ error: 'project_not_found' });
    expect(host.config).not.toHaveBeenCalled();
  });

  it.each(['unsupported', 'absent'])('answers null for an %s transcript', async reason => {
    const r = request();
    if (reason === 'unsupported') host.resolve.mockResolvedValue({ getCapabilities: () => ({ sessionResume: false }) });
    r.read.mockResolvedValue(null);
    await r.routes.handleSessionTranscriptRoute(r.ctx, r.match);
    expect(r.answer(200)).toBeNull();
    expect(r.read).toHaveBeenCalledTimes(reason === 'unsupported' ? 0 : 1);
  });
});
