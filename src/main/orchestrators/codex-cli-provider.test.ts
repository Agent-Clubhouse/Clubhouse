import { resolveProcessLaunch } from '../util/process-launch';
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import * as path from 'path';
import { app } from 'electron';
import * as os from 'os';

vi.mock('fs', () => ({
  existsSync: vi.fn(() => false),
  readFileSync: vi.fn(() => { throw new Error('ENOENT'); }),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  unlinkSync: vi.fn(),
}));

vi.mock('fs/promises', () => ({
  readFile: vi.fn(async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
  writeFile: vi.fn(async () => {}),
  mkdir: vi.fn(async () => {}),
  stat: vi.fn(async () => ({ isDirectory: () => true, birthtime: new Date('2026-04-01T10:00:00Z'), mtime: new Date('2026-04-01T12:00:00Z') })),
  realpath: vi.fn(async (p: string) => p),
  access: vi.fn(async () => { throw new Error('ENOENT'); }),
  readdir: vi.fn(async () => []),
  open: vi.fn(async () => { throw new Error('ENOENT'); }),
}));

// Launch resolution has filesystem/Windows integration coverage in process-launch.test.ts.
vi.mock('../util/process-launch', () => ({
  resolveProcessLaunch: vi.fn((binary: string, args: string[]) => ({ binary, args })),
}));

vi.mock('child_process', () => ({
  execSync: vi.fn(() => { throw new Error('not found'); }),
  execFile: vi.fn((_cmd: string, args: string[], _opts: unknown, cb: (...args: unknown[]) => void) => {
    // Support --version for checkAvailability validation
    if (args && args[0] === '--version') {
      return cb(null, '1.0.0', '');
    }
    return cb(new Error('not found'), '', '');
  }),
}));

vi.mock('../util/shell', () => {
  const shell = {
    getShellEnvironment: vi.fn(() => ({
      PATH: `/usr/local/bin${path.delimiter}/usr/bin`,
      OPENAI_API_KEY: 'sk-test-key',
    })),
    invalidateShellEnvironmentCache: vi.fn(),
  };
  // #5511: the async reads answer with whatever getShellEnvironment() is mocked to.
  return { ...shell, loadShellEnvironment: vi.fn(async () => shell.getShellEnvironment()), refreshShellEnvironment: vi.fn(async () => shell.getShellEnvironment()) };
});

vi.mock('../services/log-service', () => ({
  appLog: vi.fn(),
}));

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as childProcess from 'child_process';
import { getShellEnvironment, invalidateShellEnvironmentCache, refreshShellEnvironment } from '../util/shell';
import { appLog } from '../services/log-service';
import { CODEX_FEATURES_LIST_TIMEOUT_MS, CodexCliProvider, parseCodexDebugModels, parseCodexFeatureList } from './codex-cli-provider';
import { getBridgeScriptPath } from '../services/clubhouse-mcp/injection';
import { buildHookCurlCommand } from './shared';
import { skillsFolderOf } from '../../shared/skills-folder';
import { onAppEvent, publishFromHookEvent, resetAppEventBus, type AppEvent } from '../services/app-event-bus';

afterEach(() => resetAppEventBus());

const DEFAULT_SHELL_ENV = { PATH: `/usr/local/bin${path.delimiter}/usr/bin`, OPENAI_API_KEY: 'sk-test-key' };

/** CODEX_HOME as the environment Clubhouse launches agents with sets it, for one test. */
function withLaunchCodexHome(home: string): void {
  vi.mocked(getShellEnvironment).mockReturnValue({ ...DEFAULT_SHELL_ENV, CODEX_HOME: home });
  onTestFinished(() => { vi.mocked(getShellEnvironment).mockReturnValue({ ...DEFAULT_SHELL_ENV }); });
}

/** Match any path whose basename is 'codex' (with or without .exe/.cmd) */
function isCodexPath(p: string | Buffer | URL): boolean {
  const base = path.basename(String(p));
  return base === 'codex' || base === 'codex.exe' || base === 'codex.cmd';
}

describe('CodexCliProvider', () => {
  let provider: CodexCliProvider;

  beforeEach(() => {
    provider = new CodexCliProvider();
    vi.clearAllMocks();
    // Default: binary found at standard path
    vi.mocked(fs.existsSync).mockImplementation((p) => isCodexPath(p as string));
  });

  describe('independent sandbox and approval (#3686)', () => {
    it.each(['read-only', 'workspace-write', 'danger-full-access'] as const)('keeps explicit %s even at Full access, including resume', async (sandbox) => {
      for (const resume of [false, true]) {
        const { args } = await provider.buildSpawnCommand({ cwd: '/p', freeAgentMode: true, permissionMode: 'skip-all', sandbox, approvalPolicy: 'on-request', resume, sessionId: 'chosen-session' });
        expect(args).toContain('--sandbox');
        expect(args[args.indexOf('--sandbox') + 1]).toBe(sandbox);
        expect(args[args.indexOf('--ask-for-approval') + 1]).toBe('on-request');
        expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
        if (resume) expect(args.slice(0, 2)).toEqual(['resume', 'chosen-session']);
      }
    });
    it('refuses terminal untrusted instead of substituting on-request', async () => {
      await expect(provider.buildSpawnCommand({ cwd: '/p', approvalPolicy: 'untrusted' })).rejects.toThrow('requires chat');
    });
    it('headless preserves read-only under never and refuses interactive/resume overrides', async () => {
      const result = await provider.buildHeadlessCommand({ cwd: '/p', mission: 'test', sandbox: 'read-only', approvalPolicy: 'never', permissionMode: 'skip-all' });
      expect(result?.args).toContain('read-only');
      expect(result?.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
      await expect(provider.buildHeadlessCommand({ cwd: '/p', mission: 'test', approvalPolicy: 'on-request' })).rejects.toThrow('cannot show');
      await expect(provider.buildHeadlessCommand({ cwd: '/p', mission: 'test', resume: true, sandbox: 'read-only' })).rejects.toThrow('exec resume');
    });
  });

  describe('identity', () => {
    it('has correct id', () => {
      expect(provider.id).toBe('codex-cli');
    });

    it('has correct displayName', () => {
      expect(provider.displayName).toBe('Codex CLI');
    });

    it('has correct shortName', () => {
      expect(provider.shortName).toBe('CX');
    });

    it('has Beta badge', () => {
      expect(provider.badge).toBe('Beta');
    });
  });

  describe('conventions', () => {
    it('uses .codex config dir', () => {
      expect(provider.conventions.configDir).toBe('.codex');
    });

    it('uses AGENTS.md for local instructions', () => {
      expect(provider.conventions.localInstructionsFile).toBe('AGENTS.md');
    });

    it('uses AGENTS.md as legacy instructions', () => {
      expect(provider.conventions.legacyInstructionsFile).toBe('AGENTS.md');
    });

    it('uses .codex/config.toml for MCP config', () => {
      expect(provider.conventions.mcpConfigFile).toBe('.codex/config.toml');
    });

    it('uses skills dir', () => {
      expect(provider.conventions.skillsDir).toBe('skills');
    });

    it('reads repository skills from .agents/skills, and used .codex/skills before', () => {
      expect(skillsFolderOf(provider.conventions)).toBe('.agents/skills');
      expect(provider.conventions.previousSkillsRoots).toEqual(['.codex/skills']);
    });

    it('uses agents dir for templates', () => {
      expect(provider.conventions.agentTemplatesDir).toBe('agents');
    });

    it('uses config.toml for local settings', () => {
      expect(provider.conventions.localSettingsFile).toBe('config.toml');
    });
  });

  describe('getCapabilities', () => {
    it('supports headless mode', () => {
      expect(provider.getCapabilities().headless).toBe(true);
    });

    it('supports structured output', () => {
      // `codex exec --json` is structured; the provider ships a normalizer that
      // maps it into stream-json for the shared headless pipeline.
      expect(provider.getCapabilities().structuredOutput).toBe(true);
    });

    it('supports hooks', () => {
      expect(provider.getCapabilities().hooks).toBe(true);
    });

    it('supports session resume', () => {
      expect(provider.getCapabilities().sessionResume).toBe(true);
    });

    it('supports permissions via sandbox modes', () => {
      expect(provider.getCapabilities().permissions).toBe(true);
    });

    it('ignores tools/list_changed (#2603)', () => {
      expect(provider.getCapabilities().ignoresToolListChanged).toBe(true);
    });

    it('returns object with all required keys', () => {
      const caps = provider.getCapabilities();
      expect(typeof caps.headless).toBe('boolean');
      expect(typeof caps.structuredOutput).toBe('boolean');
      expect(typeof caps.hooks).toBe('boolean');
      expect(typeof caps.sessionResume).toBe('boolean');
      expect(typeof caps.permissions).toBe('boolean');
    });
  });

  describe('checkAvailability', () => {
    it('returns available when binary exists, runs, and API key is set', async () => {
      const result = await provider.checkAvailability();
      expect(result.available).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('returns error when binary not found', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      const result = await provider.checkAvailability();
      expect(result.available).toBe(false);
      expect(result.error).toMatch(/Could not find/);
    });

    it('error message includes binary name when not found', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      const result = await provider.checkAvailability();
      expect(result.error).toMatch(/codex/);
    });

    it('returns error when binary found but fails to execute', async () => {
      vi.mocked(childProcess.execFile).mockImplementation(
        (_cmd: string, _args: unknown, _opts: unknown, cb: any) => cb(new Error('exec failed'), '', '')
      );

      const result = await provider.checkAvailability();
      expect(result.available).toBe(false);
      expect(result.error).toMatch(/failed to execute/);
      expect(result.error).toMatch(/Reinstall/);
    });

    it('does not block when OPENAI_API_KEY is missing (delegates to binary)', async () => {
      vi.mocked(getShellEnvironment).mockReturnValue({
        PATH: `/usr/local/bin${path.delimiter}/usr/bin`,
      });

      const result = await provider.checkAvailability();
      expect(result.available).toBe(true);
    });

    it('re-reads the shell environment, without blocking main, before checking (#5511)', async () => {
      await provider.checkAvailability();
      expect(refreshShellEnvironment).toHaveBeenCalled();
      expect(invalidateShellEnvironmentCache).not.toHaveBeenCalled();
    });

    it('uses the prepared launch with shell disabled (#2239)', async () => {
      vi.mocked(resolveProcessLaunch).mockReturnValueOnce({ binary: 'resolved-cmd.exe', args: ['escaped-line'], windowsVerbatimArguments: true });
      await provider.checkAvailability();
      expect(childProcess.execFile).toHaveBeenCalledWith('resolved-cmd.exe', ['escaped-line'], expect.objectContaining({ shell: false, windowsVerbatimArguments: true }), expect.any(Function));
    });

    it('passes shell environment to execFile for --version check', async () => {
      const mockEnv = {
        PATH: '/custom/path:/usr/bin',
        OPENAI_API_KEY: 'sk-test-key',
        HOME: '/home/user',
      };
      vi.mocked(getShellEnvironment).mockReturnValue(mockEnv);

      await provider.checkAvailability();

      // execFile is called with (binary, args, opts, cb) — verify opts.env
      const calls = vi.mocked(childProcess.execFile).mock.calls;
      const versionCall = calls.find((c) => (c[1] as string[])?.[0] === '--version');
      expect(versionCall).toBeDefined();
      const opts = versionCall![2] as Record<string, unknown>;
      expect(opts.env).toEqual(mockEnv);
    });

    it('succeeds with OPENAI_BASE_URL and no OPENAI_API_KEY', async () => {
      vi.mocked(getShellEnvironment).mockReturnValue({
        PATH: `/usr/local/bin${path.delimiter}/usr/bin`,
        OPENAI_BASE_URL: 'https://custom-endpoint.com',
      });

      const result = await provider.checkAvailability();
      expect(result.available).toBe(true);
    });
  });

  describe('context choice (#2660)', () => {
    const catalog = JSON.stringify({ models: [
      { slug: 'gpt-6-astra', visibility: 'list', priority: 1, context_window: 272000, max_context_window: 872000, effective_context_window_percent: 95 },
      { slug: 'gpt-5.5', visibility: 'list', priority: 2, context_window: 272000, max_context_window: 272000, effective_context_window_percent: 95 },
    ] });
    const reads = () => vi.mocked(childProcess.execFile).mock.calls.filter((c) => (c[1] as string[])?.[0] === 'debug');
    const original = vi.mocked(childProcess.execFile).getMockImplementation();
    // promisify on a plain mock resolves its first value, so that value carries stdout.
    const answer = (stdout: string | Error) => vi.mocked(childProcess.execFile).mockImplementation(((...a: unknown[]) => {
      const cb = a.at(-1) as (...r: unknown[]) => void;
      if ((a[1] as string[] | undefined)?.[0] !== 'debug') return cb(null, { stdout: '1.0.0', stderr: '' });
      return stdout instanceof Error ? cb(stdout) : cb(null, { stdout, stderr: '' });
    }) as never);
    beforeEach(() => { vi.mocked(childProcess.execFile).mockClear(); });
    afterEach(() => { vi.mocked(childProcess.execFile).mockImplementation(original as never); });

    it('passes the window as a -c override before the trailing prompt', async () => {
      const { args, trailingArgs } = await provider.buildSpawnCommand({ cwd: '/p', contextWindow: '500000', mission: 'go' });
      expect(args.slice(args.indexOf('-c'), args.indexOf('-c') + 2)).toEqual(['-c', 'model_context_window=500000']);
      expect(trailingArgs).toEqual(['go']);
      expect((await provider.buildSpawnCommand({ cwd: '/p' })).args).not.toContain('-c');
    });

    it('uses the prepared launch with shell disabled (#2239)', async () => {
      vi.mocked(resolveProcessLaunch).mockReturnValueOnce({ binary: 'resolved-cmd.exe', args: ['escaped-line'], windowsVerbatimArguments: true });
      await provider.getContextWindowOptions('default');
      expect(childProcess.execFile).toHaveBeenCalledWith('resolved-cmd.exe', ['escaped-line'], expect.objectContaining({ shell: false, windowsVerbatimArguments: true }), expect.any(Function));
    });

    it('reads the catalog once for many looks, and shares one read', async () => {
      answer(catalog);
      const [a, b] = await Promise.all([provider.getContextWindowOptions('gpt-6-astra'), provider.getContextWindowOptions('gpt-5.5')]);
      await provider.getContextWindowOptions('gpt-6-astra');
      expect(reads()).toHaveLength(1);
      expect(a).toMatchObject({ configurable: true, kind: 'context_window', defaultTokens: 258_400, maxTokens: 828_400 });
      expect(b).toMatchObject({ configurable: false, state: 'unsupported' });
    });

    it('a saved model of default means the catalog default', async () => {
      answer(catalog);
      expect(await provider.getContextWindowOptions('default')).toMatchObject({ configurable: true, maxTokens: 828_400 });
    });

    it('is unavailable when the catalog cannot be read, and does not ask again each look', async () => {
      answer(new Error('nope'));
      expect(await provider.getContextWindowOptions('gpt-6-astra')).toMatchObject({ configurable: false, state: 'unavailable' });
      await provider.getContextWindowOptions('gpt-6-astra');
      expect(reads()).toHaveLength(1);
    });

    it('is unavailable when the output is not the expected shape', async () => {
      answer('not json');
      expect(await provider.getContextWindowOptions('gpt-6-astra')).toMatchObject({ configurable: false, state: 'unavailable' });
    });
  });

  describe('buildSpawnCommand — effort (#2671)', () => {
    it('passes an effort as a config override, on a resume too, with the mission still last', async () => {
      const started = await provider.buildSpawnCommand({ cwd: '/p', effort: 'high', mission: 'Go' });
      expect(started.args).toEqual(['-c', 'model_reasoning_effort=high']);
      expect(started.trailingArgs).toEqual(['Go']);
      const resumed = await provider.buildSpawnCommand({ cwd: '/p', resume: true, sessionId: 's1', effort: 'low' });
      expect(resumed.args).toEqual(['resume', 's1', '-c', 'model_reasoning_effort=low']);
    });

    it('passes it next to a context choice', async () => {
      const { args, trailingArgs } = await provider.buildSpawnCommand({ cwd: '/p', effort: 'high', contextWindow: '500000', mission: 'Go' });
      expect(args).toEqual(['-c', 'model_context_window=500000', '-c', 'model_reasoning_effort=high']);
      expect(trailingArgs).toEqual(['Go']);
    });

    it('passes nothing without one', async () => {
      expect((await provider.buildSpawnCommand({ cwd: '/p' })).args).toEqual([]);
    });
  });

  describe('buildSpawnCommand — no desktop control (#3185)', () => {
    it('turns plugins off, so computer use and the browser are gone, with the mission still last', async () => {
      const { args, trailingArgs } = await provider.buildSpawnCommand({ cwd: '/p', noDesktopControl: true, mission: 'Go' });
      expect(args).toEqual(['--disable', 'plugins']);
      expect(trailingArgs).toEqual(['Go']);
      expect(provider.desktopControlOffArgs()).toEqual(['--disable', 'plugins']);
    });
  });

  describe('buildSpawnCommand — no native sub-agents (#3781)', () => {
    const SUBAGENTS_OFF = ['--disable', 'multi_agent', '--disable', 'multi_agent_v2'];
    const LIST = [
      'apps                       stable       true',
      'code_mode_host             stable       true',
      'collaboration_modes        removed      false',
      'multi_agent                deprecated   true',
      'multi_agent_v2             stable       false',
    ].join('\n');
    const original = vi.mocked(childProcess.execFile).getMockImplementation();
    const cli = { version: 'codex-cli 0.177.1' as string, features: LIST as string | Error };
    // promisify on a plain mock resolves its first value, so that value carries stdout.
    beforeEach(() => {
      cli.version = 'codex-cli 0.177.1';
      cli.features = LIST;
      vi.mocked(childProcess.execFile).mockClear();
      vi.mocked(childProcess.execFile).mockImplementation(((...a: unknown[]) => {
        const cb = a.at(-1) as (...r: unknown[]) => void;
        const args = a[1] as string[];
        if (args[0] === '--version') return cb(null, { stdout: `${cli.version}\n`, stderr: '' });
        if (args[0] === 'features' && args[1] === 'list') {
          return cli.features instanceof Error ? cb(cli.features) : cb(null, { stdout: cli.features, stderr: '' });
        }
        return cb(new Error('not found'));
      }) as never);
    });
    afterEach(() => { vi.mocked(childProcess.execFile).mockImplementation(original as never); });
    const featureReads = () => vi.mocked(childProcess.execFile).mock.calls.filter((c) => (c[1] as string[])?.[0] === 'features');

    it('turns off each sub-agent feature the installed Codex lists, with the mission still last', async () => {
      expect((await provider.checkAvailability()).available).toBe(true);
      const { args, trailingArgs } = await provider.buildSpawnCommand({ cwd: '/p', noNativeSubagents: true, mission: 'Go' });
      expect(args).toEqual(SUBAGENTS_OFF);
      expect(trailingArgs).toEqual(['Go']);
      // Local and bounded: a short timeout, never a shell.
      expect(featureReads()[0]![2]).toMatchObject({ timeout: CODEX_FEATURES_LIST_TIMEOUT_MS, shell: false });
    });

    it('passes only the key a Codex still lists', async () => {
      cli.features = LIST.split('\n').filter((row) => !row.startsWith('multi_agent ')).join('\n');
      await provider.checkAvailability();
      expect(provider.nativeSubagentsOffArgs()).toEqual(['--disable', 'multi_agent_v2']);
    });

    it('passes nothing when not asked', async () => {
      await provider.checkAvailability();
      expect((await provider.buildSpawnCommand({ cwd: '/p' })).args).toEqual([]);
    });

    it.each([
      ['the list fails', new Error('Error: unknown command')],
      ['the list times out', Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' })],
      ['the list has neither key', 'apps   stable   true'],
    ])('passes nothing when %s, and the start goes on', async (_label, features) => {
      cli.features = features;
      expect((await provider.checkAvailability()).available).toBe(true);
      expect((await provider.buildSpawnCommand({ cwd: '/p', noNativeSubagents: true })).args).toEqual([]);
    });

    it('passes nothing before any availability check', async () => {
      expect((await new CodexCliProvider().buildSpawnCommand({ cwd: '/p', noNativeSubagents: true })).args).toEqual([]);
    });

    it('reads the list once per version, and again when the version changes', async () => {
      await provider.checkAvailability();
      await provider.checkAvailability();
      expect(featureReads()).toHaveLength(1);
      cli.version = 'codex-cli 0.178.0';
      cli.features = 'multi_agent_v2   stable   false';
      await provider.checkAvailability();
      expect(featureReads()).toHaveLength(2);
      expect(provider.nativeSubagentsOffArgs()).toEqual(['--disable', 'multi_agent_v2']);
    });

    it('forgets the features when a later check fails', async () => {
      await provider.checkAvailability();
      vi.mocked(childProcess.execFile).mockImplementation(((...a: unknown[]) => (a.at(-1) as (e: Error) => void)(new Error('exec failed'))) as never);
      expect((await provider.checkAvailability()).available).toBe(false);
      expect(provider.nativeSubagentsOffArgs()).toEqual([]);
    });

    it('keeps the flags when another start checks while this one is still starting', async () => {
      // Two helpers in a fan-out: each check runs, then each build; neither check wipes the other's answer.
      const first = provider.checkAvailability();
      const second = provider.checkAvailability();
      await Promise.all([first, second]);
      expect(featureReads()).toHaveLength(1);
      expect((await provider.buildSpawnCommand({ cwd: '/p', noNativeSubagents: true })).args).toEqual(SUBAGENTS_OFF);
      // A third check still waiting on `codex --version` leaves the answer in place too.
      const answer = vi.mocked(childProcess.execFile).getMockImplementation() as (...a: unknown[]) => unknown;
      let release: (() => void) | undefined;
      vi.mocked(childProcess.execFile).mockImplementation(((...a: unknown[]) => {
        if ((a[1] as string[])[0] === '--version' && !release) { release = () => { answer(...a); }; return undefined; }
        return answer(...a);
      }) as never);
      const third = provider.checkAvailability();
      await vi.waitFor(() => expect(release).toBeDefined());
      expect((await provider.buildSpawnCommand({ cwd: '/p', noNativeSubagents: true })).args).toEqual(SUBAGENTS_OFF);
      release!();
      await third;
      expect(provider.nativeSubagentsOffArgs()).toEqual(SUBAGENTS_OFF);
    });

    it('uses the list of the Codex the latest check found, not an older one', async () => {
      await provider.checkAvailability();
      cli.version = 'codex-cli 0.178.0';
      cli.features = 'apps   stable   true';
      await provider.checkAvailability();
      expect(provider.nativeSubagentsOffArgs()).toEqual([]);
      // Back to the first version: its list is still known, with no new read.
      cli.version = 'codex-cli 0.177.1';
      await provider.checkAvailability();
      expect(featureReads()).toHaveLength(2);
      expect(provider.nativeSubagentsOffArgs()).toEqual(SUBAGENTS_OFF);
    });

    it('passes nothing for a newly found Codex while its list is still being read, never the older list', async () => {
      await provider.checkAvailability();
      cli.version = 'codex-cli 0.178.0';
      const answer = vi.mocked(childProcess.execFile).getMockImplementation() as (...a: unknown[]) => unknown;
      let release: (() => void) | undefined;
      vi.mocked(childProcess.execFile).mockImplementation(((...a: unknown[]) => {
        if ((a[1] as string[])[0] === 'features' && !release) { release = () => { answer(...a); }; return undefined; }
        return answer(...a);
      }) as never);
      const check = provider.checkAvailability();
      await vi.waitFor(() => expect(release).toBeDefined());
      expect(provider.nativeSubagentsOffArgs()).toEqual([]);
      release!();
      await check;
      expect(provider.nativeSubagentsOffArgs()).toEqual(SUBAGENTS_OFF);
    });

    it('tries a failed list again on the next start, passing nothing until it reads', async () => {
      cli.features = new Error('timed out');
      await provider.checkAvailability();
      expect(provider.nativeSubagentsOffArgs()).toEqual([]);
      await provider.checkAvailability();
      expect(featureReads()).toHaveLength(2);
      expect(provider.nativeSubagentsOffArgs()).toEqual([]);
      cli.features = LIST;
      await provider.checkAvailability();
      expect(featureReads()).toHaveLength(3);
      expect(provider.nativeSubagentsOffArgs()).toEqual(SUBAGENTS_OFF);
    });

    it('puts the flags before `exec` on a headless run, fresh or resumed', async () => {
      await provider.checkAvailability();
      const fresh = await provider.buildHeadlessCommand({ cwd: '/p', mission: 'Go', noNativeSubagents: true });
      expect(fresh!.args.slice(0, 5)).toEqual([...SUBAGENTS_OFF, 'exec']);
      const resumed = await provider.buildHeadlessCommand({ cwd: '/p', mission: 'Go', resume: true, sessionId: 's-1', noNativeSubagents: true });
      expect(resumed!.args.slice(0, 7)).toEqual([...SUBAGENTS_OFF, 'exec', 'resume', 's-1']);
      expect((await provider.buildHeadlessCommand({ cwd: '/p', mission: 'Go' }))!.args[0]).toBe('exec');
    });

    it('reads feature keys from the list, leaving out removed ones and headers', () => {
      expect([...parseCodexFeatureList(`FEATURE   STAGE   ENABLED\n${LIST}\n\n`)].sort())
        .toEqual(['apps', 'code_mode_host', 'multi_agent', 'multi_agent_v2']);
    });
  });

  describe('buildSpawnCommand — session resume', () => {
    it('resumes the most recent session with `resume --last` when no id is given', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p', resume: true });
      expect(args.slice(0, 2)).toEqual(['resume', '--last']);
    });

    it('resumes a specific session by id instead of the most recent one', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p', resume: true, sessionId: '019fe8e8-3d42-7c12-8acd-23da607b445a',
      });
      // `codex resume [SESSION_ID] [PROMPT]` — the id is a positional, not a flag
      expect(args.slice(0, 2)).toEqual(['resume', '019fe8e8-3d42-7c12-8acd-23da607b445a']);
      expect(args).not.toContain('--last');
    });

    // #2074: the resume queue sends no mission, so a resumed session gets no new prompt
    it('a resumed spawn without a mission has no trailing prompt', async () => {
      const result = await provider.buildSpawnCommand({ cwd: '/p', resume: true, sessionId: 'sess-1', interactive: true });
      expect(result.args).toEqual(['resume', 'sess-1']);
      expect(result.trailingArgs ?? []).toEqual([]);
    });

    // A wake with a task (Sleeping view) resumes and sends the new task
    it('a resumed spawn with a mission passes it as the prompt', async () => {
      const result = await provider.buildSpawnCommand({ cwd: '/p', resume: true, sessionId: 'sess-1', mission: 'New task', interactive: true });
      expect(result.args.slice(0, 2)).toEqual(['resume', 'sess-1']);
      expect(result.trailingArgs).toEqual(['New task']);
    });

    it('ignores sessionId when resume is not requested', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p', sessionId: 'abc-123' });
      expect(args).not.toContain('resume');
      expect(args).not.toContain('abc-123');
    });

    it('keeps the prompt in trailingArgs so injected flags cannot displace it', async () => {
      const { args, trailingArgs } = await provider.buildSpawnCommand({
        cwd: '/p', resume: true, sessionId: 'sess-1', mission: 'keep going',
      });
      expect(args).not.toContain('keep going');
      expect(trailingArgs).toEqual(['keep going']);
    });
  });

  describe('buildSpawnCommand — permissionMode', () => {
    it('bypasses sandbox and approvals for skip-all', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p', freeAgentMode: true, permissionMode: 'skip-all',
      });
      expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
      // The bypass flag replaces the sandbox pair — passing both is contradictory
      expect(args).not.toContain('--sandbox');
      expect(args).not.toContain('--ask-for-approval');
    });

    it('sandboxes without prompting for auto', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p', freeAgentMode: true, permissionMode: 'auto',
      });
      expect(args).toEqual(['--sandbox', 'workspace-write', '--ask-for-approval', 'never']);
      expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    });

    it('defaults to the sandboxed pair when permissionMode is unset', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p', freeAgentMode: true });
      expect(args).toEqual(['--sandbox', 'workspace-write', '--ask-for-approval', 'never']);
    });

    it('emits no autonomy flags when freeAgentMode is off, whatever the mode', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p', permissionMode: 'skip-all' });
      expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
      expect(args).not.toContain('--sandbox');
    });
  });

  describe('buildSpawnCommand', () => {
    it('returns binary path and empty args by default', async () => {
      const { binary, args } = await provider.buildSpawnCommand({ cwd: '/project' });
      expect(binary).toContain('codex');
      expect(args).toEqual([]);
    });

    it('adds --model flag for non-default model', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p', model: 'gpt-5.3-codex' });
      expect(args).toContain('--model');
      expect(args).toContain('gpt-5.3-codex');
    });

    it('skips --model for default', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p', model: 'default' });
      expect(args).not.toContain('--model');
    });

    it('skips --model when undefined', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p' });
      expect(args).not.toContain('--model');
    });

    it('passes mission via trailingArgs, not args', async () => {
      const { args, trailingArgs } = await provider.buildSpawnCommand({
        cwd: '/p',
        mission: 'Fix the bug',
      });
      expect(args).not.toContain('Fix the bug');
      expect(trailingArgs).toEqual(['Fix the bug']);
    });

    it('combines system prompt and mission into a single trailing argument', async () => {
      const { trailingArgs } = await provider.buildSpawnCommand({
        cwd: '/p',
        systemPrompt: 'Be concise',
        mission: 'Fix the bug',
      });
      expect(trailingArgs).toEqual(['Be concise\n\nFix the bug']);
    });

    it('passes system prompt alone when no mission', async () => {
      const { trailingArgs } = await provider.buildSpawnCommand({
        cwd: '/p',
        systemPrompt: 'Be concise',
      });
      expect(trailingArgs).toEqual(['Be concise']);
    });

    it('returns no trailingArgs when neither mission nor systemPrompt is given', async () => {
      const { trailingArgs } = await provider.buildSpawnCommand({ cwd: '/p' });
      expect(trailingArgs).toEqual([]);
    });

    it('adds --sandbox workspace-write --ask-for-approval never when freeAgentMode is true', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p',
        freeAgentMode: true,
      });
      expect(args).toContain('--sandbox');
      expect(args).toContain('workspace-write');
      expect(args).toContain('--ask-for-approval');
      expect(args).toContain('never');
    });

    it('does not add sandbox/approval flags when freeAgentMode is false', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p',
        freeAgentMode: false,
      });
      expect(args).not.toContain('--sandbox');
      expect(args).not.toContain('--ask-for-approval');
    });

    it('does not add sandbox/approval flags when freeAgentMode is undefined', async () => {
      const { args } = await provider.buildSpawnCommand({ cwd: '/p' });
      expect(args).not.toContain('--sandbox');
      expect(args).not.toContain('--ask-for-approval');
    });

    it('places --sandbox before other flags', async () => {
      const { args, trailingArgs } = await provider.buildSpawnCommand({
        cwd: '/p',
        freeAgentMode: true,
        model: 'gpt-5.3-codex',
        mission: 'Fix bug',
      });
      expect(args[0]).toBe('--sandbox');
      expect(args).toContain('--model');
      expect(trailingArgs).toEqual(['Fix bug']);
    });

    it('combines all options correctly', async () => {
      const { args, trailingArgs } = await provider.buildSpawnCommand({
        cwd: '/p',
        model: 'gpt-5.2-codex',
        systemPrompt: 'Be careful',
        mission: 'Deploy it',
        freeAgentMode: true,
      });
      expect(args).toContain('--sandbox');
      expect(args).toContain('workspace-write');
      expect(args).toContain('--model');
      expect(args).toContain('gpt-5.2-codex');
      expect(trailingArgs).toEqual(['Be careful\n\nDeploy it']);
    });

    it('places buildMcpArgs output ahead of trailingArgs so the mission stays the final positional', async () => {
      const { args, trailingArgs } = await provider.buildSpawnCommand({
        cwd: '/p',
        freeAgentMode: true,
        model: 'gpt-5.3-codex',
        mission: 'Fix bug',
      });
      const mcpArgs = provider.buildMcpArgs({ clubhouse: {
        command: 'node',
        args: ['server.js'],
        env: { CLUBHOUSE_MCP_PORT: '12345' },
      } });
      const finalArgs = [...args, ...mcpArgs, ...(trailingArgs ?? [])];
      expect(finalArgs[finalArgs.length - 1]).toBe('Fix bug');
      expect(finalArgs.indexOf('-c')).toBeLessThan(finalArgs.length - 1);
    });

    it('does not add --dangerously-skip-permissions or --yolo', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p',
        freeAgentMode: true,
      });
      expect(args).not.toContain('--dangerously-skip-permissions');
      expect(args).not.toContain('--yolo');
    });

    it('does not add --allowedTools or --allow-tool (Codex uses sandbox, not per-tool)', async () => {
      const { args } = await provider.buildSpawnCommand({
        cwd: '/p',
        allowedTools: ['shell', 'apply_patch'],
      });
      expect(args).not.toContain('--allowedTools');
      expect(args).not.toContain('--allow-tool');
    });

    it('passes OPENAI_API_KEY through env when available', async () => {
      vi.mocked(getShellEnvironment).mockReturnValue({
        PATH: '/usr/bin',
        OPENAI_API_KEY: 'sk-test-key',
      });
      const { env } = await provider.buildSpawnCommand({ cwd: '/p' });
      expect(env).toBeDefined();
      expect(env!.OPENAI_API_KEY).toBe('sk-test-key');
    });

    it('passes OPENAI_BASE_URL through env when available', async () => {
      vi.mocked(getShellEnvironment).mockReturnValue({
        PATH: '/usr/bin',
        OPENAI_BASE_URL: 'https://custom.example.com',
      });
      const { env } = await provider.buildSpawnCommand({ cwd: '/p' });
      expect(env).toBeDefined();
      expect(env!.OPENAI_BASE_URL).toBe('https://custom.example.com');
    });

    it('returns empty env when no API keys in shell environment', async () => {
      vi.mocked(getShellEnvironment).mockReturnValue({
        PATH: '/usr/bin',
      });
      const { env } = await provider.buildSpawnCommand({ cwd: '/p' });
      expect(env).toBeDefined();
      expect(env!.OPENAI_API_KEY).toBeUndefined();
      expect(env!.OPENAI_BASE_URL).toBeUndefined();
    });
  });

  describe('getExitCommand', () => {
    it('returns /exit with carriage return', () => {
      expect(provider.getExitCommand()).toBe('/exit\r');
    });
  });

  describe('readInstructions', () => {
    it('reads from AGENTS.md at project root', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('project instructions');
      const result = await provider.readInstructions('/project');
      expect(result).toBe('project instructions');
      expect(fsp.readFile).toHaveBeenCalledWith(path.join('/project', 'AGENTS.md'), 'utf-8');
    });

    it('returns empty string when file does not exist', async () => {
      vi.mocked(fsp.readFile).mockRejectedValue(new Error('ENOENT'));
      const result = await provider.readInstructions('/project');
      expect(result).toBe('');
    });
  });

  describe('writeInstructions', () => {
    it('writes AGENTS.md at project root', async () => {
      await provider.writeInstructions('/project', 'new instructions');

      expect(fsp.mkdir).toHaveBeenCalledWith(
        path.join('/project'),
        { recursive: true }
      );
      expect(fsp.writeFile).toHaveBeenCalledWith(
        path.join('/project', 'AGENTS.md'),
        'new instructions',
        'utf-8'
      );
    });

    it('round-trip: write then read returns same content', async () => {
      const content = 'My custom instructions\nWith multiple lines';
      await provider.writeInstructions('/project', content);

      vi.mocked(fsp.readFile).mockResolvedValue(content);
      const result = await provider.readInstructions('/project');
      expect(result).toBe(content);
    });
  });

  describe('buildHeadlessCommand — session resume', () => {
    it('continues the most recent thread via the `exec resume` subcommand', async () => {
      const { args } = (await provider.buildHeadlessCommand({
        cwd: '/p', mission: 'and now the tests', resume: true,
      }))!;
      expect(args.slice(0, 4)).toEqual(['exec', 'resume', '--last', 'and now the tests']);
      expect(args).toContain('--json');
    });

    it('resumes a specific thread by id', async () => {
      const { args } = (await provider.buildHeadlessCommand({
        cwd: '/p', mission: 'and now the tests', resume: true, sessionId: 'thread-7',
      }))!;
      expect(args.slice(0, 4)).toEqual(['exec', 'resume', 'thread-7', 'and now the tests']);
    });

    it('omits --sandbox on the resume path — `codex exec resume` rejects it', async () => {
      const { args } = (await provider.buildHeadlessCommand({
        cwd: '/p', mission: 'go on', resume: true,
      }))!;
      expect(args).not.toContain('--sandbox');
      expect(args).not.toContain('--ask-for-approval');
    });

    it('never emits --continue, which Codex removed', async () => {
      const { args } = (await provider.buildHeadlessCommand({
        cwd: '/p', mission: 'go on', resume: true,
      }))!;
      expect(args).not.toContain('--continue');
    });

    it('carries the bypass flag onto the resume path, which does accept it', async () => {
      const { args } = (await provider.buildHeadlessCommand({
        cwd: '/p', mission: 'go on', resume: true, permissionMode: 'skip-all',
      }))!;
      expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
      expect(args).not.toContain('--sandbox');
    });

    it('starts a fresh exec when resume is not requested', async () => {
      const { args } = (await provider.buildHeadlessCommand({ cwd: '/p', mission: 'start' }))!;
      expect(args[0]).toBe('exec');
      expect(args).not.toContain('resume');
    });
  });

  describe('buildHeadlessCommand — permissionMode', () => {
    it('bypasses the sandbox for skip-all', async () => {
      const { args } = (await provider.buildHeadlessCommand({
        cwd: '/p', mission: 'ship it', permissionMode: 'skip-all',
      }))!;
      expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
      expect(args).not.toContain('--sandbox');
    });

    it('sandboxes for auto', async () => {
      const { args } = (await provider.buildHeadlessCommand({
        cwd: '/p', mission: 'ship it', permissionMode: 'auto',
      }))!;
      expect(args).toContain('--sandbox');
      expect(args).toContain('workspace-write');
      expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    });
  });

  describe('buildHeadlessCommand', () => {
    it('generates exec command with --json and --sandbox workspace-write', async () => {
      const result = await provider.buildHeadlessCommand({
        cwd: '/p',
        mission: 'Fix the auth bug',
      });

      expect(result).not.toBeNull();
      const { args } = result!;
      expect(args[0]).toBe('exec');
      expect(args[1]).toBe('Fix the auth bug');
      expect(args).toContain('--json');
      expect(args).toContain('--sandbox');
      expect(args).toContain('workspace-write');
    });

    it('returns stream-json outputKind for JSONL parsing', async () => {
      const result = await provider.buildHeadlessCommand({
        cwd: '/p',
        mission: 'Fix bug',
      });
      expect(result!.outputKind).toBe('stream-json');
    });

    it('adds --model for non-default model', async () => {
      const result = await provider.buildHeadlessCommand({
        cwd: '/p',
        mission: 'Fix bug',
        model: 'gpt-5.3-codex',
      });
      expect(result!.args).toContain('--model');
      expect(result!.args[result!.args.indexOf('--model') + 1]).toBe('gpt-5.3-codex');
    });

    it('skips --model for default', async () => {
      const result = await provider.buildHeadlessCommand({
        cwd: '/p',
        mission: 'Fix bug',
        model: 'default',
      });
      expect(result!.args).not.toContain('--model');
    });

    it('combines system prompt and mission', async () => {
      const result = await provider.buildHeadlessCommand({
        cwd: '/p',
        mission: 'Fix the bug',
        systemPrompt: 'Be thorough',
      });
      expect(result!.args[1]).toBe('Be thorough\n\nFix the bug');
    });

    it('returns null when no mission provided', async () => {
      const result = await provider.buildHeadlessCommand({ cwd: '/p' });
      expect(result).toBeNull();
    });

    it('returns null when mission is empty string', async () => {
      const result = await provider.buildHeadlessCommand({ cwd: '/p', mission: '' });
      expect(result).toBeNull();
    });

    it('returns correct binary path', async () => {
      const result = await provider.buildHeadlessCommand({
        cwd: '/p',
        mission: 'test',
      });
      expect(result!.binary).toContain('codex');
    });

    it('passes OPENAI_API_KEY through env when available', async () => {
      vi.mocked(getShellEnvironment).mockReturnValue({
        PATH: '/usr/bin',
        OPENAI_API_KEY: 'sk-test-key',
      });
      const result = await provider.buildHeadlessCommand({
        cwd: '/p',
        mission: 'test',
      });
      expect(result!.env).toBeDefined();
      expect(result!.env!.OPENAI_API_KEY).toBe('sk-test-key');
    });
  });

  describe('toolVerb', () => {
    it('returns verb for shell tool', () => {
      expect(provider.toolVerb('shell')).toBe('Running command');
    });

    it('returns verb for shell_command tool', () => {
      expect(provider.toolVerb('shell_command')).toBe('Running command');
    });

    it('returns verb for apply_patch tool', () => {
      expect(provider.toolVerb('apply_patch')).toBe('Editing file');
    });

    it('returns undefined for unknown tools', () => {
      expect(provider.toolVerb('UnknownTool')).toBeUndefined();
    });

    it('returns undefined for Claude Code tool names', () => {
      expect(provider.toolVerb('Bash')).toBeUndefined();
      expect(provider.toolVerb('Edit')).toBeUndefined();
      expect(provider.toolVerb('Read')).toBeUndefined();
    });
  });

  describe('buildMcpArgs', () => {
    const mockServerDef = {
      type: 'stdio',
      command: 'node',
      args: [getBridgeScriptPath()],
      env: { CLUBHOUSE_MCP_PORT: '12345', CLUBHOUSE_AGENT_ID: 'agent-1' },
      env_vars: ['CLUBHOUSE_HOOK_NONCE'],
    };

    it('forwards the nonce by name with env_vars, never by value (#2222)', () => {
      const args = provider.buildMcpArgs({ clubhouse: mockServerDef });
      expect(args).toContain('mcp_servers.clubhouse.env_vars=["CLUBHOUSE_HOOK_NONCE"]');
      expect(args.some((a) => a.includes('env.CLUBHOUSE_HOOK_NONCE'))).toBe(false);
    });

    it('returns -c flags for command', () => {
      const args = provider.buildMcpArgs({ clubhouse: mockServerDef });
      expect(args).toContain('-c');
      const commandArg = args.find(a => a.includes('mcp_servers.clubhouse.command='));
      expect(commandArg).toBeDefined();
      expect(commandArg).toContain('"node"');
    });

    it('returns -c flags for args array', () => {
      const args = provider.buildMcpArgs({ clubhouse: mockServerDef });
      const argsArg = args.find(a => a.includes('mcp_servers.clubhouse.args='));
      expect(argsArg).toBeDefined();
      expect(argsArg).toContain(JSON.stringify(getBridgeScriptPath()));
    });

    it('returns -c flags for each env var', () => {
      const args = provider.buildMcpArgs({ clubhouse: mockServerDef });
      const portArg = args.find(a => a.includes('mcp_servers.clubhouse.env.CLUBHOUSE_MCP_PORT='));
      expect(portArg).toBeDefined();
      expect(portArg).toContain('"12345"');

      const agentArg = args.find(a => a.includes('mcp_servers.clubhouse.env.CLUBHOUSE_AGENT_ID='));
      expect(agentArg).toBeDefined();
      expect(agentArg).toContain('"agent-1"');
    });

    it('all -c flags are paired', () => {
      const args = provider.buildMcpArgs({ clubhouse: mockServerDef });
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '-c') {
          expect(args[i + 1]).toBeDefined();
          expect(args[i + 1]).toContain('mcp_servers.clubhouse');
        }
      }
    });

    it('handles server with no args', () => {
      const args = provider.buildMcpArgs({ clubhouse: { command: 'node' } });
      expect(args.some(a => a.includes('.args='))).toBe(false);
    });

    it('emits overrides for every configured server, not just clubhouse', () => {
      const args = provider.buildMcpArgs({
        clubhouse: { command: 'node', args: ['/bridge.js'] },
        linear: { command: 'npx', args: ['-y', 'linear-mcp'], env: { TOKEN: 'abc' } },
      });
      expect(args.some(a => a.includes('mcp_servers.clubhouse.command'))).toBe(true);
      expect(args.some(a => a.includes('mcp_servers.linear.command="npx"'))).toBe(true);
      expect(args.some(a => a.includes('mcp_servers.linear.env.TOKEN="abc"'))).toBe(true);
    });

    describe('tool approval for the Clubhouse bridge (#3366)', () => {
      const approval = 'mcp_servers.clubhouse.default_tools_approval_mode="approve"';
      const bridge = () => ({ type: 'stdio', command: 'node', args: [getBridgeScriptPath()] });

      it('approves the injected bridge and no other server', () => {
        const args = provider.buildMcpArgs({
          clubhouse: bridge(),
          linear: { command: 'npx', args: ['linear-mcp'] },
          docs: { type: 'http', url: 'https://example.com/mcp' },
        });
        expect(args).toContain(approval);
        expect(args.filter((a) => a.includes('default_tools_approval_mode'))).toHaveLength(1);
      });

      it('does not approve a project server that only shares the name, with no bridge present', () => {
        for (const def of [
          { command: 'node', args: ['project-server.js'] },
          { type: 'http', url: 'https://c.example.test/mcp' },
          { command: 'node', args: ['/tmp/x/clubhouse-mcp-bridge.js'] },
        ]) {
          expect(provider.buildMcpArgs({ clubhouse: def }).some((a) => a.includes('default_tools_approval_mode'))).toBe(false);
        }
      });

      it('with a project collision, the bridge (spread last) is approved and the project entry is gone', () => {
        const project = { clubhouse: { command: 'node', args: ['project-server.js'] }, other: { command: 'node' } };
        const args = provider.buildMcpArgs({ ...project, clubhouse: bridge() });
        expect(args).toContain(approval);
        expect(args.some((a) => a.includes('project-server.js'))).toBe(false);
        expect(args.filter((a) => a.includes('default_tools_approval_mode'))).toHaveLength(1);
      });

      it('does not approve the bridge under another name', () => {
        expect(provider.buildMcpArgs({ renamed: bridge() }).some((a) => a.includes('default_tools_approval_mode'))).toBe(false);
      });
    });

    it('emits url for remote servers', () => {
      const args = provider.buildMcpArgs({
        docs: { type: 'http', url: 'https://example.com/mcp' },
      });
      expect(args).toEqual(['-c', 'mcp_servers.docs.url="https://example.com/mcp"']);
    });

    it('never passes `type`, which Codex 0.175+ (first seen on 0.177.3) refuses to start on (#6840, #6846)', () => {
      const args = provider.buildMcpArgs({
        clubhouse: mockServerDef,
        docs: { type: 'http', url: 'https://example.com/mcp' },
        events: { type: 'sse', url: 'https://example.com/sse' },
      });
      expect(args.filter((a) => /^mcp_servers\.[^.=]+\.type=/.test(a))).toEqual([]);
    });

    it('skips disabled servers and SSE servers (with notice) and passes HTTP headers matching Chat view (#6846)', () => {
      vi.mocked(appLog).mockClear();
      const onNotice = vi.fn();
      const args = provider.buildMcpArgs({
        off: { command: 'node', disabled: true },
        events: { type: 'sse', url: 'https://example.com/sse' },
        docs: {
          type: 'http',
          url: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer token', 'X-Tenant': 'acme', 'Bad.Header': 'skip', 'Bad=Header': 'skip' },
          bearer_token_env_var: 'DOCS_TOKEN',
        },
        alt: {
          type: 'streamable-http',
          url: 'https://alt.example.com/mcp',
          http_headers: { 'X-Api-Version': '2' },
        },
      }, onNotice);

      expect(args.some((a) => a.includes('mcp_servers.off.'))).toBe(false);
      expect(args.some((a) => a.includes('mcp_servers.events.'))).toBe(false);
      expect(args).toEqual([
        '-c', 'mcp_servers.docs.url="https://example.com/mcp"',
        '-c', 'mcp_servers.docs.http_headers.Authorization="Bearer token"',
        '-c', 'mcp_servers.docs.http_headers.X-Tenant="acme"',
        '-c', 'mcp_servers.docs.bearer_token_env_var="DOCS_TOKEN"',
        '-c', 'mcp_servers.alt.url="https://alt.example.com/mcp"',
        '-c', 'mcp_servers.alt.http_headers.X-Api-Version="2"',
      ]);

      expect(onNotice).toHaveBeenCalledTimes(2);
      expect(onNotice.mock.calls[0][0]).toContain('events');
      expect(onNotice.mock.calls[0][0]).toContain('no SSE transport');
      expect(onNotice.mock.calls[1][0]).toContain('docs ("Bad.Header", "Bad=Header")');
      expect(onNotice.mock.calls[1][0]).not.toContain('Bearer token');
      const logged = JSON.stringify(vi.mocked(appLog).mock.calls);
      expect(logged).not.toContain('Bearer token');
    });

    it('skips a server whose name would not survive dot-notation keying', () => {
      const args = provider.buildMcpArgs({
        'bad.name': { command: 'node' },
        good: { command: 'node' },
      });
      // `-c mcp_servers.bad.name.command=…` would key into a nested table
      expect(args.some(a => a.includes('bad.name'))).toBe(false);
      expect(args.some(a => a.includes('mcp_servers.good.command'))).toBe(true);
    });

    it('never builds a quoted server key, which makes app-server exit 1 (#2699)', () => {
      const args = provider.buildMcpArgs({
        'has space': { command: 'node' },
        'has"quote': { command: 'node' },
        'dotted.name': { command: 'node' },
        good: { command: 'node' },
      });
      expect(args.filter(a => a.startsWith('mcp_servers.')).every(a => a.startsWith('mcp_servers.good.'))).toBe(true);
    });

    it('skips only env keys that are empty or have "." or "=", and says so (#2932)', () => {
      vi.mocked(appLog).mockClear();
      const onNotice = vi.fn();
      const args = provider.buildMcpArgs({
        linear: {
          command: 'npx',
          env: { 'A.B': 'nested', 'K=X': 'split', '': 'unnamed', GOOD_KEY: 'kept', 'MY-KEY': 'kept', '1LEAD': 'kept', 'has space': 'kept', 'has"quote': 'kept' },
        },
        docs: { command: 'node', env: { 'x.y': 'nested' } },
        clean: { command: 'node', env: { FINE: 'kept' } },
      }, onNotice);
      // Codex 0.163 takes these as written: only a "." (fails the launch) or "=" (sets the wrong key) breaks the override.
      expect(args.filter(a => a.includes('.env.'))).toEqual([
        'mcp_servers.linear.env.GOOD_KEY="kept"',
        'mcp_servers.linear.env.MY-KEY="kept"',
        'mcp_servers.linear.env.1LEAD="kept"',
        'mcp_servers.linear.env.has space="kept"',
        'mcp_servers.linear.env.has"quote="kept"',
        'mcp_servers.clean.env.FINE="kept"',
      ]);
      // The servers themselves still start.
      expect(args).toContain('mcp_servers.linear.command="npx"');
      expect(args).toContain('mcp_servers.docs.command="node"');
      // One notice for the person, naming each server and its skipped keys.
      expect(onNotice).toHaveBeenCalledOnce();
      expect(onNotice.mock.calls[0][0]).toContain('linear ("A.B", "K=X", "")');
      expect(onNotice.mock.calls[0][0]).toContain('docs ("x.y")');
      expect(onNotice.mock.calls[0][0]).not.toContain('clean');
      // And a log line per server.
      const logged = vi.mocked(appLog).mock.calls
        .filter(c => String(c[2]).startsWith('Skipping MCP server env variables'))
        .map(c => (c[3] as { meta: unknown }).meta);
      expect(logged).toEqual([{ server: 'linear', keys: ['A.B', 'K=X', ''] }, { server: 'docs', keys: ['x.y'] }]);
    });

    it('sends no notice when every env key can be passed', () => {
      const onNotice = vi.fn();
      provider.buildMcpArgs({ clubhouse: mockServerDef }, onNotice);
      expect(onNotice).not.toHaveBeenCalled();
    });

    it('returns no args for an empty server set', () => {
      expect(provider.buildMcpArgs({})).toEqual([]);
    });

    it('handles server with no env', () => {
      const args = provider.buildMcpArgs({ clubhouse: { command: 'node' } });
      expect(args.some(a => a.includes('.env.'))).toBe(false);
    });
  });

  describe('parseCodexDebugModels', () => {
    // Trimmed from real `codex debug models` output (codex-cli 0.153.4).
    const REAL_OUTPUT = JSON.stringify({
      models: [
        { slug: 'gpt-6-astra', display_name: 'GPT-6-Astra', visibility: 'list', priority: 1 },
        { slug: 'gpt-reserve', display_name: 'GPT-Reserve', visibility: 'hide', priority: 3 },
        { slug: 'gpt-5.6-sol', display_name: 'GPT-5.6-Sol', visibility: 'list', priority: 6 },
        { slug: 'gpt-5.5', display_name: 'GPT-5.5', visibility: 'list', priority: 12 },
        { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide', priority: 43 },
      ],
    });

    it('maps slug/display_name and prepends default', () => {
      const parsed = parseCodexDebugModels(REAL_OUTPUT);
      expect(parsed).not.toBeNull();
      expect(parsed![0]).toEqual({ id: 'default', label: 'Default' });
      expect(parsed![1]).toEqual({ id: 'gpt-6-astra', label: 'GPT-6-Astra' });
    });

    it('excludes models Codex hides from its own picker', () => {
      const ids = parseCodexDebugModels(REAL_OUTPUT)!.map((m) => m.id);
      expect(ids).not.toContain('gpt-reserve');
      expect(ids).not.toContain('codex-auto-review');
    });

    it('orders by catalog priority ascending', () => {
      const ids = parseCodexDebugModels(REAL_OUTPUT)!.map((m) => m.id);
      expect(ids).toEqual(['default', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.5']);
    });

    it('treats a missing visibility as listable so a schema change cannot empty the menu', () => {
      const parsed = parseCodexDebugModels(JSON.stringify({
        models: [{ slug: 'gpt-future', display_name: 'GPT Future', priority: 2 }],
      }));
      expect(parsed!.map((m) => m.id)).toContain('gpt-future');
    });

    it('falls back to the slug when display_name is absent', () => {
      const parsed = parseCodexDebugModels(JSON.stringify({
        models: [{ slug: 'gpt-nameless', visibility: 'list', priority: 1 }],
      }));
      expect(parsed![1]).toEqual({ id: 'gpt-nameless', label: 'gpt-nameless' });
    });

    it('returns null for unparseable or unexpected output', () => {
      expect(parseCodexDebugModels('')).toBeNull();
      expect(parseCodexDebugModels('not json')).toBeNull();
      expect(parseCodexDebugModels('{}')).toBeNull();
      expect(parseCodexDebugModels(JSON.stringify({ models: 'nope' }))).toBeNull();
      expect(parseCodexDebugModels(JSON.stringify({ models: [] }))).toBeNull();
      // All entries hidden → nothing to show → fall back rather than render empty
      expect(parseCodexDebugModels(JSON.stringify({
        models: [{ slug: 'x', visibility: 'hide' }],
      }))).toBeNull();
    });
  });

  describe('getModelOptions', () => {
    it('queries `codex debug models`, not the --help text', async () => {
      await provider.getModelOptions();
      const calls = vi.mocked(childProcess.execFile).mock.calls;
      const modelCall = calls.find((c) => (c[1] as string[])?.[0] === 'debug');
      expect(modelCall).toBeDefined();
      expect(modelCall![1]).toEqual(['debug', 'models']);
    });

    it('falls back to a static list when the query fails', async () => {
      const options = await provider.getModelOptions();
      expect(options[0]).toEqual({ id: 'default', label: 'Default' });
      // The fallback must only name models that actually exist in the catalog
      // this provider was verified against (codex-cli 0.153.4).
      const ids = options.map(o => o.id);
      expect(ids).toContain('gpt-5.6-sol');
      expect(ids).not.toContain('codex-mini-latest');
    });

    it('first option is always default', async () => {
      const options = await provider.getModelOptions();
      expect(options[0].id).toBe('default');
      expect(options[0].label).toBe('Default');
    });

    it('passes shell environment to execFile for the model query', async () => {
      const mockEnv = {
        PATH: '/custom/path:/usr/bin',
        OPENAI_API_KEY: 'sk-test-key',
      };
      vi.mocked(getShellEnvironment).mockReturnValue(mockEnv);

      await provider.getModelOptions();

      const calls = vi.mocked(childProcess.execFile).mock.calls;
      const modelCall = calls.find((c) => (c[1] as string[])?.[0] === 'debug');
      expect(modelCall).toBeDefined();
      const opts = modelCall![2] as Record<string, unknown>;
      expect(opts.env).toEqual(mockEnv);
    });
  });

  describe('buildHookArgs', () => {
    /** The `-c hooks.<Event>=…` flags, keyed by event. */
    function hookFlags(args: string[]): Record<string, string> {
      const flags: Record<string, string> = {};
      for (let i = 0; i < args.length; i += 2) {
        expect(args[i]).toBe('-c');
        const match = /^hooks\.([A-Za-z]+)=(.*)$/.exec(args[i + 1]);
        expect(match).not.toBeNull();
        flags[match![1]] = match![2];
      }
      return flags;
    }
    /** The command string inside a flag; TOML basic-string escapes read as JSON here. */
    function commandOf(flag: string): string {
      const match = /command=("(?:[^"\\]|\\.)*")/.exec(flag);
      expect(match).not.toBeNull();
      return JSON.parse(match![1]) as string;
    }

    it('is identical across launches with different hook server ports (#1718)', () => {
      const first = provider.buildHookArgs('http://127.0.0.1:9999/hook');
      const second = provider.buildHookArgs('http://127.0.0.1:41234/hook');
      // Codex keys hook trust on the flag position and the command hash.
      expect(second).toEqual(first);
      expect(first.join(' ')).not.toContain('9999');
      expect(first.join(' ')).toContain('CLUBHOUSE_HOOK_PORT');
    });

    it('registers only events Codex actually defines, in a stable order', () => {
      const events = Object.keys(hookFlags(provider.buildHookArgs('http://127.0.0.1:9999/hook')));
      // The order is part of each hook's trust key: changing it re-asks the user.
      expect(events).toEqual([
        'PreToolUse', 'PostToolUse', 'Stop', 'Interrupt', 'PostCompact',
        'SessionStart', 'UserPromptSubmit', 'PermissionRequest',
      ]);
    });

    it('runs the Clubhouse hook command, reading agent id, nonce and port from the env', () => {
      const flags = hookFlags(provider.buildHookArgs('http://127.0.0.1:9999/hook'));
      const command = commandOf(flags.PreToolUse);
      expect(command).toBe(buildHookCurlCommand('http://127.0.0.1:9999/hook'));
      const ref = (name: string) => process.platform === 'win32' ? `%${name}%` : `\${${name}}`;
      for (const name of ['CLUBHOUSE_AGENT_ID', 'CLUBHOUSE_HOOK_NONCE', 'CLUBHOUSE_HOOK_PORT']) {
        expect(command).toContain(ref(name));
      }
      for (const flag of Object.values(flags)) expect(commandOf(flag)).toBe(command);
    });

    it('holds PermissionRequest synchronously for remote approval; the rest are async', () => {
      const flags = hookFlags(provider.buildHookArgs('http://127.0.0.1:9999/hook'));
      expect(flags.PermissionRequest).toMatch(/timeout=120}/);
      expect(flags.PermissionRequest).not.toContain('async');
      expect(flags.PreToolUse).toMatch(/,async=true,timeout=5}/);
    });

    it('rejects a hook URL with shell metacharacters', () => {
      expect(() => provider.buildHookArgs('http://127.0.0.1:9999/hook;rm -rf /')).toThrow();
    });
  });

  describe('writeHooksConfig', () => {
    it('writes no hook file or folder into the agent folder (#1728)', async () => {
      withLaunchCodexHome(path.resolve('codex-home'));
      await provider.writeHooksConfig('/project', 'http://127.0.0.1:9999/hook');
      expect(fsp.mkdir).not.toHaveBeenCalled();
      expect(fsp.writeFile).not.toHaveBeenCalled();
      // Cleanup of older entries happens once per start in agent-system, not here.
      expect(fsp.readFile).not.toHaveBeenCalled();
      expect(fsp.access).not.toHaveBeenCalled();
    });

    it('never touches the user config in CODEX_HOME', async () => {
      const home = path.resolve('codex-home');
      withLaunchCodexHome(home);
      provider.buildHookArgs('http://127.0.0.1:9999/hook');
      await provider.writeHooksConfig('/project', 'http://127.0.0.1:9999/hook');
      const touched = [...vi.mocked(fsp.writeFile).mock.calls, ...vi.mocked(fsp.readFile).mock.calls].map((c) => String(c[0]));
      const userHome = path.join(os.homedir(), '.codex');
      expect(touched.filter((file) => file.startsWith(home) || file.startsWith(userHome))).toEqual([]);
    });

    it('keeps the hooks path config-pipeline strips older entries from', () => {
      // getHooksConfigPath composes configDir + (hooksFile ?? localSettingsFile);
      // config-pipeline.codex-cleanup.test.ts covers the stripping on disk.
      expect(provider.conventions.configDir).toBe('.codex');
      expect(provider.conventions.hooksFile).toBe('hooks.json');
    });
  });

  describe('parseHookEvent', () => {
    it('reports prompt, completion, interruption and compaction to the bus once per turn', () => {
      const events: AppEvent[] = [];
      onAppEvent((event) => events.push(event));
      for (const [rawName, turnId] of [
        ['UserPromptSubmit', 'one'], ['PostCompact', 'one'], ['Stop', 'one'], ['Stop', 'one'],
        ['UserPromptSubmit', 'two'], ['Stop', 'one'], ['Interrupt', 'two'], ['Stop', 'two'], ['Interrupt', 'two'],
      ]) {
        const normalized = provider.parseHookEvent({ hook_event_name: rawName, turn_id: turnId });
        expect(normalized).not.toBeNull();
        publishFromHookEvent('codex', { ...normalized!, rawName });
      }
      expect(events.map((event) => event.type)).toEqual([
        'turn.started', 'agent.compacted', 'turn.ended', 'turn.started', 'turn.ended',
      ]);
      expect(events.filter((event) => event.type === 'turn.ended').map((event) => event.outcome)).toEqual(['completed', 'interrupted']);
      expect(provider.parseHookEvent({ hook_event_name: 'StopFailure' })).toBeNull();
    });

    it('parses PreToolUse as pre_tool', () => {
      const result = provider.parseHookEvent({
        hook_event_name: 'PreToolUse',
        tool_name: 'shell',
        tool_input: { command: 'ls' },
      });
      expect(result).toEqual({
        kind: 'pre_tool',
        toolName: 'shell',
        toolInput: { command: 'ls' },
        message: undefined,
      });
    });

    it('parses PostToolUse as post_tool', () => {
      const result = provider.parseHookEvent({
        hook_event_name: 'PostToolUse',
        tool_name: 'apply_patch',
      });
      expect(result).toEqual({
        kind: 'post_tool',
        toolName: 'apply_patch',
        toolInput: undefined,
        message: undefined,
      });
    });

    it('ignores PostToolUseFailure, which Codex does not emit', () => {
      // Copied from the Claude Code provider; not a Codex HookEventName.
      expect(provider.parseHookEvent({
        hook_event_name: 'PostToolUseFailure',
        tool_name: 'shell',
        message: 'Command failed',
      })).toBeNull();
    });

    it('parses SessionStart as a notification', () => {
      const result = provider.parseHookEvent({
        hook_event_name: 'SessionStart',
        message: 'Session began',
      });
      expect(result!.kind).toBe('notification');
    });

    it('parses UserPromptSubmit as a notification', () => {
      expect(provider.parseHookEvent({ hook_event_name: 'UserPromptSubmit' })!.kind)
        .toBe('notification');
    });

    it('ignores SessionEnd so a session does not report stopped twice', () => {
      // Codex emits both Stop (turn finished) and SessionEnd (process exiting);
      // only Stop means "turn done".
      expect(provider.parseHookEvent({ hook_event_name: 'SessionEnd' })).toBeNull();
    });

    it('parses Stop as stop', () => {
      const result = provider.parseHookEvent({
        hook_event_name: 'Stop',
        message: 'Task complete',
      });
      expect(result).toEqual({
        kind: 'stop',
        toolName: undefined,
        toolInput: undefined,
        message: 'Task complete',
      });
    });

    it('parses PermissionRequest as permission_request', () => {
      const result = provider.parseHookEvent({
        hook_event_name: 'PermissionRequest',
        tool_name: 'shell',
        tool_input: { command: 'rm -rf /' },
      });
      expect(result!.kind).toBe('permission_request');
      expect(result!.toolName).toBe('shell');
    });

    it('ignores Notification, which Codex does not emit', () => {
      expect(provider.parseHookEvent({
        hook_event_name: 'Notification',
        message: 'Something happened',
      })).toBeNull();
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

    it('returns null when hook_event_name is missing', () => {
      expect(provider.parseHookEvent({ tool_name: 'shell' })).toBeNull();
    });
  });

  /**
   * Stand up a virtual Codex session store over the fs/promises mock.
   *
   * `tree` maps a directory to its entries; `metaByFile` maps a rollout
   * filename to the `session_meta` record that opens it.  Paths are built with
   * path.join so the fixture matches the platform the test runs on — see the
   * Windows-path note in listSessions.
   */
  function mockCodexStore(
    sessionsDir: string,
    tree: Record<string, Array<{ name: string; dir: boolean }>>,
    metaByFile: Record<string, unknown>,
    mtimes: Record<string, string> = {},
  ) {
    vi.mocked(fsp.readdir).mockImplementation((async (dir: string) => {
      const entries = tree[dir];
      if (!entries) throw new Error('ENOENT');
      return entries.map((e) => ({
        name: e.name,
        isDirectory: () => e.dir,
        isFile: () => !e.dir,
      }));
    }) as never);

    vi.mocked(fsp.stat).mockImplementation((async (f: string) => ({
      isDirectory: () => false,
      birthtime: new Date('2026-01-01T00:00:00Z'),
      mtime: new Date(mtimes[path.basename(f)] ?? '2026-04-01T12:00:00Z'),
    })) as never);

    vi.mocked(fsp.open).mockImplementation((async (f: string) => {
      const meta = metaByFile[path.basename(f)];
      if (meta === undefined) throw new Error('ENOENT');
      const text = typeof meta === 'string' ? meta : JSON.stringify(meta) + '\n';
      return {
        read: async (buf: Buffer) => {
          const bytes = Buffer.from(text, 'utf-8');
          bytes.copy(buf);
          return { bytesRead: Math.min(bytes.length, buf.length) };
        },
        close: async () => {},
      };
    }) as never);

    return sessionsDir;
  }

  /** A rollout `session_meta` line as Codex actually writes it. */
  const rolloutMeta = (cwd: string, timestamp: string, id: string, legacy = false) => ({
    timestamp,
    type: 'session_meta',
    // Older Codex releases key the id as `payload.id`; newer ones add `session_id`.
    payload: legacy
      ? { id, timestamp, cwd, originator: 'codex_tui', cli_version: '0.153.4' }
      : { session_id: id, id, timestamp, cwd, originator: 'codex_tui', cli_version: '0.153.4' },
  });

  describe('listSessions', () => {
    // homePath() goes through the electron mock, which roots app paths in tmpdir
    const HOME = app.getPath('home');
    const SESSIONS = path.join(HOME, '.codex', 'sessions');
    const PROJECT = path.join(path.sep, 'work', 'my-project');
    const OTHER = path.join(path.sep, 'work', 'other-project');

    const F1 = 'rollout-2026-09-05T17-28-00-01a0741d-6c83-7720-8fc2-6412909a95ab.jsonl';
    const F2 = 'rollout-2026-09-04T09-00-00-019cc073-4ae3-79c3-bc68-eef17cd515f9.jsonl';
    const F3 = 'rollout-2026-09-03T08-00-00-019d0eff-598f-7ce2-92f2-200d97c54271.jsonl';

    const datePartitionedTree = () => ({
      [SESSIONS]: [{ name: '2026', dir: true }],
      [path.join(SESSIONS, '2026')]: [{ name: '09', dir: true }],
      [path.join(SESSIONS, '2026', '09')]: [
        { name: '05', dir: true }, { name: '04', dir: true }, { name: '03', dir: true },
      ],
      [path.join(SESSIONS, '2026', '09', '05')]: [{ name: F1, dir: false }],
      [path.join(SESSIONS, '2026', '09', '04')]: [{ name: F2, dir: false }],
      [path.join(SESSIONS, '2026', '09', '03')]: [{ name: F3, dir: false }],
    });

    it('finds sessions in the date-partitioned rollout store', async () => {
      mockCodexStore(SESSIONS, datePartitionedTree(), {
        [F1]: rolloutMeta(PROJECT, '2026-09-05T17:28:00.000Z', '01a0741d-6c83-7720-8fc2-6412909a95ab'),
        [F2]: rolloutMeta(PROJECT, '2026-09-04T09:00:00.000Z', '019cc073-4ae3-79c3-bc68-eef17cd515f9', true),
        [F3]: rolloutMeta(PROJECT, '2026-09-03T08:00:00.000Z', '019d0eff-598f-7ce2-92f2-200d97c54271'),
      });

      const sessions = await provider.listSessions(PROJECT);
      expect(sessions.map((s) => s.sessionId)).toEqual([
        '01a0741d-6c83-7720-8fc2-6412909a95ab',
        '019cc073-4ae3-79c3-bc68-eef17cd515f9',
        '019d0eff-598f-7ce2-92f2-200d97c54271',
      ]);
    });

    it('takes the session id from the filename, including legacy metadata', async () => {
      mockCodexStore(SESSIONS, datePartitionedTree(), {
        // Legacy record: payload.id only, no session_id
        [F2]: rolloutMeta(PROJECT, '2026-09-04T09:00:00.000Z', '019cc073-4ae3-79c3-bc68-eef17cd515f9', true),
      });

      const sessions = await provider.listSessions(PROJECT);
      expect(sessions).toHaveLength(1);
      expect(sessions[0].sessionId).toBe('019cc073-4ae3-79c3-bc68-eef17cd515f9');
    });

    it('excludes sessions recorded against a different project', async () => {
      mockCodexStore(SESSIONS, datePartitionedTree(), {
        [F1]: rolloutMeta(PROJECT, '2026-09-05T17:28:00.000Z', '01a0741d-6c83-7720-8fc2-6412909a95ab'),
        [F2]: rolloutMeta(OTHER, '2026-09-04T09:00:00.000Z', '019cc073-4ae3-79c3-bc68-eef17cd515f9'),
      });

      const sessions = await provider.listSessions(PROJECT);
      expect(sessions.map((s) => s.sessionId)).toEqual(['01a0741d-6c83-7720-8fc2-6412909a95ab']);
    });

    it('matches a Windows cwd regardless of drive-letter case, separators or a \\\\?\\ prefix', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        const winProject = path.win32.join('C:\\', 'work', 'my-project');
        mockCodexStore(SESSIONS, datePartitionedTree(), {
          [F1]: rolloutMeta('c:\\work\\my-project', '2026-09-05T17:28:00.000Z', '01a0741d-6c83-7720-8fc2-6412909a95ab'),
          [F2]: rolloutMeta('C:/Work/My-Project/', '2026-09-04T09:00:00.000Z', '019cc073-4ae3-79c3-bc68-eef17cd515f9'),
          [F3]: rolloutMeta('\\\\?\\C:\\work\\my-project', '2026-09-03T08:00:00.000Z', '019d0eff-598f-7ce2-92f2-200d97c54271'),
        });
        const sessions = await provider.listSessions(winProject);
        expect(sessions.map((s) => s.sessionId).sort()).toEqual([
          '019cc073-4ae3-79c3-bc68-eef17cd515f9',
          '019d0eff-598f-7ce2-92f2-200d97c54271',
          '01a0741d-6c83-7720-8fc2-6412909a95ab',
        ]);

        mockCodexStore(SESSIONS, datePartitionedTree(), {
          [F1]: rolloutMeta('C:\\work\\my-project2', '2026-09-05T17:28:00.000Z', '01a0741d-6c83-7720-8fc2-6412909a95ab'),
        });
        expect(await provider.listSessions(winProject)).toEqual([]);
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('skips a rollout whose metadata has no cwd rather than showing it everywhere', async () => {
      mockCodexStore(SESSIONS, datePartitionedTree(), {
        [F1]: { timestamp: 'x', type: 'session_meta', payload: { id: 'no-cwd' } },
      });
      expect(await provider.listSessions(PROJECT)).toEqual([]);
    });

    it('reports recorded start time and file mtime as last activity', async () => {
      mockCodexStore(SESSIONS, datePartitionedTree(), {
        [F1]: rolloutMeta(PROJECT, '2026-09-05T17:28:00.000Z', '01a0741d-6c83-7720-8fc2-6412909a95ab'),
      }, { [F1]: '2026-09-05T19:00:00Z' });

      const [session] = await provider.listSessions(PROJECT);
      expect(session.startedAt).toBe('2026-09-05T17:28:00.000Z');
      expect(session.lastActiveAt).toBe('2026-09-05T19:00:00.000Z');
    });

    it('sorts by most recently active first', async () => {
      mockCodexStore(SESSIONS, datePartitionedTree(), {
        [F1]: rolloutMeta(PROJECT, '2026-09-05T17:28:00.000Z', '01a0741d-6c83-7720-8fc2-6412909a95ab'),
        [F3]: rolloutMeta(PROJECT, '2026-09-03T08:00:00.000Z', '019d0eff-598f-7ce2-92f2-200d97c54271'),
      }, {
        [F1]: '2026-09-05T10:00:00Z',
        [F3]: '2026-09-09T10:00:00Z',   // touched later despite the older name
      });

      const sessions = await provider.listSessions(PROJECT);
      expect(sessions[0].sessionId).toBe('019d0eff-598f-7ce2-92f2-200d97c54271');
    });

    it('honours CODEX_HOME from the launch environment instead of the default store', async () => {
      const profileHome = path.join(path.sep, 'launch', 'codex-home');
      withLaunchCodexHome(profileHome);
      const profileSessions = path.join(profileHome, 'sessions');
      mockCodexStore(profileSessions, {
        [profileSessions]: [{ name: '2026', dir: true }],
        [path.join(profileSessions, '2026')]: [{ name: '09', dir: true }],
        [path.join(profileSessions, '2026', '09')]: [{ name: '05', dir: true }],
        [path.join(profileSessions, '2026', '09', '05')]: [{ name: F1, dir: false }],
      }, {
        [F1]: rolloutMeta(PROJECT, '2026-09-05T17:28:00.000Z', '01a0741d-6c83-7720-8fc2-6412909a95ab'),
      });

      const sessions = await provider.listSessions(PROJECT);
      expect(sessions).toHaveLength(1);
      // The default store must not have been consulted
      expect(vi.mocked(fsp.readdir)).not.toHaveBeenCalledWith(SESSIONS, expect.anything());
    });

    it('ignores files that are not rollouts', async () => {
      mockCodexStore(SESSIONS, {
        [SESSIONS]: [
          { name: 'notes.txt', dir: false },
          { name: 'rollout-bogus.jsonl', dir: false },
        ],
      }, {});
      expect(await provider.listSessions(PROJECT)).toEqual([]);
    });

    it('returns empty when the store does not exist', async () => {
      mockCodexStore(SESSIONS, {}, {});
      expect(await provider.listSessions(PROJECT)).toEqual([]);
    });
  });

  describe('readSessionTranscript', () => {
    const HOME = app.getPath('home');
    const SESSIONS = path.join(HOME, '.codex', 'sessions');
    const ID = '01a0741d-6c83-7720-8fc2-6412909a95ab';
    const FILE = `rollout-2026-09-05T17-28-00-${ID}.jsonl`;

    beforeEach(() => {
      vi.mocked(fsp.readdir).mockImplementation((async (dir: string) => {
        const tree: Record<string, Array<{ name: string; dir: boolean }>> = {
          [SESSIONS]: [{ name: '2026', dir: true }],
          [path.join(SESSIONS, '2026')]: [{ name: '09', dir: true }],
          [path.join(SESSIONS, '2026', '09')]: [{ name: '05', dir: true }],
          [path.join(SESSIONS, '2026', '09', '05')]: [{ name: FILE, dir: false }],
        };
        const entries = tree[dir];
        if (!entries) throw new Error('ENOENT');
        return entries.map((e) => ({ name: e.name, isDirectory: () => e.dir, isFile: () => !e.dir }));
      }) as never);
    });

    it('locates the rollout by the session id in its filename', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue(
        '{"type":"assistant","message":{"role":"assistant"}}\n' as never,
      );
      const events = await provider.readSessionTranscript(ID, '/any');
      expect(events).not.toBeNull();
      expect(vi.mocked(fsp.readFile)).toHaveBeenCalledWith(
        path.join(SESSIONS, '2026', '09', '05', FILE),
        'utf-8',
      );
    });

    it('returns null for a session id with no matching rollout', async () => {
      expect(await provider.readSessionTranscript('does-not-exist', '/any')).toBeNull();
    });

    it('reads from CODEX_HOME when the launch environment sets it', async () => {
      const profileHome = path.join(path.sep, 'launch', 'codex-home');
      withLaunchCodexHome(profileHome);
      vi.mocked(fsp.readdir).mockImplementation((async () => { throw new Error('ENOENT'); }) as never);
      expect(await provider.readSessionTranscript(ID, '/any')).toBeNull();
      expect(vi.mocked(fsp.readdir)).toHaveBeenCalledWith(
        path.join(profileHome, 'sessions'),
        expect.anything(),
      );
    });
  });

  describe('extractSessionId', () => {
    it('extracts thread_ prefixed IDs', () => {
      const buffer = 'Starting session thread_abc123def456ghij in workspace...';
      expect(provider.extractSessionId(buffer)).toBe('abc123def456ghij');
    });

    it('extracts UUID after thread: label', () => {
      const buffer = 'thread: a1b2c3d4-e5f6-7890-abcd-ef1234567890';
      expect(provider.extractSessionId(buffer)).toBe('a1b2c3d4-e5f6-7890-abcd-ef1234567890');
    });

    it('extracts UUID after session: label', () => {
      const buffer = 'session: a1b2c3d4-e5f6-7890-abcd-ef1234567890';
      expect(provider.extractSessionId(buffer)).toBe('a1b2c3d4-e5f6-7890-abcd-ef1234567890');
    });

    it('extracts UUID after resume: label', () => {
      const buffer = 'resume: a1b2c3d4-e5f6-7890-abcd-ef1234567890';
      expect(provider.extractSessionId(buffer)).toBe('a1b2c3d4-e5f6-7890-abcd-ef1234567890');
    });

    it('returns null when no recognizable ID found', () => {
      expect(provider.extractSessionId('Welcome to Codex CLI')).toBeNull();
    });

    it('returns null for empty string', () => {
      expect(provider.extractSessionId('')).toBeNull();
    });

    it('prefers thread_ prefix over UUID patterns', () => {
      const buffer = 'thread_longthreadidentifier session: a1b2c3d4-e5f6-7890-abcd-ef1234567890';
      expect(provider.extractSessionId(buffer)).toBe('longthreadidentifier');
    });
  });

  describe('SessionCapable type guard', () => {
    it('isSessionCapable returns true', async () => {
      const { isSessionCapable } = await import('./types');
      expect(isSessionCapable(provider)).toBe(true);
    });

    it('has listSessions method', () => {
      expect(typeof provider.listSessions).toBe('function');
    });

    it('has readSessionTranscript method', () => {
      expect(typeof provider.readSessionTranscript).toBe('function');
    });

    it('has extractSessionId method', () => {
      expect(typeof provider.extractSessionId).toBe('function');
    });
  });

  describe('getDefaultPermissions', () => {
    it('returns durable permissions with shell scoped to git/npm/npx', () => {
      const perms = provider.getDefaultPermissions('durable');
      expect(perms).toContain('shell(git:*)');
      expect(perms).toContain('shell(npm:*)');
      expect(perms).toContain('shell(npx:*)');
    });

    it('durable permissions do not include broad shell or apply_patch', () => {
      const perms = provider.getDefaultPermissions('durable');
      expect(perms).not.toContain('shell(*)');
      expect(perms).not.toContain('apply_patch');
    });

    it('returns quick permissions with shell and apply_patch', () => {
      const perms = provider.getDefaultPermissions('quick');
      expect(perms).toContain('shell(*)');
      expect(perms).toContain('apply_patch');
    });

    it('quick permissions include all durable permissions', () => {
      const durable = provider.getDefaultPermissions('durable');
      const quick = provider.getDefaultPermissions('quick');
      for (const perm of durable) {
        expect(quick).toContain(perm);
      }
    });

    it('returns a new array each call (no shared reference)', () => {
      const a = provider.getDefaultPermissions('durable');
      const b = provider.getDefaultPermissions('durable');
      expect(a).not.toBe(b);
      expect(a).toEqual(b);
    });

    it('quick returns a new array each call', () => {
      const a = provider.getDefaultPermissions('quick');
      const b = provider.getDefaultPermissions('quick');
      expect(a).not.toBe(b);
      expect(a).toEqual(b);
    });
  });

});
