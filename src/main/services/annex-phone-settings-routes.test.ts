import type { ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import { refuse } from './annex-authorizer';
import { createAnnexCallers } from './annex-caller';
import { createPhoneSettingsRoutes } from './annex-phone-settings-routes';
import { reverseIncomingMessage, ReverseResponse } from './annex-reverse-io';
import type { AnnexRouteContext } from './annex-route';
import { MobileControlError } from './mobile-control';
import { helperRoutingCache } from './mobile-settings-cache';

const services = vi.hoisted(() => ({
  settings: vi.fn(), options: vi.fn(), details: vi.fn(), issue: vi.fn(),
  dispatcher: vi.fn(), forget: vi.fn(), routing: vi.fn(), revision: vi.fn(() => 1),
  active: vi.fn(), disabled: vi.fn(), log: vi.fn(), failure: vi.fn(),
}));
vi.mock('./mobile-agents', () => ({
  buildAgentSettings: services.settings, buildAgentSettingsOptions: services.options, buildAgentDetails: services.details,
}));
vi.mock('./mobile-execution-policy', () => ({ mobileExecutionPolicies: { issue: services.issue } }));
vi.mock('./mobile-dispatcher-settings', () => ({
  buildDispatcherSettings: services.dispatcher, buildForgetConfirmation: services.forget,
}));
vi.mock('./mobile-dispatcher', () => ({
  DISPATCHER_PROJECT_ID: '__dispatcher__', activeDispatcher: services.active,
  isDisabledDispatcherId: services.disabled, isDispatcherProjectId: (id: string) => id === '__dispatcher__',
}));
vi.mock('./mobile-helper-routing', () => ({ mobileHelperRouting: services.routing }));
vi.mock('./helper-routing', () => ({ helperRoutingRevision: services.revision }));
vi.mock('./log-service', () => ({ appLog: services.log }));
vi.mock('./log-failure', () => ({ logFailure: services.failure }));
vi.mock('./annex-peers', () => ({}));
vi.mock('./agent-runtime/chat-attachments', () => ({ STAGED_TTL_MS: 1 }));
vi.mock('./mobile-control', () => ({
  MobileControlError: class extends Error {
    constructor(readonly code: string, readonly statusCode: number) { super(code); }
  },
}));

const project = { id: 'p', name: 'project', path: '/project' };
const config: DurableAgentConfig = { id: 'a b', name: 'agent', color: 'blue', createdAt: '2026-01-01' };
const facts = { sandbox: 'workspace-write' };
const match = '/agents/a%20b/settings'.match(/agents\/([^/]+)\/settings/)!;
const findAgent = vi.fn(async () => ({ project, config }));
const findProject = vi.fn(async () => project);
const allowed = vi.fn(() => true);
const routes = createPhoneSettingsRoutes({
  mobileCommands: { epoch: 'epoch' }, findMobileAgent: findAgent, findProjectById: findProject,
  mobileLiveState: () => 'running', executionPolicyOwner: (fp, epoch) => fp + '/' + epoch,
  readCallerOf: createAnnexCallers({
    serverRun: () => 1, pairing: () => ({ key: 'pairing', current: allowed }),
    controls: () => true, requestLive: () => true,
  }),
});
const agent = (ctx: AnnexRouteContext) => routes.handleMobileAgentSettingsRoute(ctx, match);
const dispatcher = routes.handleMobileDispatcherSettingsRoute;
const routing = routes.handleMobileHelperRoutingRoute;

function read(query = '') {
  const req = reverseIncomingMessage({ method: 'GET', path: '/settings' + query }, Buffer.alloc(0), {
    remoteAddress: 'host', signal: new AbortController().signal, deadline: new AbortController().signal, linkOpen: () => true,
  });
  const res = new ReverseResponse();
  const ctx: AnnexRouteContext = {
    req, res: res as unknown as ServerResponse, method: 'GET', url: req.url!, mobilePrincipal: 'PhOnE',
    principal: { fingerprint: 'PhOnE', role: 'controller', via: 'direct', pin: 'pin' },
    reauthorize: vi.fn().mockReturnValue({ ok: true }), requireMtls: vi.fn(),
  };
  const answer = (status: number) => {
    expect(res.statusCode).toBe(status);
    expect(res.writableEnded).toBe(true);
    return JSON.parse(res.result().body.toString());
  };
  return { ctx, answer, res };
}

beforeEach(() => {
  services.settings.mockResolvedValue({ name: 'agent', executionPolicy: facts });
  services.options.mockResolvedValue({ models: [] });
  services.details.mockResolvedValue({ id: config.id });
  services.issue.mockResolvedValue('one-use');
  services.routing.mockResolvedValue({ providers: {} });
});
afterEach(() => {
  helperRoutingCache.clear();
  vi.restoreAllMocks();
});

describe('private agent settings', () => {
  it('checks continuing access before even looking up the agent', async () => {
    allowed.mockReturnValue(false);
    const { ctx, answer, res } = read();
    await agent(ctx);
    expect(answer(403)).toEqual({ error: 'authorization_revoked' });
    expect(findAgent).not.toHaveBeenCalled();
    expect(res.getHeader('cache-control')).toBe('no-store');
  });

  it('stops after lookup if the connection no longer authenticates the caller', async () => {
    const { ctx, answer } = read();
    findAgent.mockImplementation(async () => {
      ctx.reauthorize = () => refuse(401, 'peer_not_paired');
      return { project, config };
    });
    await agent(ctx);
    expect(answer(403)).toEqual({ error: 'authorization_revoked' });
    expect(services.settings).not.toHaveBeenCalled();
    expect(services.issue).not.toHaveBeenCalled();
  });

  it('does not read disposed helper settings', async () => {
    findAgent.mockResolvedValue({ project, config: { ...config, disposedAt: '2026-02-01' } });
    const { ctx, answer } = read();
    await agent(ctx);
    expect(answer(404)).toEqual({ error: 'agent_not_found' });
    expect(services.settings).not.toHaveBeenCalled();
    expect(services.details).not.toHaveBeenCalled();
  });

  it('does not issue a handle after revocation during parallel settings reads', async () => {
    services.details.mockImplementation(async () => { allowed.mockReturnValue(false); return { id: 'private' }; });
    const { ctx, answer } = read();
    await agent(ctx);
    expect(answer(403)).toEqual({ error: 'authorization_revoked' });
    expect(services.issue).not.toHaveBeenCalled();
  });

  it('scopes a one-use policy handle to the original caller, epoch and cloned selection', async () => {
    const { ctx, answer, res } = read('?refresh=true');
    await agent(ctx);
    expect(findAgent).toHaveBeenCalledWith('a b');
    expect(services.options).toHaveBeenCalledWith('/project', { refresh: true });
    expect(services.settings).toHaveBeenCalledWith({ id: 'p', path: '/project' }, config, 'running', { dispatcher: false, policyRead: true });
    expect(services.issue).toHaveBeenCalledWith({ id: 'p', path: '/project' }, config, facts, 'PhOnE/epoch', expect.any(Function), 'phone');
    expect(services.issue.mock.calls[0][1]).not.toBe(config);
    expect(answer(200)).toEqual({
      version: 1, epoch: 'epoch', name: 'agent', details: { id: config.id }, options: { models: [] },
      executionPolicy: { ...facts, expectedState: 'one-use' },
    });
    expect(res.getHeader('cache-control')).toBe('no-store');
    expect(res.hasHeader('etag')).toBe(false);
    expect(res.hasHeader('content-encoding')).toBe(false);
  });

  it('issues the additive MCP isolation review for a managed Claude configuration', async () => {
    const claude = { ...facts, provider: 'claude-code' };
    services.settings.mockResolvedValue({ name: 'agent', mcpIsolationFacts: claude });
    const { ctx, answer, res } = read();
    await agent(ctx);
    expect(services.issue).toHaveBeenCalledWith({ id: 'p', path: '/project' }, config, claude, 'PhOnE/epoch', expect.any(Function), 'phone');
    expect(answer(200)).toEqual({
      version: 1, epoch: 'epoch', name: 'agent', details: { id: config.id }, options: { models: [] },
      mcpIsolation: { version: 1, expectedState: 'one-use' },
    });
    expect(res.getHeader('cache-control')).toBe('no-store');
  });

  it('falls back to a conditional read without policy facts on optional admission failure', async () => {
    services.issue.mockRejectedValue(new Error('private handle'));
    const { ctx, answer, res } = read('?refresh=false');
    await agent(ctx);
    expect(services.options).toHaveBeenCalledWith('/project', { refresh: false });
    expect(answer(200)).toEqual({ version: 1, epoch: 'epoch', name: 'agent', details: { id: config.id }, options: { models: [] } });
    expect(res.hasHeader('etag')).toBe(true);
    expect(services.log).not.toHaveBeenCalled();
  });

  it('never treats authorization failure as optional admission failure', async () => {
    services.issue.mockRejectedValue(new MobileControlError('authorization_revoked', 403));
    const { ctx, answer, res } = read();
    await agent(ctx);
    expect(answer(403)).toEqual({ error: 'authorization_revoked' });
    expect(res.hasHeader('etag')).toBe(false);
    expect(services.log).not.toHaveBeenCalled();
  });

  it('discards an issued handle when the caller retires while waiting', async () => {
    services.issue.mockImplementation(async () => { allowed.mockReturnValue(false); return 'private'; });
    const { ctx, answer } = read();
    await agent(ctx);
    expect(answer(403)).toEqual({ error: 'authorization_revoked' });
  });

  it('limits agent failure telemetry to bounded metadata and redacts the response', async () => {
    services.settings.mockRejectedValue(Object.assign(new Error('private settings'), { code: 'EACCES' }));
    const { ctx, answer } = read();
    await agent(ctx);
    expect(answer(500)).toEqual({ error: 'agent_settings_failed' });
    expect(services.log).toHaveBeenCalledExactlyOnceWith('core:annex', 'warn', expect.any(String), {
      meta: { errorName: 'Error', errorCode: 'EACCES' },
    });
  });
});

describe('dispatcher and helper reads', () => {
  it.each(['?refresh=TRUE', '?refresh=', '?refresh=true&refresh=true'])('rejects %s before lookups on either route', async query => {
    for (const handler of [agent, routing]) {
      const { ctx, answer } = read(query);
      await handler(ctx);
      expect(answer(400)).toEqual({ error: 'invalid_query' });
    }
    expect(findAgent).not.toHaveBeenCalled();
    expect(services.routing).not.toHaveBeenCalled();
  });

  it('rechecks authority after reading the disabled Dispatcher confirmation', async () => {
    services.dispatcher.mockResolvedValue(null);
    services.forget.mockImplementation(async () => { allowed.mockReturnValue(false); return { expectedState: 'secret' }; });
    const { ctx, answer } = read();
    await dispatcher(ctx);
    expect(services.forget).toHaveBeenCalledWith('PhOnE');
    expect(answer(403)).toEqual({ error: 'authorization_revoked' });
  });

  it('refuses access before confirming a cached Dispatcher version', async () => {
    services.dispatcher.mockResolvedValue({ name: 'dispatcher' });
    const first = read();
    await dispatcher(first.ctx);
    expect(first.answer(200)).toEqual({ version: 1, epoch: 'epoch', name: 'dispatcher' });
    const second = read();
    second.ctx.req.headers['if-none-match'] = first.res.getHeader('etag');
    allowed.mockReturnValue(false);
    await dispatcher(second.ctx);
    expect(second.answer(403)).toEqual({ error: 'authorization_revoked' });
    expect(second.res.hasHeader('etag')).toBe(false);
  });

  it('returns the calling phone confirmation while the Dispatcher is off', async () => {
    services.dispatcher.mockResolvedValue(null);
    services.forget.mockResolvedValue({ expectedState: 'confirmation' });
    const { ctx, answer } = read();
    await dispatcher(ctx);
    expect(services.dispatcher).toHaveBeenCalledWith('PhOnE');
    expect(services.forget).toHaveBeenCalledWith('PhOnE');
    expect(answer(404)).toEqual({ error: 'dispatcher_off', forgetEverything: { expectedState: 'confirmation' } });
  });

  it.each([
    ['dispatcher_settings_failed', dispatcher, services.dispatcher],
    ['helper_routing_failed', routing, services.routing],
  ] as const)('logs a failed read and sends only its public code (%s)', async (code, handler, build) => {
    const failure = new Error('private path');
    build.mockRejectedValue(failure);
    const { ctx, answer } = read();
    await handler(ctx);
    expect(answer(500)).toEqual({ error: code });
    expect(services.failure).toHaveBeenCalledWith('core:annex', expect.any(String), failure);
  });

  it('rejects unknown agents but allows a disabled Dispatcher without a project', async () => {
    findAgent.mockResolvedValue(null);
    const missing = read('?agentId=missing');
    await routing(missing.ctx);
    expect(missing.answer(404)).toEqual({ error: 'agent_not_found' });
    services.disabled.mockReturnValue(true);
    const disabled = read('?agentId=dispatcher');
    await routing(disabled.ctx);
    expect(disabled.answer(200)).toMatchObject({ providers: {} });
    expect(services.routing).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: 'dispatcher', projectPath: undefined }));
  });

  it('never uses the Dispatcher folder as a routing project', async () => {
    const explicit = read('?projectId=__dispatcher__');
    await routing(explicit.ctx);
    expect(explicit.answer(404)).toEqual({ error: 'project_not_found' });
    expect(findProject).not.toHaveBeenCalled();
    services.active.mockReturnValue({ project, config });
    await routing(read('?agentId=dispatcher').ctx);
    expect(services.routing).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectPath: undefined }));
  });

  it('checks access even for a warm matching version', async () => {
    const first = read();
    await routing(first.ctx);
    const second = read();
    second.ctx.req.headers['if-none-match'] = first.res.getHeader('etag');
    allowed.mockReturnValue(false);
    await routing(second.ctx);
    expect(services.routing).toHaveBeenCalledOnce();
    expect(second.answer(403)).toEqual({ error: 'authorization_revoked' });
    expect(second.res.hasHeader('etag')).toBe(false);
  });

  it('invalidates by agent configuration and refuses to keep a build whose revision changed', async () => {
    const run = () => routing(read('?agentId=a').ctx);
    await run();
    findAgent.mockResolvedValue({ project, config: { ...config, model: 'changed' } });
    services.routing.mockImplementationOnce(async () => {
      services.revision.mockReturnValue(2);
      return { providers: {} };
    });
    await run();
    expect(services.routing).toHaveBeenCalledTimes(2);
    services.revision.mockReturnValue(1);
    await run();
    expect(services.routing).toHaveBeenCalledTimes(3);
  });

  it('refreshes on demand but excludes distant provider and pool countdowns from the version', async () => {
    const settings = (seconds: number) => {
      const quota = { refreshAfterSeconds: seconds };
      return { providers: { codex: { quota, pools: [{ quota }] } } };
    };
    services.routing.mockResolvedValueOnce(settings(120)).mockResolvedValueOnce(settings(119));
    const first = read();
    await routing(first.ctx);
    const refreshed = read('?refresh=true');
    refreshed.ctx.req.headers['if-none-match'] = first.res.getHeader('etag');
    await routing(refreshed.ctx);
    expect(services.routing).toHaveBeenCalledTimes(2);
    expect(services.routing).toHaveBeenLastCalledWith(expect.objectContaining({ refresh: true }));
    expect(refreshed.res.statusCode).toBe(304);
    expect(refreshed.res.result().body.length).toBe(0);
  });

  it('uses the selected routing project and isolates its cached answer from agent defaults', async () => {
    findProject.mockResolvedValue({ ...project, id: 'override', path: '/override' });
    for (const query of ['?agentId=a', '?agentId=a', '?agentId=a&projectId=override']) {
      const { ctx, answer } = read(query);
      await routing(ctx);
      expect(answer(200)).toMatchObject({ version: 1, epoch: 'epoch', providers: {} });
    }
    expect(services.routing.mock.calls.map(([options]) => options.projectPath)).toEqual(['/project', '/override']);
  });

  it('does not serve a warm quota whose countdown reaches zero inside the cache lifetime', async () => {
    services.routing.mockResolvedValue({ providers: { codex: { quota: { refreshAfterSeconds: 60 } } } });
    await routing(read().ctx);
    await routing(read().ctx);
    expect(services.routing).toHaveBeenCalledTimes(2);
  });
});
