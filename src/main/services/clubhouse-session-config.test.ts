import { describe, it, expect } from 'vitest';
import {
  SESSION_CONFIG_FILES,
  hasClubhouseSessionConfig,
  isSessionConfigPath,
  sanitizeSessionConfig,
} from './clubhouse-session-config';
import {
  CLUBHOUSE_FALLBACK_AGENT_ID_ENV,
  CLUBHOUSE_FALLBACK_PORT_ENV,
  CLUBHOUSE_NONCE_ENV,
} from './clubhouse-mcp/injection';
import { buildHookCurlCommand } from '../orchestrators/shared';
import { buildAntigravityStatusHook } from '../orchestrators/antigravity/hooks';
import { ClaudeCodeProvider } from '../orchestrators/claude-code-provider';
import { CodexCliProvider } from '../orchestrators/codex-cli-provider';
import { CopilotCliProvider } from '../orchestrators/copilot-cli-provider';
import { AntigravityCliProvider } from '../orchestrators/antigravity-cli-provider';
import { getHooksConfigPath } from './config-pipeline';
import * as path from 'path';

const SYNTHETIC_VALUE = 'fixture-unit-0001-aaaa-bbbb';
const SYNTHETIC_BRIDGE = '/Applications/Clubhouse.app/Contents/Resources/app.asar.unpacked/.webpack/main/bridge/clubhouse-mcp-bridge.js';

describe('clubhouse-session-config', () => {
  it('covers every provider MCP and hooks config file', () => {
    const providers = [
      new ClaudeCodeProvider(),
      new CodexCliProvider(),
      new CopilotCliProvider(),
      new AntigravityCliProvider(),
    ];
    for (const provider of providers) {
      expect(SESSION_CONFIG_FILES).toContain(provider.conventions.mcpConfigFile);
      const hooks = getHooksConfigPath(provider, '');
      if (hooks) {
        expect(SESSION_CONFIG_FILES).toContain(hooks.split(path.sep).join('/'));
      }
    }
  });

  it('matches root and nested provider session config paths only', () => {
    expect(isSessionConfigPath('.mcp.json')).toBe(true);
    expect(isSessionConfigPath('packages/app/.mcp.json')).toBe(true);
    expect(isSessionConfigPath('.agents/mcp_config.json')).toBe(true);
    expect(isSessionConfigPath('.agents/hooks.json')).toBe(true);
    expect(isSessionConfigPath('src/app.ts')).toBe(false);
    expect(isSessionConfigPath('my.mcp.json')).toBe(false);
  });

  it('identifies session-bound config via boolean check without touching pure user files', () => {
    const appGenerated = JSON.stringify({
      mcpServers: {
        clubhouse: {
          command: 'node',
          args: [SYNTHETIC_BRIDGE],
          env: {
            [CLUBHOUSE_FALLBACK_PORT_ENV]: '49152',
            [CLUBHOUSE_FALLBACK_AGENT_ID_ENV]: 'fixture-agent',
          },
        },
      },
    });
    const userOnly = JSON.stringify({
      mcpServers: {
        clubhouse: { command: 'npx', args: ['custom-clubhouse'] },
      },
    });

    expect(hasClubhouseSessionConfig('.mcp.json', appGenerated)).toBe(true);
    expect(sanitizeSessionConfig('.mcp.json', appGenerated)).toEqual({ kind: 'omit' });
    expect(hasClubhouseSessionConfig('.mcp.json', userOnly)).toBe(false);
    expect(sanitizeSessionConfig('.mcp.json', userOnly)).toEqual({ kind: 'unchanged' });
  });

  it('strips HTTP bridge entries and literal session env values while keeping env references', () => {
    const withHttpBridge = JSON.stringify({
      mcpServers: {
        clubhouse: {
          type: 'http',
          url: 'http://127.0.0.1:49152/mcp/fixture-agent',
          headers: { 'X-Clubhouse-Nonce': SYNTHETIC_VALUE },
        },
        userWithLiteral: {
          command: 'npx',
          args: ['user-a'],
          env: { [CLUBHOUSE_NONCE_ENV]: SYNTHETIC_VALUE, CUSTOM: 'keep' },
        },
        userWithRef: {
          command: 'npx',
          args: ['user-b'],
          env: { [CLUBHOUSE_NONCE_ENV]: '${CLUBHOUSE_HOOK_NONCE}' },
        },
      },
    });

    const result = sanitizeSessionConfig('.mcp.json', withHttpBridge);
    expect(result.kind).toBe('replace');
    if (result.kind !== 'replace') return;
    expect(result.content).not.toContain(SYNTHETIC_VALUE);
    expect(JSON.parse(result.content)).toEqual({
      mcpServers: {
        userWithLiteral: {
          command: 'npx',
          args: ['user-a'],
          env: { CUSTOM: 'keep' },
        },
        userWithRef: {
          command: 'npx',
          args: ['user-b'],
          env: { [CLUBHOUSE_NONCE_ENV]: '${CLUBHOUSE_HOOK_NONCE}' },
        },
      },
    });
  });

  it('preserves user TOML [mcp_servers.clubhouse] when it is not the Clubhouse bridge', () => {
    const userToml = '[mcp_servers.clubhouse]\ncommand = "npx"\nargs = ["my-server"]\n';
    expect(sanitizeSessionConfig('.codex/config.toml', userToml)).toEqual({ kind: 'unchanged' });
  });

  it('handles Antigravity hooks and Copilot version-only hooks files', () => {
    const agyOnly = JSON.stringify({
      'clubhouse-status': buildAntigravityStatusHook('http://127.0.0.1:49152/hook'),
    });
    expect(sanitizeSessionConfig('.agents/hooks.json', agyOnly)).toEqual({ kind: 'omit' });

    const copilotMixed = JSON.stringify({
      version: 1,
      hooks: {
        preToolUse: [
          { type: 'command', bash: buildHookCurlCommand('http://127.0.0.1:49152/hook', '/preToolUse'), timeoutSec: 5 },
          { type: 'command', bash: 'echo ok', timeoutSec: 5 },
        ],
      },
    });
    const mixed = sanitizeSessionConfig('.github/hooks/hooks.json', copilotMixed);
    expect(mixed.kind).toBe('replace');
    if (mixed.kind !== 'replace') return;
    expect(JSON.parse(mixed.content)).toEqual({
      version: 1,
      hooks: { preToolUse: [{ type: 'command', bash: 'echo ok', timeoutSec: 5 }] },
    });
  });
});
