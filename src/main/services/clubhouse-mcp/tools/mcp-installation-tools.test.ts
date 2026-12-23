import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installationActions, type InstallationTool } from '../../mcp-installations/selection';
import type { McpToolResult } from '../types';
import { registerMcpInstallationTools } from './mcp-installation-tools';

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
const names = Object.keys(installationActions) as InstallationTool[];
const deny = { ok: false, reason: 'no_grant' };
const ask = { ok: false, reason: 'ask_first' };
const allow = { ok: true };
const refused = 'Installation request unavailable. Check the selection and permissions.';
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

const call = (tool: InstallationTool, input: Record<string, unknown> = args(tool)) =>
  fake.handlers.get(tool)!('controller', input);

beforeEach(() => {
  vi.clearAllMocks();
  registerMcpInstallationTools();
  fake.dispatcher = true;
  fake.remote = false;
  fake.grant.mockReturnValue(allow);
  fake.target.mockResolvedValue({
    agent: { id: agent, createdAt: 1, managed: { mcps: [part] } },
    project: { id: project, path: '/project' },
  });
});

describe('local installation tools', () => {
  it.each(names)('%s denies a missing grant', async tool => {
    fake.grant.mockReturnValue(deny);
    expect(await call(tool)).toEqual({ content: [{ type: 'text', text: refused }], isError: true });
    expect(fake.grant).toHaveBeenCalledTimes(1);
    const [, declaration, , , targets] = fake.grant.mock.calls[0];
    expect(targets.get(declaration)).toEqual([{ kind: 'agent', agentId: agent, projectPath: '/project' }]);
  });

  it.each(names)('%s refuses a non-Dispatcher and a remote context before lookup', async tool => {
    fake.dispatcher = false;
    expect(await call(tool)).toEqual({ content: [{ type: 'text', text: refused }], isError: true });
    fake.dispatcher = true;
    fake.remote = true;
    expect(await call(tool)).toEqual({ content: [{ type: 'text', text: refused }], isError: true });
    expect(fake.target).not.toHaveBeenCalled();
  });

  it.each(names.flatMap(tool => [[tool, 'Allow', allow], [tool, 'Ask first', ask]] as const))(
    '%s reports the fixed disabled response under %s', async (tool, _mode, grant) => {
      fake.grant.mockReturnValue(grant);
      expect(await call(tool)).toEqual({
        content: [{ type: 'text', text: 'Installation is not available for this CLI yet.' }],
        isError: true,
      });
      expect(fake.grant).toHaveBeenCalledOnce();
    });

  it('refuses project and assignment substitutions even when the resolver found an agent', async () => {
    for (const change of [{ project: 'proj_1700000000000_ghijkl' }, { part: part.slice(0, -1) + '2' }]) {
      expect(await call('get_mcp_install_status', { agent, project, part, ...change }))
        .toEqual({ content: [{ type: 'text', text: refused }], isError: true });
    }
    expect(fake.grant).not.toHaveBeenCalled();
  });

  it('rejects a credential before serialization, logging, lookup or error formatting', async () => {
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
  });
});
