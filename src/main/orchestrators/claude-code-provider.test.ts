import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';

vi.mock('fs', async (original) => ({
  ...await original<typeof import('fs')>(),
  existsSync: vi.fn(() => false),
  readFileSync: vi.fn(() => { throw new Error('ENOENT'); }),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

vi.mock('fs/promises', () => ({
  mkdir: vi.fn(async () => undefined),
  readFile: vi.fn(async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
  writeFile: vi.fn(async () => undefined),
}));

vi.mock('child_process', () => ({
  execSync: vi.fn(() => { throw new Error('not found'); }),
  execFile: vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: (...args: unknown[]) => void) => cb(new Error('not found'), '', '')),
}));

vi.mock('../util/shell', () => {
  const shell = {
    getShellEnvironment: vi.fn(() => ({ PATH: `/usr/local/bin${path.delimiter}/usr/bin` })),
  };
  // #5511: the async reads answer with whatever getShellEnvironment() is mocked to.
  return { ...shell, loadShellEnvironment: vi.fn(async () => shell.getShellEnvironment()), refreshShellEnvironment: vi.fn(async () => shell.getShellEnvironment()) };
});

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import { getShellEnvironment } from '../util/shell';
import { ClaudeCodeProvider } from './claude-code-provider';
import type { ModelList } from './types';
import { onAppEvent, publishFromHookEvent, resetAppEventBus, type AppEvent } from '../services/app-event-bus';

afterEach(() => resetAppEventBus());

/** Match any path whose basename is 'claude' (with or without .exe/.cmd) */
function isClaudePath(p: string | Buffer | URL): boolean {
  const base = path.basename(String(p));
  return base === 'claude' || base === 'claude.exe' || base === 'claude.cmd';
}

describe('ClaudeCodeProvider', () => {
  let provider: ClaudeCodeProvider;

  beforeEach(() => {
    provider = new ClaudeCodeProvider();
    vi.clearAllMocks();
    // Default: binary found at standard path
    vi.mocked(fs.existsSync).mockImplementation((p) => isClaudePath(p as string));
  });

  describe('identity', () => {
    it('has correct id and displayName', () => {
      expect(provider.id).toBe('claude-code');
      expect(provider.displayName).toBe('Claude Code');
    });

    it('has no badge', () => {
      expect(provider.badge).toBeUndefined();
    });
  });

  describe('conventions', () => {
    it('uses .claude config dir', () => {
      expect(provider.conventions.configDir).toBe('.claude');
    });

    it('uses CLAUDE.md for local instructions', () => {
      expect(provider.conventions.localInstructionsFile).toBe('CLAUDE.md');
    });

    it('uses CLAUDE.md as legacy instructions', () => {
      expect(provider.conventions.legacyInstructionsFile).toBe('CLAUDE.md');
    });
  });

  describe('checkAvailability', () => {
    it('returns available when binary exists', async () => {
      const result = await provider.checkAvailability();
      expect(result.available).toBe(true);
    });

    it('returns error when binary not found', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      const result = await provider.checkAvailability();
      expect(result.available).toBe(false);
      expect(result.error).toMatch(/Could not find/);
    });

    it('passes shell option to execFile on Windows for .cmd compatibility', async () => {
      const { execFile } = await import('child_process');
      vi.mocked(execFile).mockImplementation(
        (_cmd, _args, opts, cb) => {
          // Verify shell option matches platform
          if (process.platform === 'win32') {
            expect(opts.shell).toBe(true);
          }
          cb?.(null, '{}', '');
          return {} as ReturnType<typeof execFile>;
        }
      );
      await provider.checkAvailability();
    });

    it('passes shell environment to execFile for auth check', async () => {
      const { execFile } = await import('child_process');
      const { getShellEnvironment } = await import('../util/shell');
      const mockEnv = { PATH: '/custom/path:/usr/bin', HOME: '/home/user' };
      vi.mocked(getShellEnvironment).mockReturnValue(mockEnv);
      vi.mocked(execFile).mockImplementation(
        (_cmd, _args, opts, cb) => {
          expect(opts.env).toEqual(mockEnv);
          cb?.(null, '{}', '');
          return {} as ReturnType<typeof execFile>;
        }
      );
      await provider.checkAvailability();
    });
  });

  describe('context choice (#2660)', () => {
    it('passes --autocompact only when there is a choice, on a resume too', async () => {
      expect((await provider.buildSpawnCommand({ cwd: '/p' })).args).not.toContain('--autocompact');
      const fresh = (await provider.buildSpawnCommand({ cwd: '/p', contextWindow: '300000' })).args;
      expect(fresh.slice(fresh.indexOf('--autocompact'), fresh.indexOf('--autocompact') + 2)).toEqual(['--autocompact', '300000']);
      expect((await provider.buildSpawnCommand({ cwd: '/p', resume: true, contextWindow: '300000' })).args).toContain('--autocompact');
    });

    it('offers its working window per model, labelled as what it is', async () => {
      expect(await provider.getContextWindowOptions('claude-haiku-4-5')).toMatchObject({ kind: 'working_window', label: 'Working context', maxTokens: 200_000 });
    });
  });

  describe('buildSpawnCommand', () => {
    // #2074: the resume queue sends no mission, so a resumed session gets no new prompt
    it('a resumed spawn without a mission ends at the resume flag, with no prompt', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p', resume: true, sessionId: 'sess-1', interactive: true });
      expect(args).toEqual(['--resume', 'sess-1']);
      expect((await provider.buildSpawnCommand({ cwd: '/p', resume: true, interactive: true })).args).toEqual(['--continue']);
    });

    // A wake with a task (Sleeping view) resumes and sends the new task
    it('a resumed spawn with a mission passes it as the positional prompt', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p', resume: true, sessionId: 'sess-1', mission: 'New task', interactive: true });
      expect(args).toEqual(['--resume', 'sess-1', 'New task']);
    });

    it('returns binary path and empty args by default', async () => {
      const { binary, args } = await provider.buildSpawnCommand({ cwd: '/project' });
      expect(binary).toContain('claude');
      expect(args).toEqual([]);
    });

    it('passes an effort as --effort, and nothing without one (#2671)', async () => {
      const withEffort = await provider.buildSpawnCommand({ cwd: '/p', effort: 'high', mission: 'Go' });
      expect(withEffort.args.slice(0, 3)).toEqual(['--effort', 'high', 'Go']);
      expect((await provider.buildSpawnCommand({ cwd: '/p' })).args).not.toContain('--effort');
    });

    it('passes an effort and a context choice side by side, with the mission last', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p', effort: 'high', contextWindow: '300000', mission: 'Go' });
      expect(args).toEqual(['--autocompact', '300000', '--effort', 'high', 'Go']);
    });

    it('adds --model flag for non-default model', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p', model: 'opus' });
      expect(args).toContain('--model');
      expect(args).toContain('opus');
    });

    it('skips --model for default', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p', model: 'default' });
      expect(args).not.toContain('--model');
    });

    it('passes arbitrary custom model string through to CLI', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p', model: 'my-custom-model-v3' });
      expect(args).toContain('--model');
      expect(args).toContain('my-custom-model-v3');
    });

    it('adds --allowedTools for each tool', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p',
        allowedTools: ['Read', 'Write'],
      });
      const toolIndices = args.reduce<number[]>((acc, v, i) => {
        if (v === '--allowedTools') acc.push(i);
        return acc;
      }, []);
      expect(toolIndices).toHaveLength(2);
      expect(args[toolIndices[0] + 1]).toBe('Read');
      expect(args[toolIndices[1] + 1]).toBe('Write');
    });

    it('adds --append-system-prompt', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p',
        systemPrompt: 'Be concise',
      });
      expect(args).toContain('--append-system-prompt');
      expect(args).toContain('Be concise');
    });

    it('appends mission as last argument', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p',
        mission: 'Fix the bug',
      });
      expect(args[args.length - 1]).toBe('Fix the bug');
    });

    it('combines all options correctly', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p',
        model: 'sonnet',
        systemPrompt: 'Be careful',
        allowedTools: ['Bash(git:*)'],
        mission: 'Deploy it',
      });
      expect(args).toContain('--model');
      expect(args).toContain('sonnet');
      expect(args).toContain('--append-system-prompt');
      expect(args).toContain('Be careful');
      expect(args).toContain('--allowedTools');
      expect(args).toContain('Bash(git:*)');
      expect(args[args.length - 1]).toBe('Deploy it');
    });

    it('uses --permission-mode auto when freeAgentMode is true and permissionMode is not skip-all', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p',
        freeAgentMode: true,
      });
      expect(args).toContain('--permission-mode');
      expect(args[args.indexOf('--permission-mode') + 1]).toBe('auto');
      expect(args).not.toContain('--dangerously-skip-permissions');
    });

    it('uses --dangerously-skip-permissions when freeAgentMode is true and permissionMode is skip-all', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p',
        freeAgentMode: true,
        permissionMode: 'skip-all',
      });
      expect(args).toContain('--dangerously-skip-permissions');
      expect(args).not.toContain('--permission-mode');
    });

    it('does not add permission flags when freeAgentMode is false', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p',
        freeAgentMode: false,
      });
      expect(args).not.toContain('--dangerously-skip-permissions');
      expect(args).not.toContain('--permission-mode');
    });

    it.each([
      ['plan', 'plan'],
      ['auto_edit', 'acceptEdits'],
    ] as const)('starts at %s with --permission-mode %s (#2761)', async (access, mode) => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p', freeAgentMode: false, permissionMode: 'skip-all', access });
      expect(args[args.indexOf('--permission-mode') + 1]).toBe(mode);
      expect(args).not.toContain('--dangerously-skip-permissions');
    });

    it('lets the legacy pair decide for the three legacy levels (#2761)', async () => {
      const full = await provider.buildSpawnCommand({ cwd: '/p', freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' });
      expect(full.args).toContain('--dangerously-skip-permissions');
      const ask = await provider.buildSpawnCommand({ cwd: '/p', freeAgentMode: false, access: 'ask' });
      expect(ask.args).not.toContain('--permission-mode');
    });

    it('does not add permission flags when freeAgentMode is undefined', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p' });
      expect(args).not.toContain('--dangerously-skip-permissions');
      expect(args).not.toContain('--permission-mode');
    });

    it('places --permission-mode before other flags', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p',
        freeAgentMode: true,
        model: 'opus',
        mission: 'Fix bug',
      });
      expect(args[0]).toBe('--permission-mode');
      expect(args[1]).toBe('auto');
      expect(args).toContain('--model');
      expect(args[args.length - 1]).toBe('Fix bug');
    });
  });

  describe('buildHeadlessCommand — session resume', () => {
    it('continues the most recent conversation when resume has no id', async () => {
      const { args } = (await provider.buildHeadlessCommand({
        cwd: '/p', mission: 'carry on', resume: true,
      }))!;
      expect(args).toContain('--continue');
      expect(args).not.toContain('--resume');
    });

    it('resumes a specific conversation by id', async () => {
      const { args } = (await provider.buildHeadlessCommand({
        cwd: '/p', mission: 'carry on', resume: true, sessionId: 'sess-42',
      }))!;
      expect(args).toContain('--resume');
      expect(args[args.indexOf('--resume') + 1]).toBe('sess-42');
      expect(args).not.toContain('--continue');
    });

    it('adds no resume flag for a fresh run', async () => {
      const { args } = (await provider.buildHeadlessCommand({ cwd: '/p', mission: 'start' }))!;
      expect(args).not.toContain('--continue');
      expect(args).not.toContain('--resume');
    });
  });

  describe('getExitCommand', () => {
    it('returns /exit with carriage return', () => {
      expect(provider.getExitCommand()).toBe('/exit\r');
    });
  });

  describe('parseHookEvent', () => {
    it('reports permission_mode as a level (#2228)', () => {
      expect(provider.parseHookEvent({ hook_event_name: 'PreToolUse', tool_name: 'Bash', permission_mode: 'bypassPermissions' })?.permissionLevel).toBe('full_access');
      expect(provider.parseHookEvent({ hook_event_name: 'PreToolUse', tool_name: 'Bash', permission_mode: 'default' })?.permissionLevel).toBe('ask');
      expect(provider.parseHookEvent({ hook_event_name: 'PreToolUse', tool_name: 'Bash' })).not.toHaveProperty('permissionLevel');
    });

    it('gives the run\'s session id, not a subagent\'s or one that is no id (UNVERIFIED payload fields)', () => {
      const session_id = 'a27ef93a-2030-45fd-943e-6e07ac0a811c';
      const parse = (extra: Record<string, unknown>) => provider.parseHookEvent({ hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id, ...extra });
      expect(parse({})).toMatchObject({ sessionId: session_id, keepsFirstSessionId: true });
      expect(parse({ agent_id: 'sub-1' })).not.toHaveProperty('sessionId');
      expect(parse({ session_id: '../other' })).not.toHaveProperty('sessionId');
    });

    it('parses PreToolUse as pre_tool', () => {
      const result = provider.parseHookEvent({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
      });
      expect(result).toEqual({
        kind: 'pre_tool',
        toolName: 'Bash',
        toolInput: { command: 'ls' },
        message: undefined,
      });
    });

    it('parses PostToolUse as post_tool', () => {
      const result = provider.parseHookEvent({ hook_event_name: 'PostToolUse', tool_name: 'Read' });
      expect(result?.kind).toBe('post_tool');
    });

    it('parses PostToolUseFailure as tool_error', () => {
      const result = provider.parseHookEvent({ hook_event_name: 'PostToolUseFailure' });
      expect(result?.kind).toBe('tool_error');
    });

    it('parses Stop as stop', () => {
      const result = provider.parseHookEvent({ hook_event_name: 'Stop', message: 'Done' });
      expect(result?.kind).toBe('stop');
      expect(result?.message).toBe('Done');
    });

    it('reports genuine failures and compaction without mistaking tool errors for turn failures', () => {
      const events: AppEvent[] = [];
      onAppEvent((event) => events.push(event));
      for (const raw of [
        { hook_event_name: 'UserPromptSubmit', prompt_id: 'one' },
        { hook_event_name: 'PostToolUseFailure', message: 'tool failed' },
        { hook_event_name: 'PostCompact' },
        { hook_event_name: 'Stop', prompt_id: 'one' },
        { hook_event_name: 'Stop', prompt_id: 'one' },
        { hook_event_name: 'UserPromptSubmit', prompt_id: 'two' },
        { hook_event_name: 'Stop', prompt_id: 'one' },
        { hook_event_name: 'StopFailure', prompt_id: 'two', error: 'rate_limit', error_details: 'Rate limit reached' },
        { hook_event_name: 'Stop', prompt_id: 'two' },
      ]) {
        const normalized = provider.parseHookEvent(raw);
        expect(normalized).not.toBeNull();
        publishFromHookEvent('claude', { ...normalized!, rawName: raw.hook_event_name });
      }
      expect(events.map((event) => event.type)).toEqual([
        'turn.started', 'agent.compacted', 'turn.ended', 'turn.started', 'turn.ended', 'agent.error',
      ]);
      expect(events.filter((event) => event.type === 'turn.ended').map((event) => event.outcome)).toEqual(['completed', 'failed']);
      expect(events.at(-1)).toMatchObject({ message: 'Claude turn failed: rate_limit' });
      expect(provider.parseHookEvent({ hook_event_name: 'Interrupt' })).toBeNull();
    });

    it.each(['rate_limit', 'secret-in-error', '__proto__', undefined])('limits StopFailure details to a known error category (%s)', (error) => {
      const events: AppEvent[] = [];
      onAppEvent((event) => events.push(event));
      const normalized = provider.parseHookEvent({
        hook_event_name: 'StopFailure',
        error,
        error_details: `Authorization: Bearer secret /Users/private/project ${'x'.repeat(100_000)}`,
        prompt: 'private prompt',
        tool_input: { command: 'private tool command' },
        last_assistant_message: 'private response',
      });
      publishFromHookEvent('claude', { ...normalized!, rawName: 'StopFailure' });
      const failure = events.find((event) => event.type === 'agent.error');
      expect(failure).toEqual(expect.objectContaining({
        message: `Claude turn failed: ${error === 'rate_limit' ? 'rate_limit' : 'unknown'}`,
      }));
      expect(JSON.stringify(failure).length).toBeLessThan(200);
      expect(JSON.stringify(failure)).not.toMatch(/secret|private|Bearer/);
    });

    it('parses Notification as notification', () => {
      const result = provider.parseHookEvent({ hook_event_name: 'Notification', message: 'Hello' });
      expect(result?.kind).toBe('notification');
    });

    it('parses PermissionRequest as permission_request', () => {
      const result = provider.parseHookEvent({ hook_event_name: 'PermissionRequest' });
      expect(result?.kind).toBe('permission_request');
    });

    it('returns null for unknown event names', () => {
      expect(provider.parseHookEvent({ hook_event_name: 'SomethingElse' })).toBeNull();
    });

    it('returns null for null input', () => {
      expect(provider.parseHookEvent(null)).toBeNull();
    });

    it('returns null for non-object input', () => {
      expect(provider.parseHookEvent('string')).toBeNull();
    });

    it('returns null for missing hook_event_name', () => {
      expect(provider.parseHookEvent({ tool_name: 'Read' })).toBeNull();
    });
  });

  describe('toolVerb', () => {
    it('returns verb for known tools', () => {
      expect(provider.toolVerb('Bash')).toBe('Running command');
      expect(provider.toolVerb('Edit')).toBe('Editing file');
      expect(provider.toolVerb('Read')).toBe('Reading file');
      expect(provider.toolVerb('WebSearch')).toBe('Searching web');
    });

    it('returns undefined for unknown tools', () => {
      expect(provider.toolVerb('UnknownTool')).toBeUndefined();
    });
  });

  describe('acceptsModel (#2569)', () => {
    const live: ModelList = {
      source: 'live',
      via: 'handshake',
      fetchedAt: 0,
      models: [
        { id: 'default', label: 'Default', isDefault: true, resolvedId: 'claude-opus-5-5' },
        { id: 'opus', label: 'Opus 5.5', resolvedId: 'claude-opus-5-5' },
        { id: 'claude-opus-4-8', label: 'Opus 4.8' },
      ],
    };

    it('takes listed ids and their resolved ids', () => {
      expect(provider.acceptsModel('opus', live)).toBe(true);
      expect(provider.acceptsModel('claude-opus-4-8', live)).toBe(true);
      expect(provider.acceptsModel('claude-opus-5-5', live)).toBe(true);
    });

    it('takes the aliases Claude resolves itself, and the [1m] suffix', () => {
      expect(provider.acceptsModel('sonnet', live)).toBe(true);
      expect(provider.acceptsModel('opusplan', live)).toBe(true);
      expect(provider.acceptsModel('opus[1m]', live)).toBe(true);
      expect(provider.acceptsModel('claude-opus-4-8[1m]', live)).toBe(true);
      expect(provider.acceptsModel('Opus', live)).toBe(true);
    });

    it('refuses anything else', () => {
      expect(provider.acceptsModel('gpt-6.1-sol', live)).toBe(false);
      expect(provider.acceptsModel('claude-opus-9', live)).toBe(false);
      expect(provider.acceptsModel('[1m]', live)).toBe(false);
      expect(provider.acceptsModel('opus[1m][1m]', live)).toBe(false);
    });
  });

  describe('getModelOptions', () => {
    it('returns list including default, opus, sonnet, haiku', async () => {
      const options = await provider.getModelOptions();
      expect(options.length).toBeGreaterThanOrEqual(4);
      expect(options[0]).toEqual({ id: 'default', label: 'Default' });
      const ids = options.map(o => o.id);
      expect(ids).toContain('opus');
      expect(ids).toContain('sonnet');
      expect(ids).toContain('haiku');
    });

  });

  describe('getDefaultPermissions', () => {
    it('returns durable permissions with git/npm/npx', () => {
      const perms = provider.getDefaultPermissions('durable');
      expect(perms).toContain('Bash(git:*)');
      expect(perms).toContain('Bash(npm:*)');
      expect(perms).not.toContain('Read');
    });

    it('returns quick permissions with file tools', () => {
      const perms = provider.getDefaultPermissions('quick');
      expect(perms).toContain('Read');
      expect(perms).toContain('Write');
      expect(perms).toContain('Edit');
      expect(perms).toContain('Glob');
      expect(perms).toContain('Grep');
    });

    it('returns a new array each call (no shared reference)', () => {
      const a = provider.getDefaultPermissions('durable');
      const b = provider.getDefaultPermissions('durable');
      expect(a).not.toBe(b);
      expect(a).toEqual(b);
    });
  });

  describe('writeHooksConfig', () => {
    it('upgrades existing hooks idempotently without replacing user hooks or settings', async () => {
      const cwd = path.resolve('project');
      const userHook = { hooks: [{ type: 'command', command: 'user-hook' }] };
      vi.mocked(fsp.readFile).mockResolvedValueOnce(JSON.stringify({
        permissions: { allow: ['Read'] },
        hooks: { UserPromptSubmit: [userHook], Stop: [userHook], CustomEvent: [userHook] },
      }));
      await provider.writeHooksConfig(cwd, 'http://127.0.0.1:9999/hook');
      const first = String(vi.mocked(fsp.writeFile).mock.calls.at(-1)![1]);
      vi.mocked(fsp.readFile).mockResolvedValueOnce(first);
      await provider.writeHooksConfig(cwd, 'http://127.0.0.1:9999/hook');
      const second = JSON.parse(String(vi.mocked(fsp.writeFile).mock.calls.at(-1)![1]));
      expect(second).toEqual(JSON.parse(first));
      expect(second.permissions).toEqual({ allow: ['Read'] });
      expect(second.hooks.UserPromptSubmit).toHaveLength(2);
      expect(second.hooks.UserPromptSubmit[0]).toEqual(userHook);
      expect(second.hooks.Stop[0]).toEqual(userHook);
      expect(second.hooks.CustomEvent).toEqual([userHook]);
      expect(second.hooks.StopFailure).toHaveLength(1);
      expect(second.hooks.PostCompact).toHaveLength(1);
      expect(fsp.writeFile).toHaveBeenCalledTimes(1);
    });

    it('creates .claude dir and writes settings.local.json', async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => {
        if (isClaudePath(p as string)) return true;
        return false;
      });

      await provider.writeHooksConfig('/project', 'http://127.0.0.1:9999/hook');

      expect(fsp.mkdir).toHaveBeenCalledWith(
        path.join('/project', '.claude'),
        { recursive: true }
      );
      expect(fsp.writeFile).toHaveBeenCalled();
      const written = JSON.parse(vi.mocked(fsp.writeFile).mock.calls[0][1] as string);
      expect(written.hooks).toBeDefined();
      expect(written.hooks.PreToolUse).toBeDefined();
      expect(written.hooks.Stop).toBeDefined();
    });

    it('curl command uses env var references for agent ID and nonce', async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => {
        if (isClaudePath(p as string)) return true;
        return false;
      });

      await provider.writeHooksConfig('/project', 'http://127.0.0.1:9999/hook');

      const written = JSON.parse(vi.mocked(fsp.writeFile).mock.calls[0][1] as string);
      const command = written.hooks.PreToolUse[0].hooks[0].command as string;
      if (process.platform === 'win32') {
        expect(command).toContain('%CLUBHOUSE_AGENT_ID%');
        expect(command).toContain('%CLUBHOUSE_HOOK_NONCE%');
      } else {
        expect(command).toContain('${CLUBHOUSE_AGENT_ID}');
        expect(command).toContain('${CLUBHOUSE_HOOK_NONCE}');
      }
      expect(command).not.toContain('/hook/agent-');
    });

    it('merges with existing settings', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({ existingKey: 'value' }));

      await provider.writeHooksConfig('/project', 'http://127.0.0.1:9999/hook');

      const written = JSON.parse(vi.mocked(fsp.writeFile).mock.calls[0][1] as string);
      expect(written.existingKey).toBe('value');
      expect(written.hooks).toBeDefined();
    });
  });

  describe('readInstructions', () => {
    it('reads from CLAUDE.md at project root', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('project instructions');
      const result = await provider.readInstructions('/project');
      expect(result).toBe('project instructions');
      expect(fsp.readFile).toHaveBeenCalledWith(path.join('/project', 'CLAUDE.md'), 'utf-8');
    });

    it('returns empty string when file does not exist', async () => {
      vi.mocked(fsp.readFile).mockRejectedValue(new Error('ENOENT'));
      const result = await provider.readInstructions('/project');
      expect(result).toBe('');
    });
  });

  describe('writeInstructions', () => {
    it('writes CLAUDE.md at project root', async () => {
      await provider.writeInstructions('/project', 'new instructions');

      expect(fsp.mkdir).toHaveBeenCalledWith(
        path.join('/project'),
        { recursive: true }
      );
      expect(fsp.writeFile).toHaveBeenCalledWith(
        path.join('/project', 'CLAUDE.md'),
        'new instructions',
        'utf-8'
      );
    });
  });

  describe('resolveProjectDir (via listSessions and readSessionTranscript)', () => {
    // Use a custom config dir to avoid path.resolve ambiguity with homedir
    const customConfigDir = '/test/config';
    const projectsDir = path.join(customConfigDir, 'projects');
    // CLAUDE_CONFIG_DIR as the environment Clubhouse launches agents with sets it.
    beforeEach(() => {
      vi.mocked(getShellEnvironment).mockReturnValue({ PATH: `/usr/local/bin${path.delimiter}/usr/bin`, CLAUDE_CONFIG_DIR: customConfigDir });
    });
    afterEach(() => {
      vi.mocked(getShellEnvironment).mockReturnValue({ PATH: `/usr/local/bin${path.delimiter}/usr/bin` });
    });

    // Encode cwd the same way the provider does
    function encodeCwd(cwd: string): string {
      return path.resolve(cwd).replace(/[/\\]/g, '-');
    }

    it('listSessions returns empty when projects dir does not exist', async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => {
        if (isClaudePath(p as string)) return true;
        return false;
      });

      const result = await provider.listSessions('/my/project');
      expect(result).toEqual([]);
    });

    it('readSessionTranscript returns null when projects dir does not exist', async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => {
        if (isClaudePath(p as string)) return true;
        return false;
      });

      const result = await provider.readSessionTranscript('some-id', '/my/project');
      expect(result).toBeNull();
    });

    it('resolves project dir with leading dash', async () => {
      const encoded = encodeCwd('/my/project');
      const projectDir = path.join(projectsDir, encoded);

      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        if (isClaudePath(s)) return true;
        if (s === projectsDir) return true;
        if (s === projectDir) return true;
        return false;
      });

      await provider.readSessionTranscript('test-session', '/my/project');
      expect(fs.existsSync).toHaveBeenCalledWith(projectDir);
    });

    it('resolves project dir without leading dash when with-dash does not exist', async () => {
      const encoded = encodeCwd('/my/project');
      const encodedNoDash = encoded.replace(/^-/, '');
      const projectDirWithDash = path.join(projectsDir, encoded);
      const projectDirWithoutDash = path.join(projectsDir, encodedNoDash);

      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        if (isClaudePath(s)) return true;
        if (s === projectsDir) return true;
        if (s === projectDirWithDash) return false;
        if (s === projectDirWithoutDash) return true;
        return false;
      });

      await provider.readSessionTranscript('test-session', '/my/project');
      expect(fs.existsSync).toHaveBeenCalledWith(projectDirWithDash);
      expect(fs.existsSync).toHaveBeenCalledWith(projectDirWithoutDash);
    });

    it('uses CLAUDE_CONFIG_DIR from the launch environment', async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        if (isClaudePath(s)) return true;
        if (s === projectsDir) return true;
        return false;
      });

      await provider.listSessions('/my/project');
      expect(fs.existsSync).toHaveBeenCalledWith(projectsDir);
    });

    it('falls back to ~/.claude when the launch environment has no CLAUDE_CONFIG_DIR', async () => {
      vi.mocked(getShellEnvironment).mockReturnValue({ PATH: '/usr/bin' });
      vi.stubEnv('CLAUDE_CONFIG_DIR', '');
      try {
        const { app } = await import('electron');
        await provider.listSessions('/my/project');
        expect(fs.existsSync).toHaveBeenCalledWith(path.join(app.getPath('home'), '.claude', 'projects'));
        expect(fs.existsSync).not.toHaveBeenCalledWith(projectsDir);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('returns empty/null when no matching project dir exists', async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        if (isClaudePath(s)) return true;
        if (s === projectsDir) return true;
        return false;
      });

      const sessions = await provider.listSessions('/my/project');
      expect(sessions).toEqual([]);

      const transcript = await provider.readSessionTranscript('id', '/my/project');
      expect(transcript).toBeNull();
    });

    it('both methods resolve the same project dir for the same cwd', async () => {
      const encoded = encodeCwd('/my/project');
      const projectDir = path.join(projectsDir, encoded);
      const existsSyncCalls: string[] = [];

      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        existsSyncCalls.push(s);
        if (isClaudePath(s)) return true;
        if (s === projectsDir) return true;
        if (s === projectDir) return true;
        return false;
      });

      await provider.listSessions('/my/project');
      await provider.readSessionTranscript('id', '/my/project');

      const projectDirChecks = existsSyncCalls.filter(c => c === projectDir);
      // At least 2: one from each method's resolveProjectDir call
      // (listSessions also re-checks projectDir as a session location)
      expect(projectDirChecks.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('readSessionTranscript file format support', () => {
    const customConfigDir = '/test/config';
    const projectsDir = path.join(customConfigDir, 'projects');
    // CLAUDE_CONFIG_DIR as the environment Clubhouse launches agents with sets it.
    beforeEach(() => {
      vi.mocked(getShellEnvironment).mockReturnValue({ PATH: `/usr/local/bin${path.delimiter}/usr/bin`, CLAUDE_CONFIG_DIR: customConfigDir });
    });
    afterEach(() => {
      vi.mocked(getShellEnvironment).mockReturnValue({ PATH: `/usr/local/bin${path.delimiter}/usr/bin` });
    });

    function encodeCwd(cwd: string): string {
      return path.resolve(cwd).replace(/[/\\]/g, '-');
    }

    function setupProjectDir() {
      const encoded = encodeCwd('/my/project');
      const projectDir = path.join(projectsDir, encoded);
      return { encoded, projectDir };
    }

    it('reads .jsonl session file from sessions/ subdirectory', async () => {
      const { projectDir } = setupProjectDir();
      const sessionsDir = path.join(projectDir, 'sessions');
      const jsonlPath = path.join(sessionsDir, 'test-session.jsonl');

      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        if (isClaudePath(s)) return true;
        if (s === projectsDir) return true;
        if (s === projectDir) return true;
        if (s === jsonlPath) return true;
        return false;
      });
      vi.mocked(fsp.readFile).mockImplementation(async (p) => {
        if (String(p) === jsonlPath) return '{"type":"user","message":"hello"}\n';
        throw new Error('ENOENT');
      });

      const result = await provider.readSessionTranscript('test-session', '/my/project');
      expect(result).not.toBeNull();
      expect(result).toHaveLength(1);
      expect(result![0].type).toBe('user');
    });

    it('falls back to .json session file when .jsonl is not found', async () => {
      const { projectDir } = setupProjectDir();
      const sessionsDir = path.join(projectDir, 'sessions');
      const jsonlPath = path.join(sessionsDir, 'test-session.jsonl');
      const jsonPath = path.join(sessionsDir, 'test-session.json');

      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        if (isClaudePath(s)) return true;
        if (s === projectsDir) return true;
        if (s === projectDir) return true;
        // .jsonl does NOT exist
        if (s === jsonlPath) return false;
        // .json DOES exist
        if (s === jsonPath) return true;
        return false;
      });
      vi.mocked(fsp.readFile).mockImplementation(async (p) => {
        if (String(p) === jsonPath) return '{"type":"user","message":"from json"}\n';
        throw new Error('ENOENT');
      });

      const result = await provider.readSessionTranscript('test-session', '/my/project');
      expect(result).not.toBeNull();
      expect(result).toHaveLength(1);
      expect(result![0].message).toBe('from json');
    });

    it('prefers .jsonl over .json when both exist', async () => {
      const { projectDir } = setupProjectDir();
      const sessionsDir = path.join(projectDir, 'sessions');
      const jsonlPath = path.join(sessionsDir, 'test-session.jsonl');
      const jsonPath = path.join(sessionsDir, 'test-session.json');

      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        if (isClaudePath(s)) return true;
        if (s === projectsDir) return true;
        if (s === projectDir) return true;
        if (s === jsonlPath) return true;
        if (s === jsonPath) return true;
        return false;
      });
      vi.mocked(fsp.readFile).mockImplementation(async (p) => {
        if (String(p) === jsonlPath) return '{"type":"user","message":"from jsonl"}\n';
        if (String(p) === jsonPath) return '{"type":"user","message":"from json"}\n';
        throw new Error('ENOENT');
      });

      const result = await provider.readSessionTranscript('test-session', '/my/project');
      expect(result).not.toBeNull();
      expect(result![0].message).toBe('from jsonl');
    });

    it('reads .json from project root when sessions/ dir has no match', async () => {
      const { projectDir } = setupProjectDir();
      const jsonPath = path.join(projectDir, 'test-session.json');

      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        if (isClaudePath(s)) return true;
        if (s === projectsDir) return true;
        if (s === projectDir) return true;
        if (s === jsonPath) return true;
        return false;
      });
      vi.mocked(fsp.readFile).mockImplementation(async (p) => {
        if (String(p) === jsonPath) return '{"type":"system","message":"root json"}\n';
        throw new Error('ENOENT');
      });

      const result = await provider.readSessionTranscript('test-session', '/my/project');
      expect(result).not.toBeNull();
      expect(result![0].message).toBe('root json');
    });
  });

  describe('extractSessionId', () => {
    it('extracts UUID from "session: <uuid>" pattern', () => {
      const buffer = 'some output\nsession: a1b2c3d4-e5f6-7890-abcd-ef1234567890\nmore output';
      const result = provider.extractSessionId!(buffer);
      expect(result).toBe('a1b2c3d4-e5f6-7890-abcd-ef1234567890');
    });

    it('extracts UUID from "Session: <uuid>" (capitalized)', () => {
      const buffer = 'Session: 12345678-abcd-ef01-2345-678901234567';
      const result = provider.extractSessionId!(buffer);
      expect(result).toBe('12345678-abcd-ef01-2345-678901234567');
    });

    it('extracts UUID from "resume: <uuid>" pattern', () => {
      const buffer = 'resume: fedcba98-7654-3210-fedc-ba9876543210';
      const result = provider.extractSessionId!(buffer);
      expect(result).toBe('fedcba98-7654-3210-fedc-ba9876543210');
    });

    const PRINTED = 'fedcba98-7654-3210-fedc-ba9876543210';
    const OTHER = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
    const BOX = `${'─'.repeat(40)}\n❯ \n${'─'.repeat(40)}\n  ? for shortcuts`;

    it('takes the id printed at the end, not one the conversation names (UNVERIFIED wording)', () => {
      const talk = `⏺ Run claude --resume ${OTHER}\n\n${BOX}`;
      expect(provider.extractSessionId!(talk)).toBeNull();
      expect(provider.extractSessionId!(talk.replace(/\n/g, '\x1b[1;1H'))).toBeNull();
      expect(provider.extractSessionId!(`${talk}\n\x1b[2mResume this session with:\r\nclaude --resume ${PRINTED}\x1b[22m\r\n\x1b[?25h`)).toBe(PRINTED);
      expect(provider.extractSessionId!(`session: ${OTHER}\nresume: ${PRINTED}`)).toBe(PRINTED);
    });

    it('returns null when no session ID found', () => {
      const buffer = 'some output without any session info';
      const result = provider.extractSessionId!(buffer);
      expect(result).toBeNull();
    });

    it('returns null for empty buffer', () => {
      const result = provider.extractSessionId!('');
      expect(result).toBeNull();
    });
  });

  describe('getPasteSubmitTiming', () => {
    it('inherits base defaults and does NOT enable quiescence (Claude works perfectly on fixed delays)', () => {
      const timing = provider.getPasteSubmitTiming();
      // Base defaults — Claude Code does NOT override these.
      expect(timing.initialDelayMs).toBe(500);
      expect(timing.retryDelayMs).toBe(300);
      expect(timing.finalCheckDelayMs).toBe(250);
      expect(timing.chunkSize).toBe(512);
      expect(timing.chunkDelayMs).toBe(50);
      expect(timing.postEndMarkerDelayMs).toBe(150);
      // Regression guard: if someone adds quiescence to the Claude path by
      // accident (e.g. copy-pasting the GHCP override), this test fails loud.
      // Claude's paste-preview render is deterministic and fast — quiescence
      // adds latency for no gain.
      expect(timing.quiescenceMs).toBeUndefined();
      expect(timing.quiescencePollMs).toBeUndefined();
    });
  });
});
