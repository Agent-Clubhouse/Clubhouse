import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';

vi.mock('fs', () => ({
  existsSync: vi.fn(() => false),
  readFileSync: vi.fn(() => { throw new Error('ENOENT'); }),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

vi.mock('fs/promises', () => ({
  readFile: vi.fn(async () => { throw new Error('ENOENT'); }),
  writeFile: vi.fn(async () => {}),
  mkdir: vi.fn(async () => {}),
  stat: vi.fn(async () => ({ isDirectory: () => true })),
  realpath: vi.fn(async (p: string) => p),
  mkdtemp: vi.fn(async (prefix: string) => `${prefix}abc123`),
  rm: vi.fn(async () => {}),
}));

// Launch resolution has filesystem/Windows integration coverage in process-launch.test.ts.
vi.mock('../util/process-launch', () => ({
  resolveProcessLaunch: vi.fn((binary: string, args: string[]) => ({ binary, args })),
}));

vi.mock('child_process', () => ({
  // A callback (the async binary lookup's `which`, #5511) answers "not found"; promisified calls pass none.
  execFile: vi.fn((...args: unknown[]) => {
    const cb = args[args.length - 1];
    if (typeof cb === 'function') cb(new Error('not found'), '', '');
  }),
  execSync: vi.fn(() => { throw new Error('not found'); }),
}));

vi.mock('util', () => ({
  promisify: vi.fn((fn: any) => vi.fn(async (...args: any[]) => fn(...args))),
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
import { resolveProcessLaunch } from '../util/process-launch';
import { BaseProvider, FALLBACK_MODEL_LIST_TTL_MS, MODEL_LIST_TTL_MS, MODEL_PROBE_TIMEOUT_MS } from './base-provider';
import type { ModelProbeContext } from './model-probes';
import type {
  ProviderCapabilities,
  SpawnOpts,
  SpawnCommandResult,
  OrchestratorConventions,
  ModelInfo,
} from './types';

// ── Concrete test subclass ────────────────────────────────────────────────

class TestProvider extends BaseProvider {
  contextCatalog<T>(opts: import('./types').ListModelsOptions | undefined, read: () => Promise<T | null>) { return this.cachedContextCatalog(opts, read); }
  readonly id = 'test-provider';
  readonly displayName = 'Test Provider';
  readonly shortName = 'TP';

  readonly conventions: OrchestratorConventions = {
    configDir: '.test',
    localInstructionsFile: 'TEST.md',
    legacyInstructionsFile: 'TEST.md',
    mcpConfigFile: '.test/mcp.json',
    skillsDir: 'skills',
    agentTemplatesDir: 'agents',
    localSettingsFile: 'settings.json',
  };

  protected readonly binaryNames = ['test-cli'];
  protected getExtraBinaryPaths() { return ['/custom/path/test-cli']; }

  protected getInstructionsPath(worktreePath: string) {
    return path.join(worktreePath, '.test', 'TEST.md');
  }

  protected readonly toolVerbs = {
    run: 'Running command',
    edit: 'Editing file',
    read: 'Reading file',
  };

  protected readonly durablePermissions = ['run(git:*)', 'run(npm:*)'];
  protected readonly quickPermissions = ['run(git:*)', 'run(npm:*)', 'read', 'edit'];
  protected readonly fallbackModelOptions = [
    { id: 'default', label: 'Default' },
    { id: 'model-a', label: 'Model A' },
    { id: 'model-b', label: 'Model B' },
  ];

  getCapabilities(): ProviderCapabilities {
    return {
      headless: true,
      structuredOutput: false,
      hooks: false,
      sessionResume: false,
      permissions: false,
    };
  }

  async buildSpawnCommand(_opts: SpawnOpts): Promise<SpawnCommandResult> {
    return { binary: this.findBinary(), args: [] };
  }
}

// Subclass with model fetching enabled
class TestProviderWithModelFetch extends TestProvider {
  protected readonly modelFetchConfig = {
    args: ['--list-models'],
    parser: (stdout: string) => {
      const models = stdout.trim().split('\n').filter(Boolean);
      if (models.length === 0) return null;
      return [
        { id: 'default', label: 'Default' },
        ...models.map(m => ({ id: m, label: m.toUpperCase() })),
      ];
    },
    timeout: 3000,
  };
}

// Subclass with instructions at project root (like ClaudeCode/Codex)
class TestProviderRootInstructions extends TestProvider {
  protected getInstructionsPath(worktreePath: string) {
    return path.join(worktreePath, 'TEST.md');
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────

function isBinaryPath(p: string): boolean {
  const base = path.basename(p);
  return base === 'test-cli' || base === 'test-cli.exe' || base === 'test-cli.cmd';
}

describe('BaseProvider', () => {
  let provider: TestProvider;

  beforeEach(() => {
    provider = new TestProvider();
    vi.clearAllMocks();
    vi.mocked(fs.existsSync).mockImplementation((p) => isBinaryPath(String(p)));
  });

  describe('findBinary', () => {
    it('delegates to findBinaryInPath with binaryNames and extraPaths', async () => {
      const { binary } = await provider.buildSpawnCommand({ cwd: '/p' });
      expect(binary).toContain('test-cli');
    });

    it('prefers the CLUBHOUSE_TEST_CLI_BINARIES override over a binary at a well-known path', () => {
      const fake = 'fake-bin-dir/test-cli';
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p) === fake || isBinaryPath(String(p)));
      process.env.CLUBHOUSE_TEST_CLI_BINARIES = JSON.stringify({ 'test-provider': fake });
      try {
        expect(provider.getBinaryPath()).toBe(fake);
      } finally {
        delete process.env.CLUBHOUSE_TEST_CLI_BINARIES;
      }
    });
  });

  describe('checkAvailability', () => {
    it('returns available when binary is found', async () => {
      const result = await provider.checkAvailability();
      expect(result.available).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('returns unavailable with error when binary not found', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      const result = await provider.checkAvailability();
      expect(result.available).toBe(false);
      expect(result.error).toMatch(/Could not find/);
    });

    it('includes binary name context in error when binary not found', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      const result = await provider.checkAvailability();
      expect(result.available).toBe(false);
      // Error from findBinaryInPath includes binary name
      expect(result.error).toContain('test-cli');
    });
  });

  describe('getPasteSubmitTiming', () => {
    it('returns fixed-delay defaults with no quiescence wait', () => {
      const timing = provider.getPasteSubmitTiming();
      expect(timing.initialDelayMs).toBe(500);
      expect(timing.retryDelayMs).toBe(300);
      expect(timing.finalCheckDelayMs).toBe(250);
      expect(timing.chunkSize).toBe(512);
      expect(timing.chunkDelayMs).toBe(50);
      expect(timing.postEndMarkerDelayMs).toBe(150);
      // Regression guard: default path MUST stay on fixed-delay, not quiescence.
      // Quiescence is an opt-in for CLIs with variable paste-preview render
      // times (e.g. GHCP). Claude Code and other well-behaved CLIs rely on
      // the simple fixed delay and should not poll.
      expect(timing.quiescenceMs).toBeUndefined();
      expect(timing.quiescencePollMs).toBeUndefined();
    });
  });

  describe('getExitCommand', () => {
    it('returns /exit with carriage return', () => {
      expect(provider.getExitCommand()).toBe('/exit\r');
    });
  });

  describe('readInstructions', () => {
    it('reads from the instructions path', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('test instructions');
      const result = await provider.readInstructions('/project');
      expect(result).toBe('test instructions');
      expect(fsp.readFile).toHaveBeenCalledWith(
        path.join('/project', '.test', 'TEST.md'),
        'utf-8',
      );
    });

    it('returns empty string when file does not exist', async () => {
      vi.mocked(fsp.readFile).mockRejectedValue(new Error('ENOENT'));
      expect(await provider.readInstructions('/project')).toBe('');
    });
  });

  describe('writeInstructions', () => {
    it('writes to the instructions path', async () => {
      await provider.writeInstructions('/project', 'new content');

      expect(fsp.mkdir).toHaveBeenCalledWith(
        path.join('/project', '.test'),
        { recursive: true },
      );
      expect(fsp.writeFile).toHaveBeenCalledWith(
        path.join('/project', '.test', 'TEST.md'),
        'new content',
        'utf-8',
      );
    });

    it('creates parent directory if it does not exist', async () => {
      await provider.writeInstructions('/project', 'content');

      expect(fsp.mkdir).toHaveBeenCalledWith(
        path.join('/project', '.test'),
        { recursive: true },
      );
    });
  });

  describe('writeInstructions (root-level instructions)', () => {
    let rootProvider: TestProviderRootInstructions;

    beforeEach(() => {
      rootProvider = new TestProviderRootInstructions();
    });

    it('does not create subdirectories when instructions are at root', async () => {
      await rootProvider.writeInstructions('/project', 'root content');

      expect(fsp.mkdir).toHaveBeenCalledWith(
        path.join('/project'),
        { recursive: true },
      );
      expect(fsp.writeFile).toHaveBeenCalledWith(
        path.join('/project', 'TEST.md'),
        'root content',
        'utf-8',
      );
    });
  });

  describe('getModelOptions', () => {
    it('returns fallback model options when no modelFetchConfig', async () => {
      const options = await provider.getModelOptions();
      expect(options).toEqual([
        { id: 'default', label: 'Default' },
        { id: 'model-a', label: 'Model A' },
        { id: 'model-b', label: 'Model B' },
      ]);
    });

    it('returns a new array each call (defensive copy)', async () => {
      const a = await provider.getModelOptions();
      const b = await provider.getModelOptions();
      expect(a).not.toBe(b);
      expect(a).toEqual(b);
    });
  });

  describe('getModelOptions (with modelFetchConfig)', () => {
    let fetchProvider: TestProviderWithModelFetch;

    beforeEach(async () => {
      fetchProvider = new TestProviderWithModelFetch();
      // With promisify mocked, execFile is called directly (no callback).
      // Default: throw so getModelOptions falls back to static list.
      const { execFile } = await import('child_process');
      vi.mocked(execFile).mockImplementation(() => {
        throw new Error('not found');
      });
    });

    it('uses the prepared Windows launch for model fetching with shell disabled', async () => {
      const { execFile } = await import('child_process');
      vi.mocked(resolveProcessLaunch).mockReturnValueOnce({ binary: 'resolved-cmd.exe', args: ['escaped-line'], windowsVerbatimArguments: true });
      await fetchProvider.getModelOptions();
      expect(execFile).toHaveBeenCalledWith('resolved-cmd.exe', ['escaped-line'], expect.objectContaining({ shell: false, windowsVerbatimArguments: true }));
    });

    it('falls back to static list when binary help fails', async () => {
      const options = await fetchProvider.getModelOptions();
      expect(options).toEqual([
        { id: 'default', label: 'Default' },
        { id: 'model-a', label: 'Model A' },
        { id: 'model-b', label: 'Model B' },
      ]);
    });

    it('parses dynamic models when binary succeeds', async () => {
      const { execFile } = await import('child_process');
      vi.mocked(execFile).mockReturnValue({ stdout: 'fast-model\nslow-model\n', stderr: '' } as any);

      const options = await fetchProvider.getModelOptions();
      expect(options).toEqual([
        { id: 'default', label: 'Default' },
        { id: 'fast-model', label: 'FAST-MODEL' },
        { id: 'slow-model', label: 'SLOW-MODEL' },
      ]);
    });

    it('falls back when parser returns null', async () => {
      const { execFile } = await import('child_process');
      vi.mocked(execFile).mockReturnValue({ stdout: '', stderr: '' } as any);

      const options = await fetchProvider.getModelOptions();
      expect(options).toEqual([
        { id: 'default', label: 'Default' },
        { id: 'model-a', label: 'Model A' },
        { id: 'model-b', label: 'Model B' },
      ]);
    });
  });

  describe('getDefaultPermissions', () => {
    it('returns durable permissions for durable kind', () => {
      expect(provider.getDefaultPermissions('durable')).toEqual(['run(git:*)', 'run(npm:*)']);
    });

    it('returns quick permissions for quick kind', () => {
      expect(provider.getDefaultPermissions('quick')).toEqual(['run(git:*)', 'run(npm:*)', 'read', 'edit']);
    });

    it('returns a new array each call (defensive copy)', () => {
      const a = provider.getDefaultPermissions('durable');
      const b = provider.getDefaultPermissions('durable');
      expect(a).not.toBe(b);
      expect(a).toEqual(b);
    });
  });

  describe('toolVerb', () => {
    it('returns verb for known tools', () => {
      expect(provider.toolVerb('run')).toBe('Running command');
      expect(provider.toolVerb('edit')).toBe('Editing file');
      expect(provider.toolVerb('read')).toBe('Reading file');
    });

    it('returns undefined for unknown tools', () => {
      expect(provider.toolVerb('unknown')).toBeUndefined();
    });
  });
});

// ── listModels (#2569) ────────────────────────────────────────────────────

class TestProviderWithLiveModels extends TestProviderWithModelFetch {
  probe = vi.fn(async (_ctx: ModelProbeContext): Promise<ModelInfo[] | null> => [
    { id: 'default', label: 'Default', isDefault: true },
    { id: 'live-a', label: 'Live A', efforts: ['low', 'high'] },
    { id: 'live-secret', label: 'Secret', hidden: true },
  ]);
  protected probeLiveModels(ctx: ModelProbeContext) {
    return this.probe(ctx);
  }
}

describe('BaseProvider.listModels', () => {
  let provider: TestProviderWithLiveModels;

  beforeEach(async () => {
    vi.mocked(fs.existsSync).mockImplementation((p) => isBinaryPath(String(p)));
    const { execFile } = await import('child_process');
    vi.mocked(execFile).mockReset();
    vi.mocked(execFile).mockImplementation(() => { throw new Error('not found'); });
    provider = new TestProviderWithLiveModels();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses the live handshake and marks it live', async () => {
    const list = await provider.listModels();
    expect(list.source).toBe('live');
    expect(list.via).toBe('handshake');
    expect(list.models.map((m) => m.id)).toEqual(['default', 'live-a', 'live-secret']);
    expect(provider.probe).toHaveBeenCalledWith(expect.objectContaining({
      binary: expect.stringContaining('test-cli'),
      timeoutMs: MODEL_PROBE_TIMEOUT_MS,
    }));
  });

  it('getModelOptions reads the live list without hidden models, as { id, label }', async () => {
    expect(await provider.getModelOptions()).toEqual([
      { id: 'default', label: 'Default' },
      { id: 'live-a', label: 'Live A' },
    ]);
  });

  it('skips the handshake when E2E turns probes off in an unpackaged build', async () => {
    vi.stubEnv('CLUBHOUSE_TEST_NO_MODEL_PROBES', '1');
    try {
      const list = await provider.listModels();
      expect(provider.probe).not.toHaveBeenCalled();
      expect(list).toMatchObject({ source: 'fallback', via: 'static' });
      expect(list.liveError).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('skips the command probe too when E2E turns probes off, as it would spawn the fake CLI', async () => {
    vi.stubEnv('CLUBHOUSE_TEST_NO_MODEL_PROBES', '1');
    const { execFile } = await import('child_process');
    vi.mocked(execFile).mockClear();
    vi.mocked(execFile).mockReturnValue({ stdout: 'cmd-model\n', stderr: '' } as any);
    try {
      const list = await provider.listModels();
      expect(execFile).not.toHaveBeenCalled();
      expect(list).toMatchObject({ source: 'fallback', via: 'static' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('falls back to the command probe when the handshake fails, and says why', async () => {
    provider.probe.mockRejectedValueOnce(new Error('not logged in'));
    const { execFile } = await import('child_process');
    vi.mocked(execFile).mockReturnValue({ stdout: 'cmd-model\n', stderr: '' } as any);
    const list = await provider.listModels();
    expect(list).toMatchObject({ source: 'fallback', via: 'command', liveError: 'not logged in' });
    expect(list.models.map((m) => m.id)).toEqual(['default', 'cmd-model']);
  });

  it('falls back to the static list when the handshake and the command both fail', async () => {
    provider.probe.mockResolvedValueOnce(null);
    const list = await provider.listModels();
    expect(list).toMatchObject({ source: 'fallback', via: 'static', liveError: 'the CLI listed no models' });
    expect(list.models.map((m) => m.id)).toEqual(['default', 'model-a', 'model-b']);
  });

  it('a provider without a live source reports the static list as a fallback, with no live error', async () => {
    const list = await new TestProvider().listModels();
    expect(list).toMatchObject({ source: 'fallback', via: 'static' });
    expect(list.liveError).toBeUndefined();
  });

  it('caches per env, and refresh probes again', async () => {
    await provider.listModels();
    await provider.listModels();
    expect(provider.probe).toHaveBeenCalledTimes(1);
    await provider.listModels({ env: { TEST_CONFIG_DIR: 'profile-dir' } });
    expect(provider.probe).toHaveBeenCalledTimes(2);
    await provider.listModels({ refresh: true });
    expect(provider.probe).toHaveBeenCalledTimes(3);
  });
  it('exposes detached synchronous catalog evidence without another probe', async () => {
    expect(provider.peekModels()).toBeNull(); expect(provider.probe).not.toHaveBeenCalled();
    const listed = await provider.listModels();
    const peeked = provider.peekModels()!;
    peeked.models[0].label = 'changed by caller';
    expect(provider.peekModels()!.models[0].label).toBe(listed.models[0].label);
    expect(provider.peekModels({ env: { TEST_CONFIG_DIR: 'other' } })).toBeNull();
    expect(provider.probe).toHaveBeenCalledOnce();
  });

  it('passes the env override to the probe', async () => {
    await provider.listModels({ env: { TEST_CONFIG_DIR: 'profile-dir' } });
    expect(provider.probe).toHaveBeenCalledWith(expect.objectContaining({ env: { TEST_CONFIG_DIR: 'profile-dir' } }));
  });

  it('runs the probe in a fresh temp dir and removes it afterwards, never a project or home', async () => {
    await provider.listModels();
    const cwd = provider.probe.mock.calls[0][0].cwd;
    expect(fsp.mkdtemp).toHaveBeenCalledWith(path.join(os.tmpdir(), 'clubhouse-models-'));
    expect(cwd).toBe(path.join(os.tmpdir(), 'clubhouse-models-abc123'));
    expect(cwd).not.toBe(os.homedir());
    await vi.waitFor(() => expect(fsp.rm).toHaveBeenCalledWith(cwd, expect.objectContaining({ recursive: true, force: true })));
  });

  it('removes the temp dir when the probe fails too', async () => {
    provider.probe.mockRejectedValueOnce(new Error('not logged in'));
    await provider.listModels();
    await vi.waitFor(() => expect(fsp.rm).toHaveBeenCalledWith(path.join(os.tmpdir(), 'clubhouse-models-abc123'), expect.anything()));
  });

  it('shares one probe between concurrent callers', async () => {
    const [a, b] = await Promise.all([provider.listModels(), provider.listModels()]);
    expect(provider.probe).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
  });

  it('hands out copies, so a caller cannot change the cache', async () => {
    const first = await provider.listModels();
    first.models[1].efforts!.push('max');
    first.models.pop();
    const second = await provider.listModels();
    expect(second.models).toHaveLength(3);
    expect(second.models[1].efforts).toEqual(['low', 'high']);
  });

  it('keeps a live list for ten minutes and a fallback for one', async () => {
    vi.useFakeTimers();
    await provider.listModels();
    vi.advanceTimersByTime(MODEL_LIST_TTL_MS - 1000);
    await provider.listModels();
    expect(provider.probe).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    await provider.listModels();
    expect(provider.probe).toHaveBeenCalledTimes(2);

    provider.probe.mockResolvedValue(null);
    await provider.listModels({ env: { TEST_CONFIG_DIR: 'other' } });
    vi.advanceTimersByTime(FALLBACK_MODEL_LIST_TTL_MS + 1000);
    await provider.listModels({ env: { TEST_CONFIG_DIR: 'other' } });
    expect(provider.probe).toHaveBeenCalledTimes(4);
  });

  it('invalidateModelCache clears cached entries and fences off stale in-flight probes (#4706)', async () => {
    await provider.listModels();
    expect(provider.peekModels()).not.toBeNull();
    provider.invalidateModelCache();
    expect(provider.peekModels()).toBeNull();

    let finishFirst!: (models: Array<{ id: string; label: string }>) => void;
    provider.probe
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
      .mockResolvedValueOnce([{ id: 'new-plan-model', label: 'New Plan Model' }]);

    const stale = provider.listModels();
    await vi.waitFor(() => expect(finishFirst).toBeTypeOf('function'));
    provider.invalidateModelCache();

    const fresh = await provider.listModels();
    expect(fresh.models.map((m) => m.id)).toEqual(['new-plan-model']);

    finishFirst([{ id: 'old-plan-model', label: 'Old Plan Model' }]);
    await stale;
    // The stale in-flight probe must not overwrite the newer cached list.
    expect(provider.peekModels()?.models.map((m) => m.id)).toEqual(['new-plan-model']);
  });

  it('aborts a handshake that runs past the deadline and falls back', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    provider.probe.mockImplementationOnce((ctx) => {
      signal = ctx.signal;
      return new Promise(() => {});
    });
    const pending = provider.listModels();
    await vi.advanceTimersByTimeAsync(MODEL_PROBE_TIMEOUT_MS + 10);
    const list = await pending;
    expect(signal?.aborted).toBe(true);
    expect(list.source).toBe('fallback');
    expect(list.liveError).toMatch(/timed out/);
  });

  it('acceptsModel takes a listed id or default', async () => {
    const list = await provider.listModels();
    expect(provider.acceptsModel('live-a', list)).toBe(true);
    expect(provider.acceptsModel('live-secret', list)).toBe(true);
    expect(provider.acceptsModel('default', list)).toBe(true);
    expect(provider.acceptsModel('live-b', list)).toBe(false);
  });
});


it('fresh Context validation cannot accept a warm catalog after authentication becomes unreadable (#4273)', async () => {
  const p = new TestProvider();
  const read = vi.fn<() => Promise<string | null>>().mockResolvedValueOnce('offered').mockResolvedValueOnce(null);
  expect(await p.contextCatalog(undefined, read)).toBe('offered');
  expect(await p.contextCatalog(undefined, read)).toBe('offered');
  expect(await p.contextCatalog({ refresh: true }, read)).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});

it('reports unsupported context selection explicitly without inventing choices', async () => {
  expect(await new TestProvider().getContextWindowOptions(undefined)).toEqual({
    configurable: false, state: 'unsupported', label: 'Context',
    reason: 'Context-window selection is not supported by Test Provider.',
  });
});
