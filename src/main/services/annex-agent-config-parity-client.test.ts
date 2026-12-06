import { describe, expect, it, vi } from 'vitest';
import {
  deleteRemoteSkill,
  readRemoteMcpServers,
  readRemoteProjectConfigBreakdown,
  removeRemotePluginInjectionItem,
  type AgentConfigParityTransport,
} from './annex-agent-config-parity-client';

const reply = (status: number, body: unknown): AgentConfigParityTransport =>
  vi.fn(async () => ({ status, body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) }));

describe('remote agent config parity controller client (#4667 PR 2)', () => {
  it('reads parsed MCP servers from the host route', async () => {
    const servers = [{ name: 'playwright', command: 'npx', args: ['-y', '@playwright/mcp'], scope: 'project' as const }];
    const transport = reply(200, { version: 1, projectId: 'p1', agentId: 'a1', servers });

    expect(await readRemoteMcpServers(transport, 'sat-fp', 'p1', 'a1')).toEqual(servers);
    expect(transport).toHaveBeenCalledWith('sat-fp', expect.objectContaining({
      method: 'GET',
      path: '/api/v1/projects/p1/agents/a1/mcp-servers',
    }));
  });

  it('deletes a skill on the host and refuses path traversal names before transport', async () => {
    const transport = reply(200, { version: 1, projectId: 'p1', agentId: 'a1', skillName: 'review', deleted: true });
    await deleteRemoteSkill(transport, 'sat-fp', 'p1', 'a1', 'review');
    expect(transport).toHaveBeenCalledWith('sat-fp', expect.objectContaining({
      method: 'DELETE',
      path: '/api/v1/projects/p1/agents/a1/skills/review',
    }));

    const blocked = reply(200, {});
    await expect(deleteRemoteSkill(blocked, 'sat-fp', 'p1', 'a1', '../escape')).rejects.toThrow('Invalid skill name');
    await expect(deleteRemoteSkill(blocked, 'sat-fp', 'p1', 'a1', 'a/b')).rejects.toThrow('Invalid skill name');
    expect(blocked).not.toHaveBeenCalled();
  });

  it('reads project config breakdown with knownPluginId query params', async () => {
    const breakdown = {
      userInstructions: 'hi',
      pluginInstructionBlocks: [],
      allowRules: [],
      denyRules: [],
      skills: [],
      agentTemplates: [],
      mcpServers: [],
      orphanedPluginIds: ['old-plugin'],
    };
    const transport = reply(200, { version: 1, projectId: 'p1', breakdown });

    expect(await readRemoteProjectConfigBreakdown(transport, 'sat-fp', 'p1', ['alpha', 'beta'])).toEqual(breakdown);
    expect(transport).toHaveBeenCalledWith('sat-fp', expect.objectContaining({
      method: 'GET',
      path: '/api/v1/projects/p1/config-breakdown?knownPluginId=alpha&knownPluginId=beta',
    }));
  });

  it('removes a plugin injection item with expectedValue and refuses traversal item ids before transport', async () => {
    const transport = reply(200, { version: 1, projectId: 'p1', itemId: 'skill:plugin-a-lint', removed: true });
    expect(await removeRemotePluginInjectionItem(transport, 'sat-fp', 'p1', 'skill:plugin-a-lint', 'plugin-a-lint')).toBe(true);
    expect(transport).toHaveBeenCalledWith('sat-fp', expect.objectContaining({
      method: 'POST',
      path: '/api/v1/projects/p1/config-breakdown/remove',
      body: JSON.stringify({ itemId: 'skill:plugin-a-lint', expectedValue: 'plugin-a-lint' }),
    }));

    const blocked = reply(200, {});
    await expect(removeRemotePluginInjectionItem(blocked, 'sat-fp', 'p1', 'skill:../etc', 'etc')).rejects.toThrow('Invalid item');
    await expect(removeRemotePluginInjectionItem(blocked, 'sat-fp', 'p1', 'agent-template:../etc', 'etc')).rejects.toThrow('Invalid item');
    await expect(removeRemotePluginInjectionItem(blocked, 'sat-fp', 'p1', 'allow-rule:0', '')).rejects.toThrow('Invalid expected');
    expect(blocked).not.toHaveBeenCalled();
  });

  it('refuses non-200 or malformed host replies without echoing host body', async () => {
    await expect(readRemoteMcpServers(reply(403, { error: 'SECRET_LEAK' }), 'sat-fp', 'p1', 'a1')).rejects.not.toThrow('SECRET_LEAK');
    await expect(readRemoteMcpServers(reply(200, 'bad-json'), 'sat-fp', 'p1', 'a1')).rejects.toThrow('Invalid MCP server list');
    await expect(readRemoteProjectConfigBreakdown(reply(500, { error: 'SECRET_LEAK' }), 'sat-fp', 'p1', [])).rejects.not.toThrow('SECRET_LEAK');
    await expect(removeRemotePluginInjectionItem(reply(400, { error: 'SECRET_LEAK' }), 'sat-fp', 'p1', 'allow-rule:0', 'Read(**) /* plugin:p1 */')).rejects.not.toThrow('SECRET_LEAK');
  });
});
