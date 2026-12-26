import { describe, expect, it } from 'vitest';
import {
  DURABLE_CONFIG_LIMITS,
  REMOTE_DURABLE_CONFIG_PATCH_KEYS,
  durableConfigPath,
  isRemoteDurableConfigResponse,
  isSafeRemoteConfigId,
} from './remote-durable-config';

describe('remote durable config wire contract', () => {
  it('limits patches to the supported fields', () => {
    expect([...REMOTE_DURABLE_CONFIG_PATCH_KEYS].sort()).toEqual([
      'buildCommand', 'effort', 'lintCommand', 'mcpConfigs', 'mcpIds', 'mission',
      'quickAgentDefaults', 'sourceControlProvider', 'testCommand',
    ]);
  });

  it('keeps payload, command, tool and MCP limits aligned across peers', () => {
    expect(DURABLE_CONFIG_LIMITS).toEqual({
      maxResponseBytes: 524288,
      maxBodyBytes: 131072,
      maxIdLength: 200,
      maxCommandLength: 4096,
      maxPromptLength: 65536,
      maxModelLength: 256,
      maxMcpServers: 100,
      maxMcpFlagsPerServer: 100,
      maxMcpKeyLength: 128,
      maxMcpValueLength: 4096,
      maxAllowedTools: 200,
      maxToolLength: 512,
    });
  });

  it('accepts internal spaces and isolated dots up to the inclusive ID limit', () => {
    expect(isSafeRemoteConfigId('my project.v2')).toBe(true);
    expect(isSafeRemoteConfigId('a'.repeat(200))).toBe(true);
    expect(isSafeRemoteConfigId('a'.repeat(201))).toBe(false);
  });

  it('rejects malformed, padded, qualified and path-like IDs', () => {
    for (const id of [null, 5, '', ' a', 'b ', '.', '..', 'a..b', 'a/b', 'a\\b', 'a@host', 'a\0b', 'a\x1fb', 'a\x7fb']) {
      expect(isSafeRemoteConfigId(id), JSON.stringify(id)).toBe(false);
    }
  });

  it('encodes each path segment independently and opts in to launch settings', () => {
    const path = '/api/v1/projects/a%20%26%20b/agents/%23caf%C3%A9%3F/durable-config';
    expect(durableConfigPath('a & b', '#café?')).toBe(path);
    expect(durableConfigPath('a & b', '#café?', true)).toBe(path + '?forLaunch=1');
  });
});

describe('isRemoteDurableConfigResponse', () => {
  const config = { id: 'a', name: 'Robin', color: 'blue', createdAt: '2026-01-01' };
  const response = { version: 1, projectId: 'p', agentId: 'a', config };
  const accepts = (value: unknown) => isRemoteDurableConfigResponse(value, 'p', 'a');

  it('accepts matching v1 responses with additional config fields', () => {
    expect(accepts({ ...response, config: { ...config, mission: 'Ship' } })).toBe(true);
  });

  it('requires the requested version, project and agent at both levels', () => {
    expect(accepts({ ...response, version: '1' })).toBe(false);
    expect(accepts({ ...response, projectId: 'other' })).toBe(false);
    expect(accepts({ ...response, agentId: 'other' })).toBe(false);
    expect(accepts({ ...response, config: { ...config, id: 'other' } })).toBe(false);
  });

  it('rejects null, arrays and functions even when the required fields are present', () => {
    expect(accepts(null)).toBe(false);
    expect(accepts({ ...response, config: null })).toBe(false);
    expect(accepts(Object.assign([], response))).toBe(false);
    expect(accepts(Object.assign(() => {}, response))).toBe(false);
    expect(accepts({ ...response, config: Object.assign([], config) })).toBe(false);
    // Functions already have a string name.
    const callable = Object.assign(() => {}, { id: 'a', color: 'blue', createdAt: '2026-01-01' });
    expect(accepts({ ...response, config: callable })).toBe(false);
  });

  it.each(['name', 'color', 'createdAt'])('requires a string for config.%s', key => {
    expect(accepts({ ...response, config: { ...config, [key]: 1 } })).toBe(false);
  });
});
