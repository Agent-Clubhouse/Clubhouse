import { describe, expect, it } from 'vitest';
import { isValidPluginId } from './manifest-validator';
import {
  AGENT_CONFIG_PARITY_LIMITS, isRemoteMcpServersResponse, isRemoteProjectConfigBreakdownResponse,
  remoteMcpServersPath, remoteProjectConfigBreakdownPath,
  isProviderSkillName as skillName, isSafeRemoteConfigId as configId, isValidPluginId as pluginId,
} from './remote-agent-config-parity';
import { isProviderSkillName } from './remote-agent-provider-skills';
import { isSafeRemoteConfigId } from './remote-durable-config';
import type { ProjectConfigBreakdown } from './types';

const projectId = 'Project';
const agentId = 'Agent';
const server = { name: 'search', command: 'node', scope: 'project' };
const inventory = { version: 1, projectId, agentId, servers: [server] };
const item = { id: 'rule', label: 'Rule', value: 'read', provenance: { source: 'user' } } as const;
const builtIn = { ...item, provenance: { source: 'built-in' } } as const;
const plugin = { ...item, provenance: { source: 'plugin', pluginId: 'search' } } as const;
const breakdown: ProjectConfigBreakdown = {
  userInstructions: 'Instructions', pluginInstructionBlocks: [plugin], allowRules: [item], denyRules: [builtIn],
  skills: [item], agentTemplates: [builtIn], mcpServers: [plugin], orphanedPluginIds: ['old-plugin'],
};
const answer = { version: 1, projectId, breakdown };
const accepts = (patch: Record<string, unknown>) =>
  isRemoteProjectConfigBreakdownResponse({ ...answer, breakdown: { ...breakdown, ...patch } }, projectId);

describe('remote config contract', () => {
  it('shares the canonical validators and caps response bytes and plugin count', () => {
    expect(configId).toBe(isSafeRemoteConfigId);
    expect(skillName).toBe(isProviderSkillName);
    expect(pluginId).toBe(isValidPluginId);
    expect(AGENT_CONFIG_PARITY_LIMITS).toStrictEqual({ maxResponseBytes: 524_288, maxKnownPluginIds: 200 });
  });

  it('escapes each path segment and omits an empty query', () => {
    expect(remoteMcpServersPath('p/q ?', 'a#b/c')).toBe('/api/v1/projects/p%2Fq%20%3F/agents/a%23b%2Fc/mcp-servers');
    expect(remoteProjectConfigBreakdownPath('p/q ?', [])).toBe('/api/v1/projects/p%2Fq%20%3F/config-breakdown');
  });

  it('encodes known plugin ids as repeated parameters in order', () => {
    expect(remoteProjectConfigBreakdownPath('p', ['one'])).toBe('/api/v1/projects/p/config-breakdown?knownPluginId=one');
    expect(remoteProjectConfigBreakdownPath('p', ['docs + api', 'a&b=c', 'docs + api']))
      .toBe('/api/v1/projects/p/config-breakdown?knownPluginId=docs+%2B+api&knownPluginId=a%26b%3Dc&knownPluginId=docs+%2B+api');
  });
});

describe('remote MCP server inventory', () => {
  it('accepts project servers with or without arguments and environment variables', () => {
    const full = { ...server, args: ['--port', '8080'], env: { MODE: 'read' }, extra: true };
    expect(isRemoteMcpServersResponse({ ...inventory, servers: [server, full] }, projectId, agentId)).toBe(true);
    expect(isRemoteMcpServersResponse({ ...inventory, servers: [] }, projectId, agentId)).toBe(true);
  });

  it('requires a v1 server list for the exact project and agent', () => {
    for (const key of Object.keys(inventory)) {
      expect(isRemoteMcpServersResponse({ ...inventory, [key]: undefined }, projectId, agentId), key).toBe(false);
    }
    for (const patch of [
      { version: 2 }, { projectId: 'project' }, { agentId: 'agent' }, { servers: {} },
    ]) expect(isRemoteMcpServersResponse({ ...inventory, ...patch }, projectId, agentId), JSON.stringify(patch)).toBe(false);
  });

  it('checks every entry, including optional argument and environment types', () => {
    for (const key of Object.keys(server)) {
      const servers: unknown[] = [{ ...server, [key]: undefined }];
      expect(isRemoteMcpServersResponse({ ...inventory, servers }, projectId, agentId), key).toBe(false);
    }
    for (const patch of [
      { name: 1 }, { command: false }, { scope: 'global' }, { args: 'text' }, { args: ['ok', 1] },
      { env: ['text'] }, { env: { OK: 'yes', BAD: 1 } }, { args: null }, { env: null },
    ]) {
      const servers = [server, { ...server, ...patch }];
      expect(isRemoteMcpServersResponse({ ...inventory, servers }, projectId, agentId), JSON.stringify(patch)).toBe(false);
    }
  });
});

describe('remote project config breakdown', () => {
  it('accepts all three sources in a v1 breakdown for the requested project only', () => {
    expect(isRemoteProjectConfigBreakdownResponse(answer, projectId)).toBe(true);
    for (const key of Object.keys(answer)) {
      expect(isRemoteProjectConfigBreakdownResponse({ ...answer, [key]: undefined }, projectId), key).toBe(false);
    }
    expect(isRemoteProjectConfigBreakdownResponse(answer, 'project')).toBe(false);
    expect(isRemoteProjectConfigBreakdownResponse({ ...answer, version: 2 }, projectId)).toBe(false);
  });

  it('requires every breakdown field and checks instructions and orphaned ids', () => {
    for (const key of Object.keys(breakdown)) expect(accepts({ [key]: undefined }), key).toBe(false);
    expect(accepts({ userInstructions: 1 })).toBe(false);
    expect(accepts({ orphanedPluginIds: ['ok', 2] })).toBe(false);
  });

  it.each(['pluginInstructionBlocks', 'allowRules', 'denyRules', 'skills', 'agentTemplates', 'mcpServers'])(
    'requires a list of provenanced items for %s', field => {
      expect(accepts({ [field]: item })).toBe(false);
      expect(accepts({ [field]: [item, 'raw text'] })).toBe(false);
    });

  it('requires string item fields and an identified plugin for plugin contributions', () => {
    for (const key of Object.keys(item)) {
      expect(accepts({ skills: [{ ...item, [key]: undefined }] }), key).toBe(false);
    }
    for (const patch of [
      { id: 0 }, { label: false }, { value: 42 }, { provenance: { pluginId: 'search' } },
      { provenance: { source: 'plugin' } }, { provenance: { source: 'plugin', pluginId: 1 } },
      { provenance: { source: 'other', pluginId: 'search' } },
    ]) expect(accepts({ skills: [{ ...item, ...patch }] }), JSON.stringify(patch)).toBe(false);
  });
});
