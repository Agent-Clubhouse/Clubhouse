import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDir } from '../../../test/temp-dir';

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: vi.fn() },
  app: { isPackaged: false, getPath: () => 'clubhouse-test-home' },
}));

vi.mock('../services/agent-settings-service', () => ({
  readMcpConfig: vi.fn(async () => [{ name: 'server-1' }]),
  readProjectAgentDefaults: vi.fn(async () => ({ model: 'default' })),
  writeProjectAgentDefaults: vi.fn(async () => undefined),
  updateProjectAgentDefaults: vi.fn(async () => ({})),
  writeSourceSkillContent: vi.fn(async () => undefined),
  deleteSourceSkill: vi.fn(async () => undefined),
  writeSourceAgentTemplateContent: vi.fn(async () => undefined),
  deleteSourceAgentTemplate: vi.fn(async () => undefined),
}));

vi.mock('../services/agent-system', () => ({
  resolveOrchestrator: vi.fn(async () => ({
    conventions: { configDir: '.claude', localInstructionsFile: 'CLAUDE.md' },
    id: 'claude-code',
    instructionsPathOf: (folder: string) => path.join(folder, 'CLAUDE.md'),
  })),
}));

vi.mock('../services/agent-config', () => ({ peekDurableConfigs: vi.fn(async () => []) }));

const pluginParts = vi.hoisted(() => ({
  setPluginManagedParts: vi.fn(async () => ({ notes: [] })),
  readPluginManagedParts: vi.fn(async () => ({ instructions: null, mcpServers: [] })),
}));
const remoteSettings = vi.hoisted(() => ({
  readMcpConfig: vi.fn(async () => [{ name: 'remote-mcp', command: 'npx', scope: 'project' as const }]),
  getProjectConfigBreakdown: vi.fn(async () => ({
    userInstructions: '',
    pluginInstructionBlocks: [],
    allowRules: [],
    denyRules: [],
    skills: [],
    agentTemplates: [],
    mcpServers: [],
    orphanedPluginIds: [],
  })),
  removePluginInjectionItem: vi.fn(async () => true),
}));
const remotePluginConfig = vi.hoisted(() => ({
  updatePluginAgentDefaults: vi.fn(async () => undefined),
  setPluginManagedParts: vi.fn(async () => ({ notes: ['remote-note'] })),
  readPluginManagedParts: vi.fn(async () => ({ instructions: 'remote-part', mcpServers: ['srv'] })),
  writeSourceSkillContent: vi.fn(async () => undefined),
  deleteSourceSkill: vi.fn(async () => undefined),
  writeSourceAgentTemplateContent: vi.fn(async () => undefined),
  deleteSourceAgentTemplate: vi.fn(async () => undefined),
}));
vi.mock('../services/annex-client', () => ({ remoteAgentSettings: remoteSettings, remotePluginAgentConfig: remotePluginConfig }));
vi.mock('../services/plugin-parts', () => pluginParts);
vi.mock('../services/log-service', () => ({
  appLog: vi.fn(),
}));

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { registerAgentSettingsHandlers } from './agent-settings-handlers';
import { installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';
import * as agentSettings from '../services/agent-settings-service';
import * as agentSystem from '../services/agent-system';
import * as agentConfig from '../services/agent-config';

describe('agent-settings-handlers', () => {
  let handlers: Map<string, (...args: any[]) => any>;

  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    handlers = new Map();
    vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: any) => {
      handlers.set(channel, wrapTestHostHandler(handler));
    });
    registerAgentSettingsHandlers();
  });

  it('registers all agent-settings IPC handlers', () => {
    const expectedChannels = [
      IPC.AGENT.READ_INSTRUCTIONS, IPC.AGENT.READ_MCP_CONFIG,
      IPC.AGENT.READ_PROJECT_AGENT_DEFAULTS, IPC.AGENT.SAVE_PROJECT_USER_DEFAULTS, IPC.AGENT.UPDATE_PLUGIN_AGENT_DEFAULTS,
      IPC.AGENT.WRITE_SOURCE_SKILL_CONTENT, IPC.AGENT.DELETE_SOURCE_SKILL,
      IPC.AGENT.WRITE_SOURCE_AGENT_TEMPLATE_CONTENT, IPC.AGENT.DELETE_SOURCE_AGENT_TEMPLATE,
    ];
    for (const channel of expectedChannels) {
      expect(handlers.has(channel)).toBe(true);
    }
  });

  it('no longer registers the removed template, conventions and editor channels', () => {
    for (const channel of [
      'agent:save-instructions', 'agent:list-skills', 'agent:read-permissions', 'agent:save-permissions',
      'agent:read-skill-content', 'agent:write-skill-content', 'agent:delete-skill',
      'agent:read-codex-mcp-values', 'agent:save-codex-mcp-values',
      'agent:read-mcp-raw-json', 'agent:get-mcp-shadow-warning', 'agent:write-mcp-raw-json',
      'agent:list-agent-templates', 'agent:create-skill', 'agent:create-agent-template',
      'agent:read-agent-template-content', 'agent:write-agent-template-content',
      'agent:delete-agent-template', 'agent:list-agent-template-files', 'agent:get-conventions',
    ]) {
      expect(handlers.has(channel)).toBe(false);
    }
  });

  // --- Instructions ---

  describe('READ_INSTRUCTIONS', () => {
    let folder: string;
    beforeEach(async () => { folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'read-instructions-')); });
    afterEach(async () => { await removeTestTempDir(folder); });
    const read = (...args: unknown[]) => handlers.get(IPC.AGENT.READ_INSTRUCTIONS)!({}, ...args);

    it('reads the file the project’s CLI uses, and CLAUDE.md without a project', async () => {
      await fsp.writeFile(path.join(folder, 'CLAUDE.md'), 'for Claude');
      await fsp.writeFile(path.join(folder, 'AGENTS.md'), 'for Codex');
      expect(await read(folder)).toBe('for Claude');
      expect(agentSystem.resolveOrchestrator).not.toHaveBeenCalled();
      vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValueOnce({ instructionsPathOf: (dir: string) => path.join(dir, 'AGENTS.md') } as never);
      expect(await read(folder, '/project')).toBe('for Codex');
      expect(agentSystem.resolveOrchestrator).toHaveBeenCalledWith('/project');
    });

    it('is empty without a file, and refuses what isn’t one', async () => {
      expect(await read(folder)).toBe('');
      await fsp.mkdir(path.join(folder, 'CLAUDE.md'));
      await expect(read(folder)).rejects.toThrow('aren\'t a file');
    });
  });

  // --- MCP ---

  it('READ_MCP_CONFIG delegates to agentSettings.readMcpConfig', async () => {
    const handler = handlers.get(IPC.AGENT.READ_MCP_CONFIG)!;
    const result = await handler({}, '/worktree');
    expect(agentSettings.readMcpConfig).toHaveBeenCalled();
    expect(result).toEqual([{ name: 'server-1' }]);
  });

  it('READ_MCP_CONFIG reads as the CLI of the agent that owns the folder, and refuses one it can’t tell', async () => {
    const read = (...args: unknown[]) => handlers.get(IPC.AGENT.READ_MCP_CONFIG)!({}, ...args);
    const folder = path.resolve('/project/agent');
    const agent = { id: 'a1', worktreePath: folder, orchestrator: 'copilot-cli' };
    vi.mocked(agentConfig.peekDurableConfigs).mockResolvedValue([agent, { id: 'a2' }] as never);
    await read(folder, '/project', 'a1');
    await read(folder, '/project');
    expect(vi.mocked(agentSystem.resolveOrchestrator).mock.calls).toEqual([['/project', 'copilot-cli'], ['/project', 'copilot-cli']]);
    expect(agentSettings.readMcpConfig).toHaveBeenLastCalledWith(folder, expect.objectContaining({ configDir: '.claude' }));
    await expect(read(folder, undefined, 'a1')).rejects.toThrow('A project is required');
    await expect(read('/project', '/project', 'a1')).rejects.toThrow('do not match');
    await expect(read(folder, '/project', 'other')).rejects.toThrow('do not match');
    await expect(read('/elsewhere', '/project')).rejects.toThrow('No agent in this project');
    vi.mocked(agentConfig.peekDurableConfigs).mockResolvedValue([agent, { ...agent, id: 'a3' }] as never);
    await expect(read(folder, '/project')).rejects.toThrow('shared by agents');
    expect(agentSettings.readMcpConfig).toHaveBeenCalledTimes(2);
  });

  it('forwards remote READ_MCP_CONFIG, GET_PROJECT_CONFIG_BREAKDOWN and REMOVE_PLUGIN_INJECTION_ITEM to the paired host (#4667)', async () => {
    const mcp = await handlers.get(IPC.AGENT.READ_MCP_CONFIG)!({}, 'remote||aa:bb||wt', 'remote||aa:bb||proj-1', 'remote||aa:bb||agent-1');
    expect(remoteSettings.readMcpConfig).toHaveBeenCalledWith('aa:bb', 'proj-1', 'agent-1');
    expect(mcp).toEqual([{ name: 'remote-mcp', command: 'npx', scope: 'project' }]);
    expect(agentSettings.readMcpConfig).not.toHaveBeenCalled();

    const breakdown = await handlers.get(IPC.AGENT.GET_PROJECT_CONFIG_BREAKDOWN)!({}, 'remote||aa:bb||proj-1', ['p-one']);
    expect(remoteSettings.getProjectConfigBreakdown).toHaveBeenCalledWith('aa:bb', 'proj-1', ['p-one']);
    expect(breakdown.orphanedPluginIds).toEqual([]);

    const removed = await handlers.get(IPC.AGENT.REMOVE_PLUGIN_INJECTION_ITEM)!({}, 'remote||aa:bb||proj-1', 'skill:plugin-p-one-lint', 'plugin-p-one-lint');
    expect(remoteSettings.removePluginInjectionItem).toHaveBeenCalledWith('aa:bb', 'proj-1', 'skill:plugin-p-one-lint', 'plugin-p-one-lint');
    expect(removed).toBe(true);

    // Malformed, mismatched, or traversal remote targets are refused before any local filesystem call.
    await expect(handlers.get(IPC.AGENT.READ_MCP_CONFIG)!({}, 'remote||aa:bb||wt', 'remote||cc:dd||proj-1', 'remote||aa:bb||agent-1')).rejects.toThrow('Invalid remote');
    await expect(handlers.get(IPC.AGENT.GET_PROJECT_CONFIG_BREAKDOWN)!({}, 'remote||aa:bb||../bad', [])).rejects.toThrow('Invalid remote');
    await expect(handlers.get(IPC.AGENT.REMOVE_PLUGIN_INJECTION_ITEM)!({}, 'remote||aa:bb||proj-1', 'skill:../evil', 'evil')).rejects.toThrow();
    await expect(handlers.get(IPC.AGENT.REMOVE_PLUGIN_INJECTION_ITEM)!({}, 'remote||aa:bb||proj-1', 'allow-rule:0')).rejects.toThrow('Invalid expected');
    expect(agentSettings.readMcpConfig).not.toHaveBeenCalled();
  });

  it('forwards all 7 remote plugin agentConfig channels to the paired host and refuses traversal names (#4667 PR 3)', async () => {
    await handlers.get(IPC.AGENT.UPDATE_PLUGIN_AGENT_DEFAULTS)!({}, 'remote||aa:bb||proj-1', 'demo', { allow: null });
    expect(remotePluginConfig.updatePluginAgentDefaults).toHaveBeenCalledWith('aa:bb', 'proj-1', 'demo', { allow: null });

    const setRes = await handlers.get(IPC.AGENT.SET_PLUGIN_MANAGED_PARTS)!({}, 'remote||aa:bb||proj-1', 'demo', { instructions: 'hello' });
    expect(remotePluginConfig.setPluginManagedParts).toHaveBeenCalledWith('aa:bb', 'proj-1', 'demo', { instructions: 'hello' });
    expect(setRes).toEqual({ notes: ['remote-note'] });

    const readRes = await handlers.get(IPC.AGENT.READ_PLUGIN_MANAGED_PARTS)!({}, 'remote||aa:bb||proj-1', 'demo');
    expect(remotePluginConfig.readPluginManagedParts).toHaveBeenCalledWith('aa:bb', 'proj-1', 'demo');
    expect(readRes).toEqual({ instructions: 'remote-part', mcpServers: ['srv'] });

    await handlers.get(IPC.AGENT.WRITE_SOURCE_SKILL_CONTENT)!({}, 'remote||aa:bb||proj-1', 'plugin-demo-lint', '# lint');
    expect(remotePluginConfig.writeSourceSkillContent).toHaveBeenCalledWith('aa:bb', 'proj-1', 'plugin-demo-lint', '# lint');

    await handlers.get(IPC.AGENT.DELETE_SOURCE_SKILL)!({}, 'remote||aa:bb||proj-1', 'plugin-demo-lint');
    expect(remotePluginConfig.deleteSourceSkill).toHaveBeenCalledWith('aa:bb', 'proj-1', 'plugin-demo-lint');

    await handlers.get(IPC.AGENT.WRITE_SOURCE_AGENT_TEMPLATE_CONTENT)!({}, 'remote||aa:bb||proj-1', 'plugin-demo-bot', '# bot');
    expect(remotePluginConfig.writeSourceAgentTemplateContent).toHaveBeenCalledWith('aa:bb', 'proj-1', 'plugin-demo-bot', '# bot');

    await handlers.get(IPC.AGENT.DELETE_SOURCE_AGENT_TEMPLATE)!({}, 'remote||aa:bb||proj-1', 'plugin-demo-bot');
    expect(remotePluginConfig.deleteSourceAgentTemplate).toHaveBeenCalledWith('aa:bb', 'proj-1', 'plugin-demo-bot');

    // Local filesystem services were never called.
    expect(agentSettings.writeSourceSkillContent).not.toHaveBeenCalled();
    expect(agentSettings.deleteSourceSkill).not.toHaveBeenCalled();
    expect(agentSettings.writeSourceAgentTemplateContent).not.toHaveBeenCalled();
    expect(agentSettings.deleteSourceAgentTemplate).not.toHaveBeenCalled();
    expect(pluginParts.setPluginManagedParts).not.toHaveBeenCalled();
    expect(pluginParts.readPluginManagedParts).not.toHaveBeenCalled();

    // Traversal names and invalid plugin/project IDs are refused before transport.
    await expect(handlers.get(IPC.AGENT.WRITE_SOURCE_SKILL_CONTENT)!({}, 'remote||aa:bb||proj-1', '../evil', '# x')).rejects.toThrow();
    await expect(handlers.get(IPC.AGENT.DELETE_SOURCE_SKILL)!({}, 'remote||aa:bb||proj-1', 'a/b')).rejects.toThrow();
    await expect(handlers.get(IPC.AGENT.WRITE_SOURCE_AGENT_TEMPLATE_CONTENT)!({}, 'remote||aa:bb||proj-1', '../evil', '# x')).rejects.toThrow();
    await expect(handlers.get(IPC.AGENT.DELETE_SOURCE_AGENT_TEMPLATE)!({}, 'remote||aa:bb||proj-1', '..')).rejects.toThrow();
  });

  // --- Source skills ---

  it('WRITE_SOURCE_SKILL_CONTENT delegates to agentSettings.writeSourceSkillContent', async () => {
    const handler = handlers.get(IPC.AGENT.WRITE_SOURCE_SKILL_CONTENT)!;
    await handler({}, '/project', 'src-skill', 'new content');
    expect(agentSettings.writeSourceSkillContent).toHaveBeenCalledWith('/project', 'src-skill', 'new content');
  });

  it('DELETE_SOURCE_SKILL delegates to agentSettings.deleteSourceSkill', async () => {
    const handler = handlers.get(IPC.AGENT.DELETE_SOURCE_SKILL)!;
    await handler({}, '/project', 'src-skill');
    expect(agentSettings.deleteSourceSkill).toHaveBeenCalledWith('/project', 'src-skill');
  });

  // --- Source agent templates ---

  it('WRITE_SOURCE_AGENT_TEMPLATE_CONTENT delegates to agentSettings', async () => {
    const handler = handlers.get(IPC.AGENT.WRITE_SOURCE_AGENT_TEMPLATE_CONTENT)!;
    await handler({}, '/project', 'src-template', 'new content');
    expect(agentSettings.writeSourceAgentTemplateContent).toHaveBeenCalledWith('/project', 'src-template', 'new content');
  });

  it('DELETE_SOURCE_AGENT_TEMPLATE delegates to agentSettings', async () => {
    const handler = handlers.get(IPC.AGENT.DELETE_SOURCE_AGENT_TEMPLATE)!;
    await handler({}, '/project', 'src-template');
    expect(agentSettings.deleteSourceAgentTemplate).toHaveBeenCalledWith('/project', 'src-template');
  });

  // --- Project agent defaults ---

  it('READ_PROJECT_AGENT_DEFAULTS delegates to agentSettings', async () => {
    const handler = handlers.get(IPC.AGENT.READ_PROJECT_AGENT_DEFAULTS)!;
    const result = await handler({}, '/project');
    expect(agentSettings.readProjectAgentDefaults).toHaveBeenCalledWith('/project');
    expect(result).toEqual({ model: 'default' });
  });

  it('registers no whole-object defaults write (#3262)', () => {
    expect(handlers.has('agent:write-project-agent-defaults')).toBe(false);
  });

  it('UPDATE_PLUGIN_AGENT_DEFAULTS changes only that plugin\'s parts, in the defaults queue (#3262)', async () => {
    const handler = handlers.get(IPC.AGENT.UPDATE_PLUGIN_AGENT_DEFAULTS)!;
    await handler({}, '/project', 'foo', { allow: ['Bash(x)'] });
    const update = vi.mocked(agentSettings.updateProjectAgentDefaults).mock.calls.at(-1)![1];
    expect(update({ permissions: { allow: ['Read(**)'] }, buildCommand: 'make' })).toEqual({
      permissions: { allow: ['Read(**)', 'Bash(x) /* plugin:foo */'] },
      buildCommand: 'make',
    });
    await expect(handler({}, '/project', 'foo', { buildCommand: 'evil' })).rejects.toThrow('Unknown plugin agent default');
    for (const bad of ['Foo', 'a b', 'x */ y', '../x']) {
      await expect(handler({}, '/project', bad, { allow: null })).rejects.toThrow('Not a plugin id');
    }
    expect(agentSettings.writeProjectAgentDefaults).not.toHaveBeenCalled();
  });

  it('SET_PLUGIN_MANAGED_PARTS hands a plugin\'s instructions and MCP servers to its parts, never permission rules (#3245)', async () => {
    const handler = handlers.get(IPC.AGENT.SET_PLUGIN_MANAGED_PARTS)!;
    await handler({}, '/project', 'foo', { instructions: 'Hi', mcpServers: null });
    expect(pluginParts.setPluginManagedParts).toHaveBeenCalledWith('/project', 'foo', { instructions: 'Hi', mcpServers: null });
    await expect(handler({}, '/project', 'foo', { allow: ['Bash(x)'] })).rejects.toThrow('Permission rules aren\'t parts');
    await expect(handler({}, '/project', 'foo', { instructions: 3 })).rejects.toThrow('Plugin instructions must be text');
    await expect(handler({}, '/project', 'Foo', { instructions: 'x' })).rejects.toThrow('Not a plugin id');
    expect(pluginParts.setPluginManagedParts).toHaveBeenCalledTimes(1);
    await handlers.get(IPC.AGENT.READ_PLUGIN_MANAGED_PARTS)!({}, '/project', 'foo');
    expect(pluginParts.readPluginManagedParts).toHaveBeenCalledWith('/project', 'foo');
  });

  it('SAVE_PROJECT_USER_DEFAULTS updates the saved defaults in place (#3244)', async () => {
    const handler = handlers.get(IPC.AGENT.SAVE_PROJECT_USER_DEFAULTS)!;
    await handler({}, '/project', { buildCommand: 'make' });
    expect(agentSettings.updateProjectAgentDefaults).toHaveBeenCalledWith('/project', expect.any(Function));
    expect(agentSettings.writeProjectAgentDefaults).not.toHaveBeenCalled();
  });

  // --- Input validation ---

  it('rejects non-string worktreePath for READ_INSTRUCTIONS', () => {
    const handler = handlers.get(IPC.AGENT.READ_INSTRUCTIONS)!;
    expect(() => handler({}, 123)).toThrow('must be a string');
  });

  it('rejects non-object defaults for SAVE_PROJECT_USER_DEFAULTS', () => {
    const handler = handlers.get(IPC.AGENT.SAVE_PROJECT_USER_DEFAULTS)!;
    expect(() => handler({}, '/project', 'not-an-object')).toThrow('must be an object');
  });

  it('registers no Clubhouse Mode channels: Clubhouse Mode was retired (#2901)', () => {
    for (const name of [
      'agent:list-source-skills', 'agent:list-source-agent-templates', 'agent:read-source-skill-content', 'agent:read-source-agent-template-content',
      'agent:get-agent-wildcards', 'agent:list-source-missions', 'agent:read-source-mission-content', 'agent:write-source-mission-content', 'agent:delete-source-mission',
      'agent:materialize-agent', 'agent:preview-materialization', 'agent:compute-config-diff', 'agent:propagate-config-changes', 'agent:reset-project-agent-defaults',
    ]) {
      expect(handlers.has(name)).toBe(false);
    }
  });

  it('registers no persona channels: personas were retired (#2901)', () => {
    for (const name of ['agent:list-source-personas', 'agent:apply-persona-to-agent', 'agent:extract-agent-persona']) {
      expect(handlers.has(name)).toBe(false);
    }
  });
});
