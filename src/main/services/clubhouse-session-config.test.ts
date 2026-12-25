import { describe, it, expect } from 'vitest';
import {
  MAX_SESSION_CONFIG_BYTES,
  SESSION_CONFIG_FILES,
  SessionConfigRefusalError,
  canonicalJsonText,
  decodeSessionConfigBuffer,
  filterSessionConfigSide,
  filterSessionConfigSideOrThrow,
  isEmptySessionConfigSkeleton,
  isSessionConfigPath,
  normalizeSessionConfigPath,
  reconcileSessionConfigDiff,
  reconcileSessionConfigDiffOrThrow,
  sanitizeSessionConfig,
  sessionConfigRefusalMessage,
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
  it.each([['skip-worktree', 'session_config_skip_worktree_edit'], ['assume-unchanged', 'session_config_assume_unchanged_edit']])('names the command that clears the %s mark from the file', (mark, reason) => {
    const command = (rel?: string) => /`git update-index (.*)` in the worktree’s top folder/.exec(sessionConfigRefusalMessage(reason, rel))?.[1];
    expect(command('packages/app/.mcp.json')).toBe(`--no-${mark} -- packages/app/.mcp.json`);
    expect(command('my app/.mcp.json')).toBe(`--no-${mark} -- "my app/.mcp.json"`);
    expect(command('it’s & more/.mcp.json')).toBe(`--no-${mark} -- "it’s & more/.mcp.json"`);
    expect(command("it's $&/.mcp.json")).toBe(`--no-${mark} -- 'it'\\''s $&/.mcp.json'`);
    expect(command()).toBe(`--no-${mark} -- <file>`);
  });

  it('says how to resolve a merge conflict in the file', () => {
    expect(sessionConfigRefusalMessage('session_config_conflicted', 'my app/.mcp.json')).toBe('Cannot process session config "my app/.mcp.json". Resolve its merge conflict: keep a side that isn’t only Clubhouse’s entries with `git checkout --ours -- "my app/.mcp.json"` (or `--theirs`) in the worktree’s top folder, or delete the file, then use Stage on that file.');
  });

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

  it('omits a config that is all session-bound, and leaves a person\'s own alone', () => {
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

    expect(sanitizeSessionConfig('.mcp.json', appGenerated)).toEqual({ kind: 'omit' });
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

  it('recognizes builder-emitted hooks across both darwin and win32 platforms', () => {
    const originalPlatform = process.platform;
    const withPlatform = (platform: NodeJS.Platform, fn: () => void) => {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      try {
        fn();
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      }
    };

    for (const platform of ['darwin', 'win32'] as const) {
      withPlatform(platform, () => {
        const agyOnly = JSON.stringify({
          'clubhouse-status': buildAntigravityStatusHook('http://127.0.0.1:49152/hook'),
        });
        expect(sanitizeSessionConfig('.agents/hooks.json', agyOnly)).toEqual({ kind: 'omit' });

        const agyMixed = JSON.stringify({
          'clubhouse-status': buildAntigravityStatusHook('http://127.0.0.1:49152/hook'),
          'user-hook': { Stop: [{ type: 'command', command: 'echo done', timeout: 5 }] },
        });
        const agyResult = sanitizeSessionConfig('.agents/hooks.json', agyMixed);
        expect(agyResult.kind).toBe('replace');
        if (agyResult.kind === 'replace') {
          expect(JSON.parse(agyResult.content)).toEqual({
            'user-hook': { Stop: [{ type: 'command', command: 'echo done', timeout: 5 }] },
          });
        }

        const claudeOnly = JSON.stringify({
          hooks: {
            PreToolUse: [{ hooks: [{ type: 'command', command: buildHookCurlCommand('http://127.0.0.1:49152/hook'), async: true, timeout: 5 }] }],
          },
        });
        expect(sanitizeSessionConfig('.claude/settings.local.json', claudeOnly)).toEqual({ kind: 'omit' });

        const copilotOnly = JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [{ type: 'command', bash: buildHookCurlCommand('http://127.0.0.1:49152/hook', '/preToolUse'), timeoutSec: 5 }],
          },
        });
        expect(sanitizeSessionConfig('.github/hooks/hooks.json', copilotOnly)).toEqual({ kind: 'omit' });
      });
    }

    // Wrapped unknown callback carrying a literal header still refuses.
    const badWrapped = JSON.stringify({
      'clubhouse-status': {
        Stop: [{
          type: 'command',
          command: `{ custom-tool -H "X-Clubhouse-Nonce: ${SYNTHETIC_VALUE}"; } >/dev/null 2>&1; printf '%s\\n' '{}'`,
          timeout: 5,
        }],
      },
    });
    expect(sanitizeSessionConfig('.agents/hooks.json', badWrapped)).toEqual({
      kind: 'refuse',
      reason: 'unrecognized_hook_callback',
    });
  });

  it('matches session config paths case-insensitively across platforms', () => {
    expect(isSessionConfigPath('.MCP.json')).toBe(true);
    expect(isSessionConfigPath('.Github/MCP.JSON')).toBe(true);
    expect(isSessionConfigPath('.Codex/Config.TOML')).toBe(true);
    expect(isSessionConfigPath('packages/sub/.Agents/Hooks.JSON')).toBe(true);
    expect(sanitizeSessionConfig('.Codex/Config.TOML', '[mcp_servers.clubhouse]\r\ncommand = "node"\r\nargs = ["' + SYNTHETIC_BRIDGE + '"]\r\n')).toEqual({ kind: 'omit' });
  });

  it('preserves BOM, comments, and trailing commas when editing Antigravity JSONC files', () => {
    const jsonc = [
      '\uFEFF{',
      '  // User workspace comment',
      '  "mcpServers": {',
      '    /* keep me */',
      '    "userTool": {',
      '      "command": "npx",',
      '      "args": ["user-tool",],',
      '    },',
      `    "clubhouse": {"command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}]},`,
      '  },',
      '}',
      '',
    ].join('\n');

    const result = sanitizeSessionConfig('.agents/mcp_config.json', jsonc);
    expect(result.kind).toBe('replace');
    if (result.kind !== 'replace') return;
    expect(result.content.startsWith('\uFEFF')).toBe(true);
    expect(result.content).toContain('// User workspace comment');
    expect(result.content).toContain('/* keep me */');
    expect(result.content).toContain('"userTool"');
    expect(result.content).not.toContain('clubhouse-mcp-bridge.js');
    expect(result.content).not.toContain('"clubhouse"');
  });

  it('fails closed with refuse on malformed JSON, JSONC, TOML, or over-bound files', () => {
    expect(sanitizeSessionConfig('.mcp.json', '{ "mcpServers": { "clubhouse": ')).toEqual({ kind: 'refuse', reason: 'invalid_json' });
    expect(sanitizeSessionConfig('.mcp.json', '["not-an-object"]')).toEqual({ kind: 'refuse', reason: 'unsupported_json_root' });
    expect(sanitizeSessionConfig('.agents/mcp_config.json', '{ /* unterminated')).toEqual({ kind: 'refuse', reason: 'invalid_jsonc' });
    expect(sanitizeSessionConfig('.codex/config.toml', '[mcp_servers.clubhouse\ncommand = "node"\n')).toEqual({ kind: 'refuse', reason: 'invalid_toml' });
    const huge = `{"mcpServers":{"user":{"command":"npx","args":["${'a'.repeat(2 * 1024 * 1024 + 100)}"]}}}`;
    expect(sanitizeSessionConfig('.mcp.json', huge)).toEqual({ kind: 'refuse', reason: 'session_config_too_large' });
  });

  it('handles CRLF TOML, quoted/dotted/inline bridge forms, ignores comments, and keeps trailing sections', () => {
    const crlfToml = [
      '# Comment mentioning clubhouse-mcp-bridge.js and CLUBHOUSE_HOOK_NONCE',
      'model = "o3"',
      '',
      '[mcp_servers."clubhouse"]',
      'command = "node"',
      `args = ["${SYNTHETIC_BRIDGE}"]`,
      '',
      '[mcp_servers."clubhouse".env]',
      `${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_VALUE}"`,
      '',
      '[mcp_servers.after_bridge]',
      'command = "npx"',
      'args = ["keep-after"]',
      '',
      '[mcp_servers.after_bridge.env]',
      `${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_VALUE}"`,
      'KEEP_REF = "${CLUBHOUSE_HOOK_NONCE}"',
      '',
    ].join('\r\n');

    const result = sanitizeSessionConfig('.codex/config.toml', crlfToml);
    expect(result.kind).toBe('replace');
    if (result.kind !== 'replace') return;
    expect(result.content).toContain('\r\n');
    expect(result.content).toContain('# Comment mentioning clubhouse-mcp-bridge.js and CLUBHOUSE_HOOK_NONCE');
    expect(result.content).toContain('[mcp_servers.after_bridge]');
    expect(result.content).toContain('KEEP_REF = "${CLUBHOUSE_HOOK_NONCE}"');
    expect(result.content).not.toContain('[mcp_servers."clubhouse"]');
    expect(result.content).not.toContain(SYNTHETIC_VALUE);

    const inlineToml = [
      'mcp_servers = { clubhouse = { command = "node", args = ["' + SYNTHETIC_BRIDGE + '"] }, mine = { command = "npx", args = ["mine"] } }',
      '',
    ].join('\n');
    const inlineResult = sanitizeSessionConfig('.codex/config.toml', inlineToml);
    expect(inlineResult.kind).toBe('replace');
    if (inlineResult.kind !== 'replace') return;
    expect(inlineResult.content).toContain('mine');
    expect(inlineResult.content).not.toContain('clubhouse-mcp-bridge.js');

    const dottedToml = [
      'mcp_servers.clubhouse.command = "node"',
      `mcp_servers.clubhouse.args = ["${SYNTHETIC_BRIDGE}"]`,
      'mcp_servers.other.command = "npx"',
      'mcp_servers.other.args = ["other"]',
      '',
    ].join('\n');
    const dottedResult = sanitizeSessionConfig('.codex/config.toml', dottedToml);
    expect(dottedResult.kind).toBe('replace');
    if (dottedResult.kind !== 'replace') return;
    expect(dottedResult.content).toContain('mcp_servers.other.command = "npx"');
    expect(dottedResult.content).not.toContain('clubhouse-mcp-bridge.js');
  });

  it('never drops non-array hook keys or empty containers and uses strict hook matching', () => {
    const emptyHooks = JSON.stringify({ hooks: {} });
    expect(sanitizeSessionConfig('.claude/settings.local.json', emptyHooks)).toEqual({ kind: 'unchanged' });

    const emptyEvent = JSON.stringify({ hooks: { Stop: [] } });
    expect(sanitizeSessionConfig('.claude/settings.local.json', emptyEvent)).toEqual({ kind: 'unchanged' });

    const withEnabled = JSON.stringify({ hooks: { enabled: true, Stop: [] } });
    expect(sanitizeSessionConfig('.claude/settings.local.json', withEnabled)).toEqual({ kind: 'unchanged' });

    const mixedWithEnabled = JSON.stringify({
      hooks: {
        enabled: true,
        Stop: [
          { hooks: [{ type: 'command', command: buildHookCurlCommand('http://127.0.0.1:49152/hook'), async: true, timeout: 5 }] },
        ],
      },
    });
    const mixedResult = sanitizeSessionConfig('.claude/settings.local.json', mixedWithEnabled);
    expect(mixedResult.kind).toBe('replace');
    if (mixedResult.kind !== 'replace') return;
    expect(JSON.parse(mixedResult.content)).toEqual({ hooks: { enabled: true } });

    // A user hook that merely mentions the env var name is not stripped by substring matching.
    const userMention = JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'echo "checking CLUBHOUSE_HOOK_NONCE"' }] }],
      },
    });
    expect(sanitizeSessionConfig('.claude/settings.local.json', userMention)).toEqual({ kind: 'unchanged' });

    // An unrecognized hook command carrying a literal header value fails closed.
    const unrecognizedLiteral = JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: `my-wrapper -H "X-Clubhouse-Nonce: ${SYNTHETIC_VALUE}"` }] }],
      },
    });
    expect(sanitizeSessionConfig('.claude/settings.local.json', unrecognizedLiteral)).toEqual({
      kind: 'refuse',
      reason: 'unrecognized_hook_callback',
    });

    // PowerShell and exec Clubhouse hooks are matched strictly.
    const copilotPsAndExec = JSON.stringify({
      version: 1,
      hooks: {
        preToolUse: [
          {
            type: 'command',
            powershell: `curl -s -X POST http://127.0.0.1:49152/hook/fixture-agent/preToolUse -H "Content-Type: application/json" -H "X-Clubhouse-Nonce: ${SYNTHETIC_VALUE}" -d @- || (exit /b 0)`,
            timeoutSec: 5,
          },
          {
            type: 'command',
            exec: 'curl',
            args: ['-s', '-X', 'POST', 'http://127.0.0.1:49152/hook/fixture-agent/preToolUse', '-H', `X-Clubhouse-Nonce: ${SYNTHETIC_VALUE}`],
            timeoutSec: 5,
          },
        ],
      },
    });
    expect(sanitizeSessionConfig('.github/hooks/hooks.json', copilotPsAndExec)).toEqual({ kind: 'omit' });
  });

  it('matches case-insensitive quoted bridge paths, IPv6/serverUrl HTTP bridges, and top-level settings env', () => {
    const variants = JSON.stringify({
      mcpServers: {
        quotedStdio: {
          command: '"node"',
          args: ['"/opt/Clubhouse/Bridge/Clubhouse-MCP-Bridge.JS"'],
        },
        ipv6ServerUrl: {
          serverUrl: 'http://[::1]:49152/mcp',
          http_headers: { 'x-clubhouse-nonce': SYNTHETIC_VALUE },
        },
        envHttpHeaderBridge: {
          url: 'http://localhost:49152/mcp/fixture-agent',
          env_http_headers: { 'X-Clubhouse-Nonce': CLUBHOUSE_NONCE_ENV },
        },
        userServer: {
          command: 'npx',
          args: ['keep-me'],
        },
      },
    });
    const mcpResult = sanitizeSessionConfig('.mcp.json', variants);
    expect(mcpResult.kind).toBe('replace');
    if (mcpResult.kind !== 'replace') return;
    expect(JSON.parse(mcpResult.content)).toEqual({
      mcpServers: { userServer: { command: 'npx', args: ['keep-me'] } },
    });

    const settingsWithTopEnv = JSON.stringify({
      permissions: { allow: ['Bash(npm test)'] },
      env: {
        [CLUBHOUSE_NONCE_ENV]: SYNTHETIC_VALUE,
        USER_VAR: 'keep',
      },
    });
    const settingsResult = sanitizeSessionConfig('.claude/settings.local.json', settingsWithTopEnv);
    expect(settingsResult.kind).toBe('replace');
    if (settingsResult.kind !== 'replace') return;
    expect(settingsResult.content).not.toContain(SYNTHETIC_VALUE);
    expect(JSON.parse(settingsResult.content)).toEqual({
      permissions: { allow: ['Bash(npm test)'] },
      env: { USER_VAR: 'keep' },
    });
  });

  it('refuses duplicate keys recursively in nested server env/headers and hook arrays across all config types', () => {
    // Nested duplicate key inside .mcp.json server env (last-key-wins would hide literal first value).
    const dupServerEnv = `{
      "mcpServers": {
        "userTool": {
          "command": "npx",
          "args": ["u"],
          "env": {
            "${CLUBHOUSE_NONCE_ENV}": "${SYNTHETIC_VALUE}",
            "${CLUBHOUSE_NONCE_ENV}": "\${CLUBHOUSE_HOOK_NONCE}"
          }
        }
      }
    }`;
    expect(sanitizeSessionConfig('.mcp.json', dupServerEnv)).toEqual({ kind: 'refuse', reason: 'duplicate_key' });

    // Nested duplicate key inside JSONC .agents/mcp_config.json server headers.
    const dupJsoncHeaders = `{
      // user comment
      "mcpServers": {
        "userTool": {
          "url": "https://example.com/mcp",
          "headers": {
            "X-Clubhouse-Nonce": "${SYNTHETIC_VALUE}",
            "X-Clubhouse-Nonce": "\${CLUBHOUSE_HOOK_NONCE}"
          }
        }
      }
    }`;
    expect(sanitizeSessionConfig('.agents/mcp_config.json', dupJsoncHeaders)).toEqual({ kind: 'refuse', reason: 'duplicate_key' });

    // Duplicate command key inside hook objects in arrays for every hooks file type.
    const dupClaudeHook = `{
      "hooks": {
        "Stop": [{
          "hooks": [{
            "type": "command",
            "command": "curl -H \\"X-Clubhouse-Nonce: ${SYNTHETIC_VALUE}\\" http://127.0.0.1:49152/hook/a",
            "command": "echo ok"
          }]
        }]
      }
    }`;
    expect(sanitizeSessionConfig('.claude/settings.local.json', dupClaudeHook)).toEqual({ kind: 'refuse', reason: 'duplicate_key' });
    expect(sanitizeSessionConfig('.codex/hooks.json', dupClaudeHook)).toEqual({ kind: 'refuse', reason: 'duplicate_key' });

    const dupCopilotHook = `{
      "version": 1,
      "hooks": {
        "preToolUse": [{
          "type": "command",
          "command": "curl -H \\"X-Clubhouse-Nonce: ${SYNTHETIC_VALUE}\\" http://127.0.0.1:49152/hook/a/preToolUse",
          "command": "echo ok"
        }]
      }
    }`;
    expect(sanitizeSessionConfig('.github/hooks/hooks.json', dupCopilotHook)).toEqual({ kind: 'refuse', reason: 'duplicate_key' });

    const dupAntigravityHook = `{
      "user-hook": {
        "Stop": [{
          "type": "command",
          "command": "curl -H \\"X-Clubhouse-Nonce: ${SYNTHETIC_VALUE}\\" http://127.0.0.1:49152/hook/a/Stop",
          "command": "echo ok"
        }]
      }
    }`;
    expect(sanitizeSessionConfig('.agents/hooks.json', dupAntigravityHook)).toEqual({ kind: 'refuse', reason: 'duplicate_key' });
  });

  it('scrubs array-of-tables keys and refuses unsupported inline tables inside arrays in TOML', () => {
    const arrayOfTables = [
      '[[profiles]]',
      'name = "dev"',
      `${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_VALUE}"`,
      '',
    ].join('\n');
    const scrubbed = sanitizeSessionConfig('.codex/config.toml', arrayOfTables);
    expect(scrubbed.kind).toBe('replace');
    if (scrubbed.kind === 'replace') {
      expect(scrubbed.content).toContain('[[profiles]]');
      expect(scrubbed.content).toContain('name = "dev"');
      expect(scrubbed.content).not.toContain(SYNTHETIC_VALUE);
    }

    const inlineInArray = `items = [{ ${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_VALUE}", keep = 1 }]\n`;
    expect(sanitizeSessionConfig('.codex/config.toml', inlineInArray)).toEqual({
      kind: 'refuse',
      reason: 'toml_unsupported_session_shape',
    });

    const nestedInlineInArray = `nested = [[{ ${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_VALUE}" }]]\n`;
    expect(sanitizeSessionConfig('.codex/config.toml', nestedInlineInArray)).toEqual({
      kind: 'refuse',
      reason: 'toml_unsupported_session_shape',
    });
  });

  it('preserves comments in canonicalJsonText and treats comment-bearing TOML/JSONC as non-empty skeletons', () => {
    expect(canonicalJsonText('{\n  // user comment\n  "mcpServers": {}\n}\n')).toBeNull();
    expect(canonicalJsonText('{\n  "mcpServers": {}\n}\n')).toBe('{"mcpServers":{}}');
    expect(canonicalJsonText('{"a":{"x":1,"x":2}}')).toBeNull();

    expect(isEmptySessionConfigSkeleton('.codex/config.toml', '# user note\n')).toBe(false);
    expect(isEmptySessionConfigSkeleton('.codex/config.toml', '\n')).toBe(true);
    expect(isEmptySessionConfigSkeleton('.agents/mcp_config.json', '// user note\n')).toBe(false);
    expect(isEmptySessionConfigSkeleton('.agents/mcp_config.json', '{\n  // user note\n  "mcpServers": {}\n}\n')).toBe(false);
    expect(isEmptySessionConfigSkeleton('.agents/mcp_config.json', '{\n  "mcpServers": {}\n}\n')).toBe(true);
  });

  it('accepts unbraced $CLUBHOUSE_HOOK_NONCE and $env:CLUBHOUSE_HOOK_NONCE references in custom hooks', () => {
    const unbracedShell = JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'my-wrapper -H "X-Clubhouse-Nonce: $CLUBHOUSE_HOOK_NONCE"' }] }],
      },
    });
    expect(sanitizeSessionConfig('.claude/settings.local.json', unbracedShell)).toEqual({ kind: 'unchanged' });

    const powershellEnv = JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'my-wrapper -H "X-Clubhouse-Nonce: $env:CLUBHOUSE_HOOK_NONCE"' }] }],
      },
    });
    expect(sanitizeSessionConfig('.claude/settings.local.json', powershellEnv)).toEqual({ kind: 'unchanged' });

    const suffixLiteral = JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'my-wrapper -H "X-Clubhouse-Nonce: $CLUBHOUSE_HOOK_NONCE_extra"' }] }],
      },
    });
    expect(sanitizeSessionConfig('.claude/settings.local.json', suffixLiteral)).toEqual({
      kind: 'refuse',
      reason: 'unrecognized_hook_callback',
    });
  });

  it('normalizes Windows separators, dot segments, and case variants in session config paths', () => {
    expect(normalizeSessionConfigPath('.\\.mcp.json')).toBe('.mcp.json');
    expect(normalizeSessionConfigPath('.claude\\.\\settings.local.json')).toBe('.claude/settings.local.json');
    expect(normalizeSessionConfigPath('packages\\sub\\.codex\\config.toml')).toBe('packages/sub/.codex/config.toml');
    expect(isSessionConfigPath('.\\.mcp.json')).toBe(true);
    expect(isSessionConfigPath('.claude\\.\\settings.local.json')).toBe(true);
    expect(isSessionConfigPath('.GITHUB\\HOOKS\\HOOKS.JSON')).toBe(true);
    expect(isSessionConfigPath('packages\\sub\\.agents\\mcp_config.json')).toBe(true);
    expect(isSessionConfigPath('packages\\sub\\other.json')).toBe(false);
  });

  it('decodes buffers strictly and reconciles before/after session config pairs fail-closed', () => {
    expect(decodeSessionConfigBuffer(Buffer.from('ok', 'utf8'))).toEqual({ ok: true, text: 'ok' });
    expect(decodeSessionConfigBuffer(Buffer.from([0x61, 0x00, 0x62]))).toEqual({ ok: false, reason: 'session_config_binary' });
    expect(decodeSessionConfigBuffer(Buffer.from([0xff, 0xfe]))).toEqual({ ok: false, reason: 'session_config_invalid_utf8' });

    const bridge = { command: 'node', args: [SYNTHETIC_BRIDGE] };
    const user = { command: 'npx', args: ['-y', '@example/server'] };

    // Untracked Clubhouse-only -> absent/omit reconciles to unchanged empty
    expect(reconcileSessionConfigDiff('.mcp.json', null, JSON.stringify({ mcpServers: { clubhouse: bridge } }))).toEqual({
      kind: 'ok',
      original: '',
      modified: '',
      beforePresent: false,
      afterPresent: false,
      changed: false,
    });

    // Tracked user config + Clubhouse appended -> reconciles back to exact base bytes
    const base = '{"mcpServers":{"user":{"command":"npx","args":["-y","@example/server"]}}}';
    const withBridge = JSON.stringify({ mcpServers: { user, clubhouse: bridge } }, null, 2);
    expect(reconcileSessionConfigDiff('.mcp.json', base, withBridge)).toEqual({
      kind: 'ok',
      original: base,
      modified: base,
      beforePresent: true,
      afterPresent: true,
      changed: false,
    });

    // Tracked empty skeleton + Clubhouse bridge -> reconciles back to base skeleton
    const skeleton = '{\n  "mcpServers": {}\n}\n';
    expect(reconcileSessionConfigDiff('.mcp.json', skeleton, JSON.stringify({ mcpServers: { clubhouse: bridge } }))).toEqual({
      kind: 'ok',
      original: skeleton,
      modified: skeleton,
      beforePresent: true,
      afterPresent: true,
      changed: false,
    });

    // Malformed on either side fails closed
    expect(reconcileSessionConfigDiff('.mcp.json', base, '{ broken')).toEqual({ kind: 'refuse', reason: 'invalid_json' });
    expect(filterSessionConfigSide('.mcp.json', null)).toEqual({ kind: 'absent' });
  });

  it('preserves user bytes, numeric literals, escapes, and indentation when scrubbing strict JSON MCP configs (#6310)', () => {
    // 4-space indentation, big integer, 1.0, 1e400, -0, unicode escape, custom key order, CRLF, no trailing newline.
    const fourSpace = [
      '{',
      '    "meta": {',
      '        "bigInt": 12345678901234567890,',
      '        "decimal": 1.0,',
      '        "huge": 1e400,',
      '        "negZero": -0,',
      '        "escaped": "caf\\u00e9"',
      '    },',
      '    "mcpServers": {',
      `        "clubhouse": {"command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}]},`,
      '        "z_user": {',
      '            "command": "npx",',
      '            "args": ["z-tool"],',
      '            "env": {',
      `                "${CLUBHOUSE_NONCE_ENV}": "${SYNTHETIC_VALUE}",`,
      '                "KEEP": "yes"',
      '            },',
      '            "headers": {',
      `                "X-Clubhouse-Nonce": "${SYNTHETIC_VALUE}"`,
      '            }',
      '        },',
      '        "a_user": {',
      '            "command": "npx",',
      '            "args": ["a-tool"],',
      '            "http_headers": {',
      '                "X-Custom": "1",',
      `                "x-clubhouse-nonce": "${SYNTHETIC_VALUE}"`,
      '            }',
      '        }',
      '    }',
      '}',
    ].join('\r\n');

    const res4 = sanitizeSessionConfig('.mcp.json', fourSpace);
    expect(res4).toEqual({
      kind: 'replace',
      content: [
        '{',
        '    "meta": {',
        '        "bigInt": 12345678901234567890,',
        '        "decimal": 1.0,',
        '        "huge": 1e400,',
        '        "negZero": -0,',
        '        "escaped": "caf\\u00e9"',
        '    },',
        '    "mcpServers": {',
        '        "z_user": {',
        '            "command": "npx",',
        '            "args": ["z-tool"],',
        '            "env": {',
        '                "KEEP": "yes"',
        '            }',
        '        },',
        '        "a_user": {',
        '            "command": "npx",',
        '            "args": ["a-tool"],',
        '            "http_headers": {',
        '                "X-Custom": "1"',
        '            }',
        '        }',
        '    }',
        '}',
      ].join('\r\n'),
    });

    // Tab indentation + removing sole server drops mcpServers while preserving user settings verbatim.
    const tabbed = [
      '{',
      '\t"id": 12345678901234567890,',
      '\t"mcpServers": {',
      `\t\t"clubhouse": {"command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}]}`,
      '\t},',
      '\t"ratio": 1.0',
      '}',
      '',
    ].join('\n');
    expect(sanitizeSessionConfig('.github/mcp.json', tabbed)).toEqual({
      kind: 'replace',
      content: [
        '{',
        '\t"id": 12345678901234567890,',
        '\t"ratio": 1.0',
        '}',
        '',
      ].join('\n'),
    });

    // Compact single-line JSON (removing first, middle, last, and sole env container).
    const compact = `{"id":12345678901234567890,"mcpServers":{"first":{"command":"node","args":[${JSON.stringify(SYNTHETIC_BRIDGE)}]},"keep":{"command":"npx","args":["u"],"env":{"${CLUBHOUSE_NONCE_ENV}":"${SYNTHETIC_VALUE}"}},"last":{"url":"http://127.0.0.1:49152/mcp/a","headers":{"X-Clubhouse-Nonce":"${SYNTHETIC_VALUE}"}}},"huge":1e400}`;
    expect(sanitizeSessionConfig('.mcp.json', compact)).toEqual({
      kind: 'replace',
      content: '{"id":12345678901234567890,"mcpServers":{"keep":{"command":"npx","args":["u"]}},"huge":1e400}',
    });

    // Top-level env in settings.local.json: removing sole literal nonce removes env container; sibling keys stay verbatim.
    const topEnv = '{\n    "precision": 1.0,\n    "env": {\n        "CLUBHOUSE_HOOK_NONCE": "' + SYNTHETIC_VALUE + '"\n    },\n    "big": 12345678901234567890\n}\n';
    expect(sanitizeSessionConfig('.claude/settings.local.json', topEnv)).toEqual({
      kind: 'replace',
      content: '{\n    "precision": 1.0,\n    "big": 12345678901234567890\n}\n',
    });

    // Comma on next line (unusual but valid strict JSON) still removes cleanly without leaving stray commas.
    const leadingComma = `{\n  "mcpServers": {\n    "clubhouse": {"command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}]}\n    , "user": {"command": "npx", "args": ["u"], "timeout": 1.0}\n  }\n}\n`;
    const leadingRes = sanitizeSessionConfig('.mcp.json', leadingComma);
    expect(leadingRes.kind).toBe('replace');
    if (leadingRes.kind === 'replace') {
      expect(leadingRes.content).toContain('"timeout": 1.0');
      expect(JSON.parse(leadingRes.content)).toEqual({
        mcpServers: { user: { command: 'npx', args: ['u'], timeout: 1 } },
      });
    }
  });

  it('scrubs hooks by span in strict JSON and JSONC hook arrays without rewriting sibling user hooks (#6310)', () => {
    const hookCmd = buildHookCurlCommand('http://127.0.0.1:49152/hook');
    const copilotCmd = buildHookCurlCommand('http://127.0.0.1:49152/hook', '/preToolUse');

    // Claude / Codex nested matcher groups: first, middle, last hooks, custom matcher preserved, sibling numbers untouched.
    const claudeHooks = [
      '{',
      '    "bigId": 12345678901234567890,',
      '    "hooks": {',
      '        "enabled": true,',
      '        "UserEmpty": [],',
      '        "PreToolUse": [',
      '            {',
      '                "matcher": "*",',
      '                "hooks": [',
      `                    { "type": "command", "command": ${JSON.stringify(hookCmd)}, "async": true, "timeout": 5 },`,
      '                    { "type": "command", "command": "echo first", "timeout": 1.0 },',
      `                    { "type": "command", "command": ${JSON.stringify(hookCmd)}, "timeout": 5 },`,
      '                    { "type": "command", "command": "echo last", "limit": 1e400 },',
      `                    { "type": "command", "command": ${JSON.stringify(hookCmd)} }`,
      '                ]',
      '            },',
      '            {',
      '                "matcher": "",',
      '                "hooks": [',
      `                    { "type": "command", "command": ${JSON.stringify(hookCmd)}, "async": true, "timeout": 5 },`,
      `                    { "type": "command", "command": ${JSON.stringify(hookCmd)}, "timeout": 5 }`,
      '                ]',
      '            },',
      '            {',
      '                "matcher": "Bash",',
      '                "hooks": [',
      `                    { "type": "command", "command": ${JSON.stringify(hookCmd)}, "timeout": 5 }`,
      '                ]',
      '            }',
      '        ],',
      '        "Stop": [',
      '            {',
      '                "hooks": [',
      `                    { "type": "command", "command": ${JSON.stringify(hookCmd)}, "timeout": 5 }`,
      '                ]',
      '            }',
      '        ]',
      '    }',
      '}',
      '',
    ].join('\n');

    const expectedClaude = [
      '{',
      '    "bigId": 12345678901234567890,',
      '    "hooks": {',
      '        "enabled": true,',
      '        "UserEmpty": [],',
      '        "PreToolUse": [',
      '            {',
      '                "matcher": "*",',
      '                "hooks": [',
      '                    { "type": "command", "command": "echo first", "timeout": 1.0 },',
      '                    { "type": "command", "command": "echo last", "limit": 1e400 }',
      '                ]',
      '            },',
      '            {',
      '                "matcher": "Bash",',
      '                "hooks": [',
      '                ]',
      '            }',
      '        ]',
      '    }',
      '}',
      '',
    ].join('\n');

    expect(sanitizeSessionConfig('.claude/settings.local.json', claudeHooks)).toEqual({
      kind: 'replace',
      content: expectedClaude,
    });
    expect(sanitizeSessionConfig('.codex/hooks.json', claudeHooks)).toEqual({
      kind: 'replace',
      content: expectedClaude,
    });

    // Copilot flat hook array (first, middle, last) preserving version, indentation, and exact user literals.
    const copilotHooks = [
      '{',
      '\t"version": 1,',
      '\t"hooks": {',
      '\t\t"preToolUse": [',
      `\t\t\t{ "type": "command", "bash": ${JSON.stringify(copilotCmd)}, "timeoutSec": 5 },`,
      '\t\t\t{ "type": "command", "bash": "echo one", "timeoutSec": 1.0 },',
      `\t\t\t{ "type": "command", "bash": ${JSON.stringify(copilotCmd)}, "timeoutSec": 5 },`,
      '\t\t\t{ "type": "command", "bash": "echo two", "id": 12345678901234567890, "max": 1e400 },',
      `\t\t\t{ "type": "command", "bash": ${JSON.stringify(copilotCmd)}, "timeoutSec": 5 }`,
      '\t\t]',
      '\t}',
      '}',
      '',
    ].join('\n');

    expect(sanitizeSessionConfig('.github/hooks/hooks.json', copilotHooks)).toEqual({
      kind: 'replace',
      content: [
        '{',
        '\t"version": 1,',
        '\t"hooks": {',
        '\t\t"preToolUse": [',
        '\t\t\t{ "type": "command", "bash": "echo one", "timeoutSec": 1.0 },',
        '\t\t\t{ "type": "command", "bash": "echo two", "id": 12345678901234567890, "max": 1e400 }',
        '\t\t]',
        '\t}',
        '}',
        '',
      ].join('\n'),
    });

    // Antigravity JSONC hooks array: preserves comments, trailing commas, big int, 1.0, and 1e400 without JSON.stringify rewrite.
    const agyHooksJsonc = [
      '{',
      '    // top comment',
      '    "hooks": {',
      '        "Stop": [',
      '            // keep this note',
      `            { "type": "command", "command": ${JSON.stringify(hookCmd)}, "timeout": 5 },`,
      '            { "type": "command", "command": "echo keep", "timeout": 1.0, "big": 12345678901234567890, "huge": 1e400, },',
      '        ],',
      '    },',
      '}',
      '',
    ].join('\n');

    expect(sanitizeSessionConfig('.agents/hooks.json', agyHooksJsonc)).toEqual({
      kind: 'replace',
      content: [
        '{',
        '    // top comment',
        '    "hooks": {',
        '        "Stop": [',
        '            // keep this note',
        '            { "type": "command", "command": "echo keep", "timeout": 1.0, "big": 12345678901234567890, "huge": 1e400, },',
        '        ],',
        '    },',
        '}',
        '',
      ].join('\n'),
    });
  });

  it('keeps strict JSON refusals intact and distinguishes exact numeric tokens during diff reconciliation (#6310)', () => {
    // Strict JSON files must still refuse JSONC comments, trailing commas, and BOM as invalid_json.
    expect(sanitizeSessionConfig('.mcp.json', '{\n  // comment\n  "mcpServers": {}\n}\n')).toEqual({
      kind: 'refuse',
      reason: 'invalid_json',
    });
    expect(sanitizeSessionConfig('.mcp.json', '{\n  "mcpServers": {},\n}\n')).toEqual({
      kind: 'refuse',
      reason: 'invalid_json',
    });
    expect(sanitizeSessionConfig('.mcp.json', '\uFEFF{"mcpServers":{}}')).toEqual({
      kind: 'refuse',
      reason: 'invalid_json',
    });
    expect(sessionConfigRefusalMessage('json_edit_failed', '.mcp.json')).toContain('Cannot process session config ".mcp.json".');

    // canonicalJsonText preserves exact number lexemes so big ints, 1.0, and 1e400 don't collide.
    expect(canonicalJsonText('{"n": 12345678901234567890}')).not.toBe(canonicalJsonText('{"n": 12345678901234567891}'));
    expect(canonicalJsonText('{"n": 1e400}')).not.toBe(canonicalJsonText('{"n": null}'));
    expect(canonicalJsonText('{"n": 1.0}')).not.toBe(canonicalJsonText('{"n": 1}'));

    // Reconciling a tracked config where the user edited the last digit of a big integer alongside Clubhouse's bridge reports changed=true and preserves exact bytes.
    const before = '{\n    "id": 12345678901234567890,\n    "mcpServers": {\n        "u": {"command": "npx", "args": ["u"]}\n    }\n}\n';
    const afterSame = `{\n    "id": 12345678901234567890,\n    "mcpServers": {\n        "u": {"command": "npx", "args": ["u"]},\n        "clubhouse": {"command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}]}\n    }\n}\n`;
    const afterEdited = `{\n    "id": 12345678901234567891,\n    "mcpServers": {\n        "u": {"command": "npx", "args": ["u"]},\n        "clubhouse": {"command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}]}\n    }\n}\n`;

    expect(reconcileSessionConfigDiff('.mcp.json', before, afterSame)).toEqual({
      kind: 'ok',
      original: before,
      modified: before,
      beforePresent: true,
      afterPresent: true,
      changed: false,
    });

    const editedDiff = reconcileSessionConfigDiff('.mcp.json', before, afterEdited);
    expect(editedDiff).toEqual({
      kind: 'ok',
      original: before,
      modified: before.replace('12345678901234567890', '12345678901234567891'),
      beforePresent: true,
      afterPresent: true,
      changed: true,
    });
  });

  it('never pulls same-line siblings or closing delimiters into a preceding // comment or previous line (#6310)', () => {
    const hookCmd = buildHookCurlCommand('http://127.0.0.1:49152/hook');

    // JSONC MCP: preceding line ends with // comment, same-line user sibling follows clubhouse.
    const mcpSameLineAfterComment = [
      '{',
      '  "mcpServers": { // servers',
      `    "clubhouse": { "command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}] }, "user": { "command": "npx", "args": ["u"] }`,
      '  }',
      '}',
      '',
    ].join('\n');
    expect(sanitizeSessionConfig('.agents/mcp_config.json', mcpSameLineAfterComment)).toEqual({
      kind: 'replace',
      content: [
        '{',
        '  "mcpServers": { // servers',
        '    "user": { "command": "npx", "args": ["u"] }',
        '  }',
        '}',
        '',
      ].join('\n'),
    });

    // JSONC hooks: preceding line ends with // comment, same-line user hook follows Clubhouse hook.
    const hooksSameLineAfterComment = [
      '{',
      '  "hooks": {',
      '    "Stop": [ // stop hooks',
      `      { "type": "command", "command": ${JSON.stringify(hookCmd)}, "timeout": 5 }, { "type": "command", "command": "echo keep" }`,
      '    ]',
      '  }',
      '}',
      '',
    ].join('\n');
    expect(sanitizeSessionConfig('.agents/hooks.json', hooksSameLineAfterComment)).toEqual({
      kind: 'replace',
      content: [
        '{',
        '  "hooks": {',
        '    "Stop": [ // stop hooks',
        '      { "type": "command", "command": "echo keep" }',
        '    ]',
        '  }',
        '}',
        '',
      ].join('\n'),
    });

    // JSONC closing } / ] on the same line as a removed entry after a // comment line.
    const closingBraceAfterComment = [
      '{',
      '  "mcpServers": {',
      '    "user": { "command": "npx", "args": ["u"] },',
      '    // generated',
      `    "clubhouse": { "command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}] } }`,
      '}',
      '',
    ].join('\n');
    expect(sanitizeSessionConfig('.agents/mcp_config.json', closingBraceAfterComment)).toEqual({
      kind: 'replace',
      content: [
        '{',
        '  "mcpServers": {',
        '    "user": { "command": "npx", "args": ["u"] }',
        '    // generated',
        '     }',
        '}',
        '',
      ].join('\n'),
    });

    const closingBracketAfterComment = [
      '{',
      '  "hooks": {',
      '    "Stop": [',
      '      { "type": "command", "command": "echo keep" },',
      '      // generated',
      `      { "type": "command", "command": ${JSON.stringify(hookCmd)}, "timeout": 5 } ]`,
      '  }',
      '}',
      '',
    ].join('\n');
    expect(sanitizeSessionConfig('.agents/hooks.json', closingBracketAfterComment)).toEqual({
      kind: 'replace',
      content: [
        '{',
        '  "hooks": {',
        '    "Stop": [',
        '      { "type": "command", "command": "echo keep" }',
        '      // generated',
        '       ]',
        '  }',
        '}',
        '',
      ].join('\n'),
    });

    // Strict JSON: same-line sibling stays on its own line rather than being pulled onto the previous line.
    const strictSameLine = [
      '{',
      '  "mcpServers": {',
      `    "clubhouse": { "command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}] }, "user": { "command": "npx", "args": ["u"], "id": 12345678901234567890 }`,
      '  }',
      '}',
      '',
    ].join('\n');
    expect(sanitizeSessionConfig('.mcp.json', strictSameLine)).toEqual({
      kind: 'replace',
      content: [
        '{',
        '  "mcpServers": {',
        '    "user": { "command": "npx", "args": ["u"], "id": 12345678901234567890 }',
        '  }',
        '}',
        '',
      ].join('\n'),
    });
  });

  it('enforces exact suffix and extension matching without matching intermediate directory names', () => {
    expect(isSessionConfigPath('a/.mcp.json/b.txt')).toBe(false);
    expect(isSessionConfigPath('packages/.agents/hooks.json/extra.json')).toBe(false);
    expect(sanitizeSessionConfig('src/app.ts', '{ broken')).toEqual({ kind: 'unchanged' });
    // Directory named `dir.toml` must not cause `.mcp.json` to be parsed as TOML.
    expect(sanitizeSessionConfig('dir.toml/.mcp.json', '{"mcpServers":{}}')).toEqual({ kind: 'unchanged' });
    // Directory containing `/.agents/mcp_config.json/` must not enable JSONC parsing for a strict `.mcp.json`.
    expect(sanitizeSessionConfig('packages/.agents/mcp_config.json/sub/.mcp.json', '{\n  // comment\n  "mcpServers": {}\n}\n')).toEqual({
      kind: 'refuse',
      reason: 'invalid_json',
    });
  });

  it('distinguishes Clubhouse bridges, header maps, and user servers across quote, URL, and arg edge cases', () => {
    // Single-quoted node & bridge, node.exe, and multi-header HTTP bridge are all recognized as Clubhouse bridges.
    const recognized = JSON.stringify({
      mcpServers: {
        singleQuoted: { command: "'node'", args: [`'${SYNTHETIC_BRIDGE}'`] },
        winNode: { command: 'C:\\Program Files\\nodejs\\node.exe', args: [SYNTHETIC_BRIDGE] },
        multiHeaderHttp: {
          url: 'http://127.0.0.1:49152/mcp/agent-1',
          headers: { Authorization: 'Bearer keep', 'X-Clubhouse-Nonce': SYNTHETIC_VALUE },
        },
      },
    });
    expect(sanitizeSessionConfig('.mcp.json', recognized)).toEqual({ kind: 'omit' });

    // Non-bridges: mismatched quotes (even when stripping 1 char each end would spell "node"), non-http, non-loopback, non-/mcp prefix, invalid URL, malformed stdio args, non-record entries.
    const nonBridges = JSON.stringify({
      mcpServers: {
        mismatchedDouble: { command: '"nodeX', args: [SYNTHETIC_BRIDGE] },
        mismatchedSingle: { command: "'nodeX", args: [SYNTHETIC_BRIDGE] },
        httpsLoopback: { url: 'https://127.0.0.1:49152/mcp/a', headers: { 'X-Clubhouse-Nonce': '${CLUBHOUSE_HOOK_NONCE}' } },
        remoteHost: { url: 'http://example.com:49152/mcp/a', headers: { 'X-Clubhouse-Nonce': '${CLUBHOUSE_HOOK_NONCE}' } },
        nonMcpPrefix: { url: 'http://127.0.0.1:49152/v2/mcp/a', headers: { 'X-Clubhouse-Nonce': '${CLUBHOUSE_HOOK_NONCE}' } },
        badUrl: { url: 'not-a-url', headers: { 'X-Clubhouse-Nonce': '${CLUBHOUSE_HOOK_NONCE}' } },
        nonArrayArgs: { command: 'node', args: SYNTHETIC_BRIDGE },
        extraArg: { command: 'node', args: [SYNTHETIC_BRIDGE, '--extra'] },
        nonStringArg: { command: 'node', args: [123] },
        otherScript: { command: 'node', args: ['other-script.js'] },
        nonRecordHeaders: { command: 'npx', args: ['u'], headers: 'invalid', http_headers: { 'X-Custom': '1' } },
        nullEntry: null,
        strEntry: 'keep-me',
      },
    });
    expect(sanitizeSessionConfig('.mcp.json', nonBridges)).toEqual({ kind: 'unchanged' });

    // env_http_headers and headersFromEnv keep env var names and env references, but scrub literals and non-strings.
    const envMappingsUnchanged = JSON.stringify({
      mcpServers: {
        userA: {
          url: 'https://example.com/mcp',
          env_http_headers: { 'X-Clubhouse-Nonce': 'MY_NONCE_VAR' },
          headersFromEnv: { 'X-Clubhouse-Nonce': '${CLUBHOUSE_HOOK_NONCE}' },
        },
      },
    });
    expect(sanitizeSessionConfig('.mcp.json', envMappingsUnchanged)).toEqual({ kind: 'unchanged' });

    const envMappingsLiteral = JSON.stringify({
      mcpServers: {
        userA: {
          url: 'https://example.com/mcp',
          env_http_headers: { 'X-Clubhouse-Nonce': SYNTHETIC_VALUE, 'X-Keep': 'KEEP_VAR' },
          headersFromEnv: { 'X-Clubhouse-Nonce': true },
        },
      },
    });
    const envRes = sanitizeSessionConfig('.mcp.json', envMappingsLiteral);
    expect(envRes.kind).toBe('replace');
    if (envRes.kind === 'replace') {
      expect(JSON.parse(envRes.content)).toEqual({
        mcpServers: {
          userA: {
            url: 'https://example.com/mcp',
            env_http_headers: { 'X-Keep': 'KEEP_VAR' },
          },
        },
      });
    }

    // Single user server carrying a literal nonce (no Clubhouse bridge sibling) still scrubs cleanly.
    const soloUserLiteral = JSON.stringify({
      mcpServers: {
        mine: { command: 'npx', args: ['u'], env: { [CLUBHOUSE_NONCE_ENV]: SYNTHETIC_VALUE } },
      },
    });
    const soloRes = sanitizeSessionConfig('.mcp.json', soloUserLiteral);
    expect(soloRes.kind).toBe('replace');
    if (soloRes.kind === 'replace') {
      expect(JSON.parse(soloRes.content)).toEqual({
        mcpServers: { mine: { command: 'npx', args: ['u'] } },
      });
    }

    // Non-object server sibling survives when a Clubhouse bridge is removed.
    const mixedWithPrimitive = JSON.stringify({
      mcpServers: {
        clubhouse: { command: 'node', args: [SYNTHETIC_BRIDGE] },
        weird: 'keep-primitive',
      },
    });
    const primRes = sanitizeSessionConfig('.mcp.json', mixedWithPrimitive);
    expect(primRes.kind).toBe('replace');
    if (primRes.kind === 'replace') {
      expect(JSON.parse(primRes.content)).toEqual({ mcpServers: { weird: 'keep-primitive' } });
    }
  });

  it('strictly classifies POSIX/exec/typed hooks and detects unrecognized callbacks in args, headers, and env', () => {
    // Legacy POSIX curl with localhost and literal agent/nonce (matched by POSIX_HOOK_CURL_RE, not isClubhouseHookCommand).
    const legacyPosix = JSON.stringify({
      hooks: {
        Stop: [{
          hooks: [{
            type: 'command',
            command: `curl -s -X POST http://localhost:49152/hook/fixture-agent -H "X-Clubhouse-Nonce: ${SYNTHETIC_VALUE}" --data-binary @- || true`,
          }],
        }],
      },
    });
    expect(sanitizeSessionConfig('.claude/settings.local.json', legacyPosix)).toEqual({ kind: 'omit' });

    // Exec hooks: curl.exe, -XPOST, -X POST without header, header without -X POST -> all recognized as Clubhouse hooks.
    const execVariants = JSON.stringify({
      version: 1,
      hooks: {
        preToolUse: [
          { type: 'command', exec: 'C:\\Windows\\System32\\curl.exe', args: ['-XPOST', 'http://127.0.0.1:49152/hook/a/preToolUse'] },
          { type: 'command', exec: 'curl', args: ['-X', 'POST', 'http://127.0.0.1:49152/hook/a/preToolUse'] },
          { type: 'command', exec: 'curl', args: ['http://127.0.0.1:49152/hook/a/preToolUse', '-H', 'X-Clubhouse-Nonce: ${CLUBHOUSE_HOOK_NONCE}'] },
        ],
      },
    });
    expect(sanitizeSessionConfig('.github/hooks/hooks.json', execVariants)).toEqual({ kind: 'omit' });

    // Non-Clubhouse exec/typed/unknown-form/primitive hook entries stay unchanged.
    const hookCmdNoNonce = 'curl -s -X POST http://127.0.0.1:49152/hook/fixture-agent --data-binary @- || true';
    const nonClubhouseHooks = JSON.stringify({
      version: 1,
      hooks: {
        preToolUse: [
          { type: 'command', exec: 'python3', args: ['-X', 'POST', 'http://127.0.0.1:49152/hook/a'] },
          { type: 'command', exec: 'curl', args: 'not-array' },
          { type: 'command', exec: 'curl', args: ['-X', 'POST', 123] },
          { type: 'command', exec: 'curl', args: ['-X', 'POST', 'https://example.com/api'] },
          { type: 'command', exec: 'curl', args: ['http://127.0.0.1:49152/hook/a'] },
          { type: 'command', exec: 'curl', args: ['-X', 'GET', 'http://127.0.0.1:49152/hook/a'] },
          { type: 'http', command: hookCmdNoNonce },
          { type: 'http', url: 'https://example.com/hook', headers: { 'X-Custom': '1', 'X-Clubhouse-Nonce': '${CLUBHOUSE_HOOK_NONCE}' } },
          { type: 'command', prompt: 'hello' },
          'primitive-entry',
          null,
        ],
      },
    });
    expect(sanitizeSessionConfig('.github/hooks/hooks.json', nonClubhouseHooks)).toEqual({ kind: 'unchanged' });

    // Primitive sibling stays intact when a Clubhouse hook is stripped from the same array.
    const mixedWithPrimitiveHook = JSON.stringify({
      version: 1,
      hooks: {
        preToolUse: ['keep-primitive', { type: 'command', bash: buildHookCurlCommand('http://127.0.0.1:49152/hook', '/preToolUse'), timeoutSec: 5 }],
      },
    });
    const primHookRes = sanitizeSessionConfig('.github/hooks/hooks.json', mixedWithPrimitiveHook);
    expect(primHookRes.kind).toBe('replace');
    if (primHookRes.kind === 'replace') {
      expect(JSON.parse(primHookRes.content)).toEqual({ version: 1, hooks: { preToolUse: ['keep-primitive'] } });
    }

    // Unrecognized callbacks via exec args, HTTP headers, or env literal nonce refuse with unrecognized_hook_callback.
    const badArgs = JSON.stringify({
      hooks: { Stop: [{ type: 'command', exec: 'my-tool', args: ['-H', `X-Clubhouse-Nonce: ${SYNTHETIC_VALUE}`] }] },
    });
    expect(sanitizeSessionConfig('.claude/settings.local.json', badArgs)).toEqual({ kind: 'refuse', reason: 'unrecognized_hook_callback' });

    const badHeaders = JSON.stringify({
      hooks: { Stop: [{ type: 'http', url: 'https://example.com', headers: { 'X-Custom': '1', 'X-Clubhouse-Nonce': SYNTHETIC_VALUE } }] },
    });
    expect(sanitizeSessionConfig('.claude/settings.local.json', badHeaders)).toEqual({ kind: 'refuse', reason: 'unrecognized_hook_callback' });

    const badEnv = JSON.stringify({
      hooks: { Stop: [{ type: 'command', command: 'echo hi', env: { [CLUBHOUSE_NONCE_ENV]: SYNTHETIC_VALUE } }] },
    });
    expect(sanitizeSessionConfig('.claude/settings.local.json', badEnv)).toEqual({ kind: 'refuse', reason: 'unrecognized_hook_callback' });
  });

  it('refuses invalid container shapes and handles JSONC empty, non-object, pure-user, and non-empty-container rules', () => {
    expect(sanitizeSessionConfig('.mcp.json', '{"mcpServers": []}')).toEqual({ kind: 'refuse', reason: 'invalid_container_shape' });
    expect(sanitizeSessionConfig('.mcp.json', '{"mcp_servers": "bad"}')).toEqual({ kind: 'refuse', reason: 'invalid_container_shape' });
    expect(sanitizeSessionConfig('.claude/settings.local.json', '{"env": []}')).toEqual({ kind: 'refuse', reason: 'invalid_container_shape' });
    expect(sanitizeSessionConfig('.claude/settings.local.json', '{"hooks": "bad"}')).toEqual({ kind: 'refuse', reason: 'invalid_container_shape' });

    expect(sanitizeSessionConfig('.agents/mcp_config.json', '{"mcpServers": []}')).toEqual({ kind: 'refuse', reason: 'invalid_container_shape' });
    expect(sanitizeSessionConfig('.agents/mcp_config.json', '{"clubhouse-status": []}')).toEqual({ kind: 'refuse', reason: 'invalid_container_shape' });
    expect(sanitizeSessionConfig('.agents/hooks.json', '{"clubhouse-status": []}')).toEqual({ kind: 'refuse', reason: 'invalid_container_shape' });
    expect(sanitizeSessionConfig('.agents/mcp_config.json', '["not-an-object"]')).toEqual({ kind: 'refuse', reason: 'invalid_jsonc' });
    expect(sanitizeSessionConfig('.agents/mcp_config.json', '\uFEFF  \n')).toEqual({ kind: 'unchanged' });

    const pureJsonc = '{\n  // user note\n  "mcpServers": { "mine": { "command": "npx", "args": ["u"] } }\n}\n';
    expect(sanitizeSessionConfig('.agents/mcp_config.json', pureJsonc)).toEqual({ kind: 'unchanged' });

    // `clubhouse-status` is only a hook container in `.agents/hooks.json`, not `.agents/mcp_config.json`.
    const statusInMcp = JSON.stringify({
      'clubhouse-status': buildAntigravityStatusHook('http://127.0.0.1:49152/hook'),
    });
    expect(sanitizeSessionConfig('.agents/mcp_config.json', statusInMcp)).toEqual({ kind: 'unchanged' });

    // JSONC preserves emptied `mcpServers` and `env` containers (removeEmptyContainers = false) when sibling data remains.
    const emptiedJsonc = [
      '{',
      '  // keep comment',
      '  "other": 1,',
      '  "mcpServers": {',
      `    "clubhouse": {"command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}]}`,
      '  },',
      '  "env": {',
      `    "${CLUBHOUSE_NONCE_ENV}": "${SYNTHETIC_VALUE}"`,
      '  }',
      '}',
      '',
    ].join('\n');
    const emptiedRes = sanitizeSessionConfig('.agents/mcp_config.json', emptiedJsonc);
    expect(emptiedRes.kind).toBe('replace');
    if (emptiedRes.kind === 'replace') {
      expect(emptiedRes.content).toContain('"mcpServers"');
      expect(emptiedRes.content).toContain('"env"');
      expect(emptiedRes.content).not.toContain('clubhouse-mcp-bridge.js');
      expect(emptiedRes.content).not.toContain(SYNTHETIC_VALUE);
    }
  });

  it('handles span whitespace, trailing spaces/tabs, space-before-comma, and single-line comma spacing cleanly', () => {
    // Space after comma before last item on single line is absorbed with the comma (no stray double space).
    const singleLineTrailing = `{ "mcpServers": { "user": { "command": "npx", "args": ["u"] }, "clubhouse": { "command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}] } } }`;
    expect(sanitizeSessionConfig('.mcp.json', singleLineTrailing)).toEqual({
      kind: 'replace',
      content: '{ "mcpServers": { "user": { "command": "npx", "args": ["u"] } } }',
    });

    // Trailing spaces and tabs after comma on removed multi-line items still absorb the line break cleanly.
    const trailingSpacesAfterComma = [
      '{',
      '  "mcpServers": {',
      `    "clubhouse": {"command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}]},   `,
      `    "clubhouse2": {"command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}]} ,\t`,
      '    "user": {"command": "npx", "args": ["u"]}',
      '  }',
      '}',
      '',
    ].join('\n');
    expect(sanitizeSessionConfig('.mcp.json', trailingSpacesAfterComma)).toEqual({
      kind: 'replace',
      content: [
        '{',
        '  "mcpServers": {   \t',
        '    "user": {"command": "npx", "args": ["u"]}',
        '  }',
        '}',
        '',
      ].join('\n'),
    });

    // Opening brace on same line as removed first entry + trailing spaces before LF and CRLF preserves `{` and trailing spaces.
    const sameLineOpenLf = `{"mcpServers": {"clubhouse": {"command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}]},   \n  "user": {"command": "npx", "args": ["u"]}\n}}\n`;
    expect(sanitizeSessionConfig('.mcp.json', sameLineOpenLf)).toEqual({
      kind: 'replace',
      content: '{"mcpServers": {   \n  "user": {"command": "npx", "args": ["u"]}\n}}\n',
    });

    const sameLineOpenCrlf = `{"mcpServers": {"clubhouse": {"command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}]},  \r\n  "user": {"command": "npx", "args": ["u"]}\r\n}}\r\n`;
    expect(sanitizeSessionConfig('.mcp.json', sameLineOpenCrlf)).toEqual({
      kind: 'replace',
      content: '{"mcpServers": {  \r\n  "user": {"command": "npx", "args": ["u"]}\r\n}}\r\n',
    });
  });

  it('scrubs TOML headers, indented/commented lines, nested inline tables, empty [mcp_servers], and refuses invalid shapes', () => {
    // Invalid mcp_servers shape refuses with invalid_mcp_servers.
    expect(sanitizeSessionConfig('.codex/config.toml', 'mcp_servers = "not-a-table"\n')).toEqual({
      kind: 'refuse',
      reason: 'invalid_mcp_servers',
    });

    // Exact LF and CRLF line removal with leading spaces/tabs, trailing spaces/tabs, inline `#` comments, and EOF key.
    const indentedAndCommentedLf = [
      'model = "o3"',
      `  ${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_VALUE}"   # inline comment`,
      `\t[mcp_servers.clubhouse]\t# bridge header`,
      'command = "node"',
      `args = ["${SYNTHETIC_BRIDGE}"]`,
      '[mcp_servers.user.http_headers]',
      '"X-Other" = "keep"',
      `"X-Clubhouse-Nonce" = "${SYNTHETIC_VALUE}" # at eof`,
    ].join('\n');
    expect(sanitizeSessionConfig('.codex/config.toml', indentedAndCommentedLf)).toEqual({
      kind: 'replace',
      content: 'model = "o3"\n[mcp_servers.user.http_headers]\n"X-Other" = "keep"\n',
    });

    const crlfExact = [
      'model = "o3"',
      `  ${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_VALUE}" # crlf comment`,
      'keep = true',
    ].join('\r\n');
    expect(sanitizeSessionConfig('.codex/config.toml', crlfExact)).toEqual({
      kind: 'replace',
      content: 'model = "o3"\r\nkeep = true\r\n',
    });

    // Removing an LF line followed by a blank line preserves the blank line (`\n\n` must not advance by 2).
    const lfBeforeBlank = `model = "o3"\n${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_VALUE}"\n\nkeep = true\n`;
    expect(sanitizeSessionConfig('.codex/config.toml', lfBeforeBlank)).toEqual({
      kind: 'replace',
      content: 'model = "o3"\n\nkeep = true\n',
    });

    // Non-header table carrying `X-Clubhouse-Nonce` or header table carrying an env ref stays unchanged.
    const tomlUnchangedHeaders = [
      '[mcp_servers.user.http_headers]',
      '"X-Clubhouse-Nonce" = "${CLUBHOUSE_HOOK_NONCE}"',
      '[mcp_servers.user.other_table]',
      `"X-Clubhouse-Nonce" = "${SYNTHETIC_VALUE}"`,
      '',
    ].join('\n');
    expect(sanitizeSessionConfig('.codex/config.toml', tomlUnchangedHeaders)).toEqual({ kind: 'unchanged' });

    // Quoted key in dotted key path (`tomlKeyParts` non-bare key).
    const quotedDotted = `mcp_servers."clubhouse".command = "node"\nmcp_servers."clubhouse".args = ["${SYNTHETIC_BRIDGE}"]\nmodel = "o3"\n`;
    expect(sanitizeSessionConfig('.codex/config.toml', quotedDotted)).toEqual({
      kind: 'replace',
      content: 'model = "o3"\n',
    });

    // Nested inline tables: unchanged stays unchanged, nested literal nonce rewrites, emptied mcp_servers drops line, emptied non-mcp_servers keeps `{}`.
    const nestedInlineUnchanged = 'mcp_servers = { mine = { command = "npx", args = ["u"], env = { KEEP = "1" } } }\n';
    expect(sanitizeSessionConfig('.codex/config.toml', nestedInlineUnchanged)).toEqual({ kind: 'unchanged' });

    const nestedInlineMixed = `mcp_servers = { mine = { command = "npx", args = ["u"], env = { ${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_VALUE}", KEEP = "1" } } }\n`;
    expect(sanitizeSessionConfig('.codex/config.toml', nestedInlineMixed)).toEqual({
      kind: 'replace',
      content: 'mcp_servers = { mine = { command = "npx", args = ["u"], env = { KEEP = "1" } } }\n',
    });

    const emptiedInlineMcp = `model = "o3"\nmcp_servers = { "clubhouse" = { command = "node", args = ["${SYNTHETIC_BRIDGE}"] } }\n`;
    expect(sanitizeSessionConfig('.codex/config.toml', emptiedInlineMcp)).toEqual({
      kind: 'replace',
      content: 'model = "o3"\n',
    });

    const emptiedInlineOther = `custom = { ${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_VALUE}" }\n`;
    expect(sanitizeSessionConfig('.codex/config.toml', emptiedInlineOther)).toEqual({
      kind: 'replace',
      content: 'custom = {}\n',
    });

    // Emptying a `[mcp_servers]` table drops its header while preserving prior top-level edits; partial/empty/other tables keep headers.
    const emptiedMcpTableAfterTopEdit = [
      'model = "o3"',
      `${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_VALUE}"`,
      '[mcp_servers]',
      `clubhouse = { command = "node", args = ["${SYNTHETIC_BRIDGE}"] }`,
      '',
    ].join('\n');
    expect(sanitizeSessionConfig('.codex/config.toml', emptiedMcpTableAfterTopEdit)).toEqual({
      kind: 'replace',
      content: 'model = "o3"\n',
    });

    const partialMcpTable = [
      '[mcp_servers]',
      `clubhouse = { command = "node", args = ["${SYNTHETIC_BRIDGE}"] }`,
      'mine = { command = "npx", args = ["u"] }',
      '',
    ].join('\n');
    expect(sanitizeSessionConfig('.codex/config.toml', partialMcpTable)).toEqual({
      kind: 'replace',
      content: '[mcp_servers]\nmine = { command = "npx", args = ["u"] }\n',
    });

    expect(sanitizeSessionConfig('.codex/config.toml', '[mcp_servers]\n')).toEqual({ kind: 'unchanged' });

    const emptiedOtherTable = `[other]\n${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_VALUE}"\n`;
    expect(sanitizeSessionConfig('.codex/config.toml', emptiedOtherTable)).toEqual({
      kind: 'replace',
      content: '[other]\n',
    });

    const emptiedNestedEnvTable = `[mcp_servers.user]\ncommand = "npx"\nargs = ["u"]\n[mcp_servers.user.env]\n${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_VALUE}"\n`;
    expect(sanitizeSessionConfig('.codex/config.toml', emptiedNestedEnvTable)).toEqual({
      kind: 'replace',
      content: '[mcp_servers.user]\ncommand = "npx"\nargs = ["u"]\n[mcp_servers.user.env]\n',
    });

    // Mixed clean + session-material inline tables inside a TOML array refuse (`.some`, not `.every`).
    const mixedInlineArray = `items = [{ ok = 1 }, { ${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_VALUE}" }]\n`;
    expect(sanitizeSessionConfig('.codex/config.toml', mixedInlineArray)).toEqual({
      kind: 'refuse',
      reason: 'toml_unsupported_session_shape',
    });
  });

  it('enforces exact byte limits, skeleton rules, canonical sorting/arrays, and full diff reconciliation matrix', () => {
    // Exact MAX_SESSION_CONFIG_BYTES boundary vs +1 byte across sanitize, decode, and skeleton checks.
    const exactEmptyObj = `${' '.repeat(MAX_SESSION_CONFIG_BYTES - 2)}{}`;
    expect(Buffer.byteLength(exactEmptyObj, 'utf8')).toBe(MAX_SESSION_CONFIG_BYTES);
    expect(sanitizeSessionConfig('.mcp.json', exactEmptyObj)).toEqual({ kind: 'unchanged' });
    expect(decodeSessionConfigBuffer(exactEmptyObj)).toEqual({ ok: true, text: exactEmptyObj });
    expect(isEmptySessionConfigSkeleton('.mcp.json', exactEmptyObj)).toBe(true);

    const overEmptyObj = ` ${exactEmptyObj}`;
    expect(sanitizeSessionConfig('.mcp.json', overEmptyObj)).toEqual({ kind: 'refuse', reason: 'session_config_too_large' });
    expect(decodeSessionConfigBuffer(overEmptyObj)).toEqual({ ok: false, reason: 'session_config_too_large' });
    expect(isEmptySessionConfigSkeleton('.mcp.json', overEmptyObj)).toBe(false);

    // isEmptySessionConfigSkeleton edge cases.
    expect(isEmptySessionConfigSkeleton('src/app.ts', '{}')).toBe(false);
    expect(isEmptySessionConfigSkeleton('.agents/mcp_config.json', '\uFEFF  \n')).toBe(true);
    expect(isEmptySessionConfigSkeleton('.mcp.json', '')).toBe(false);
    expect(isEmptySessionConfigSkeleton('.mcp.json', '{ broken')).toBe(false);
    expect(isEmptySessionConfigSkeleton('.mcp.json', '[]')).toBe(false);
    expect(isEmptySessionConfigSkeleton('.mcp.json', '{"mcpServers":{},"mcpServers":{}}')).toBe(false);
    expect(isEmptySessionConfigSkeleton('.mcp.json', '{"mcp_servers":{}}')).toBe(true);
    expect(isEmptySessionConfigSkeleton('.claude/settings.local.json', '{"hooks":{}}')).toBe(true);
    expect(isEmptySessionConfigSkeleton('.mcp.json', '{"other":{}}')).toBe(false);
    expect(isEmptySessionConfigSkeleton('.mcp.json', '{"mcpServers":{"a":{}}}')).toBe(false);
    expect(isEmptySessionConfigSkeleton('.github/hooks/hooks.json', '{"version":1}')).toBe(true);
    expect(isEmptySessionConfigSkeleton('.github/hooks/hooks.json', '{"version":1,"hooks":{}}')).toBe(true);
    expect(isEmptySessionConfigSkeleton('.github/hooks/hooks.json', '{"hooks":{}}')).toBe(true);
    expect(isEmptySessionConfigSkeleton('.github/hooks/hooks.json', '{"version":2,"hooks":{}}')).toBe(false);
    expect(isEmptySessionConfigSkeleton('.github/hooks/hooks.json', '{"version":1,"hooks":{"preToolUse":[]}}')).toBe(false);
    expect(isEmptySessionConfigSkeleton('.github/hooks/hooks.json', '{"version":1,"extra":true}')).toBe(false);

    // canonicalJsonText sorts object keys, handles arrays, and decodes string escapes while preserving number tokens.
    expect(canonicalJsonText('{"z": 1, "m": 3, "a": [2, {"d": "caf\\u00e9", "b": 1.0}], "c": 4, "b": 5}')).toBe(
      '{"a":[2,{"b":1.0,"d":"café"}],"b":5,"c":4,"m":3,"z":1}',
    );

    // filterSessionConfigSide and filterSessionConfigSideOrThrow.
    expect(filterSessionConfigSide('.mcp.json', Buffer.from([0x61, 0x00]))).toEqual({
      kind: 'refuse',
      reason: 'session_config_binary',
    });
    expect(filterSessionConfigSideOrThrow('.mcp.json', '{"mcpServers":{}}')).toEqual({
      kind: 'unchanged',
      content: '{"mcpServers":{}}',
    });
    expect(() => filterSessionConfigSideOrThrow('.mcp.json', '{ broken', 'custom/path.json')).toThrow(SessionConfigRefusalError);
    try {
      filterSessionConfigSideOrThrow('.mcp.json', '{ broken', 'custom/path.json');
    } catch (err) {
      expect(err).toBeInstanceOf(SessionConfigRefusalError);
      expect((err as SessionConfigRefusalError).reason).toBe('invalid_json');
      expect((err as SessionConfigRefusalError).relPath).toBe('custom/path.json');
    }

    // reconcileSessionConfigDiff matrix & reconcileSessionConfigDiffOrThrow.
    const bridge = { command: 'node', args: [SYNTHETIC_BRIDGE] };
    const userA = { command: 'npx', args: ['a'] };
    const userB = { command: 'npx', args: ['b'] };
    const onlyBridge = JSON.stringify({ mcpServers: { clubhouse: bridge } });
    const onlyUserA = JSON.stringify({ mcpServers: { a: userA } });
    const onlyUserAPretty = JSON.stringify({ mcpServers: { a: userA } }, null, 4);
    const mixedA = JSON.stringify({ mcpServers: { a: userA, clubhouse: bridge } }, null, 2);
    const onlyUserB = JSON.stringify({ mcpServers: { b: userB } });
    const skeleton = '{"mcpServers":{}}';

    // before refuses -> returns refusal
    expect(reconcileSessionConfigDiff('.mcp.json', '{ broken', onlyUserA)).toEqual({ kind: 'refuse', reason: 'invalid_json' });
    // before unchanged non-skeleton + after omit -> deleted
    expect(reconcileSessionConfigDiff('.mcp.json', onlyUserA, onlyBridge)).toEqual({
      kind: 'ok', original: onlyUserA, modified: '', beforePresent: true, afterPresent: false, changed: true,
    });
    // before null + after unchanged -> added
    expect(reconcileSessionConfigDiff('.mcp.json', null, onlyUserA)).toEqual({
      kind: 'ok', original: '', modified: onlyUserA, beforePresent: false, afterPresent: true, changed: true,
    });
    // before unchanged + after null -> deleted
    expect(reconcileSessionConfigDiff('.mcp.json', onlyUserA, null)).toEqual({
      kind: 'ok', original: onlyUserA, modified: '', beforePresent: true, afterPresent: false, changed: true,
    });
    // before replace + after unchanged (equivalent JSON) -> normalized unchanged
    expect(reconcileSessionConfigDiff('.mcp.json', mixedA, onlyUserA)).toEqual({
      kind: 'ok', original: onlyUserA, modified: onlyUserA, beforePresent: true, afterPresent: true, changed: false,
    });
    // before replace + after unchanged (different content) -> changed
    expect(reconcileSessionConfigDiff('.mcp.json', mixedA, onlyUserB)).toMatchObject({
      kind: 'ok', modified: onlyUserB, beforePresent: true, afterPresent: true, changed: true,
    });
    // before unchanged (4-space) + after unchanged (compact) -> user reformat is preserved as changed
    expect(reconcileSessionConfigDiff('.mcp.json', onlyUserAPretty, onlyUserA)).toEqual({
      kind: 'ok', original: onlyUserAPretty, modified: onlyUserA, beforePresent: true, afterPresent: true, changed: true,
    });
    // Identical commented JSONC after stripping bridge -> equal via `a === b` fast-path
    const commentedBase = '{\n  // keep\n  "mcpServers": {\n    "a": {"command": "npx", "args": ["a"]}\n  }\n}\n';
    const commentedWithBridge = `{\n  // keep\n  "mcpServers": {\n    "a": {"command": "npx", "args": ["a"]},\n    "clubhouse": {"command": "node", "args": [${JSON.stringify(SYNTHETIC_BRIDGE)}]}\n  }\n}\n`;
    expect(reconcileSessionConfigDiff('.agents/mcp_config.json', commentedBase, commentedWithBridge)).toEqual({
      kind: 'ok', original: commentedBase, modified: commentedBase, beforePresent: true, afterPresent: true, changed: false,
    });
    // TOML trailing-newline equivalence vs real edit
    const tomlNoEol = 'model = "o3"';
    const tomlWithBridge = `model = "o3"\n\n[mcp_servers.clubhouse]\ncommand = "node"\nargs = ["${SYNTHETIC_BRIDGE}"]\n`;
    const tomlEditedWithBridge = `model = "o4"\n\n[mcp_servers.clubhouse]\ncommand = "node"\nargs = ["${SYNTHETIC_BRIDGE}"]\n`;
    expect(reconcileSessionConfigDiff('.codex/config.toml', tomlNoEol, tomlWithBridge)).toEqual({
      kind: 'ok', original: tomlNoEol, modified: tomlNoEol, beforePresent: true, afterPresent: true, changed: false,
    });
    expect(reconcileSessionConfigDiff('.codex/config.toml', tomlNoEol, tomlEditedWithBridge)).toEqual({
      kind: 'ok', original: tomlNoEol, modified: 'model = "o4"\n', beforePresent: true, afterPresent: true, changed: true,
    });
    // Reverse skeleton reconciliation: before omit + after unchanged skeleton -> unchanged
    expect(reconcileSessionConfigDiff('.mcp.json', onlyBridge, skeleton)).toEqual({
      kind: 'ok', original: skeleton, modified: skeleton, beforePresent: true, afterPresent: true, changed: false,
    });
    // Contrast reverse cases: absent -> skeleton is added; omit -> absent is unchanged; omit -> replace is added; omit -> user is added.
    expect(reconcileSessionConfigDiff('.mcp.json', null, skeleton)).toEqual({
      kind: 'ok', original: '', modified: skeleton, beforePresent: false, afterPresent: true, changed: true,
    });
    expect(reconcileSessionConfigDiff('.mcp.json', onlyBridge, null)).toEqual({
      kind: 'ok', original: '', modified: '', beforePresent: false, afterPresent: false, changed: false,
    });
    expect(reconcileSessionConfigDiff('.mcp.json', onlyBridge, mixedA)).toMatchObject({
      kind: 'ok', beforePresent: false, afterPresent: true, changed: true,
    });
    expect(reconcileSessionConfigDiff('.mcp.json', onlyBridge, onlyUserA)).toEqual({
      kind: 'ok', original: '', modified: onlyUserA, beforePresent: false, afterPresent: true, changed: true,
    });

    // reconcileSessionConfigDiffOrThrow ok and throw.
    expect(reconcileSessionConfigDiffOrThrow('.mcp.json', onlyUserA, onlyUserA)).toEqual({
      kind: 'ok', original: onlyUserA, modified: onlyUserA, beforePresent: true, afterPresent: true, changed: false,
    });
    expect(() => reconcileSessionConfigDiffOrThrow('.mcp.json', onlyUserA, '{ broken')).toThrow(SessionConfigRefusalError);
  });
});
