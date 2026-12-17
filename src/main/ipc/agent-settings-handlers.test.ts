import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as path from 'path';

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: vi.fn() },
  app: { isPackaged: false, getPath: () => 'clubhouse-test-home' },
}));

vi.mock('../services/agent-settings-service', () => ({
  readClaudeMd: vi.fn(async () => '# Instructions'),
  writeClaudeMd: vi.fn(async () => undefined),
  readMcpConfig: vi.fn(async () => [{ name: 'server-1' }]),
  listSkills: vi.fn(async () => ['skill-a']),
  listSourceSkills: vi.fn(async () => ['src-skill']),
  listSourceAgentTemplates: vi.fn(async () => ['src-template']),
  readPermissions: vi.fn(async () => ({ allow: ['read'] })),
  writePermissions: vi.fn(async () => undefined),
  readSkillContent: vi.fn(async () => 'skill content'),
  writeSkillContent: vi.fn(async () => undefined),
  deleteSkill: vi.fn(async () => undefined),
  readMcpRawJson: vi.fn(async () => '{"mcpServers": {}}'),
  writeMcpRawJson: vi.fn(async () => undefined),
  readProjectAgentDefaults: vi.fn(async () => ({ model: 'default' })),
  writeProjectAgentDefaults: vi.fn(async () => undefined),
  updateProjectAgentDefaults: vi.fn(async () => ({})),
  readSourceSkillContent: vi.fn(async () => 'src skill content'),
  writeSourceSkillContent: vi.fn(async () => undefined),
  deleteSourceSkill: vi.fn(async () => undefined),
  readSourceAgentTemplateContent: vi.fn(async () => 'src template content'),
  writeSourceAgentTemplateContent: vi.fn(async () => undefined),
  deleteSourceAgentTemplate: vi.fn(async () => undefined),
}));

vi.mock('../services/agent-system', () => ({
  resolveOrchestrator: vi.fn(async () => ({
    conventions: { configDir: '.claude', localInstructionsFile: 'CLAUDE.md' },
    id: 'claude-code',
    instructionsPathOf: (folder: string) => path.join(folder, 'CLAUDE.md'),
    readInstructions: vi.fn(() => 'provider instructions'),
    writeInstructions: vi.fn(),
  })),
}));

vi.mock('../services/agent-config', () => ({
  getDurableConfig: vi.fn(() => ({ id: 'a1', name: 'Bot', orchestrator: 'claude-code' })),
  peekCachedDurableConfig: vi.fn(() => null),
  updateDurableConfig: vi.fn(async () => undefined),
}));

const pluginParts = vi.hoisted(() => ({
  setPluginManagedParts: vi.fn(async () => ({ notes: [] })),
  readPluginManagedParts: vi.fn(async () => ({ instructions: null, mcpServers: [] })),
}));
const remoteSettings = vi.hoisted(() => ({
  readMcpConfig: vi.fn(async () => [{ name: 'remote-mcp', command: 'npx', scope: 'project' as const }]),
  deleteSkill: vi.fn(async () => undefined),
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
import { createMockHostEvent, installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';
import * as agentSettings from '../services/agent-settings-service';
import * as agentSystem from '../services/agent-system';
import * as agentConfig from '../services/agent-config';
import { LocalInstructionsStaleError } from '../services/local-agent-instructions';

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

  it('uses the explicit agent provider for the existing skill list and content operations', async () => {
    vi.mocked(agentConfig.getDurableConfig).mockResolvedValueOnce({ id: 'copilot', worktreePath: '/worktree', orchestrator: 'copilot-cli' } as never);
    const conventions = { configDir: '.github', skillsDir: 'skills' };
    vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValueOnce({ conventions } as never);
    await handlers.get(IPC.AGENT.LIST_SKILLS)!({}, '/worktree', '/project', 'copilot');
    expect(agentSystem.resolveOrchestrator).toHaveBeenCalledWith('/project', 'copilot-cli');
    expect(agentSettings.listSkills).toHaveBeenCalledWith('/worktree', conventions);
    for (const [channel, args, method] of [
      [IPC.AGENT.READ_SKILL_CONTENT, ['/worktree', 'review', '/project', 'copilot'], agentSettings.readSkillContent],
      [IPC.AGENT.WRITE_SKILL_CONTENT, ['/worktree', 'review', 'body', '/project', 'copilot'], agentSettings.writeSkillContent],
      [IPC.AGENT.DELETE_SKILL, ['/worktree', 'review', '/project', 'copilot'], agentSettings.deleteSkill],
    ] as const) {
      vi.mocked(agentConfig.getDurableConfig).mockResolvedValueOnce({ id: 'copilot', worktreePath: '/worktree', orchestrator: 'copilot-cli' } as never);
      vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValueOnce({ conventions } as never);
      await handlers.get(channel)!({}, ...args);
      expect(method).toHaveBeenLastCalledWith(...args.slice(0, -2), conventions);
    }
  });

  it('lists and edits the effective-provider file while preserving supporting bundle bytes and mode', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const actual = await vi.importActual<typeof import('../services/agent-settings-service')>('../services/agent-settings-service');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-provider-'));
    const worktree = path.join(root, 'agent');
    const skill = path.join(worktree, '.github/skills/review');
    const other = path.join(worktree, '.claude/skills/review');
    try {
      await fs.mkdir(path.join(skill, 'scripts'), { recursive: true });
      await fs.mkdir(other, { recursive: true });
      await fs.writeFile(path.join(skill, 'SKILL.md'), 'Copilot instructions');
      await fs.writeFile(path.join(skill, 'scripts/check.sh'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
      await fs.writeFile(path.join(other, 'SKILL.md'), 'Untouched Claude instructions');
      const scriptBefore = await fs.readFile(path.join(skill, 'scripts/check.sh'));
      const modeBefore = (await fs.stat(path.join(skill, 'scripts/check.sh'))).mode;
      const bind = () => {
        vi.mocked(agentConfig.getDurableConfig).mockResolvedValueOnce({ id: 'c', worktreePath: worktree, orchestrator: 'copilot-cli' } as never);
        vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValueOnce({ conventions: { configDir: '.github', skillsDir: 'skills' } } as never);
      };
      bind(); vi.mocked(agentSettings.listSkills).mockImplementationOnce(actual.listSkills);
      expect(await handlers.get(IPC.AGENT.LIST_SKILLS)!({}, worktree, root, 'c')).toEqual([expect.objectContaining({ name: 'review', path: skill })]);
      bind(); vi.mocked(agentSettings.readSkillContent).mockImplementationOnce(actual.readSkillContent);
      expect(await handlers.get(IPC.AGENT.READ_SKILL_CONTENT)!({}, worktree, 'review', root, 'c')).toBe('Copilot instructions');
      bind(); vi.mocked(agentSettings.writeSkillContent).mockImplementationOnce(actual.writeSkillContent);
      await handlers.get(IPC.AGENT.WRITE_SKILL_CONTENT)!({}, worktree, 'review', 'Edited Copilot instructions', root, 'c');
      expect(await fs.readFile(path.join(skill, 'SKILL.md'), 'utf8')).toBe('Edited Copilot instructions');
      expect(await fs.readFile(path.join(other, 'SKILL.md'), 'utf8')).toBe('Untouched Claude instructions');
      expect(await fs.readFile(path.join(skill, 'scripts/check.sh'))).toEqual(scriptBefore);
      expect((await fs.stat(path.join(skill, 'scripts/check.sh'))).mode).toBe(modeBefore);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it('refuses an explicit skill target whose current folder no longer matches', async () => {
    vi.mocked(agentConfig.getDurableConfig).mockResolvedValueOnce({ id: 'a1', worktreePath: '/different', orchestrator: 'claude-code' } as never);
    await expect(handlers.get(IPC.AGENT.WRITE_SKILL_CONTENT)!({}, '/worktree', 'review', 'body', '/project', 'a1')).rejects.toThrow('target changed');
    expect(agentSettings.writeSkillContent).not.toHaveBeenCalled();
  });

  it('registers all agent-settings IPC handlers', () => {
    const expectedChannels = [
      IPC.AGENT.READ_INSTRUCTIONS, IPC.AGENT.SAVE_INSTRUCTIONS,
      IPC.AGENT.READ_MCP_CONFIG, IPC.AGENT.LIST_SKILLS,
      IPC.AGENT.READ_PERMISSIONS, IPC.AGENT.SAVE_PERMISSIONS,
      IPC.AGENT.READ_SKILL_CONTENT, IPC.AGENT.WRITE_SKILL_CONTENT, IPC.AGENT.DELETE_SKILL,
      IPC.AGENT.READ_MCP_RAW_JSON, IPC.AGENT.WRITE_MCP_RAW_JSON,
      IPC.AGENT.READ_PROJECT_AGENT_DEFAULTS, IPC.AGENT.SAVE_PROJECT_USER_DEFAULTS, IPC.AGENT.UPDATE_PLUGIN_AGENT_DEFAULTS,
      IPC.AGENT.WRITE_SOURCE_SKILL_CONTENT, IPC.AGENT.DELETE_SOURCE_SKILL,
      IPC.AGENT.WRITE_SOURCE_AGENT_TEMPLATE_CONTENT, IPC.AGENT.DELETE_SOURCE_AGENT_TEMPLATE,
    ];
    for (const channel of expectedChannels) {
      expect(handlers.has(channel)).toBe(true);
    }
  });

  it('no longer registers the removed template, skill-folder and conventions channels', () => {
    for (const channel of [
      'agent:list-agent-templates', 'agent:create-skill', 'agent:create-agent-template',
      'agent:read-agent-template-content', 'agent:write-agent-template-content',
      'agent:delete-agent-template', 'agent:list-agent-template-files', 'agent:get-conventions',
    ]) {
      expect(handlers.has(channel)).toBe(false);
    }
  });

  // --- Instructions ---

  it.each([false, true])('reads instructions across cache eviction with strict primary evidence (changed=%s)', async changed => {
    const fs = await import('fs/promises'), os = await import('os');
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'instruction-cache-'));
    const row = { id: 'a1', name: 'Bot', color: 'blue', createdAt: 'fixture', orchestrator: 'claude-code' as const, worktreePath: folder };
    const primary = path.join(folder, '.clubhouse', 'agents.json');
    let cached: typeof row | null = row, reads = 0;
    const event = createMockHostEvent();
    try {
      await fs.mkdir(path.dirname(primary)); await fs.writeFile(primary, JSON.stringify([row]));
      await fs.writeFile(path.join(folder, 'CLAUDE.md'), 'original');
      vi.mocked(agentConfig.peekCachedDurableConfig).mockImplementation(() => cached);
      vi.mocked(agentConfig.getDurableConfig).mockImplementation(async () => {
        if (++reads === 2) {
          cached = null;
          if (changed) await fs.writeFile(primary, JSON.stringify([{ ...row, orchestrator: 'codex-cli' }]));
        }
        return row;
      });
      const read = handlers.get(IPC.AGENT.READ_INSTRUCTIONS)!(event, folder, folder, row.id);
      if (changed) {
        const err = await read.then(
          () => { throw new Error('Expected stale instruction read to reject'); },
          (error: unknown) => error,
        );
        expect(err).toBeInstanceOf(LocalInstructionsStaleError);
        expect((err as Error).message).toBe('local_instructions_stale');
      }
      else {
        const view = await read;
        expect(view).toMatchObject({ text: 'original', token: expect.any(String) });
        expect(await handlers.get(IPC.AGENT.SAVE_INSTRUCTIONS)!(event, view.token, 'saved')).toMatchObject({ status: 'saved', view: { text: 'saved' } });
      }
      expect(cached).toBeNull();
      expect(await fs.readFile(path.join(folder, 'CLAUDE.md'), 'utf8')).toBe(changed ? 'original' : 'saved');
    } finally { await fs.rm(folder, { recursive: true, force: true }); }
  });

  it.each([false, true])('pairs folder reads and token-only saves with project=%s', async withProject => {
    const fs = await import('fs/promises'), os = await import('os'), path = await import('path');
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'handler-instruction-'));
    const project = withProject ? path.join(folder, 'project') : undefined;
    const event = createMockHostEvent();
    try {
      await fs.writeFile(path.join(folder, 'CLAUDE.md'), 'original');
      const view = await handlers.get(IPC.AGENT.READ_INSTRUCTIONS)!(event, folder, project);
      expect(view).toMatchObject({ text: 'original', token: expect.any(String) });
      expect(await handlers.get(IPC.AGENT.SAVE_INSTRUCTIONS)!(event, view.token, 'new content')).toMatchObject({ status: 'saved', view: { text: 'new content' } });
      expect(agentSettings.writeClaudeMd).not.toHaveBeenCalled();
      if (project) expect(agentSystem.resolveOrchestrator).toHaveBeenCalledWith(project);
    } finally { await fs.rm(folder, { recursive: true, force: true }); }
  });
  it('never treats a legacy save path as write authority', async () => {
    const event = createMockHostEvent();
    expect(await handlers.get(IPC.AGENT.SAVE_INSTRUCTIONS)!(event, path.resolve('worktree'), 'NEVER')).toEqual({ status: 'read_retired' });
    expect(agentSettings.writeClaudeMd).not.toHaveBeenCalled();
  });

  // --- MCP ---

  it('READ_MCP_CONFIG delegates to agentSettings.readMcpConfig', async () => {
    const handler = handlers.get(IPC.AGENT.READ_MCP_CONFIG)!;
    const result = await handler({}, '/worktree');
    expect(agentSettings.readMcpConfig).toHaveBeenCalled();
    expect(result).toEqual([{ name: 'server-1' }]);
  });

  it('forwards remote READ_MCP_CONFIG, DELETE_SKILL, GET_PROJECT_CONFIG_BREAKDOWN and REMOVE_PLUGIN_INJECTION_ITEM to the paired host (#4667)', async () => {
    const mcp = await handlers.get(IPC.AGENT.READ_MCP_CONFIG)!({}, 'remote||aa:bb||wt', 'remote||aa:bb||proj-1', 'remote||aa:bb||agent-1');
    expect(remoteSettings.readMcpConfig).toHaveBeenCalledWith('aa:bb', 'proj-1', 'agent-1');
    expect(mcp).toEqual([{ name: 'remote-mcp', command: 'npx', scope: 'project' }]);
    expect(agentSettings.readMcpConfig).not.toHaveBeenCalled();

    await handlers.get(IPC.AGENT.DELETE_SKILL)!({}, 'remote||aa:bb||wt', 'review', 'remote||aa:bb||proj-1', 'remote||aa:bb||agent-1');
    expect(remoteSettings.deleteSkill).toHaveBeenCalledWith('aa:bb', 'proj-1', 'agent-1', 'review');
    expect(agentSettings.deleteSkill).not.toHaveBeenCalled();

    const breakdown = await handlers.get(IPC.AGENT.GET_PROJECT_CONFIG_BREAKDOWN)!({}, 'remote||aa:bb||proj-1', ['p-one']);
    expect(remoteSettings.getProjectConfigBreakdown).toHaveBeenCalledWith('aa:bb', 'proj-1', ['p-one']);
    expect(breakdown.orphanedPluginIds).toEqual([]);

    const removed = await handlers.get(IPC.AGENT.REMOVE_PLUGIN_INJECTION_ITEM)!({}, 'remote||aa:bb||proj-1', 'skill:plugin-p-one-lint', 'plugin-p-one-lint');
    expect(remoteSettings.removePluginInjectionItem).toHaveBeenCalledWith('aa:bb', 'proj-1', 'skill:plugin-p-one-lint', 'plugin-p-one-lint');
    expect(removed).toBe(true);

    // Malformed, mismatched, or traversal remote targets are refused before any local filesystem call.
    await expect(handlers.get(IPC.AGENT.READ_MCP_CONFIG)!({}, 'remote||aa:bb||wt', 'remote||cc:dd||proj-1', 'remote||aa:bb||agent-1')).rejects.toThrow('Invalid remote');
    await expect(handlers.get(IPC.AGENT.DELETE_SKILL)!({}, 'remote||aa:bb||wt', '../evil', 'remote||aa:bb||proj-1', 'remote||aa:bb||agent-1')).rejects.toThrow();
    await expect(handlers.get(IPC.AGENT.GET_PROJECT_CONFIG_BREAKDOWN)!({}, 'remote||aa:bb||../bad', [])).rejects.toThrow('Invalid remote');
    await expect(handlers.get(IPC.AGENT.REMOVE_PLUGIN_INJECTION_ITEM)!({}, 'remote||aa:bb||proj-1', 'skill:../evil', 'evil')).rejects.toThrow();
    await expect(handlers.get(IPC.AGENT.REMOVE_PLUGIN_INJECTION_ITEM)!({}, 'remote||aa:bb||proj-1', 'allow-rule:0')).rejects.toThrow('Invalid expected');
    expect(agentSettings.readMcpConfig).not.toHaveBeenCalled();
    expect(agentSettings.deleteSkill).not.toHaveBeenCalled();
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

  it('READ_MCP_RAW_JSON delegates to agentSettings.readMcpRawJson', async () => {
    const handler = handlers.get(IPC.AGENT.READ_MCP_RAW_JSON)!;
    const result = await handler({}, '/worktree');
    expect(agentSettings.readMcpRawJson).toHaveBeenCalled();
    expect(result).toBe('{"mcpServers": {}}');
  });

  it('WRITE_MCP_RAW_JSON delegates to agentSettings.writeMcpRawJson', async () => {
    const handler = handlers.get(IPC.AGENT.WRITE_MCP_RAW_JSON)!;
    await handler({}, '/worktree', '{"mcpServers": {"new": {}}}');
    expect(agentSettings.writeMcpRawJson).toHaveBeenCalled();
  });

  // --- Skills ---

  it('LIST_SKILLS delegates to agentSettings.listSkills', async () => {
    const handler = handlers.get(IPC.AGENT.LIST_SKILLS)!;
    const result = await handler({}, '/worktree');
    expect(agentSettings.listSkills).toHaveBeenCalled();
    expect(result).toEqual(['skill-a']);
  });

  it('READ_SKILL_CONTENT delegates to agentSettings.readSkillContent', async () => {
    const handler = handlers.get(IPC.AGENT.READ_SKILL_CONTENT)!;
    const result = await handler({}, '/worktree', 'skill-a');
    expect(agentSettings.readSkillContent).toHaveBeenCalled();
    expect(result).toBe('skill content');
  });

  it('WRITE_SKILL_CONTENT delegates to agentSettings.writeSkillContent', async () => {
    const handler = handlers.get(IPC.AGENT.WRITE_SKILL_CONTENT)!;
    await handler({}, '/worktree', 'skill-a', 'updated content');
    expect(agentSettings.writeSkillContent).toHaveBeenCalled();
  });

  it('DELETE_SKILL delegates to agentSettings.deleteSkill', async () => {
    const handler = handlers.get(IPC.AGENT.DELETE_SKILL)!;
    await handler({}, '/worktree', 'skill-a');
    expect(agentSettings.deleteSkill).toHaveBeenCalled();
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

  // --- Permissions ---

  it('READ_PERMISSIONS delegates to agentSettings.readPermissions', async () => {
    const handler = handlers.get(IPC.AGENT.READ_PERMISSIONS)!;
    const result = await handler({}, '/worktree');
    expect(agentSettings.readPermissions).toHaveBeenCalled();
    expect(result).toEqual({ allow: ['read'] });
  });

  it('SAVE_PERMISSIONS delegates to agentSettings.writePermissions', async () => {
    const handler = handlers.get(IPC.AGENT.SAVE_PERMISSIONS)!;
    await handler({}, '/worktree', { allow: ['read', 'edit'] });
    expect(agentSettings.writePermissions).toHaveBeenCalled();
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

  it('rejects non-string content for SAVE_INSTRUCTIONS', () => {
    const handler = handlers.get(IPC.AGENT.SAVE_INSTRUCTIONS)!;
    expect(() => handler({}, '/worktree', null)).toThrow('must be a string');
  });

  it('rejects non-object permissions for SAVE_PERMISSIONS', () => {
    const handler = handlers.get(IPC.AGENT.SAVE_PERMISSIONS)!;
    expect(() => handler({}, '/worktree', 'not-an-object')).toThrow('must be an object');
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
