import { describe, expect, it } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import { REDACTED } from '../telemetry/diag-redaction';
import {
  redactDurableConfigForRemote,
  redactMcpConfigsForRemote,
  redactMcpFlagValue,
} from './remote-durable-config-redaction';

describe('redactMcpFlagValue', () => {
  it.each(['apiKey', '-password', '--access-token', 'DB_PASS', '-pwd', '--key'])(
    'masks opaque values for %s without needing a recognizable token format',
    (flag) => {
      expect(redactMcpFlagValue(flag, 'opaque')).toBe(REDACTED);
    },
  );

  it('preserves only truly empty secrets', () => {
    expect(redactMcpFlagValue('--key', '')).toBe('');
    expect(redactMcpFlagValue('--key', ' ')).toBe(REDACTED);
  });

  it('strips at most two dashes and scrubs embedded credentials in ordinary flags', () => {
    expect(redactMcpFlagValue('---key', 'column')).toBe('column');
    expect(redactMcpFlagValue('--port', '8080')).toBe('8080');
    expect(redactMcpFlagValue('--header', 'Bearer abcdefghi / v1')).toBe('Bearer <redacted> / v1');
  });
});

describe('redactMcpConfigsForRemote', () => {
  it('preserves absent configs', () => {
    expect(redactMcpConfigsForRemote(undefined)).toBeUndefined();
  });

  it('copies each server, masks its flags and preserves non-string runtime values', () => {
    const configs = {
      docs: { '--key': 'opaque', '--port': '8080' },
      search: { token: 'private', password: 42, enabled: false },
      empty: {},
    };
    const original = structuredClone(configs);
    const clean = redactMcpConfigsForRemote(configs as unknown as DurableAgentConfig['mcpConfigs']);
    expect(clean).toStrictEqual({
      docs: { '--key': REDACTED, '--port': '8080' },
      search: { token: REDACTED, password: 42, enabled: false },
      empty: {},
    });
    expect(clean).not.toBe(configs);
    expect(clean.empty).not.toBe(configs.empty);
    expect(configs).toStrictEqual(original);
  });
});

describe('redactDurableConfigForRemote', () => {
  const base: DurableAgentConfig = {
    id: 'helper', name: 'Builder', color: 'blue', createdAt: '2026-01-01T00:00:00Z',
  };

  it('leaves absent optional fields absent on a fresh record', () => {
    const clean = redactDurableConfigForRemote(base);
    expect(clean).toStrictEqual(base);
    expect(clean).not.toBe(base);
  });

  it('leaves an absent prompt and a non-string note untouched', () => {
    const config = {
      ...base,
      handoff: { how: 'pushed', at: base.createdAt, note: 42 },
      quickAgentDefaults: { defaultModel: 'small' },
    };
    expect(redactDurableConfigForRemote(config as unknown as DurableAgentConfig)).toStrictEqual(config);
  });

  it('scrubs every command, task and nested prompt without changing saved settings', () => {
    const config: DurableAgentConfig = {
      ...base,
      mcpIds: ['docs'],
      mcpConfigs: { docs: { '--key': 'opaque', '--mode': 'read' } },
      buildCommand: 'build --token abcdef',
      testCommand: 'test password=abc',
      lintCommand: 'lint https://user:pass@example.org',
      mission: 'inspect Bearer abcdef',
      pendingTask: 'check api_key=hidden',
      handoff: { how: 'pushed', at: base.createdAt, note: 'done auth=private' },
      quickAgentDefaults: { defaultModel: 'small', systemPrompt: 'use Basic abcdefgh' },
    };
    const original = structuredClone(config);
    const clean = redactDurableConfigForRemote(config);
    expect(clean).toStrictEqual({
      ...base,
      mcpIds: ['docs'],
      mcpConfigs: { docs: { '--key': REDACTED, '--mode': 'read' } },
      buildCommand: 'build --token <redacted>',
      testCommand: 'test password=<redacted>',
      lintCommand: 'lint https://<redacted>@example.org',
      mission: 'inspect Bearer <redacted>',
      pendingTask: 'check api_key=<redacted>',
      handoff: { how: 'pushed', at: base.createdAt, note: 'done auth=<redacted>' },
      quickAgentDefaults: { defaultModel: 'small', systemPrompt: 'use Basic <redacted>' },
    });
    clean.mcpIds.push('other');
    expect(config).toStrictEqual(original);
  });
});
