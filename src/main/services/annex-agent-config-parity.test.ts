import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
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
      removePluginInjectionItem: vi.fn(async () => true),
    };
    const removed = await removePluginInjectionItemForRemote(deps as AgentConfigParityHostDeps, { id: 'p1', path: '/proj' }, 'skill:plugin-foo-bar');
    expect(deps.removePluginInjectionItem).toHaveBeenCalledWith('/proj', 'skill:plugin-foo-bar');
    expect(removed).toEqual({ version: 1, projectId: 'p1', itemId: 'skill:plugin-foo-bar', removed: true });
  });
});
