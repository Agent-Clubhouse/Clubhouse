import * as fs from 'node:fs/promises';
import * as fsp from 'fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const lstatState = vi.hoisted(() => ({
  real: null as unknown as typeof import('fs/promises').lstat,
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  lstatState.real = actual.lstat;
  return {
    ...actual,
    lstat: vi.fn((...args: Parameters<typeof actual.lstat>) => actual.lstat(...args)),
  };
});
import type { DurableAgentConfig, McpServerEntry, ProjectConfigBreakdown } from '../../shared/types';
import { REDACTED } from '../telemetry/diag-redaction';
import {
  AgentConfigParityError,
  deleteSkillForRemote,
  readMcpServersForRemote,
  readProjectConfigBreakdownForRemote,
  redactMcpServerEntryForRemote,
  redactProjectConfigBreakdownForRemote,
  removePluginInjectionItemForRemote,
  validateRemovalItemId,
  type AgentConfigParityHostDeps,
} from './annex-agent-config-parity';
import { deleteSkill } from './agent-settings-service';

function makeAgent(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'agent-1',
    name: 'Builder',
    color: 'indigo',
    createdAt: '2026-12-01T00:00:00.000Z',
    orchestrator: 'claude-code',
    ...overrides,
  };
}

describe('annex agent config parity host service (#4667 PR 2)', () => {
  it('reads parsed MCP servers through readMcpConfig and redacts secret env vars, flags and tokens', async () => {
    const entries: McpServerEntry[] = [
      {
        name: 'github',
        command: 'npx',
        args: ['-y', '@mcp/github', '--token', 'ghp_1234567890abcdefghij123456', '--api-key=secret-key-val', '--repo', 'org/repo'],
        env: {
          GITHUB_TOKEN: 'ghp_secret999999999999999999',
          MY_API_KEY: 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA',
          NODE_ENV: 'production',
          ENDPOINT: 'https://user:pass123@example.com/api',
        },
        scope: 'project',
      },
    ];
    const conventions = { configDir: '.claude', localInstructionsFile: 'CLAUDE.md', localSettingsFile: 'settings.local.json', mcpConfigFile: '.mcp.json', skillsDir: 'skills', agentTemplatesDir: 'agents' };
    const deps: Partial<AgentConfigParityHostDeps> = {
      getDurableConfig: vi.fn(async () => makeAgent({ worktreePath: '/proj/wt' })),
      resolveOrchestrator: vi.fn(async () => ({ id: 'claude-code', conventions })),
      readMcpConfig: vi.fn(async () => entries),
    };

    const result = await readMcpServersForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: '/proj' }, 'agent-1');
    expect(deps.readMcpConfig).toHaveBeenCalledWith('/proj/wt', conventions);
    expect(result.servers).toHaveLength(1);
    const server = result.servers[0];
    expect(server.name).toBe('github');
    expect(server.scope).toBe('project');
    expect(server.args).toEqual(['-y', '@mcp/github', '--token', REDACTED, `--api-key=${REDACTED}`, '--repo', 'org/repo']);
    expect(server.env).toEqual({
      GITHUB_TOKEN: REDACTED,
      MY_API_KEY: REDACTED,
      NODE_ENV: 'production',
      ENDPOINT: `https://${REDACTED}@example.com/api`,
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('ghp_1234567890abcdefghij123456');
    expect(serialized).not.toContain('secret-key-val');
    expect(serialized).not.toContain('ghp_secret999999999999999999');
    expect(serialized).not.toContain('sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA');
    expect(serialized).not.toContain('pass123');
  });

  it('redacts standalone McpServerEntry without altering ordinary values', () => {
    const clean = redactMcpServerEntryForRemote({
      name: 'fs',
      command: 'node',
      args: ['server.js', '--root', '/workspace'],
      env: { LOG_LEVEL: 'info' },
      scope: 'global',
    });
    expect(clean).toEqual({
      name: 'fs',
      command: 'node',
      args: ['server.js', '--root', '/workspace'],
      env: { LOG_LEVEL: 'info' },
      scope: 'global',
    });
  });

  it('refuses path traversal and symlink skill deletions and deletes valid skills via deleteSkill', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-delete-skill-'));
    const skillsDir = path.join(root, '.claude', 'skills');
    const validSkill = path.join(skillsDir, 'review');
    const siblingDir = path.join(root, 'outside-secret');
    await fs.mkdir(validSkill, { recursive: true });
    await fs.writeFile(path.join(validSkill, 'SKILL.md'), '# review', 'utf8');
    await fs.mkdir(siblingDir, { recursive: true });
    await fs.writeFile(path.join(siblingDir, 'keep.txt'), 'keep', 'utf8');
    await fs.symlink(siblingDir, path.join(skillsDir, 'linked-skill'));

    const conventions = { configDir: '.claude', localInstructionsFile: 'CLAUDE.md', localSettingsFile: 'settings.local.json', mcpConfigFile: '.mcp.json', skillsDir: 'skills', agentTemplatesDir: 'agents' };
    const deps: Partial<AgentConfigParityHostDeps> = {
      getDurableConfig: vi.fn(async () => makeAgent({ worktreePath: root })),
      resolveOrchestrator: vi.fn(async () => ({ id: 'claude-code', conventions })),
      withAgentTransition: async (_id, fn) => fn(),
      deleteSkill,
    };

    try {
      for (const badName of ['../outside-secret', '..\\outside-secret', 'a/b', '.', '..', 'bad.', 'bad ', '']) {
        await expect(deleteSkillForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: root }, 'agent-1', badName))
          .rejects.toThrow(AgentConfigParityError);
      }

      // Symlink skill folder must be refused and target left untouched.
      await expect(deleteSkillForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: root }, 'agent-1', 'linked-skill'))
        .rejects.toThrow(AgentConfigParityError);
      expect(await fs.readFile(path.join(siblingDir, 'keep.txt'), 'utf8')).toBe('keep');

      // Valid skill folder is deleted cleanly.
      const res = await deleteSkillForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: root }, 'agent-1', 'review');
      expect(res).toEqual({ version: 1, projectId: 'p1', agentId: 'agent-1', skillName: 'review', deleted: true });
      await expect(fs.stat(validSkill)).rejects.toThrow();
      expect(await fs.readFile(path.join(siblingDir, 'keep.txt'), 'utf8')).toBe('keep');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reads project config breakdown and redacts secret MCP config values and embedded tokens', async () => {
    const rawBreakdown: ProjectConfigBreakdown = {
      userInstructions: 'Use TOKEN=my-secret-token-123 here.',
      pluginInstructionBlocks: [
        { id: 'instructions:plugin:p-one', label: 'Instructions from p-one', value: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', provenance: { source: 'plugin', pluginId: 'p-one' } },
      ],
      allowRules: [{ id: 'allow-rule:0', label: 'Read(**)', value: 'Read(**)', provenance: { source: 'user' } }],
      denyRules: [],
      skills: [{ id: 'skill:plugin-p-one-lint', label: 'plugin-p-one-lint', value: '/proj/.clubhouse/skills/plugin-p-one-lint', provenance: { source: 'plugin', pluginId: 'p-one' } }],
      agentTemplates: [],
      mcpServers: [
        {
          id: 'mcp:plugin-p-one-srv',
          label: 'plugin-p-one-srv',
          value: JSON.stringify({ command: 'node', args: ['--api-key', 'secret-arg-val'], env: { API_TOKEN: 'secret-env-val', REGION: 'us-east' } }, null, 2),
          provenance: { source: 'plugin', pluginId: 'p-one' },
        },
      ],
      orphanedPluginIds: [],
    };
    const deps: Partial<AgentConfigParityHostDeps> = {
      getProjectConfigBreakdown: vi.fn(async () => rawBreakdown),
    };

    const result = await readProjectConfigBreakdownForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: '/proj' }, ['p-one']);
    expect(deps.getProjectConfigBreakdown).toHaveBeenCalledWith('/proj', ['p-one']);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('my-secret-token-123');
    expect(serialized).not.toContain('secret-arg-val');
    expect(serialized).not.toContain('secret-env-val');
    expect(serialized).not.toContain('dozjgNryP4J3jVmNHl0w5N');
    const parsedMcp = JSON.parse(result.breakdown.mcpServers[0].value);
    expect(parsedMcp.env.REGION).toBe('us-east');
    expect(parsedMcp.env.API_TOKEN).toBe(REDACTED);
    expect(parsedMcp.args).toEqual(['--api-key', REDACTED]);

    const redactedDirect = redactProjectConfigBreakdownForRemote(rawBreakdown);
    expect(redactedDirect.allowRules[0].label).toBe('Read(**)');
  });

  it('validates remove-plugin-injection-item ids strictly and rejects skill/template path traversal', async () => {
    for (const valid of [
      'instructions:plugin:my-plugin',
      'allow-rule:0',
      'deny-rule:12',
      'skill:plugin-my-plugin-lint',
      'agent-template:plugin-my-plugin-bot',
      'mcp:plugin-my-plugin-srv',
    ]) {
      expect(() => validateRemovalItemId(valid)).not.toThrow();
    }

    for (const invalid of [
      '',
      'unknown:foo',
      'instructions:user:foo',
      'instructions:plugin:../bad',
      'allow-rule:-1',
      'deny-rule:abc',
      'skill:../outside',
      'skill:a/b',
      'skill:..',
      'agent-template:../../etc',
      'agent-template:a\\b',
      'mcp:../bad',
    ]) {
      expect(() => validateRemovalItemId(invalid), invalid).toThrow(AgentConfigParityError);
    }

    const deps: Partial<AgentConfigParityHostDeps> = {
      getProjectConfigBreakdown: vi.fn(async () => ({
        userInstructions: '',
        pluginInstructionBlocks: [],
        allowRules: [],
        denyRules: [],
        skills: [{ id: 'skill:plugin-foo-bar', label: 'plugin-foo-bar', value: '/proj/.clubhouse/skills/plugin-foo-bar', provenance: { source: 'plugin' as const, pluginId: 'foo' } }],
        agentTemplates: [],
        mcpServers: [],
        orphanedPluginIds: [],
      })),
      removePluginInjectionItem: vi.fn(async () => true),
    };
    const removed = await removePluginInjectionItemForRemote(
      deps as AgentConfigParityHostDeps,
      { id: 'p1', path: '/proj' },
      'skill:plugin-foo-bar',
      'plugin-foo-bar',
    );
    expect(deps.removePluginInjectionItem).toHaveBeenCalledWith('/proj', 'skill:plugin-foo-bar', { expectedValue: 'plugin-foo-bar', pluginOnly: true });
    expect(removed).toEqual({ version: 1, projectId: 'p1', itemId: 'skill:plugin-foo-bar', removed: true });
  });

  it('refuses removing user-owned items with 403 not_plugin_item without invoking removePluginInjectionItem (#4861 finding 1)', async () => {
    const breakdown: ProjectConfigBreakdown = {
      userInstructions: '',
      pluginInstructionBlocks: [],
      allowRules: [],
      denyRules: [{ id: 'deny-rule:0', label: 'Bash(rm -rf *)', value: 'Bash(rm -rf *)', provenance: { source: 'user' } }],
      skills: [{ id: 'skill:user-skill', label: 'user-skill', value: '/proj/.clubhouse/skills/user-skill', provenance: { source: 'user' } }],
      agentTemplates: [],
      mcpServers: [],
      orphanedPluginIds: [],
    };
    const removePluginInjectionItem = vi.fn(async () => true);
    const deps: Partial<AgentConfigParityHostDeps> = {
      getProjectConfigBreakdown: vi.fn(async () => breakdown),
      removePluginInjectionItem,
    };

    await expect(
      removePluginInjectionItemForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: '/proj' }, 'deny-rule:0', 'Bash(rm -rf *)'),
    ).rejects.toMatchObject({ code: 'not_plugin_item', statusCode: 403 });

    await expect(
      removePluginInjectionItemForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: '/proj' }, 'skill:user-skill', 'user-skill'),
    ).rejects.toMatchObject({ code: 'not_plugin_item', statusCode: 403 });

    expect(removePluginInjectionItem).not.toHaveBeenCalled();
  });

  it('requires expectedValue and refuses stale or shifted rule indices with 409 breakdown_item_stale (#4861 finding 2)', async () => {
    const breakdown: ProjectConfigBreakdown = {
      userInstructions: '',
      pluginInstructionBlocks: [],
      allowRules: [
        { id: 'allow-rule:0', label: 'Bash(other)', value: 'Bash(other) /* plugin:p2 */', provenance: { source: 'plugin', pluginId: 'p2' } },
      ],
      denyRules: [],
      skills: [],
      agentTemplates: [],
      mcpServers: [],
      orphanedPluginIds: [],
    };
    const removePluginInjectionItem = vi.fn(async () => true);
    const deps: Partial<AgentConfigParityHostDeps> = {
      getProjectConfigBreakdown: vi.fn(async () => breakdown),
      removePluginInjectionItem,
    };

    // Missing expectedValue refused with 400.
    await expect(
      removePluginInjectionItemForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: '/proj' }, 'allow-rule:0', undefined),
    ).rejects.toMatchObject({ statusCode: 400 });

    // Stale rule at allow-rule:0 (shifted to different rule) refused with 409.
    await expect(
      removePluginInjectionItemForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: '/proj' }, 'allow-rule:0', 'Bash(orig) /* plugin:p1 */'),
    ).rejects.toMatchObject({ code: 'breakdown_item_stale', statusCode: 409 });

    // Missing item (already deleted / replayed POST) refused with 409.
    await expect(
      removePluginInjectionItemForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: '/proj' }, 'allow-rule:5', 'Bash(orig) /* plugin:p1 */'),
    ).rejects.toMatchObject({ code: 'breakdown_item_stale', statusCode: 409 });

    expect(removePluginInjectionItem).not.toHaveBeenCalled();
  });

  it('strips absolute host paths from breakdown skills and agentTemplates to project-relative paths (#4861 finding 3)', async () => {
    const projectPath = '/Users/secret-host/workspace/repo';
    const rawBreakdown: ProjectConfigBreakdown = {
      userInstructions: '',
      pluginInstructionBlocks: [],
      allowRules: [],
      denyRules: [],
      skills: [
        { id: 'skill:plugin-demo-lint', label: 'plugin-demo-lint', value: path.join(projectPath, '.clubhouse', 'skills', 'plugin-demo-lint'), provenance: { source: 'plugin', pluginId: 'demo' } },
      ],
      agentTemplates: [
        { id: 'agent-template:plugin-demo-bot', label: 'plugin-demo-bot', value: path.join(projectPath, '.clubhouse', 'agents', 'plugin-demo-bot.md'), provenance: { source: 'plugin', pluginId: 'demo' } },
      ],
      mcpServers: [],
      orphanedPluginIds: [],
    };
    const deps: Partial<AgentConfigParityHostDeps> = {
      getProjectConfigBreakdown: vi.fn(async () => rawBreakdown),
    };

    const result = await readProjectConfigBreakdownForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: projectPath }, ['demo']);
    expect(JSON.stringify(result)).not.toContain('secret-host');
    expect(result.breakdown.skills[0].value).toBe('.clubhouse/skills/plugin-demo-lint');
    expect(result.breakdown.agentTemplates[0].value).toBe('.clubhouse/agents/plugin-demo-bot.md');
  });

  it('filters global MCP servers out of the remote MCP server list (#4861 finding 4)', async () => {
    const entries: McpServerEntry[] = [
      { name: 'proj-srv', command: 'npx', args: ['-y', '@mcp/proj'], scope: 'project' },
      { name: 'global-srv', command: 'npx', args: ['-y', '@mcp/global'], scope: 'global' },
    ];
    const conventions = { configDir: '.claude', localInstructionsFile: 'CLAUDE.md', localSettingsFile: 'settings.local.json', mcpConfigFile: '.mcp.json', skillsDir: 'skills', agentTemplatesDir: 'agents' };
    const deps: Partial<AgentConfigParityHostDeps> = {
      getDurableConfig: vi.fn(async () => makeAgent({ worktreePath: '/proj/wt' })),
      resolveOrchestrator: vi.fn(async () => ({ id: 'claude-code', conventions })),
      readMcpConfig: vi.fn(async () => entries),
    };

    const result = await readMcpServersForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: '/proj' }, 'agent-1');
    expect(result.servers.map((s) => s.name)).toEqual(['proj-srv']);
    expect(result.servers.every((s) => s.scope === 'project')).toBe(true);
  });

  it('refuses deleting skills listed in the managed-skills manifest (#4861 finding 5)', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-managed-skill-'));
    const skillsDir = path.join(root, '.claude', 'skills');
    const managedSkill = path.join(skillsDir, 'managed-review');
    await fs.mkdir(managedSkill, { recursive: true });
    await fs.writeFile(path.join(managedSkill, 'SKILL.md'), '# managed', 'utf8');
    await fs.writeFile(path.join(skillsDir, '.clubhouse-managed-skills.json'), JSON.stringify({ skills: ['managed-review'] }), 'utf8');

    const conventions = { configDir: '.claude', localInstructionsFile: 'CLAUDE.md', localSettingsFile: 'settings.local.json', mcpConfigFile: '.mcp.json', skillsDir: 'skills', agentTemplatesDir: 'agents' };
    const deps: Partial<AgentConfigParityHostDeps> = {
      getDurableConfig: vi.fn(async () => makeAgent({ worktreePath: root })),
      resolveOrchestrator: vi.fn(async () => ({ id: 'claude-code', conventions })),
      withAgentTransition: async (_id, fn) => fn(),
      deleteSkill,
    };

    try {
      await expect(
        deleteSkillForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: root }, 'agent-1', 'managed-review'),
      ).rejects.toMatchObject({ code: 'managed_skill_refused', statusCode: 403 });
      expect(await fs.readFile(path.join(managedSkill, 'SKILL.md'), 'utf8')).toBe('# managed');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('checks symlink containment in configured defaultSkillsPath/defaultAgentsPath dirs and symlinked ancestors (#4667 follow-up item 1)', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-custom-subdir-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-custom-outside-'));
    const customSkills = path.join(root, '.clubhouse', 'custom-skills');
    const customAgents = path.join(root, '.clubhouse', 'custom-agents');
    await fs.mkdir(customSkills, { recursive: true });
    await fs.mkdir(customAgents, { recursive: true });
    await fs.writeFile(
      path.join(root, '.clubhouse', 'settings.json'),
      JSON.stringify({ defaultSkillsPath: 'custom-skills', defaultAgentsPath: 'custom-agents' }),
      'utf8',
    );
    await fs.symlink(outside, path.join(customSkills, 'plugin-demo-link'));
    await fs.symlink(outside, path.join(customAgents, 'plugin-demo-bot'));

    // Also test symlinked intermediate ancestor (.claude -> outside) on deleteSkillForRemote.
    const outsideClaude = path.join(outside, 'claude-dir');
    await fs.mkdir(path.join(outsideClaude, 'skills', 'review'), { recursive: true });
    await fs.symlink(outsideClaude, path.join(root, '.claude'));

    const removeMock = vi.fn(async () => true);
    const deleteMock = vi.fn(async () => undefined);
    const conventions = { configDir: '.claude', localInstructionsFile: 'CLAUDE.md', localSettingsFile: 'settings.local.json', mcpConfigFile: '.mcp.json', skillsDir: 'skills', agentTemplatesDir: 'agents' };
    const deps: Partial<AgentConfigParityHostDeps> = {
      getDurableConfig: vi.fn(async () => makeAgent({ worktreePath: root })),
      resolveOrchestrator: vi.fn(async () => ({ id: 'claude-code', conventions })),
      withAgentTransition: async (_id, fn) => fn(),
      deleteSkill: deleteMock,
      getProjectConfigBreakdown: vi.fn(async () => ({
        userInstructions: '',
        pluginInstructionBlocks: [],
        allowRules: [],
        denyRules: [],
        skills: [{ id: 'skill:plugin-demo-link', label: 'plugin-demo-link', value: path.join(customSkills, 'plugin-demo-link'), provenance: { source: 'plugin' as const, pluginId: 'demo' } }],
        agentTemplates: [{ id: 'agent-template:plugin-demo-bot', label: 'plugin-demo-bot', value: path.join(customAgents, 'plugin-demo-bot'), provenance: { source: 'plugin' as const, pluginId: 'demo' } }],
        mcpServers: [],
        orphanedPluginIds: [],
      })),
      removePluginInjectionItem: removeMock,
    };

    try {
      await expect(
        removePluginInjectionItemForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: root }, 'skill:plugin-demo-link', 'plugin-demo-link'),
      ).rejects.toMatchObject({ code: 'invalid_item_id', statusCode: 400 });

      await expect(
        removePluginInjectionItemForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: root }, 'agent-template:plugin-demo-bot', 'plugin-demo-bot'),
      ).rejects.toMatchObject({ code: 'invalid_item_id', statusCode: 400 });

      await expect(
        deleteSkillForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: root }, 'agent-1', 'review'),
      ).rejects.toMatchObject({ code: 'invalid_skill_name', statusCode: 400 });

      expect(removeMock).not.toHaveBeenCalled();
      expect(deleteMock).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('propagates EACCES errors from pre-checks instead of mapping them to 400 invalid_skill_name / invalid_item_id', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-eacces-'));
    const skillsDir = path.join(root, '.claude', 'skills');
    const sourceSkillsDir = path.join(root, '.clubhouse', 'skills');
    const sourceTemplatesDir = path.join(root, '.clubhouse', 'agent-templates');
    await fs.mkdir(skillsDir, { recursive: true });
    await fs.mkdir(sourceSkillsDir, { recursive: true });
    await fs.mkdir(sourceTemplatesDir, { recursive: true });

    const conventions = { configDir: '.claude', localInstructionsFile: 'CLAUDE.md', localSettingsFile: 'settings.local.json', mcpConfigFile: '.mcp.json', skillsDir: 'skills', agentTemplatesDir: 'agents' };
    const deleteMock = vi.fn(async () => undefined);
    const removeMock = vi.fn(async () => true);
    const deps: Partial<AgentConfigParityHostDeps> = {
      getDurableConfig: vi.fn(async () => makeAgent({ worktreePath: root })),
      resolveOrchestrator: vi.fn(async () => ({ id: 'claude-code', conventions })),
      withAgentTransition: async (_id, fn) => fn(),
      deleteSkill: deleteMock,
      getProjectConfigBreakdown: vi.fn(async () => ({
        userInstructions: '',
        pluginInstructionBlocks: [],
        allowRules: [],
        denyRules: [],
        skills: [{ id: 'skill:plugin-demo-lint', label: 'plugin-demo-lint', value: path.join(sourceSkillsDir, 'plugin-demo-lint'), provenance: { source: 'plugin' as const, pluginId: 'demo' } }],
        agentTemplates: [{ id: 'agent-template:plugin-demo-bot', label: 'plugin-demo-bot', value: path.join(sourceTemplatesDir, 'plugin-demo-bot'), provenance: { source: 'plugin' as const, pluginId: 'demo' } }],
        mcpServers: [],
        orphanedPluginIds: [],
      })),
      removePluginInjectionItem: removeMock,
    };

    const eaccesTargets = new Set([
      path.join(await fs.realpath(skillsDir), 'review'),
      path.join(await fs.realpath(sourceSkillsDir), 'plugin-demo-lint'),
      path.join(await fs.realpath(sourceTemplatesDir), 'plugin-demo-bot'),
    ]);
    const lstatMock = vi.mocked(fsp.lstat);
    lstatMock.mockImplementation((async (p: Parameters<typeof fsp.lstat>[0], opts?: Parameters<typeof fsp.lstat>[1]) => {
      if (eaccesTargets.has(String(p))) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return lstatState.real(p, opts as never);
    }) as typeof fsp.lstat);

    try {
      // EACCES during deleteSkillForRemote pre-check must not be masked as 400 invalid_skill_name.
      const deleteErr = await deleteSkillForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: root }, 'agent-1', 'review').catch((e: unknown) => e);
      expect(deleteErr).not.toBeInstanceOf(AgentConfigParityError);
      expect((deleteErr as NodeJS.ErrnoException).code).toBe('EACCES');

      // EACCES during removePluginInjectionItemForRemote pre-checks must not be masked as 400 invalid_item_id.
      const removeSkillErr = await removePluginInjectionItemForRemote(
        deps as AgentConfigParityHostDeps,
        { id: 'p1', path: root },
        'skill:plugin-demo-lint',
        'plugin-demo-lint',
      ).catch((e: unknown) => e);
      expect(removeSkillErr).not.toBeInstanceOf(AgentConfigParityError);
      expect((removeSkillErr as NodeJS.ErrnoException).code).toBe('EACCES');

      const removeTemplateErr = await removePluginInjectionItemForRemote(
        deps as AgentConfigParityHostDeps,
        { id: 'p1', path: root },
        'agent-template:plugin-demo-bot',
        'plugin-demo-bot',
      ).catch((e: unknown) => e);
      expect(removeTemplateErr).not.toBeInstanceOf(AgentConfigParityError);
      expect((removeTemplateErr as NodeJS.ErrnoException).code).toBe('EACCES');

      expect(deleteMock).not.toHaveBeenCalled();
      expect(removeMock).not.toHaveBeenCalled();
    } finally {
      lstatMock.mockImplementation(((...args: Parameters<typeof lstatState.real>) => lstatState.real(...args)) as typeof fsp.lstat);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('maps typed InvalidEntryNameError to 400 and does not misclassify plain Error messages as 400 (#4524)', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-typed-entry-err-'));
    const skillsDir = path.join(root, '.claude', 'skills');
    const sourceSkillsDir = path.join(root, '.clubhouse', 'skills');
    const sourceTemplatesDir = path.join(root, '.clubhouse', 'agent-templates');
    await fs.mkdir(skillsDir, { recursive: true });
    await fs.mkdir(sourceSkillsDir, { recursive: true });
    await fs.mkdir(sourceTemplatesDir, { recursive: true });

    const conventions = { configDir: '.claude', localInstructionsFile: 'CLAUDE.md', localSettingsFile: 'settings.local.json', mcpConfigFile: '.mcp.json', skillsDir: 'skills', agentTemplatesDir: 'agents' };
    const deleteMock = vi.fn(async () => undefined);
    const removeMock = vi.fn(async () => true);
    const deps: Partial<AgentConfigParityHostDeps> = {
      getDurableConfig: vi.fn(async () => makeAgent({ worktreePath: root })),
      resolveOrchestrator: vi.fn(async () => ({ id: 'claude-code', conventions })),
      withAgentTransition: async (_id, fn) => fn(),
      deleteSkill: deleteMock,
      getProjectConfigBreakdown: vi.fn(async () => ({
        userInstructions: '',
        pluginInstructionBlocks: [],
        allowRules: [],
        denyRules: [],
        skills: [
          { id: 'skill:CON', label: 'CON', value: path.join(sourceSkillsDir, 'CON'), provenance: { source: 'plugin' as const, pluginId: 'demo' } },
          { id: 'skill:plugin-demo-lint', label: 'plugin-demo-lint', value: path.join(sourceSkillsDir, 'plugin-demo-lint'), provenance: { source: 'plugin' as const, pluginId: 'demo' } },
        ],
        agentTemplates: [
          { id: 'agent-template:CON', label: 'CON', value: path.join(sourceTemplatesDir, 'CON'), provenance: { source: 'plugin' as const, pluginId: 'demo' } },
          { id: 'agent-template:plugin-demo-bot', label: 'plugin-demo-bot', value: path.join(sourceTemplatesDir, 'plugin-demo-bot'), provenance: { source: 'plugin' as const, pluginId: 'demo' } },
        ],
        mcpServers: [],
        orphanedPluginIds: [],
      })),
      removePluginInjectionItem: removeMock,
    };

    const lstatMock = vi.mocked(fsp.lstat);
    try {
      // Windows-reserved names pass isProviderSkillName and trigger InvalidEntryNameError in assertSafeExistingEntryTarget.
      await expect(
        deleteSkillForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: root }, 'agent-1', 'CON'),
      ).rejects.toMatchObject({ code: 'invalid_skill_name', statusCode: 400 });

      await expect(
        removePluginInjectionItemForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: root }, 'skill:CON', 'CON'),
      ).rejects.toMatchObject({ code: 'invalid_item_id', statusCode: 400 });

      await expect(
        removePluginInjectionItemForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: root }, 'agent-template:CON', 'CON'),
      ).rejects.toMatchObject({ code: 'invalid_item_id', statusCode: 400 });

      // Plain Error instances whose messages mimic validation errors must not be misclassified as 400.
      const plainErrorByPath = new Map<string, string>([
        [path.join(await fs.realpath(skillsDir), 'review'), 'Invalid skill path.'],
        [path.join(await fs.realpath(sourceSkillsDir), 'plugin-demo-lint'), 'Invalid skill name.'],
        [path.join(await fs.realpath(sourceTemplatesDir), 'plugin-demo-bot'), 'Invalid agent template path.'],
      ]);
      lstatMock.mockImplementation((async (p: Parameters<typeof fsp.lstat>[0], opts?: Parameters<typeof fsp.lstat>[1]) => {
        const msg = plainErrorByPath.get(String(p));
        if (msg) {
          throw new Error(msg);
        }
        return lstatState.real(p, opts as never);
      }) as typeof fsp.lstat);

      const deletePlainErr = await deleteSkillForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: root }, 'agent-1', 'review').catch((e: unknown) => e);
      expect(deletePlainErr).not.toBeInstanceOf(AgentConfigParityError);
      expect(deletePlainErr).toBeInstanceOf(Error);
      expect((deletePlainErr as Error).message).toBe('Invalid skill path.');

      const removeSkillPlainErr = await removePluginInjectionItemForRemote(
        deps as AgentConfigParityHostDeps,
        { id: 'p1', path: root },
        'skill:plugin-demo-lint',
        'plugin-demo-lint',
      ).catch((e: unknown) => e);
      expect(removeSkillPlainErr).not.toBeInstanceOf(AgentConfigParityError);
      expect(removeSkillPlainErr).toBeInstanceOf(Error);
      expect((removeSkillPlainErr as Error).message).toBe('Invalid skill name.');

      const removeTemplatePlainErr = await removePluginInjectionItemForRemote(
        deps as AgentConfigParityHostDeps,
        { id: 'p1', path: root },
        'agent-template:plugin-demo-bot',
        'plugin-demo-bot',
      ).catch((e: unknown) => e);
      expect(removeTemplatePlainErr).not.toBeInstanceOf(AgentConfigParityError);
      expect(removeTemplatePlainErr).toBeInstanceOf(Error);
      expect((removeTemplatePlainErr as Error).message).toBe('Invalid agent template path.');

      expect(deleteMock).not.toHaveBeenCalled();
      expect(removeMock).not.toHaveBeenCalled();
    } finally {
      lstatMock.mockImplementation(((...args: Parameters<typeof lstatState.real>) => lstatState.real(...args)) as typeof fsp.lstat);
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
