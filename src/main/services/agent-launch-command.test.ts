import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import type { OrchestratorProvider } from '../orchestrators';
import { readGlobalMcpServerNames } from '../orchestrators/antigravity/profile-reads';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { resolveProjectMcpServers } from './agent-mcp-servers';
import { readProjectAgentDefaults } from './agent-settings-service';
import { appLog } from './log-service';
import {
  agentSpawnEnv, expandHome, mcpLaunchArgs, refuseAntigravityMcpCollisions, resolveCommandPrefix, wrapLaunch,
} from './agent-launch-command';

vi.mock('./agent-mcp-servers', () => ({ resolveProjectMcpServers: vi.fn() }));
vi.mock('./agent-settings-service', () => ({ readProjectAgentDefaults: vi.fn() }));
vi.mock('../orchestrators/antigravity/profile-reads', () => ({
  readGlobalMcpServerNames: vi.fn(async () => ({ status: 'absent' })),
}));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../util/shell', () => ({ getShellEnvironment: () => ({}) }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./hook-server', () => ({ portEnv: () => ({ CLUBHOUSE_HOOK_PORT: '9123' }) }));
vi.mock('./deliver-to-agent', () => ({ deliverToAgent: vi.fn() }));

afterEach(() => {
  vi.unstubAllEnvs();
});

const provider = { id: 'codex-cli' } as OrchestratorProvider;
const project = '/project';
const agent = 'agent-1';

describe('launch settings', () => {
  it('expands a leading home reference only', () => {
    expect(expandHome('~')).toBe(os.homedir());
    expect(expandHome('~/work')).toBe(path.join(os.homedir(), 'work'));
    expect(expandHome('~\\work')).toBe(path.join(os.homedir(), 'work'));
    expect(expandHome('~other/work')).toBe('~other/work');
    expect(expandHome('src/~/work')).toBe('src/~/work');
  });

  it('uses the selected project prefix and treats an empty setting as absent', async () => {
    vi.mocked(readProjectAgentDefaults)
      .mockResolvedValueOnce({ commandPrefix: 'source env &&' })
      .mockResolvedValueOnce({ commandPrefix: '' });
    expect(await resolveCommandPrefix(project)).toBe('source env &&');
    expect(readProjectAgentDefaults).toHaveBeenCalledWith(project);
    expect(await resolveCommandPrefix(project)).toBeUndefined();
  });

  it('refuses a managed server that would shadow the Antigravity bridge', async () => {
    await expect(refuseAntigravityMcpCollisions(project, null, {
      templateId: 'template', isolateMcps: true, instructions: '', skippedSkills: 0, missing: 0,
      changes: { added: [], removed: [] }, servers: { clubhouse: { command: 'other' } },
    })).rejects.toMatchObject({
      name: 'AntigravityMcpConfigError', code: 'collision', message: expect.stringContaining('"clubhouse"'),
    });
    expect(resolveProjectMcpServers).not.toHaveBeenCalled();
  });

  it('allows non-conflicting project servers for the selected durable agent', async () => {
    const config = { id: agent, name: 'Test', color: 'red', createdAt: '2025-01-01' };
    vi.mocked(resolveProjectMcpServers).mockResolvedValue({ docs: { command: 'docs' } });
    await expect(refuseAntigravityMcpCollisions(project, config, null)).resolves.toBeUndefined();
    expect(resolveProjectMcpServers).toHaveBeenCalledWith(project, config);
  });

  it('refuses a launch without a saved agent if the global config cannot be checked', async () => {
    vi.mocked(resolveProjectMcpServers).mockResolvedValue({});
    vi.mocked(readGlobalMcpServerNames).mockResolvedValue({ status: 'unreadable', reason: 'not valid JSON' });
    await expect(refuseAntigravityMcpCollisions(project, null, null)).rejects.toMatchObject({
      code: 'unparsable', message: expect.stringContaining('not valid JSON'),
    });
    expect(resolveProjectMcpServers).toHaveBeenCalledWith(project, undefined);
  });
});

describe('wrapLaunch', () => {
  const wrapper = {
    binary: path.basename(process.execPath), separator: '--', env: { WRAPPED: '1' },
    orchestratorMap: { 'codex-cli': { subcommand: 'codex' } },
  };
  const args = ['--model', 'test'];

  it('leaves an unwrapped command intact', () => {
    expect(wrapLaunch(undefined, provider, agent, 'cli', args, [])).toEqual({ binary: 'cli', args, applied: false });
    expect(appLog).not.toHaveBeenCalled();
  });

  it('warns and skips a wrapper with no provider mapping', () => {
    expect(wrapLaunch({ ...wrapper, orchestratorMap: {} }, provider, agent, 'cli', args, []))
      .toEqual({ binary: 'cli', args, applied: false });
    expect(appLog).toHaveBeenCalledWith('core:agent', 'warn', expect.stringContaining('no mapping'), { meta: { agentId: agent } });
  });

  it('passes the server options and CLI arguments through the mapped wrapper', () => {
    vi.stubEnv('PATH', path.dirname(process.execPath));
    expect(wrapLaunch(wrapper, provider, agent, 'cli', args, ['docs'], { docs: { '--org': 'example' } })).toEqual({
      binary: wrapper.binary, args: ['codex', '--mcp', 'docs --org example', '--', '--model', 'test'],
      env: { WRAPPED: '1' }, applied: true,
    });
  });
});

describe('mcpLaunchArgs', () => {
  it('overrides a shadow bridge and passes the nonce by variable name', () => {
    const buildMcpArgs = vi.fn<NonNullable<OrchestratorProvider['buildMcpArgs']>>().mockReturnValue(['--config', 'servers']);
    const servers = { docs: { command: 'docs' }, clubhouse: { command: 'shadow' } };
    expect(mcpLaunchArgs({ ...provider, buildMcpArgs }, agent, 1, servers)).toEqual(['--config', 'servers']);
    expect(buildMcpArgs).toHaveBeenCalledExactlyOnceWith({
      docs: { command: 'docs' },
      clubhouse: {
        type: 'stdio', command: 'node', args: [expect.stringMatching(/clubhouse-mcp-bridge\.js$/)],
        env: { CLUBHOUSE_MCP_FALLBACK_AGENT_ID: agent, CLUBHOUSE_MCP_FALLBACK_PORT: '1' },
        env_vars: expect.arrayContaining(['CLUBHOUSE_AGENT_ID', 'CLUBHOUSE_HOOK_NONCE', 'CLUBHOUSE_MCP_PORT']),
      },
    }, expect.any(Function));
    expect(servers.clubhouse.command).toBe('shadow');
  });

  it('passes the live bridge even without any configured servers', () => {
    const buildMcpArgs: OrchestratorProvider['buildMcpArgs'] = servers => Object.keys(servers);
    expect(mcpLaunchArgs({ ...provider, buildMcpArgs }, agent, 4321, undefined)).toEqual(['clubhouse']);
  });

  it('skips a provider without MCP flags even when a server is available', () => {
    expect(mcpLaunchArgs(provider, agent, 0, { docs: { command: 'docs' } })).toEqual([]);
  });

  it.each([0, -1])('skips an empty server list with bridge port %i', port => {
    const buildMcpArgs = vi.fn();
    expect(mcpLaunchArgs({ ...provider, buildMcpArgs }, agent, port, undefined)).toEqual([]);
    expect(buildMcpArgs).not.toHaveBeenCalled();
  });

  it('broadcasts provider notices unless strict mode requires refusal', () => {
    const buildMcpArgs: OrchestratorProvider['buildMcpArgs'] = (_, notice) => {
      notice?.('unsupported server');
      return [];
    };
    const servers = { docs: { command: 'docs' } };
    mcpLaunchArgs({ ...provider, buildMcpArgs }, agent, 0, servers);
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, agent, 'unsupported server');
    expect(() => mcpLaunchArgs({ ...provider, buildMcpArgs }, agent, 0, servers, true))
      .toThrow(expect.objectContaining({ code: 'managed_mcp_unavailable', outcome: 'rejected' }));
    expect(broadcastToAllWindows).toHaveBeenCalledOnce();
  });
});

describe('agentSpawnEnv', () => {
  it('overrides inherited launch identity, ports and scratch path without modifying the base', () => {
    const base = Object.freeze({
      LANG: 'en', CLUBHOUSE_AGENT_ID: 'old', CLUBHOUSE_HOOK_NONCE: 'old', CLUBHOUSE_HOOK_PORT: '2345',
      CLUBHOUSE_MCP_PORT: '999', clubhouse_scratch_dir: 'old',
    });
    expect(agentSpawnEnv(base, agent, 'nonce', 1)).toStrictEqual({
      LANG: 'en', CLUBHOUSE_AGENT_ID: agent, CLUBHOUSE_HOOK_NONCE: 'nonce',
      CLUBHOUSE_HOOK_PORT: '9123', CLUBHOUSE_MCP_PORT: '1',
      CLUBHOUSE_SCRATCH_DIR: path.join(app.getPath('home'), '.clubhouse-dev', 'scratch', agent),
    });
  });

  it.each([0, -1])('removes a stale port when the bridge reports %i', port => {
    expect(agentSpawnEnv({ CLUBHOUSE_MCP_PORT: '999' }, agent, 'nonce', port)).not.toHaveProperty('CLUBHOUSE_MCP_PORT');
  });
});
