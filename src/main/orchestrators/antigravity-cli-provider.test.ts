import * as path from 'path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('child_process', () => ({ execFile: vi.fn() }));

vi.mock('../util/process-launch', () => ({
  resolveProcessLaunch: vi.fn((binary: string, args: string[]) => ({ binary, args })),
}));

vi.mock('../util/shell', () => {
  const shell = {
    getShellEnvironment: vi.fn(() => ({ PATH: '/usr/bin' })),
    invalidateShellEnvironmentCache: vi.fn(),
  };
  // #5511: the async reads answer with whatever getShellEnvironment() is mocked to.
  return { ...shell, loadShellEnvironment: vi.fn(async () => shell.getShellEnvironment()), refreshShellEnvironment: vi.fn(async () => shell.getShellEnvironment()) };
});

vi.mock('./shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shared')>();
  const findBinaryInPath = vi.fn((..._args: Parameters<typeof actual.findBinaryInPath>): string => '/home/user/.local/bin/agy');
  return {
    ...actual,
    findBinaryInPath,
    // #5511: the availability check's lookup answers as the sync one is mocked to.
    findBinaryInPathAsync: vi.fn(async (...args: Parameters<typeof actual.findBinaryInPath>) => findBinaryInPath(...args)),
    homePath: vi.fn((...segments: string[]) => `/home/user/${segments.join('/')}`),
    testBinaryOverride: vi.fn(() => undefined),
  };
});

vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));

import { execFile } from 'child_process';
import { findBinaryInPath } from './shared';
import { AntigravityCliProvider, parseAgyVersion } from './antigravity-cli-provider';
import { ANTIGRAVITY_NO_TOOLS } from './antigravity/headless';
import { parseAgyModels, probeAgyModels } from './antigravity/models';
import type { ModelList } from './types';

type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

function execReturns(stdout: string | Error): void {
  vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
    const cb = args[args.length - 1] as ExecCallback;
    if (stdout instanceof Error) cb(stdout, '', '');
    else cb(null, stdout, '');
    return {} as ReturnType<typeof execFile>;
  }) as unknown as typeof execFile);
}

function execHelpReturns(stdout: string, stderr: string, error: Error | null = null): void {
  vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
    const cb = args[args.length - 1] as ExecCallback;
    if ((args[1] as string[])[0] === '--version') cb(null, '1.5.25\n', '');
    else cb(error, stdout, stderr);
    return {} as ReturnType<typeof execFile>;
  }) as unknown as typeof execFile);
}

describe('AntigravityCliProvider', () => {
  let provider: AntigravityCliProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(findBinaryInPath).mockReturnValue('/home/user/.local/bin/agy');
    provider = new AntigravityCliProvider();
    execReturns('agy 1.5.25\n  --settings  Settings for this session only\n');
  });

  describe('identity and conventions', () => {
    it('is the experimental antigravity-cli provider', () => {
      expect(provider.id).toBe('antigravity-cli');
      expect(provider.displayName).toBe('Antigravity CLI');
      expect(provider.badge).toBe('Beta');
    });

    it('uses the documented workspace files', () => {
      expect(provider.conventions).toMatchObject({
        configDir: '.agents',
        localInstructionsFile: 'AGENTS.md',
        skillsRoot: '.agents/skills',
        mcpConfigFile: '.agents/mcp_config.json',
        hooksFile: 'hooks.json',
        settingsFormat: 'json',
        permissionRules: false,
      });
    });

    it('supports independent headless runs; hooks on POSIX only; resumes by hook-reported id', () => {
      expect(provider.getCapabilities()).toMatchObject({
        headless: true,
        headlessSessionPersistence: 'native-only',
        headlessClubhouseTools: true,
        hooks: process.platform !== 'win32',
        sessionResume: true,
        supportsPositionalMission: false,
        ignoresToolListChanged: true,
        prefersCallWireTool: true,
      });
    });

    it('lists and reads no sessions: no store layout or transcript format is documented', async () => {
      expect(await provider.listSessions()).toEqual([]);
      expect(await provider.readSessionTranscript()).toBeNull();
      expect(provider.extractSessionId()).toBeNull();
    });

    it('exits with /exit', () => {
      expect(provider.getExitCommand()).toBe('/exit\r');
    });
  });

  describe('binary discovery', () => {
    it('looks for agy at the documented install location', () => {
      provider.getBinaryPath();
      const [names, extra] = vi.mocked(findBinaryInPath).mock.calls[0];
      expect(names).toEqual(['agy']);
      if (process.platform === 'win32') {
        expect(extra[0]).toMatch(/agy[\\/]bin[\\/]agy\.exe$/);
      } else {
        expect(extra).toEqual(['/home/user/.local/bin/agy']);
      }
    });

    it('reports unavailable with the lookup error when agy is missing', async () => {
      vi.mocked(findBinaryInPath).mockImplementation(() => { throw new Error('Could not find agy'); });
      expect(await provider.checkAvailability()).toEqual({ available: false, error: 'Could not find agy' });
      expect(execFile).not.toHaveBeenCalled();
    });

    it('runs agy --version and reports the version', async () => {
      execReturns('agy 1.5.12\n');
      expect(await provider.checkAvailability()).toEqual({ available: true, version: '1.5.12' });
      expect(vi.mocked(execFile).mock.calls[0][1]).toEqual(['--version']);
    });

    it('reports unavailable when agy --version fails', async () => {
      execReturns(new Error('spawn EACCES'));
      const result = await provider.checkAvailability();
      expect(result.available).toBe(false);
      expect(result.error).toContain('agy --version');
    });

    it.each([
      ['agy 1.5.12', '1.5.12'],
      ['Antigravity CLI v1.6.0 (abc)', '1.6.0'],
      ['unknown', null],
    ])('parses %j as %j', (out, version) => {
      expect(parseAgyVersion(out)).toBe(version);
    });
  });

  describe('buildSpawnCommand', () => {
    const askArgs = ['--settings', '{"agentMode":""}'];
    const fullArgs = ['--settings', '{"agentMode":""}', '--dangerously-skip-permissions'];
    const cwd = path.join('/', 'work', 'tree');

    it('explicitly selects Ask first instead of inheriting newer agy Auto', async () => {
      expect(await provider.buildSpawnCommand({ cwd })).toEqual({ binary: '/home/user/.local/bin/agy', args: askArgs });
    });

    it.each(['ask', 'full_access'] as const)('accepts --settings advertised only on help stderr for %s', async (access) => {
      execHelpReturns('', 'Usage of agy:\n  --settings  Settings for this session only\n');
      expect((await provider.buildSpawnCommand({ cwd, access })).args).toEqual(access === 'ask' ? askArgs : fullArgs);
      expect(vi.mocked(execFile).mock.calls.find((call) => (call[1] as string[])[0] === '--help')?.[2]).toMatchObject({ timeout: 10_000, maxBuffer: 1024 * 1024 });
    });

    it('refuses when neither help stream advertises --settings', async () => {
      execHelpReturns('Usage of agy:\n  --mode Modes\n', 'A --settings mention is not an advertised flag\n');
      await expect(provider.buildSpawnCommand({ cwd, access: 'ask' })).rejects.toThrow(/--settings support/);
    });

    it('refuses combined help output over the probe size cap even when it advertises --settings', async () => {
      execHelpReturns('x'.repeat(512 * 1024), '  --settings Settings\n' + 'x'.repeat(512 * 1024));
      await expect(provider.buildSpawnCommand({ cwd, access: 'ask' })).rejects.toThrow(/could not verify support/);
    });

    it.each(['ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'ETIMEDOUT'])('refuses a %s help probe even when its output advertises --settings', async (code) => {
      execHelpReturns('  --settings Settings\n', '', Object.assign(new Error('probe failed'), { code }));
      await expect(provider.buildSpawnCommand({ cwd, access: 'ask' })).rejects.toThrow(/could not verify support/);
    });

    it.each([
      ['plan', ['--mode', 'plan']],
      ['ask', ['--settings', '{"agentMode":""}']],
      ['auto_edit', ['--mode', 'accept-edits']],
      ['full_access', ['--settings', '{"agentMode":""}', '--dangerously-skip-permissions']],
    ] as const)('maps access %s to %j', async (access, args) => {
      expect((await provider.buildSpawnCommand({ cwd, access })).args).toEqual(args);
    });

    it.each([false, true])('keeps the explicit empty mode over a saved Auto setting (resume=%s)', async (resume) => {
      const saved = { agentMode: 'auto', toolPermission: 'strict' };
      const { args } = await provider.buildSpawnCommand({ cwd, access: 'ask', resume, ...(resume && { sessionId: 'saved-auto' }) });
      const override = JSON.parse(args[args.indexOf('--settings') + 1]) as Record<string, unknown>;
      expect(Object.hasOwn(override, 'agentMode')).toBe(true);
      expect({ ...saved, ...override }).toEqual({ agentMode: '', toolPermission: 'strict' });
      expect(saved).toEqual({ agentMode: 'auto', toolPermission: 'strict' });
    });

    it.each([false, true])('refuses a CLI without the session override (resume=%s)', async (resume) => {
      execReturns('agy 1.5.25\n  --mode Modes\n');
      await expect(provider.buildSpawnCommand({ cwd, access: 'ask', resume })).rejects.toThrow(/--settings support/);
    });

    it.each(['1.5.24', '1.4.99', 'unknown'])('refuses an unsupported or unknown version %s despite a settings flag', async (version) => {
      execReturns(`agy ${version}\n  --settings Settings\n`);
      await expect(provider.buildSpawnCommand({ cwd, access: 'ask' })).rejects.toThrow(/1.5.25 or newer/);
    });

    it('refuses failed capability probes without falling back to an implicit launch', async () => {
      execReturns(new Error('unsupported flag'));
      await expect(provider.buildSpawnCommand({ cwd, access: 'ask' })).rejects.toThrow(/could not verify support/);
      expect(vi.mocked(execFile).mock.calls.map((call) => call[1])).toEqual([['--version'], ['--help']]);
    });

    it('refuses Auto rather than letting the CLI fall back to default mode', async () => {
      await expect(provider.buildSpawnCommand({ cwd, access: 'auto' })).rejects.toThrow(/cannot start at Auto/);
    });

    it('maps the legacy free-agent pair the same way: skip-all is Full access, auto is refused', async () => {
      expect((await provider.buildSpawnCommand({ cwd, freeAgentMode: true, permissionMode: 'skip-all' })).args).toEqual(fullArgs);
      await expect(provider.buildSpawnCommand({ cwd, freeAgentMode: true, permissionMode: 'auto' })).rejects.toThrow(/cannot start at Auto/);
      await expect(provider.buildSpawnCommand({ cwd, freeAgentMode: true })).rejects.toThrow(/cannot start at Auto/);
    });

    it('resumes a known conversation by id, else the most recent', async () => {
      expect((await provider.buildSpawnCommand({ cwd, resume: true, sessionId: 'conv-1' })).args).toEqual(['--conversation', 'conv-1', ...askArgs]);
      expect((await provider.buildSpawnCommand({ cwd, resume: true })).args).toEqual(['--continue', ...askArgs]);
    });

    it('passes model and effort, but not the default model', async () => {
      expect((await provider.buildSpawnCommand({ cwd, model: 'gemini-4-neon-high', effort: 'high' })).args).toEqual([...askArgs, '--model', 'gemini-4-neon-high', '--effort', 'high']);
      expect((await provider.buildSpawnCommand({ cwd, model: 'default' })).args).toEqual(askArgs);
    });

    it('sends a mission as an interactive prompt, never as headless -p', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd, systemPrompt: 'Be brief.', mission: 'Fix the bug' });
      expect(args).toEqual([...askArgs, '--prompt-interactive', 'Be brief.\n\nFix the bug']);
      expect(args).not.toContain('-p');
    });

    it.each(['low', 'medium', 'high', 'xhigh', 'max'])('passes effort %s exactly once on terminal starts and resumes', async (effort) => {
      for (const resume of [false, true]) {
        const { args } = await provider.buildSpawnCommand({ cwd, model: 'exact-model', effort, resume, ...(resume && { sessionId: 'saved' }) });
        expect(args.filter((arg) => arg === '--effort')).toHaveLength(1);
        expect(args[args.indexOf('--effort') + 1]).toBe(effort);
        expect(args[args.indexOf('--model') + 1]).toBe('exact-model');
      }
    });

    it.each(['minimal', 'turbo', 'HIGH', '', 'high; command'])('refuses invalid direct effort %j before probing or launching', async (effort) => {
      await expect(provider.buildSpawnCommand({ cwd, effort })).rejects.toThrow('Antigravity effort must be one of');
      expect(execFile).not.toHaveBeenCalled();
    });

    it('respects fresh model-specific effort metadata, without treating absent or stale metadata as a restriction', async () => {
      const peek = vi.spyOn(provider, 'peekModels').mockReturnValue({ source: 'live', via: 'command', fetchedAt: Date.now(), models: [{ id: 'exact-model', label: 'Exact Model', efforts: ['high'] }] });
      await expect(provider.buildSpawnCommand({ cwd, model: 'exact-model', effort: 'low' })).rejects.toThrow('model offers effort: high');
      peek.mockReturnValue({ source: 'live', via: 'command', fetchedAt: 0, models: [{ id: 'exact-model', label: 'Exact Model', efforts: ['high'] }] });
      expect((await provider.buildSpawnCommand({ cwd, model: 'exact-model', effort: 'low' })).args).toContain('low');
      peek.mockRestore();
    });

    it('refuses a Dispatcher launch: no documented switch turns off its browser control', async () => {
      await expect(provider.buildSpawnCommand({ cwd, noDesktopControl: true })).rejects.toThrow(/browser control/);
    });

    it('refuses a sandbox or approval policy it has no verified mapping for', async () => {
      await expect(provider.buildSpawnCommand({ cwd, sandbox: 'read-only' })).rejects.toThrow(/No verified mapping/);
    });

    it('adds no environment variables of its own (the launch shell env is inherited as for every provider)', async () => {
      const result = await provider.buildSpawnCommand({ cwd, access: 'full_access' });
      expect(result.env).toBeUndefined();
    });
  });

  describe('buildHeadlessCommand', () => {
    const opts = { cwd: '/work', requiresClubhouseTools: false, mission: 'Inert prompt', access: 'full_access' as const };
    it('uses unmodified -p with explicit Full access and structured results', async () => {
      const built = await provider.buildHeadlessCommand({ ...opts, model: 'model', effort: 'low', systemPrompt: 'Be brief.' });
      expect(built).toMatchObject({ binary: '/home/user/.local/bin/agy', outputKind: 'stream-json', processGroup: true, requireSuccessfulResult: true });
      expect(built!.args).toEqual(['--settings', '{"agentMode":""}', '--dangerously-skip-permissions', '--model', 'model', '--effort', 'low', '-p', 'Be brief.\n\nInert prompt', '--output-format', 'stream-json', '--disable-slash-commands']);
      expect(built!.createEventNormalizer).toBeTypeOf('function');
    });
    it.each(['low', 'medium', 'high', 'xhigh', 'max'])('passes effort %s unchanged to a headless command without running it', async (effort) => {
      const built = await provider.buildHeadlessCommand({ ...opts, model: 'exact-model', effort });
      expect(built!.args[built!.args.indexOf('--effort') + 1]).toBe(effort);
      expect(built!.args[built!.args.indexOf('--model') + 1]).toBe('exact-model');
    });
    it('refuses an invalid headless effort before any probe', async () => {
      await expect(provider.buildHeadlessCommand({ ...opts, effort: 'turbo' })).rejects.toThrow('Antigravity effort must be one of');
      expect(execFile).not.toHaveBeenCalled();
    });
    it.each(['ask', 'plan', 'auto_edit', 'auto'] as const)('refuses %s without raising access', async (access) => {
      await expect(provider.buildHeadlessCommand({ ...opts, access })).rejects.toThrow(/existing Full access grant/);
      expect(execFile).not.toHaveBeenCalled();
    });
    it('maps the one-off no-tools contract to documented deny rules for this session only', async () => {
      const built = await provider.buildHeadlessCommand({ ...opts, disallowedTools: [...ANTIGRAVITY_NO_TOOLS] });
      expect(JSON.parse(built!.args[built!.args.indexOf('--settings') + 1])).toEqual({ agentMode: '', permissions: { deny: ['read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'command(*)', 'mcp(*)'] } });
      expect(built!.args).toContain('--dangerously-skip-permissions');
    });
    it('refuses direct no-persistence and unsupported tool/output restrictions', async () => {
      await expect(provider.buildHeadlessCommand({ ...opts, noSessionPersistence: true })).rejects.toThrow(/session history/);
      await expect(provider.buildHeadlessCommand({ ...opts, disallowedTools: ['Bash'] })).rejects.toThrow(/custom tool restriction/);
      await expect(provider.buildHeadlessCommand({ ...opts, outputFormat: 'text' })).rejects.toThrow(/stream-json/);
      await expect(provider.buildHeadlessCommand({ ...opts, noDesktopControl: true })).rejects.toThrow(/browser control/);
    });
    it.each([true, undefined])('allows Clubhouse-dependent runs (%s) through the ordinary bridge', async (requiresClubhouseTools) => {
      const built = await provider.buildHeadlessCommand({ ...opts, requiresClubhouseTools });
      expect(built!.args).toContain('-p');
      expect(JSON.parse(built!.args[built!.args.indexOf('--settings') + 1])).toEqual({ agentMode: '' });
    });
    it('keeps a native-only persistence capability and refuses a missing mission', async () => {
      expect(provider.getCapabilities().headlessSessionPersistence).toBe('native-only');
      expect(await provider.buildHeadlessCommand({ cwd: '/work', access: 'full_access' })).toBeNull();
    });
  });

  describe('models', () => {
    it('parses the documented agy models listing', () => {
      const out = [
        'gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)',
        'gemini-4-neon-high             Gemini 4 Neon (High)',
        '...',
        'gemini-pro-orchestrator        Orchestrator (Carbon)',
        '',
      ].join('\n');
      expect(parseAgyModels(out)).toEqual([
        { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
        { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
      ]);
    });

    it('skips lines outside the slug-column-name format', () => {
      expect(parseAgyModels('--model  x\n-rf\n')).toBeNull();
      expect(parseAgyModels('')).toBeNull();
      expect(parseAgyModels('Warning\nAvailable models:\nWarning: update available\n')).toBeNull();
      expect(parseAgyModels('Warning: something\na-1  A One\r\na-1  dup\r\nb\tB\r\n')).toEqual([{ id: 'a-1', label: 'A One' }, { id: 'b', label: 'B' }]);
    });

    it('refuses output with more model lines than it accepts, rather than cutting it off', () => {
      const many = Array.from({ length: 501 }, (_, i) => `m-${i}  Model ${i}`).join('\n');
      expect(() => parseAgyModels(many)).toThrow(/more than 500/);
      expect(parseAgyModels(many.split('\n').slice(0, 500).join('\n'))).toHaveLength(500);
    });

    it('turns an oversized listing into a rejected probe inside the execFile callback, not an uncaught error', async () => {
      const many = Array.from({ length: 501 }, (_, i) => `m-${i}  Model ${i}`).join('\n');
      execReturns(many);
      const uncaught = vi.fn();
      process.on('uncaughtException', uncaught);
      try {
        const ctx = { binary: '/x/agy', cwd: '/tmp', signal: new AbortController().signal, timeoutMs: 1000 };
        await expect(probeAgyModels(ctx)).rejects.toThrow(/agy models output refused: .*more than 500/);
        for (let i = 0; i < 16; i++) await Promise.resolve();
        expect(uncaught).not.toHaveBeenCalled();
      } finally {
        process.off('uncaughtException', uncaught);
      }
    });

    it('resolves a normal listing through the same callback', async () => {
      execReturns('gemini-4-neon-high   Gemini 4 Neon (High)\n');
      const ctx = { binary: '/x/agy', cwd: '/tmp', signal: new AbortController().signal, timeoutMs: 1000 };
      expect(await probeAgyModels(ctx)).toEqual([{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
      expect(vi.mocked(execFile).mock.calls[0][1]).toEqual(['models']);
    });

    it('accepts only listed slugs and default', () => {
      const list: ModelList = { models: [{ id: 'default', label: 'Default' }, { id: 'gemini-4-neon-high', label: 'x' }], source: 'live', via: 'handshake', fetchedAt: 0 };
      expect(provider.acceptsModel('gemini-4-neon-high', list)).toBe(true);
      expect(provider.acceptsModel('default', list)).toBe(true);
      expect(provider.acceptsModel('gemini-3-pro', list)).toBe(false);
    });

    it('never peeks by spawning', () => {
      expect(provider.peekModels()).toBeNull();
      expect(execFile).not.toHaveBeenCalled();
    });

    it('refreshes Antigravity model choices after a short cache lifetime or invalidation without a restart (#4706)', async () => {
      vi.useFakeTimers();
      try {
        execReturns('gemini-4-hydrogen-high   Gemini 4 Hydrogen (High)\n');
        const before = await provider.getModelOptions();
        expect(before.map((m) => m.id)).toEqual(['default', 'gemini-4-hydrogen-high']);

        execReturns([
          'gemini-4-neon-high   Gemini 4 Neon (High)',
          'gemini-4-carbon-high   Gemini 4 Carbon (High)',
          'gemini-4-hydrogen-high   Gemini 4 Hydrogen (High)',
          'gemini-pro-orchestrator-neon   Orchestrator (Neon)',
        ].join('\n'));

        // Still cached inside the short TTL, then refreshes once 60s elapse (not 10 minutes).
        await vi.advanceTimersByTimeAsync(59_000);
        expect((await provider.getModelOptions()).map((m) => m.id)).toEqual(['default', 'gemini-4-hydrogen-high']);

        await vi.advanceTimersByTimeAsync(2_000);
        expect((await provider.getModelOptions()).map((m) => m.id)).toEqual([
          'default',
          'gemini-4-neon-high',
          'gemini-4-carbon-high',
          'gemini-4-hydrogen-high',
          'gemini-pro-orchestrator-neon',
        ]);

        // Explicit invalidation refreshes immediately without waiting for TTL expiry.
        execReturns('gemini-4-neon-xhigh   Gemini 4 Neon (XHigh)\n');
        provider.invalidateModelCache();
        expect((await provider.getModelOptions()).map((m) => m.id)).toEqual(['default', 'gemini-4-neon-xhigh']);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
