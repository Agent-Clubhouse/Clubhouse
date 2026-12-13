import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstallationStatus } from '../../../../shared/mcp-installation';
import { installationActions, InstallationReviews, type InstallationTool } from '../../mcp-installations/review';
import type { McpToolResult } from '../types';
import { registerMcpInstallationTools, type InstallationToolHost } from './mcp-installation-tools';

type Handler = (caller: string, args: Record<string, unknown>) => Promise<McpToolResult>;
const fake = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(), registration: { projectPath: '/controller', nonce: 'run' },
  grant: vi.fn(), target: vi.fn(), remote: false, dispatcher: true, log: vi.fn(),
}));
vi.mock('../tool-registry', () => ({
  registerGlobalTool: (tool: string, _definition: unknown, handler: Handler) => fake.handlers.set(tool, handler),
}));
vi.mock('../arg-targets', () => ({
  resolvedAgentGrantTarget: async (_caller: string, agent: { id: string }, projectPath: string) =>
    ({ kind: 'agent', agentId: agent.id, projectPath }),
}));
vi.mock('../grant-check', () => ({ checkToolGrant: fake.grant }));
vi.mock('../../log-service', () => ({ appLog: fake.log }));
vi.mock('../../agent-config-reader', () => ({ resolveAgentConfigTarget: fake.target }));
vi.mock('../../agent-config', () => ({ peekCachedDurableConfigs: () => ({ state: 'unloaded', current: () => true }) }));
vi.mock('../../agent-registry', () => ({ agentRegistry: { get: () => fake.registration } }));
vi.mock('../../agent-grants-store', () => ({ getAgentGrantRevision: () => 'revision' }));
vi.mock('../../project-store', () => ({ projectRegistryMutationState: () => ({ generation: 1, pending: false }) }));
vi.mock('../../dispatcher/dispatcher-paths', () => ({ isDispatcherCoordinatorPath: () => true }));
vi.mock('../../remote-management-authority', () => ({ captureRemoteManagementAuthority: () => fake.remote }));
vi.mock('../binding-manager', () => ({ bindingManager: { getVersion: () => 1 } }));
vi.mock('../dispatcher-gate', () => ({ isDispatcherAgent: () => fake.dispatcher, dispatcherGateVersion: () => 1 }));
vi.mock('../mcp-call-gate', () => ({ mcpCallAccess: () => 'open' }));

const agent = 'durable_1700000000000_0123456789abcdef';
const project = 'proj_1700000000000_abcdef';
const part = 'asset-12345678-1234-4000-8000-000000000001';
const preview = {
  host: 'Desktop', agent: 'Sample', part: 'Calendar', urlHost: 'service.example',
  scopes: ['calendar.read'], changes: ['Select read access'],
};
const status: InstallationStatus = {
  configuration: 'unsupported', transport: 'offline', authority: 'disabled', provider: 'not_confirmed',
  identity: 'unknown', revocation: 'unconfirmed',
};
const names = Object.keys(installationActions) as InstallationTool[];
const deny = { ok: false, reason: 'no_grant' };
const ask = { ok: false, reason: 'ask_first' };
const allow = { ok: true };
function args(tool: InstallationTool) {
  return {
    agent, project, ...(tool !== 'list_mcp_installations' && { part }),
    ...(tool === 'disconnect_mcp_install' && { mode: 'revoke' }),
    ...(tool === 'propose_mcp_install' && {
      definition: 'definition-12345678-1234-4000-8000-000000000002',
      settings: 'settings-12345678-1234-4000-8000-000000000003',
      secretRef: 'slot-12345678-1234-4000-8000-000000000004',
    }),
  };
}

function fixture() {
  const reviews = new InstallationReviews();
  const effect = vi.fn();
  const state = { epoch: 1, beforeEffect: () => {}, identity: 'unknown' as InstallationStatus['identity'] };
  const prepare = vi.fn<InstallationToolHost['prepare']>((tool, selection) => ({
    tool, selection, epoch: state.epoch, revision: 1, preview, current: () => true,
    async perform(current) {
      state.beforeEffect();
      if (!current()) throw new Error('synthetic-host-detail');
      effect();
      const evidence = { ...status, identity: state.identity, hidden: 'synthetic-host-detail' };
      return { status: evidence, rows: [{ part, status: evidence }], staged: true, deniedLocally: true };
    },
  }));
  registerMcpInstallationTools({ prepare }, reviews);
  return {
    call: (tool: InstallationTool, input: Record<string, unknown> = args(tool)) =>
      fake.handlers.get(tool)!('controller', input),
    reviews, effect, prepare, state,
    tap(approve = true) {
      const [card] = reviews.list();
      return reviews.answer(card.id, card.action, card.expiresAt, approve);
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.dispatcher = true;
  fake.remote = false;
  fake.grant.mockReturnValue(allow);
  fake.target.mockResolvedValue({
    agent: { id: agent, createdAt: 1, managed: { mcps: [part] } },
    project: { id: project, path: '/project' },
  });
});

describe('local installation tools', () => {
  it.each(names)('%s denies a missing grant before plan lookup or any effect', async tool => {
    const { call, reviews, prepare, effect } = fixture();
    fake.grant.mockReturnValue(deny);
    expect((await call(tool)).isError).toBe(true);
    expect(fake.grant).toHaveBeenCalledTimes(1);
    const [, declaration, , , targets] = fake.grant.mock.calls[0];
    expect(targets.get(declaration)).toEqual([{ kind: 'agent', agentId: agent, projectPath: '/project' }]);
    expect(reviews.list()).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
    expect(effect).not.toHaveBeenCalled();
  });

  it.each(names)('%s refuses a non-Dispatcher and a remote context before lookup', async tool => {
    const { call, prepare, effect } = fixture();
    fake.dispatcher = false;
    expect((await call(tool)).isError).toBe(true);
    fake.dispatcher = true;
    fake.remote = true;
    expect((await call(tool)).isError).toBe(true);
    expect(fake.target).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(effect).not.toHaveBeenCalled();
  });

  it.each(names)('%s honors Ask once and rechecks permission on retry', async tool => {
    const { call, reviews, effect, tap } = fixture();
    fake.grant.mockReturnValue(ask);
    expect((await call(tool)).content[0].text).toContain('Needs you');
    expect(effect).not.toHaveBeenCalled();
    expect(reviews.list()[0]).toMatchObject({ action: installationActions[tool], urlHost: preview.urlHost });
    expect(tap()).toBe('accepted');
    fake.grant.mockReturnValue(deny);
    expect((await call(tool)).isError).toBe(true);
    expect(effect).not.toHaveBeenCalled();
  });

  it.each(names)('%s rechecks grants at the effect boundary', async tool => {
    const { call, effect, state, tap } = fixture();
    fake.grant.mockReturnValue(ask);
    await call(tool);
    tap();
    fake.grant.mockClear();
    state.beforeEffect = () => { fake.grant.mockReturnValue(deny); };
    expect((await call(tool)).isError).toBe(true);
    expect(fake.grant.mock.calls.length).toBeGreaterThan(1);
    expect(effect).not.toHaveBeenCalled();
  });

  it.each(['apply_mcp_install', 'reload_mcp_install'] as const)('%s requires a tap under Allow and stays disabled', async tool => {
    const { call, tap, effect, state } = fixture();
    expect((await call(tool)).content[0].text).toContain('Needs you');
    expect(tap()).toBe('accepted');
    state.epoch++;
    expect((await call(tool)).content[0].text).toContain('Needs you');
    expect(tap()).toBe('accepted');
    expect((await call(tool)).content[0].text).toContain('not available for this CLI yet');
    expect((await call(tool)).content[0].text).toContain('Needs you');
    expect(effect).not.toHaveBeenCalled();
  });

  it('stages the reviewed references once after host entry and a separate approval', async () => {
    const { call, reviews, effect, prepare, tap } = fixture();
    const preparePlan = prepare.getMockImplementation()!;
    const enter = vi.fn(async () => 'entered' as const);
    prepare.mockImplementation((...input) => ({ ...preparePlan(...input)!, enter }));
    const tool = 'propose_mcp_install';
    await call(tool);
    const [card] = reviews.list();
    expect(JSON.stringify(card)).not.toContain('slot-');
    expect(tap()).toBe('stale');
    expect(await reviews.enter(card.id, card.action, card.expiresAt, () => true)).toBe('entered');
    expect(effect).not.toHaveBeenCalled();
    expect(tap()).toBe('accepted');
    expect(JSON.parse((await call(tool)).content[0].text!)).toEqual({ configuration: 'staged' });
    expect((await call(tool)).content[0].text).toContain('Needs you');
    expect(effect).toHaveBeenCalledOnce();
    expect(enter).toHaveBeenCalledOnce();
  });

  it('refuses unavailable host operations and keeps disabled routes explicit at startup', async () => {
    const { call } = fixture();
    registerMcpInstallationTools();
    expect((await call('apply_mcp_install')).content[0].text).toContain('not available for this CLI yet');
    expect((await call('reload_mcp_install')).content[0].text).toContain('not available for this CLI yet');
    expect((await call('propose_mcp_install')).isError).toBe(true);
  });

  it('requires personal approval for staging and separates local denial from remote confirmation', async () => {
    const { call, tap, effect } = fixture();
    for (const tool of ['propose_mcp_install', 'disconnect_mcp_install'] as const) {
      expect((await call(tool)).content[0].text).toContain('Needs you');
      expect(tap(false)).toBe('declined');
      expect((await call(tool)).isError).toBe(true);
      expect(effect).not.toHaveBeenCalled();
    }
    await call('disconnect_mcp_install');
    tap();
    expect(JSON.parse((await call('disconnect_mcp_install')).content[0].text!)).toEqual({
      local: 'denied', revocation: 'unconfirmed',
    });
    expect(effect).toHaveBeenCalledOnce();
  });

  it('projects only cached health on Allow and only identity on an approved verification', async () => {
    const { call, tap, state } = fixture();
    expect(JSON.parse((await call('list_mcp_installations')).content[0].text!)).toEqual([{ part, ...status }]);
    expect(JSON.parse((await call('get_mcp_install_status')).content[0].text!)).toEqual(status);
    expect(JSON.parse((await call('check_mcp_install_loaded')).content[0].text!)).toEqual({ provider: 'not_confirmed' });
    for (const identity of ['match', 'mismatch', 'unknown', 'stale'] as const) {
      state.identity = identity;
      await call('verify_mcp_install');
      tap();
      expect(JSON.parse((await call('verify_mcp_install')).content[0].text!)).toEqual({ identity });
    }
  });

  it('consumes a matching Ask read exactly once', async () => {
    const { call, tap, effect } = fixture();
    fake.grant.mockReturnValue(ask);
    await call('get_mcp_install_status');
    tap();
    expect(JSON.parse((await call('get_mcp_install_status')).content[0].text!)).toEqual(status);
    expect((await call('get_mcp_install_status')).content[0].text).toContain('Needs you');
    expect(effect).toHaveBeenCalledOnce();
  });

  it('refuses project and assignment substitutions even when the resolver found an agent', async () => {
    const { call, prepare } = fixture();
    for (const change of [{ project: 'proj_1700000000000_ghijkl' }, { part: part.slice(0, -1) + '2' }]) {
      expect((await call('get_mcp_install_status', { agent, project, part, ...change })).isError).toBe(true);
    }
    expect(prepare).not.toHaveBeenCalled();
  });

  it('rejects a credential before serialization, logging, plan lookup or error formatting', async () => {
    const { call, prepare } = fixture();
    const secret = 'Bearer synthetic-sensitive-value';
    const serialize = vi.fn();
    const tool = 'propose_mcp_install';
    for (const value of [secret, { toJSON: serialize }]) {
      const result = await call(tool, { ...args(tool), secretRef: value });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('Invalid installation selection.');
      expect(result.content[0].text).not.toContain(secret);
    }
    expect(serialize).not.toHaveBeenCalled();
    expect(fake.log).not.toHaveBeenCalled();
    expect(fake.target).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });
});
