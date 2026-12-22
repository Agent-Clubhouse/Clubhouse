import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as path from 'path';
import { withHandoffControlAuthority } from './handoff-control-authority';

const creationContextCheck = vi.hoisted(() => vi.fn(async () => ({ state: 'ok' as string })));
vi.mock('./context-window', () => ({ contextWindowCheck: creationContextCheck }));

// Mock child_process (include execFile used by async git operations)
vi.mock('child_process', () => ({
  execSync: vi.fn(),
  exec: vi.fn((_cmd: string, _opts: any, cb: (...args: unknown[]) => void) => {
    cb(null, '', '');
    return {};
  }),
  execFile: vi.fn((_file: string, _args: string[], _opts: any, cb: (...args: unknown[]) => void) => {
    cb(null, '', '');
    return {};
  }),
}));

// Mock fs
vi.mock('fs', async () => ({
  promises: await import('fs/promises'),
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  appendFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  rmSync: vi.fn(),
  readdirSync: vi.fn(() => []),
  unlinkSync: vi.fn(),
  watch: vi.fn(() => ({
    on: vi.fn().mockReturnThis(),
    close: vi.fn(),
  })),
}));

// Delivery receipts are real files; nothing was delivered to these mocked worktrees.
vi.mock('./clubhouse-delivered-files', () => ({
  DELIVERED_FILES: new Map(),
  sha256: () => '',
  readDeliveredFiles: async () => new Map(),
  witnessWorktree: async () => null,
  assertSameWorktree: async () => {},
  saveDeliveredFiles: async () => {},
  forgetDeliveredFiles: async () => {},
}));

// Mock fs/promises
vi.mock('fs/promises', async () => {
  const { withAtomicFsPromises } = await import('../../../test/atomic-fs-mock');
  return withAtomicFsPromises({
    readFile: vi.fn(),
    writeFile: vi.fn(),
    appendFile: vi.fn(),
    mkdir: vi.fn(),
    rm: vi.fn(),
    readdir: vi.fn(() => []),
    unlink: vi.fn(),
    stat: vi.fn(),
    copyFile: vi.fn(),
    rename: vi.fn(),
  });
});

// A test can stand in an icon cleanup, which makes updateDurable flush before it returns.
const iconCleanup = vi.hoisted(() => ({ captured: undefined as undefined | (() => Promise<void>) }));
vi.mock('./icon-cleanup', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./icon-cleanup')>();
  return { ...actual, captureIconCleanup: (...args: Parameters<typeof actual.captureIconCleanup>) => iconCleanup.captured ?? actual.captureIconCleanup(...args) };
});

// Mock fs-utils
const legacyMode = vi.hoisted(() => ({ on: false }));
vi.mock('./managed-agents/legacy-migration', async (importOriginal) => ({
  ...await importOriginal<typeof import('./managed-agents/legacy-migration')>(),
  legacyClubhouseModeEnabled: () => legacyMode.on,
}));

vi.mock('./fs-utils', () => ({
  pathExists: vi.fn(),
}));

// Mock git-service (isInsideGitRepo is used for git repo detection)
vi.mock('./git-service', () => ({
  isInsideGitRepo: vi.fn(),
}));

vi.mock('./chat-idle-settings', () => ({
  setAgentIdleSleep: vi.fn(),
}));

vi.mock('./agent-runtime/chat-media-retention', () => ({ removeAgentChatMedia: vi.fn(async () => {}) }));

vi.mock('./managed-agents/changed-notice', () => ({
  noteManagedSettingsChanged: vi.fn(),
}));

import * as fsp from 'fs/promises';
import { watch } from 'fs';
import { setAgentIdleSleep } from './chat-idle-settings';
import { noteManagedSettingsChanged } from './managed-agents/changed-notice';
import { execFile } from 'child_process';
import { pathExists } from './fs-utils';
import { delivered } from './managed-agents/delivery-records';
import { assertProviderSelection, noteProviderSelection } from './agent-transition';
import { registerProvider } from '../orchestrators/registry';
import { isInsideGitRepo } from './git-service';
import {
  listDurable,
  initializeDurableProject,
  createDurable,
  beginDurableCreation,
  renameDurable,
  updateDurable,
  deleteDurable,
  reorderDurable,
  getWorktreeStatus,
  deleteCommitAndPush,
  deleteUnregister,
  deleteForce,
  getDurableConfig,
  updateDurableConfig,
  setOrchestrationConfig,
  onAgentConfigChanged,
  peekCachedDurableConfig,
  updateSessionId,
  addSessionEntry,
  touchSessionEntry,
  quarantineSession,
  isSessionQuarantined,
  updateSessionName,
  getSessionHistory,
  removeSessionEntries,
  ensureGitignore as _ensureGitignore,
  saveAgentIcon,
  writeAgentIconFile,
  readAgentIconData,
  clearAgentConfigCache,
  flushAgentConfig,
  getBackupInfo,
  restoreFromBackup,
  resolveAgentWorktreePath,
  cleanupBranchFor,
} from './agent-config';

const PROJECT_PATH = '/test/project';

/** Route git calls (now always execFile with an argument list) through a handler that sees `git <args...>`. */
const FAKE_SHA = 'a'.repeat(40);

function mockGitCmd(impl: (cmd: string, cb: (...args: unknown[]) => void) => unknown): void {
  vi.mocked(execFile).mockImplementation(((_file: string, args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
    // Base commits resolve to a fixed SHA unless a test handles them (#2226).
    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      let handled = false;
      impl(['git', ...args].join(' '), (err: unknown, out: unknown, ...rest: unknown[]) => {
        handled = true;
        cb(err, err ? out : (out || `${FAKE_SHA}\n`), ...rest);
      });
      if (!handled) cb(null, `${FAKE_SHA}\n`, '');
      return {} as any;
    }
    impl(['git', ...args].join(' '), cb);
    return {} as any;
  }) as any);
}

/** Every git invocation so far, each as `git <args joined by spaces>`. */
function gitCalls(): string[] {
  return vi.mocked(execFile).mock.calls.map((c) => ['git', ...(c[1] as unknown as string[])].join(' '));
}

/** Every git invocation so far as its exact argument list. */
function gitArgv(): string[][] {
  return vi.mocked(execFile).mock.calls.map((c) => [...(c[1] as unknown as string[])]);
}

/** Git invocations other than the lookup of the repository's exclude file (#3623), which every creation makes. */
function gitCallsBesidesExcludeLookup(): string[][] {
  return gitArgv().filter((args) => !args.includes('--git-common-dir'));
}

/** Every write the service made to a project's .gitignore, through any fs call. */
function gitignoreWrites(): unknown[][] {
  return [fsp.appendFile, fsp.writeFile, fsp.rename, fsp.copyFile]
    .flatMap((fn) => vi.mocked(fn).mock.calls)
    .filter((call) => call.some((arg) => String(arg).endsWith('.gitignore')));
}

// Clear the write-back cache before every test to prevent cross-test contamination.
// Also set up default mocks for atomic-write helpers (rename, copyFile) so that
// existing tests work without modification after the atomic write refactor.
beforeEach(() => {
  clearAgentConfigCache();
  // Default rename mock: simulate atomic rename by making the dest path
  // "appear" to have the data.  Tests that track writtenData override this
  // in their own beforeEach with a data-moving implementation.
  vi.mocked(fsp.rename).mockResolvedValue(undefined);
  vi.mocked(fsp.copyFile).mockResolvedValue(undefined);
});

function mockAgentsFile(agents: any[]) {
  vi.mocked(pathExists).mockImplementation(async (p: any) => {
    if (String(p).endsWith('agents.json')) return true;
    if (String(p).endsWith('.git')) return true;
    return false;
  });
  vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
    if (String(p).endsWith('agents.json')) return JSON.stringify(agents);
    return '';
  });
}

function mockNoAgentsFile() {
  vi.mocked(fsp.readFile).mockImplementation(async (p) => {
    if (/agents\.json(?:\.bak)?$/.test(String(p))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return '';
  });
  vi.mocked(pathExists).mockImplementation(async (p: any) => {
    if (String(p).endsWith('agents.json')) return false;
    if (String(p).endsWith('.git')) return true;
    if (String(p).endsWith('.gitignore')) return false;
    return false;
  });
}

function captureMainAgentWrite(setter: (value: string) => void) {
  vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
    if (String(p).includes('.agents.json.tmp-')) {
      setter(String(data));
    }
  });
}

describe('QA3686 dispatcher prelude storage evidence', () => {
  it('an ordinary read leaves the older backup untouched and strict verification still rejects the corrupt primary', async () => {
    const id = 'durable_policy';
    const backup = { id, name: 'old full-access backup', color: 'indigo', access: 'full_access', orchestrator: 'codex-cli' };
    let primary = '{broken';
    const writes = new Map<string, string>();
    vi.mocked(pathExists).mockImplementation(async (p) => String(p).endsWith('agents.json') || String(p).endsWith('agents.json.bak'));
    vi.mocked(fsp.readFile).mockImplementation(async (p) => String(p).endsWith('agents.json') ? primary : String(p).endsWith('.bak') ? JSON.stringify([backup]) : '');
    vi.mocked(fsp.writeFile).mockImplementation(async (p, data) => { writes.set(String(p), String(data)); });
    vi.mocked(fsp.rename).mockImplementation(async (from, to) => { if (String(to).endsWith('agents.json')) primary = writes.get(String(from))!; });
    const ordinary = await getDurableConfig(PROJECT_PATH, id);
    await expect(getDurableConfig(PROJECT_PATH, id, { forLaunch: true })).rejects.toThrow();
    expect(ordinary).toMatchObject(backup);
    expect(primary).toBe('{broken');
    expect(writes.size).toBe(0);
    expect(vi.mocked(fsp.readFile).mock.calls.some(([p]) => String(p).endsWith('.bak'))).toBe(true);
    console.log('QA3686 actual-reader recovery receipt', JSON.stringify({ primaryAfterPrelude: primary, ordinary }));
  });
});


describe('strict saved execution settings for launch (#3686)', () => {
  const saved = { id: 'durable_policy', name: 'policy', color: 'indigo', sandbox: 'read-only', approvalPolicy: 'untrusted' };
  const launch = () => getDurableConfig(PROJECT_PATH, saved.id, { forLaunch: true });
  it('reads an explicit restriction and keeps a readable legacy record unchanged', async () => {
    mockAgentsFile([saved]);
    expect(await launch()).toMatchObject(saved);
    clearAgentConfigCache(PROJECT_PATH);
    const legacy = { id: saved.id, name: 'legacy', color: 'indigo' };
    mockAgentsFile([legacy]);
    expect(await launch()).toEqual(legacy);
  });
  it('refuses a read failure even if the cached record was read-only', async () => {
    mockAgentsFile([saved]);
    expect(await launch()).toMatchObject(saved);
    vi.mocked(fsp.readFile).mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    await expect(launch()).rejects.toThrow('permission denied');
  });
  it.each([
    { id: saved.id, name: 'old full-access backup', color: 'indigo', access: 'full_access' },
    saved,
  ])('never restores a valid backup %j for a corrupt primary launch read', async (backup) => {
    mockAgentsFile([saved]);
    vi.mocked(fsp.readFile).mockImplementation(async (p) => String(p).endsWith('agents.json') ? '{broken' : JSON.stringify([backup]));
    const writesBefore = vi.mocked(fsp.writeFile).mock.calls.length;
    const renamesBefore = vi.mocked(fsp.rename).mock.calls.length;
    await expect(launch()).rejects.toThrow();
    expect(vi.mocked(fsp.readFile).mock.calls.some(([p]) => String(p).endsWith('.bak'))).toBe(false);
    expect(vi.mocked(fsp.writeFile).mock.calls.length).toBe(writesBefore);
    expect(vi.mocked(fsp.rename).mock.calls.length).toBe(renamesBefore);
  });
  it.each(['[null]', '{}', 'not json'])('refuses corrupt primary storage %s rather than treating it as a missing record', async (raw) => {
    mockAgentsFile([saved]);
    vi.mocked(fsp.readFile).mockResolvedValue(raw);
    await expect(launch()).rejects.toThrow();
  });
  it.each([{ sandbox: null }, { sandbox: 'unknown' }, { approvalPolicy: null }, { approvalPolicy: {} }])('refuses invalid saved values %j', async (policy) => {
    mockAgentsFile([{ ...saved, ...policy }]);
    await expect(launch()).rejects.toThrow();
  });
  it('distinguishes a missing record from a stale cache that would omit a new restriction', async () => {
    mockAgentsFile([{ id: saved.id, name: 'old', color: 'indigo' }]);
    await initializeDurableProject(PROJECT_PATH);
    mockAgentsFile([saved]);
    await expect(launch()).rejects.toThrow('changed while preparing');
    clearAgentConfigCache(PROJECT_PATH);
    mockAgentsFile([]);
    expect(await launch()).toBeNull();
  });
});

describe('passive lists and explicit initialization', () => {
  it('returns [] when no file exists', async () => {
    mockNoAgentsFile();
    expect(await listDurable(PROJECT_PATH)).toEqual([]);
  });

  it('returns [] on corrupt JSON with no backup', async () => {
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      if (String(p).endsWith('agents.json.bak')) return false;
      return false;
    });
    vi.mocked(fsp.readFile).mockResolvedValue('{{invalid json');
    expect(await listDurable(PROJECT_PATH)).toEqual([]);
  });

  it('parses valid agents.json', async () => {
    const agents = [{ id: 'durable_1', name: 'test-agent', color: 'indigo', branch: 'test/standby', worktreePath: '/test', createdAt: '2024-01-01' }];
    mockAgentsFile(agents);
    const result = await listDurable(PROJECT_PATH);
    expect(result.length).toBe(1);
    expect(result[0].id).toBe('durable_1');
    expect(result[0].name).toBe('test-agent');
  });

  it('preserves agentFile and agentSource fields read from agents.json', async () => {
    // Regression guard: if a future schema/validation layer is added to
    // readAgents, agentFile/agentSource must remain in the parsed config so
    // the durable-config fallback in agent-system can thread them to spawn.
    const agents = [{
      id: 'durable_copilot',
      name: 'copilot-agent',
      color: 'indigo',
      createdAt: '2024-01-01',
      agentFile: 'k8s-assistant',
      agentSource: '~/.copilot/agents',
    }];
    mockAgentsFile(agents);

    const fromList = await listDurable(PROJECT_PATH);
    expect(fromList[0].agentFile).toBe('k8s-assistant');
    expect(fromList[0].agentSource).toBe('~/.copilot/agents');

    const fromGet = await getDurableConfig(PROJECT_PATH, 'durable_copilot');
    expect(fromGet?.agentFile).toBe('k8s-assistant');
    expect(fromGet?.agentSource).toBe('~/.copilot/agents');
  });

  describe('a saved structuredMode field', () => {
    beforeEach(() => {
      vi.mocked(fsp.writeFile).mockReset();
    });

    it('is left on disk, by reads and by initialization', async () => {
      mockAgentsFile([
        { id: 'durable_a', name: 'a', color: 'indigo', createdAt: '2024-01-01', structuredMode: true },
        { id: 'durable_b', name: 'b', color: 'emerald', createdAt: '2024-01-01', structuredMode: false },
      ]);
      let written = '';
      captureMainAgentWrite((v) => { written = v; });

      await listDurable(PROJECT_PATH);
      await initializeDurableProject(PROJECT_PATH);
      const result = await listDurable(PROJECT_PATH);

      expect(result[0]).toHaveProperty('structuredMode', true);
      expect(result[1]).toHaveProperty('structuredMode', false);
      expect(written).toBe('');
    });
  });
});

describe('createDurable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: project is inside a git repo
    vi.mocked(isInsideGitRepo).mockResolvedValue(true);
    const writtenData: Record<string, string> = {};
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      const s = String(p);
      if (s.endsWith('.git')) return true;
      if (s.endsWith('.gitignore')) return false;
      if (s.endsWith('agents.json')) return !!writtenData[s];
      if (s.endsWith('CLAUDE.md')) return false;
      if (s.endsWith('settings.json')) return false;
      return false;
    });
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      const s = String(p);
      if (writtenData[s]) return writtenData[s];
      if (/agents\.json(?:\.bak)?$/.test(s)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return '[]';
    });
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.copyFile).mockResolvedValue(undefined);
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(fsp.appendFile).mockResolvedValue(undefined);
    // Default: async exec succeeds for all commands
    mockGitCmd((_cmd: any, cb: any) => {
      cb(null, '', '');
      return {} as any;
    });
  });

  it('refuses branch creation at the shared Git launch boundary after controller revocation during base lookup', async () => {
    let live = true; let branchesAfterRevocation = 0;
    mockGitCmd((cmd, cb) => {
      if (cmd.startsWith('git rev-parse --verify')) live = false;
      if (cmd.startsWith('git branch --no-track') && !live) branchesAfterRevocation++;
      cb(null, '', ''); return {};
    });
    const guard = () => { if (!live) throw new Error('controller retired'); };
    await expect(withHandoffControlAuthority(guard, () => createDurable(PROJECT_PATH,
      'revoked-base-helper', 'indigo', undefined, true, undefined, 'ask', undefined, undefined, {}, { connectToDispatcher: false }))).rejects.toThrow('controller retired');
    expect(live).toBe(false);
    expect(branchesAfterRevocation).toBe(0);
  });

  it('generates durable_ prefixed CSPRNG hex ID', async () => {
    const config = await createDurable(PROJECT_PATH, 'my-agent', 'indigo');
    expect(config.id).toMatch(/^durable_\d+_[a-f0-9]{16}$/);
  });

  it('deferred Dispatcher bootstrap stays off from the first creating record (#3281)', async () => {
    const handle = await beginDurableCreation(PROJECT_PATH,
      { name: 'deferred', color: 'indigo', useWorktree: false }, { connectToDispatcher: false });
    expect(handle.config.creation?.state).toBe('creating');
    expect(handle.config.orchestration?.connectToDispatcher).toBe(false);
    expect((await handle.done).orchestration?.connectToDispatcher).toBe(false);
  });

  it('fences a receiving helper after directory awaits and before its creating record or Git effects', async () => {
    let live = true;
    vi.mocked(fsp.mkdir).mockImplementationOnce(async () => { live = false; return undefined; });
    const guard = () => { if (!live) throw new Error('controller retired'); };
    await expect(withHandoffControlAuthority(guard, () => beginDurableCreation(PROJECT_PATH,
      { name: 'revoked-handoff-helper', color: 'indigo', useWorktree: false }, { connectToDispatcher: false }))).rejects.toThrow('controller retired');
    expect((await listDurable(PROJECT_PATH)).some(a => a.name === 'revoked-handoff-helper')).toBe(false);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('stamps a new agent as carried: it never had the retired persona layer (D62)', async () => {
    const config = await createDurable(PROJECT_PATH, 'my-agent', 'indigo');
    expect(config.personaLayerCarriedAt).toBe(config.createdAt);
  });

  it('marks a new agent in a project the old Clubhouse Mode setting covers as not using it, so the switch never takes it (#2901)', async () => {
    legacyMode.on = true;
    try {
      expect((await createDurable(PROJECT_PATH, 'my-agent', 'indigo')).clubhouseModeOverride).toBe(true);
    } finally {
      legacyMode.on = false;
    }
    expect((await createDurable(PROJECT_PATH, 'other-agent', 'indigo')).clubhouseModeOverride).toBeUndefined();
  });

  it('branch = {name}/standby', async () => {
    const config = await createDurable(PROJECT_PATH, 'my-agent', 'indigo');
    expect(config.branch).toBe('my-agent/standby');
  });

  it('worktree path always uses agents/', async () => {
    const config = await createDurable(PROJECT_PATH, 'my-agent', 'indigo');
    expect(config.worktreePath).toContain(path.join('agents', 'my-agent'));
  });

  it('calls git branch + git worktree add when .git exists', async () => {
    await createDurable(PROJECT_PATH, 'my-agent', 'indigo');
    const calls = gitCalls();
    expect(calls.some((c) => c.includes('git branch'))).toBe(true);
    expect(calls.some((c) => c.includes('git worktree add'))).toBe(true);
  });

  it('falls back to mkdir when no git', async () => {
    vi.mocked(isInsideGitRepo).mockResolvedValue(false);
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      const s = String(p);
      if (s.endsWith('.git')) return false;
      if (s.endsWith('.gitignore')) return false;
      if (s.endsWith('agents.json')) return false;
      if (s.endsWith('CLAUDE.local.md')) return false;
      if (s.endsWith('settings.json')) return false;
      return false;
    });
    const config = await createDurable(PROJECT_PATH, 'no-git-agent', 'indigo');
    expect(config.id).toMatch(/^durable_/);
    // async git commands should not have been called (beyond the exclude lookup)
    expect(gitCallsBesidesExcludeLookup()).toEqual([]);
    // mkdir should have been called for the worktree path
    expect(vi.mocked(fsp.mkdir)).toHaveBeenCalled();
  });

  it('throws when worktree add fails on a git repo (no silent fallback)', async () => {
    // Regression: createDurable used to silently fall back to a plain mkdir
    // when `git worktree add` failed, leaving the user with a folder that
    // looked like a worktree in the UI but was not a real git worktree.
    mockGitCmd((cmd: any, cb: any) => {
      if (String(cmd).includes('git worktree add')) cb(new Error('fatal: \'foo/standby\' is already used by worktree'), '', '');
      else cb(null, '', '');
      return {} as any;
    });
    vi.mocked(fsp.rm).mockResolvedValue(undefined);
    await expect(createDurable(PROJECT_PATH, 'wt-fail-agent', 'indigo'))
      .rejects.toThrow(/Failed to create git worktree/);
  });

  it('cleans up the partial worktree directory after a failed worktree add', async () => {
    mockGitCmd((cmd: any, cb: any) => {
      if (String(cmd).includes('git worktree add')) cb(new Error('worktree fail'), '', '');
      else cb(null, '', '');
      return {} as any;
    });
    const rmSpy = vi.mocked(fsp.rm).mockResolvedValue(undefined);
    await expect(createDurable(PROJECT_PATH, 'wt-cleanup-agent', 'indigo')).rejects.toThrow();
    expect(rmSpy).toHaveBeenCalledWith(
      expect.stringContaining(path.join('agents', 'wt-cleanup-agent')),
      expect.objectContaining({ recursive: true, force: true }),
    );
  });

  it('creates initial commit with .gitignore when repo has no commits', async () => {
    const writtenData: Record<string, string> = {};
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      const s = String(p);
      if (s.endsWith('.git')) return true;
      // .gitignore exists after ensureGitignore creates it
      if (s.endsWith('.gitignore')) return true;
      if (s.endsWith('agents.json')) return !!writtenData[s];
      return false;
    });
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      const s = String(p);
      if (s.endsWith('.gitignore')) return '';
      if (writtenData[s]) return writtenData[s];
      if (/agents\.json(?:\.bak)?$/.test(s)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return '[]';
    });
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    mockGitCmd((cmd: any, cb: any) => {
      const c = String(cmd);
      // Simulate empty repo: rev-parse HEAD fails
      if (c.includes('git rev-parse HEAD')) cb(new Error('fatal: bad default revision \'HEAD\''), '', '');
      else cb(null, '', '');
      return {} as any;
    });
    await createDurable(PROJECT_PATH, 'empty-repo-agent', 'indigo');
    const calls = gitCalls();
    // Should check for HEAD validity
    expect(calls.some((c) => c.includes('git rev-parse HEAD'))).toBe(true);
    // Should stage .gitignore
    expect(gitArgv()).toContainEqual(['add', '--', '.gitignore']);
    // Should create initial commit with Clubhouse branding
    expect(gitArgv()).toContainEqual(['commit', '--allow-empty', '-m', 'Clubhouse - Initial Commit']);
    // Should still create branch and worktree
    expect(calls.some((c) => c.includes('git branch'))).toBe(true);
    expect(calls.some((c) => c.includes('git worktree add'))).toBe(true);
  });

  it('skips initial commit when repo already has commits', async () => {
    // Default mock succeeds for all commands (including rev-parse HEAD)
    await createDurable(PROJECT_PATH, 'normal-repo-agent', 'indigo');
    const calls = gitCalls();
    // Should check for HEAD validity
    expect(calls.some((c) => c.includes('git rev-parse HEAD'))).toBe(true);
    // Should NOT create initial commit
    expect(calls.some((c) => c.includes('git commit --allow-empty'))).toBe(false);
    // Should still create branch and worktree
    expect(calls.some((c) => c.includes('git branch'))).toBe(true);
    expect(calls.some((c) => c.includes('git worktree add'))).toBe(true);
  });

  it('throws when initial commit and worktree add both fail', async () => {
    mockGitCmd((cmd: any, cb: any) => {
      const c = String(cmd);
      if (c.includes('git rev-parse HEAD')) cb(new Error('fatal: bad default revision'), '', '');
      else if (c.includes('git commit --allow-empty')) cb(new Error('commit failed'), '', '');
      else if (c.includes('git worktree add')) cb(new Error('invalid reference'), '', '');
      else cb(null, '', '');
      return {} as any;
    });
    vi.mocked(fsp.rm).mockResolvedValue(undefined);
    await expect(createDurable(PROJECT_PATH, 'commit-fail-agent', 'indigo')).rejects.toThrow();
  });

  it('appends to existing config, does not overwrite', async () => {
    const existing = [{ id: 'durable_old', name: 'old', color: 'amber', branch: 'old/standby', worktreePath: '/old', createdAt: '2024-01-01' }];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(existing);
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      const s = String(p);
      if (s.endsWith('.git')) return true;
      if (s.endsWith('.gitignore')) return false;
      if (s.endsWith('agents.json')) return true;
      if (s.endsWith('CLAUDE.local.md')) return false;
      if (s.endsWith('settings.json')) return false;
      return false;
    });
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      return writtenData[String(p)] || '[]';
    });
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });

    await createDurable(PROJECT_PATH, 'new-agent', 'emerald');
    await flushAgentConfig(PROJECT_PATH);
    const written = JSON.parse(writtenData[agentsJsonPath]);
    expect(written.length).toBe(2);
    expect(written[0].id).toBe('durable_old');
    expect(written[1].id).toMatch(/^durable_/);
  });

  it('omits model field when "default"', async () => {
    const config = await createDurable(PROJECT_PATH, 'default-model', 'indigo', 'default');
    expect(config).not.toHaveProperty('model');
  });

  it('includes model field when not "default"', async () => {
    const config = await createDurable(PROJECT_PATH, 'custom-model', 'indigo', 'claude-sonnet-4-5-20250929');
    expect(config.model).toBe('claude-sonnet-4-5-20250929');
  });

  it('validates Context before any creation write and includes it in the first primary record (#4273)', async () => {
    const written: string[] = [];
    vi.mocked(fsp.writeFile).mockImplementation(async (_file, content) => { written.push(String(content)); });
    const config = await createDurable(PROJECT_PATH, 'context-choice', 'indigo', 'exact-model', false, 'copilot-cli', undefined, undefined, undefined, undefined, { contextWindow: 'long_context' });
    await flushAgentConfig(PROJECT_PATH);
    expect(creationContextCheck).toHaveBeenLastCalledWith(PROJECT_PATH, 'copilot-cli', 'exact-model', 'long_context', { refresh: true });
    expect(config.contextWindow).toBe('long_context');
    expect(written.some(body => { try { return JSON.parse(body).some((row: any) => row.id === config.id && row.contextWindow === 'long_context'); } catch { return false; } })).toBe(true);
  });

  it.each(['refused', 'unknown'])('refuses %s Context evidence before mkdir/write/git (#4273)', async state => {
    creationContextCheck.mockResolvedValueOnce({ state, message: 'catalog did not confirm choice' } as never);
    vi.mocked(fsp.mkdir).mockClear(); vi.mocked(fsp.writeFile).mockClear();
    await expect(createDurable(PROJECT_PATH, 'unconfirmed-context', 'indigo', 'exact-model', false, 'copilot-cli', undefined, undefined, undefined, undefined, { contextWindow: 'long_context' })).rejects.toThrow('not confirmed');
    expect(fsp.mkdir).not.toHaveBeenCalled(); expect(fsp.writeFile).not.toHaveBeenCalled(); expect(gitCallsBesidesExcludeLookup()).toEqual([]);
  });

  it('skips worktree when useWorktree is false', async () => {
    const config = await createDurable(PROJECT_PATH, 'no-wt', 'indigo', 'default', false);
    expect(config.id).toMatch(/^durable_/);
    expect(config.worktreePath).toBeUndefined();
    expect(config.branch).toBeUndefined();
    // No git commands should be called (beyond the exclude lookup)
    expect(gitCallsBesidesExcludeLookup()).toEqual([]);
    // mkdir should have been called for the worktree path
    expect(vi.mocked(fsp.mkdir)).toHaveBeenCalled();
  });

  it('includes freeAgentMode when true', async () => {
    const config = await createDurable(PROJECT_PATH, 'free-agent', 'indigo', 'default', true, undefined, true);
    expect(config.freeAgentMode).toBe(true);
  });

  it('omits freeAgentMode when false', async () => {
    const config = await createDurable(PROJECT_PATH, 'no-free', 'indigo', 'default', true, undefined, false);
    expect(config).not.toHaveProperty('freeAgentMode');
  });

  it('omits freeAgentMode when undefined', async () => {
    const config = await createDurable(PROJECT_PATH, 'default-free', 'indigo');
    expect(config).not.toHaveProperty('freeAgentMode');
  });

  it('saves Access (#2761): unset takes the Default access, a level is kept, a legacy on/off maps', async () => {
    expect((await createDurable(PROJECT_PATH, 'access-default', 'indigo')).access).toBe('ask');
    const edits = await createDurable(PROJECT_PATH, 'access-edits', 'indigo', 'default', true, undefined, 'auto_edit');
    expect(edits.access).toBe('auto_edit');
    expect(edits).not.toHaveProperty('freeAgentMode');
    const auto = await createDurable(PROJECT_PATH, 'access-auto', 'indigo', 'default', true, undefined, 'auto');
    expect(auto).toMatchObject({ access: 'auto', freeAgentMode: true });
    // Legacy on maps with the old mode, skip-all by default.
    expect((await createDurable(PROJECT_PATH, 'access-legacy', 'indigo', 'default', true, undefined, true)).access).toBe('full_access');
    expect((await createDurable(PROJECT_PATH, 'access-off', 'indigo', 'default', true, undefined, false)).access).toBe('ask');
  });

  it('never writes structuredMode', async () => {
    const config = await createDurable(PROJECT_PATH, 'default-mode', 'indigo');
    expect(config).not.toHaveProperty('structuredMode');
  });

  // #3623: a tracked .gitignore is edited when a new project is registered, never by creating an
  // agent. The real-git coverage is in agent-creation-gitignore.git.test.ts.
  it.each([
    ['one that lacks the managed lines', 'node_modules/\n'],
    ['one with the earlier managed block', 'my-own-line\n# Clubhouse agent manager\n.clubhouse/agents/\n.clubhouse/.local/\n.clubhouse/agents.json\n.clubhouse/agents.json.bak\n.clubhouse/settings.local.json\n'],
    ['one with every managed line', '# Clubhouse agent manager\n.clubhouse/agents/\n.clubhouse/.local/\n.clubhouse/agents.json\n.clubhouse/agents.json.bak\n.clubhouse/settings.local.json\n.clubhouse/settings.json.bak\n.clubhouse/settings.json.unreadable*\n'],
  ])('does not edit an existing .gitignore: %s', async (_label, gitignore) => {
    vi.mocked(pathExists).mockImplementation(async (p: any) => String(p).endsWith('.gitignore') || String(p).endsWith('.git'));
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      if (/agents\.json(?:\.bak)?$/.test(String(p))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return String(p).endsWith('.gitignore') ? gitignore : '[]';
    });

    await createDurable(PROJECT_PATH, 'tracked-gitignore-test', 'indigo');
    expect(gitignoreWrites()).toEqual([]);
    expect(gitArgv()).toContainEqual(['rev-parse', '--git-common-dir', '--show-prefix']);
  });

  it('uses async exec (non-blocking) for git operations', async () => {
    await createDurable(PROJECT_PATH, 'async-test', 'indigo');
    // Verify async exec was used for git operations
    expect(vi.mocked(execFile)).toHaveBeenCalled();
  });

  // ── Hostile names (#2221) ────────────────────────────────────────────────

  it('passes a valid name to git as separate arguments, never a shell string', async () => {
    const config = await createDurable(PROJECT_PATH, 'swift-otter_2', 'indigo');
    const expectedPath = path.join(PROJECT_PATH, '.clubhouse', 'agents', 'swift-otter_2');
    expect(config.worktreePath).toBe(expectedPath);
    expect(config.branch).toBe('swift-otter_2/standby');
    expect(gitArgv()).toContainEqual(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    expect(gitArgv()).toContainEqual(['branch', '--no-track', '--', 'swift-otter_2/standby', FAKE_SHA]);
    expect(gitArgv()).toContainEqual(['worktree', 'add', '--', expectedPath, 'swift-otter_2/standby']);
    for (const call of vi.mocked(execFile).mock.calls) expect(call[0]).toBe('git');
  });

  const HOSTILE_NAMES: Array<[string, string]> = [
    ['command substitution', '$(touch pwned)'],
    ['backticks', '`touch pwned`'],
    ['semicolon', 'a;touch pwned'],
    ['pipe', 'a|touch pwned'],
    ['ampersand', 'a&&touch pwned'],
    ['double quote breakout', 'a" && touch pwned "'],
    ['parent traversal', '../escape'],
    ['nested traversal', 'a/../../escape'],
    ['bare dot-dot', '..'],
    ['leading dash', '-rf'],
    ['option lookalike', '--upload-pack=touch'],
    ['leading dot', '.hidden'],
    ['newline', 'a\ntouch pwned'],
    ['space', 'my agent'],
    ['backslash', 'a\\b'],
    ['slash', 'a/b'],
    ['colon refspec', 'a:b'],
    ['cyrillic lookalike', 'p\u0430ypal'],
    ['fullwidth lookalike', '\uff41gent'],
    ['zero-width joiner', 'a\u200db'],
    ['empty', ''],
    ['too long', 'a'.repeat(65)],
    ['windows reserved', 'CON'],
  ];

  it.each(HOSTILE_NAMES)('rejects a worktree agent named with %s before touching git or disk', async (_label, name) => {
    await expect(createDurable(PROJECT_PATH, name, 'indigo')).rejects.toThrow(/agent/);
    expect(vi.mocked(execFile)).not.toHaveBeenCalled();
    expect(vi.mocked(fsp.mkdir)).not.toHaveBeenCalled();
  });

  it('still allows any display name when the agent has no worktree', async () => {
    const config = await createDurable(PROJECT_PATH, 'My Agent (docs)', 'indigo', 'default', false);
    expect(config.name).toBe('My Agent (docs)');
    expect(config.worktreePath).toBeUndefined();
    expect(gitCallsBesidesExcludeLookup()).toEqual([]);
  });
});

describe('resolveAgentWorktreePath (#2221)', () => {
  it('returns <project>/.clubhouse/agents/<name> for a valid name', () => {
    expect(resolveAgentWorktreePath(PROJECT_PATH, 'bold-falcon'))
      .toBe(path.join(PROJECT_PATH, '.clubhouse', 'agents', 'bold-falcon'));
  });

  it.each(['../x', '..', 'a/b', 'a\\b', '/abs', 'C:\\abs', ''])('refuses %j', (name) => {
    expect(() => resolveAgentWorktreePath(PROJECT_PATH, name)).toThrow(/agent/);
  });
});

describe('cleanupBranchFor (#2221)', () => {
  it('uses <name>/cleanup for a valid name', () => {
    expect(cleanupBranchFor({ id: 'durable_1_a', name: 'bold-falcon', branch: 'bold-falcon/standby' })).toBe('bold-falcon/cleanup');
  });

  it('falls back to the standby prefix when the name was renamed to something git cannot take', () => {
    expect(cleanupBranchFor({ id: 'durable_1_a', name: 'My Agent', branch: 'bold-falcon/standby' })).toBe('bold-falcon/cleanup');
  });

  it('uses clubhouse-agent/cleanup as a last resort when name, branch and id are all unusable', () => {
    expect(cleanupBranchFor({ id: '-bad id', name: 'My Agent', branch: undefined })).toBe('clubhouse-agent/cleanup');
    expect(cleanupBranchFor({ id: '', name: '', branch: 'x:y/standby' })).toBe('clubhouse-agent/cleanup');
  });

  it('falls back to the id when neither name nor branch is usable', () => {
    expect(cleanupBranchFor({ id: 'durable_1_a', name: '-rf $(x)', branch: '--force' })).toBe('durable_1_a/cleanup');
  });
});

describe('deleteDurable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: project is inside a git repo
    vi.mocked(isInsideGitRepo).mockResolvedValue(true);
  });

  it('removes agent from config file', async () => {
    const agents = [
      { id: 'durable_del', name: 'del', color: 'indigo', branch: 'del/standby', worktreePath: '/test/wt', createdAt: '2024-01-01' },
      { id: 'durable_keep', name: 'keep', color: 'amber', branch: 'keep/standby', worktreePath: '/test/wt2', createdAt: '2024-01-01' },
    ];
    let writtenAgents: string = '';
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      const s = String(p);
      if (s.endsWith('agents.json')) return true;
      if (s.endsWith('.git')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));
    captureMainAgentWrite((value) => { writtenAgents = value; });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(execFile).mockImplementation((_file: any, _args: any, _opts: any, cb: any) => {
      cb(null, '', '');
      return {} as any;
    });

    await deleteDurable(PROJECT_PATH, 'durable_del');
    await flushAgentConfig(PROJECT_PATH);
    const result = JSON.parse(writtenAgents);
    expect(result.length).toBe(1);
    expect(result[0].id).toBe('durable_keep');
  });

  it('calls git worktree remove + branch -d via async exec for a pre-#2226 <folder>/standby branch', async () => {
    const agents = [{ id: 'durable_git', name: 'git', color: 'indigo', branch: 'git/standby', worktreePath: '/test/git', createdAt: '2024-01-01' }];
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      const s = String(p);
      if (s.endsWith('agents.json')) return true;
      if (s.endsWith('.git')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(execFile).mockImplementation((_file: any, args: any, _opts: any, cb: any) => {
      cb(null, '', '');
      return { args } as any;
    });

    await deleteDurable(PROJECT_PATH, 'durable_git');
    const calls = vi.mocked(execFile).mock.calls.map((c) => c[1].join(' '));
    expect(calls.some((c) => c.includes('worktree remove'))).toBe(true);
    expect(calls.some((c) => c.includes('branch -d -- git/standby'))).toBe(true);
  });

  describe('branch ownership (#2226)', () => {
    const OTHER_SHA = 'b'.repeat(40);
    function setup(agent: Record<string, unknown>, impl?: (args: string[]) => { err?: Error; out?: string } | void) {
      vi.mocked(pathExists).mockImplementation(async (p: any) => String(p).endsWith('agents.json') || String(p).endsWith('.git'));
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify([agent]));
      vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
      vi.mocked(execFile).mockImplementation((_file: any, args: any, _opts: any, cb: any) => {
        const r = impl?.(args) ?? {};
        cb(r.err ?? null, r.out ?? (args[0] === 'rev-parse' ? `${FAKE_SHA}\n` : ''), '');
        return {} as any;
      });
    }
    const base = { id: 'durable_own', name: 'own', color: 'indigo', worktreePath: '/test/own', createdAt: '2024-01-01' };
    const deletes = () => gitArgv().filter((a) => a[0] === 'update-ref' || (a[0] === 'branch' && (a[1] === '-D' || a[1] === '-d')));

    it('deletes an owned branch with branch -D only while it still points at its start commit', async () => {
      setup({ ...base, branch: 'helpers/own', branchOwned: true, branchStartSha: FAKE_SHA });
      await deleteDurable(PROJECT_PATH, 'durable_own');
      expect(gitArgv()).toContainEqual(['rev-parse', '--verify', '--quiet', 'refs/heads/helpers/own']);
      expect(deletes()).toEqual([['branch', '-D', '--', 'helpers/own']]);
    });

    it('keeps an owned branch that moved since creation, and still deletes the agent', async () => {
      setup({ ...base, branch: 'helpers/own', branchOwned: true, branchStartSha: FAKE_SHA },
        (args) => (args[0] === 'rev-parse' ? { out: `${OTHER_SHA}\n` } : undefined));
      await deleteDurable(PROJECT_PATH, 'durable_own');
      expect(deletes()).toEqual([]);
      expect(await listDurable(PROJECT_PATH)).toEqual([]);
    });

    it('keeps a branch when git refuses to delete it (checked out), and still deletes the agent', async () => {
      setup({ ...base, branch: 'helpers/own', branchOwned: true, branchStartSha: FAKE_SHA },
        (args) => (args[0] === 'branch' ? { err: new Error("error: cannot delete branch 'helpers/own' used by worktree") } : undefined));
      await expect(deleteDurable(PROJECT_PATH, 'durable_own')).resolves.toBeUndefined();
      expect(await listDurable(PROJECT_PATH)).toEqual([]);
    });

    it('does not trust a start commit that is not a full commit id', async () => {
      setup({ ...base, branch: 'helpers/own', branchOwned: true, branchStartSha: 'HEAD' });
      await deleteDurable(PROJECT_PATH, 'durable_own');
      expect(deletes()).toEqual([]);
    });

    it('never deletes a branch Clubhouse did not create', async () => {
      setup({ ...base, branch: 'user/feature', branchOwned: false });
      await deleteDurable(PROJECT_PATH, 'durable_own');
      expect(deletes()).toEqual([]);
    });

    it('treats a pre-#2226 record as owning only <folder>/standby, deleted with the safe -d', async () => {
      setup({ ...base, branch: 'main' });
      await deleteDurable(PROJECT_PATH, 'durable_own');
      expect(deletes()).toEqual([]);
      clearAgentConfigCache();
      vi.mocked(execFile).mockClear();
      setup({ ...base, branch: 'own/standby' });
      await deleteDurable(PROJECT_PATH, 'durable_own');
      expect(deletes()).toEqual([['branch', '-d', '--', 'own/standby']]);
    });
  });

  it('continues if git commands fail', async () => {
    const agents = [{ id: 'durable_fail', name: 'fail', color: 'indigo', branch: 'fail/standby', worktreePath: '/test/wt', createdAt: '2024-01-01' }];
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      const s = String(p);
      if (s.endsWith('agents.json')) return true;
      if (s.endsWith('.git')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(execFile).mockImplementation((_file: any, _args: any, _opts: any, cb: any) => {
      cb(new Error('git fail'), '', '');
      return {} as any;
    });

    await expect(deleteDurable(PROJECT_PATH, 'durable_fail')).resolves.toBeUndefined();
  });

  it('rm if worktree still exists after git', async () => {
    const agents = [{ id: 'durable_rm', name: 'rm', color: 'indigo', branch: 'rm/standby', worktreePath: '/test/wt', createdAt: '2024-01-01' }];
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      const s = String(p);
      if (s.endsWith('agents.json')) return true;
      if (s.endsWith('.git')) return true;
      if (s === '/test/wt') return true; // worktree still exists
      return false;
    });
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(fsp.rm).mockResolvedValue(undefined);
    vi.mocked(execFile).mockImplementation((_file: any, _args: any, _opts: any, cb: any) => {
      cb(null, '', '');
      return {} as any;
    });

    await deleteDurable(PROJECT_PATH, 'durable_rm');
    expect(vi.mocked(fsp.rm)).toHaveBeenCalledWith('/test/wt', { recursive: true, force: true });
  });

  it('no-op for unknown agentId', async () => {
    const agents = [{ id: 'durable_exists', name: 'exists', color: 'indigo', branch: 'exists/standby', worktreePath: '/test/wt', createdAt: '2024-01-01' }];
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);

    await expect(deleteDurable(PROJECT_PATH, 'nonexistent')).resolves.toBeUndefined();
    expect(vi.mocked(execFile)).not.toHaveBeenCalled();
  });

  it('handles non-worktree agent (just unregisters)', async () => {
    const agents = [{ id: 'durable_nowt', name: 'nowt', color: 'indigo', createdAt: '2024-01-01' }];
    let writtenAgents = '';
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));
    captureMainAgentWrite((value) => { writtenAgents = value; });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await deleteDurable(PROJECT_PATH, 'durable_nowt');
    await flushAgentConfig(PROJECT_PATH);
    const result = JSON.parse(writtenAgents);
    expect(result.length).toBe(0);
    // No git commands for non-worktree agents
    expect(vi.mocked(execFile)).not.toHaveBeenCalled();
  });
});

describe('reorderDurable', () => {
  let writtenAgents: string;
  const agents = [
    { id: 'durable_a', name: 'alpha', color: 'indigo', createdAt: '2024-01-01' },
    { id: 'durable_b', name: 'bravo', color: 'emerald', createdAt: '2024-01-02' },
    { id: 'durable_c', name: 'charlie', color: 'amber', createdAt: '2024-01-03' },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    writtenAgents = '';
    vi.mocked(pathExists).mockResolvedValue(true);
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));
    captureMainAgentWrite((value) => { writtenAgents = value; });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
  });

  it('checks the caller after its read and before the new order is accepted (#4551)', async () => {
    const project = '/tmp/reorder-fence-project';
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(fsp.readFile).mockImplementationOnce((async () => { await held; return JSON.stringify(agents); }) as never);
    let allowed = true;
    const order = reorderDurable(project, ['durable_c', 'durable_a', 'durable_b'], () => { if (!allowed) throw new Error('authorization_revoked'); });
    allowed = false;
    release();
    await expect(order).rejects.toThrow('authorization_revoked');
    await flushAgentConfig(project);
    expect(writtenAgents).toBe('');
  });

  it('reorders by orderedIds', async () => {
    await reorderDurable(PROJECT_PATH, ['durable_c', 'durable_a', 'durable_b']);
    await flushAgentConfig(PROJECT_PATH);
    const result = JSON.parse(writtenAgents);
    expect(result.map((a: any) => a.id)).toEqual(['durable_c', 'durable_a', 'durable_b']);
  });

  it('appends agents not in orderedIds', async () => {
    await reorderDurable(PROJECT_PATH, ['durable_b']);
    await flushAgentConfig(PROJECT_PATH);
    const result = JSON.parse(writtenAgents);
    expect(result.map((a: any) => a.id)).toEqual(['durable_b', 'durable_a', 'durable_c']);
  });

  it('ignores unknown ids in orderedIds', async () => {
    await reorderDurable(PROJECT_PATH, ['nonexistent', 'durable_c', 'durable_a']);
    await flushAgentConfig(PROJECT_PATH);
    const result = JSON.parse(writtenAgents);
    expect(result.map((a: any) => a.id)).toEqual(['durable_c', 'durable_a', 'durable_b']);
  });

  it('returns the reordered array', async () => {
    const result = await reorderDurable(PROJECT_PATH, ['durable_b', 'durable_c', 'durable_a']);
    expect(result.map((a) => a.id)).toEqual(['durable_b', 'durable_c', 'durable_a']);
  });
});

describe('renameDurable', () => {
  it('updates name in config', async () => {
    const agents = [{ id: 'durable_ren', name: 'old-name', color: 'indigo', branch: 'old-name/standby', worktreePath: '/test/wt', createdAt: '2024-01-01' }];
    let writtenAgents = '';
    vi.mocked(pathExists).mockResolvedValue(true);
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));
    captureMainAgentWrite((value) => { writtenAgents = value; });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await renameDurable(PROJECT_PATH, 'durable_ren', 'new-name');
    await flushAgentConfig(PROJECT_PATH);
    const result = JSON.parse(writtenAgents);
    expect(result[0].name).toBe('new-name');
  });
});

describe('updateDurable', () => {
  let writtenAgents: string;
  const agents = [{ id: 'durable_upd', name: 'old-name', color: 'indigo', icon: 'durable_upd.png', branch: 'old-name/standby', worktreePath: '/test/wt', createdAt: '2024-01-01' }];

  beforeEach(() => {
    vi.clearAllMocks();
    writtenAgents = '';
    iconCleanup.captured = undefined;
    vi.mocked(pathExists).mockResolvedValue(true);
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));
    captureMainAgentWrite((value) => { writtenAgents = value; });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
  });

  it('updates name only', async () => {
    await updateDurable(PROJECT_PATH, 'durable_upd', { name: 'new-name' });
    await flushAgentConfig(PROJECT_PATH);
    const result = JSON.parse(writtenAgents);
    expect(result[0].name).toBe('new-name');
    expect(result[0].color).toBe('indigo');
    expect(result[0].icon).toBe('durable_upd.png');
  });

  it('updates color only', async () => {
    await updateDurable(PROJECT_PATH, 'durable_upd', { color: 'emerald' });
    await flushAgentConfig(PROJECT_PATH);
    const result = JSON.parse(writtenAgents);
    expect(result[0].color).toBe('emerald');
    expect(result[0].name).toBe('old-name');
  });

  it('sets icon', async () => {
    await updateDurable(PROJECT_PATH, 'durable_upd', { icon: 'durable_upd_new.png' });
    await flushAgentConfig(PROJECT_PATH);
    const result = JSON.parse(writtenAgents);
    expect(result[0].icon).toBe('durable_upd_new.png');
  });

  it('clears icon when null', async () => {
    await updateDurable(PROJECT_PATH, 'durable_upd', { icon: null });
    await flushAgentConfig(PROJECT_PATH);
    const result = JSON.parse(writtenAgents);
    expect(result[0]).not.toHaveProperty('icon');
  });

  it('clears icon when empty string', async () => {
    await updateDurable(PROJECT_PATH, 'durable_upd', { icon: '' });
    await flushAgentConfig(PROJECT_PATH);
    const result = JSON.parse(writtenAgents);
    expect(result[0]).not.toHaveProperty('icon');
  });

  it('no-op for unknown agentId', async () => {
    await updateDurable(PROJECT_PATH, 'nonexistent', { name: 'foo' });
    await flushAgentConfig(PROJECT_PATH);
    const writeCalls = vi.mocked(fsp.writeFile).mock.calls;
    const agentWrites = writeCalls.filter((c) => String(c[0]).includes('.agents.json.tmp-'));
    if (agentWrites.length > 0) {
      const lastWritten = JSON.parse(String(agentWrites[agentWrites.length - 1][1]));
      expect(lastWritten[0].name).toBe('old-name'); // not 'foo'
    }
  });

  it('sets emoji', async () => {
    await updateDurable(PROJECT_PATH, 'durable_upd', { emoji: '\u{1F680}' });
    await flushAgentConfig(PROJECT_PATH);
    const result = JSON.parse(writtenAgents);
    expect(result[0].emoji).toBe('\u{1F680}');
    // Emoji clears image icon
    expect(result[0]).not.toHaveProperty('icon');
  });

  it('clears emoji when null', async () => {
    // Start with an agent that has an emoji
    const agentsWithEmoji = [{ id: 'durable_upd', name: 'old-name', color: 'indigo', emoji: '\u{1F525}', branch: 'old-name/standby', worktreePath: '/test/wt', createdAt: '2024-01-01' }];
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agentsWithEmoji));

    await updateDurable(PROJECT_PATH, 'durable_upd', { emoji: null });
    await flushAgentConfig(PROJECT_PATH);
    const result = JSON.parse(writtenAgents);
    expect(result[0]).not.toHaveProperty('emoji');
  });

  it('reports a committed change even when the icon cleanup flush then rejects', async () => {
    iconCleanup.captured = async () => {};
    vi.mocked(fsp.rename).mockRejectedValue(new Error('disk full'));
    const committed = vi.fn();

    await expect(updateDurable(PROJECT_PATH, 'durable_upd', { icon: null }, { check: () => {}, committed })).rejects.toThrow('disk full');

    expect(committed).toHaveBeenCalledOnce();
    expect(peekCachedDurableConfig(PROJECT_PATH, 'durable_upd')).not.toHaveProperty('icon');
  });

  it('does not report a change its precondition refused', async () => {
    const committed = vi.fn();

    await expect(updateDurable(PROJECT_PATH, 'durable_upd', { name: 'refused' }, { check: () => { throw new Error('superseded'); }, committed })).rejects.toThrow('superseded');

    expect(committed).not.toHaveBeenCalled();
  });

  it('does not report a settings change that is rolled back when it cannot be saved', async () => {
    const committed = vi.fn();
    const save = () => updateDurableConfig(PROJECT_PATH, 'durable_upd', { access: 'ask' }, undefined, undefined, undefined, undefined, { check: () => {}, committed });
    vi.mocked(fsp.rename).mockRejectedValueOnce(new Error('disk full'));

    await expect(save()).rejects.toThrow('disk full');
    expect(committed).not.toHaveBeenCalled();
    expect(peekCachedDurableConfig(PROJECT_PATH, 'durable_upd')).not.toHaveProperty('access');

    await save();
    expect(committed).toHaveBeenCalledOnce();
  });

  it('clears emoji when empty string', async () => {
    const agentsWithEmoji = [{ id: 'durable_upd', name: 'old-name', color: 'indigo', emoji: '\u{1F525}', branch: 'old-name/standby', worktreePath: '/test/wt', createdAt: '2024-01-01' }];
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agentsWithEmoji));

    await updateDurable(PROJECT_PATH, 'durable_upd', { emoji: '' });
    await flushAgentConfig(PROJECT_PATH);
    const result = JSON.parse(writtenAgents);
    expect(result[0]).not.toHaveProperty('emoji');
  });
});

describe('getWorktreeStatus', () => {
  it('invalid agent returns isValid:false', async () => {
    mockNoAgentsFile();
    const status = await getWorktreeStatus(PROJECT_PATH, 'nonexistent');
    expect(status.isValid).toBe(false);
  });

  it('a worktree folder without .git is reported as not checked', async () => {
    const agents = [{ id: 'durable_nogit', name: 'nogit', color: 'indigo', branch: 'nogit/standby', worktreePath: '/test/wt', createdAt: '2024-01-01' }];
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      const s = String(p);
      if (s.endsWith('agents.json')) return true;
      if (s === '/test/wt') return true;
      if (s === path.join('/test/wt', '.git')) return false;
      return false;
    });
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));

    const status = await getWorktreeStatus(PROJECT_PATH, 'durable_nogit');
    expect(status.checkError).toMatch(/its folder is not a git worktree/);
    expect(status.uncommittedFiles).toEqual([]);
    expect(status.unpushedCommits).toEqual([]);
  });

  it('non-worktree agent returns isValid:false', async () => {
    const agents = [{ id: 'durable_nowt', name: 'nowt', color: 'indigo', createdAt: '2024-01-01' }];
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));

    const status = await getWorktreeStatus(PROJECT_PATH, 'durable_nowt');
    expect(status.isValid).toBe(false);
  });

  function mockWorktree(id: string, folder: boolean) {
    const agents = [{ id, name: 'wt', color: 'indigo', branch: 'wt/standby', worktreePath: '/test/wt', createdAt: '2024-01-01' }];
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      const s = String(p);
      if (s.endsWith('agents.json')) return true;
      if (s === '/test/wt' || s === path.join('/test/wt', '.git')) return folder;
      return false;
    });
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));
  }

  /** Routes git by subcommand: `status`, `log` and so on map to their output, or to an Error. */
  function mockGitBy(outputs: Record<string, string | Error>) {
    vi.mocked(execFile).mockImplementation(((_file: string, args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
      const out = outputs[args[0]] ?? '';
      if (out instanceof Error) cb(out, '', '');
      else cb(null, out, '');
      return {} as any;
    }) as any);
  }

  const COMMIT = 'abc123|abc1|fix bug|Author|2024-01-01 00:00:00 +0000\n';

  it('valid worktree runs git commands async and returns parsed status', async () => {
    mockWorktree('durable_wt', true);
    mockGitBy({
      'status': ' M src/file.ts\n?? newfile.ts\n',
      'remote': 'origin\n',
      'for-each-ref': 'refs/remotes/origin/main\n',
      'symbolic-ref': 'refs/heads/wt/standby\n',
      'log': COMMIT,
    });

    const status = await getWorktreeStatus(PROJECT_PATH, 'durable_wt');
    expect(status.isValid).toBe(true);
    expect(status.checkError).toBeUndefined();
    expect(status.worktreeMissing).toBeUndefined();
    expect(status.branch).toBe('wt/standby');
    expect(status.hasRemote).toBe(true);
    expect(status.uncommittedFiles).toHaveLength(2);
    expect(status.uncommittedFiles[0].path).toBe('src/file.ts');
    expect(status.unpushedCommits).toHaveLength(1);
    expect(status.unpushedCommits[0].shortHash).toBe('abc1');
    // The same commits the dispose checks count: on the branch and HEAD, on no remote.
    expect(gitArgv().find((a) => a[0] === 'log')).toEqual([
      'log', '--format=%H|%h|%s|%an|%ai', 'refs/heads/wt/standby', 'HEAD', '--not', '--remotes',
    ]);
  });

  it('a clean worktree has nothing to report', async () => {
    mockWorktree('durable_clean', true);
    mockGitBy({ 'symbolic-ref': 'refs/heads/wt/standby\n' });

    const status = await getWorktreeStatus(PROJECT_PATH, 'durable_clean');
    expect(status).toEqual({ isValid: true, branch: 'wt/standby', uncommittedFiles: [], unpushedCommits: [], hasRemote: false });
    // Without a remote, work counts as saved only on a branch that stays.
    expect(gitArgv().find((a) => a[0] === 'log')).toEqual([
      'log', '--format=%H|%h|%s|%an|%ai', 'refs/heads/wt/standby', 'HEAD', '--not', '--exclude=wt/standby', '--branches',
    ]);
  });

  it('reports git failures as not checked, never as a clean worktree', async () => {
    mockWorktree('durable_fail', true);
    mockGitBy({ 'status': new Error('git failed') });

    const status = await getWorktreeStatus(PROJECT_PATH, 'durable_fail');
    expect(status.checkError).toBe("couldn't read its uncommitted files: git failed");
    expect(status.uncommittedFiles).toHaveLength(0);
    expect(status.unpushedCommits).toHaveLength(0);
  });

  it('reports a failed commit listing with the reason', async () => {
    mockWorktree('durable_logfail', true);
    mockGitBy({ 'log': new Error('fatal: bad object') });

    const status = await getWorktreeStatus(PROJECT_PATH, 'durable_logfail');
    expect(status.checkError).toBe("couldn't list the commits deleting it would lose: fatal: bad object");
    expect(status.unpushedCommits).toEqual([]);
  });

  it('blocks on a remote that has never been fetched', async () => {
    mockWorktree('durable_nofetch', true);
    mockGitBy({ 'remote': 'origin\n', 'for-each-ref': '' });

    const status = await getWorktreeStatus(PROJECT_PATH, 'durable_nofetch');
    expect(status.checkError).toMatch(/its remote has never been fetched/);
  });

  it('checks the branch from the project when the worktree folder is missing', async () => {
    mockWorktree('durable_gone', false);
    mockGitBy({ 'rev-parse': 'true\n', 'log': COMMIT });

    const status = await getWorktreeStatus(PROJECT_PATH, 'durable_gone');
    expect(status).toMatchObject({ isValid: true, worktreeMissing: true, branch: 'wt/standby', uncommittedFiles: [] });
    expect(status.unpushedCommits.map((c) => c.shortHash)).toEqual(['abc1']);
    const log = vi.mocked(execFile).mock.calls.find((c) => (c[1] as unknown as string[])[0] === 'log')!;
    expect((log[2] as { cwd: string }).cwd).toBe(PROJECT_PATH);
    expect(log[1]).toEqual(['log', '--format=%H|%h|%s|%an|%ai', 'refs/heads/wt/standby', '--not', '--exclude=wt/standby', '--branches']);
    // No status of a folder that isn't there.
    expect(gitArgv().some((a) => a[0] === 'status')).toBe(false);
  });

  it('reports nothing at risk when the worktree folder and branch are both gone', async () => {
    mockWorktree('durable_allgone', false);
    mockGitBy({ 'rev-parse': 'true\n', 'show-ref': Object.assign(new Error('missing'), { code: 1 }) });

    const status = await getWorktreeStatus(PROJECT_PATH, 'durable_allgone');
    expect(status.isValid).toBe(false);
    expect(status.checkError).toBeUndefined();
  });

  it('reports nothing at risk when the folder is missing and the project is not a repository', async () => {
    mockWorktree('durable_norepo', false);
    mockGitBy({ 'rev-parse': new Error('fatal: not a git repository (or any of the parent directories): .git') });

    const status = await getWorktreeStatus(PROJECT_PATH, 'durable_norepo');
    expect(status.isValid).toBe(false);
    expect(status.checkError).toBeUndefined();
  });

  it('reports a failed repository probe as not checked when the folder is missing', async () => {
    mockWorktree('durable_probefail', false);
    mockGitBy({ 'rev-parse': new Error('spawn git ENOENT') });

    const status = await getWorktreeStatus(PROJECT_PATH, 'durable_probefail');
    expect(status).toMatchObject({ worktreeMissing: true, checkError: "couldn't read the project's repository: spawn git ENOENT" });
  });

  it('reports a failed branch check as not checked when the folder is missing', async () => {
    mockWorktree('durable_refsfail', false);
    mockGitBy({ 'rev-parse': 'true\n', 'show-ref': Object.assign(new Error('fatal: bad ref'), { code: 128 }) });

    const status = await getWorktreeStatus(PROJECT_PATH, 'durable_refsfail');
    expect(status).toMatchObject({ worktreeMissing: true, checkError: "couldn't list the commits deleting it would lose: fatal: bad ref" });
  });
});

describe('deleteCommitAndPush', () => {
  it('stages, commits, pushes, deletes via async exec', async () => {
    const agents = [{ id: 'durable_dcp', name: 'dcp', color: 'indigo', branch: 'dcp/standby', worktreePath: '/test/wt', createdAt: '2024-01-01' }];
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      const s = String(p);
      if (s.endsWith('agents.json')) return true;
      if (s.endsWith('.git')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(execFile).mockImplementation((_file: any, args: any, _opts: any, cb: any) => {
      const argsStr = args.join(' ');
      if (argsStr.includes('remote')) cb(null, 'origin\n', '');
      else if (argsStr.startsWith('diff --cached')) cb(null, 'changed.txt\0', '');
      else cb(null, '', '');
      return {} as any;
    });

    const result = await deleteCommitAndPush(PROJECT_PATH, 'durable_dcp');
    expect(result.ok).toBe(true);
    const calls = vi.mocked(execFile).mock.calls.map((c) => (c[1] as string[]).join(' '));
    expect(calls.some((c) => c.includes('add -A'))).toBe(true);
    expect(calls.some((c) => c.includes('commit'))).toBe(true);
    expect(calls.some((c) => c.includes('push'))).toBe(true);
  });

  it('agent not found returns ok:false', async () => {
    mockNoAgentsFile();
    const result = await deleteCommitAndPush(PROJECT_PATH, 'nonexistent');
    expect(result.ok).toBe(false);
  });
});

describe('deleteUnregister', () => {
  it('removes from config, leaves files', async () => {
    const agents = [
      { id: 'durable_unreg', name: 'unreg', color: 'indigo', branch: 'unreg/standby', worktreePath: '/test/wt', createdAt: '2024-01-01' },
    ];
    let writtenAgents = '';
    vi.mocked(pathExists).mockResolvedValue(true);
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));
    captureMainAgentWrite((value) => { writtenAgents = value; });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    // What a managed session started with is freed with the agent (D79).
    delivered.set('durable_unreg', { fingerprint: 'f', deliveredAt: 't', parts: {}, order: [] });
    const result = await deleteUnregister(PROJECT_PATH, 'durable_unreg');
    await flushAgentConfig(PROJECT_PATH);
    expect(result.ok).toBe(true);
    expect(delivered.has('durable_unreg')).toBe(false);
    const remaining = JSON.parse(writtenAgents);
    expect(remaining.length).toBe(0);
    // No rm or git commands
    expect(vi.mocked(fsp.rm)).not.toHaveBeenCalled();
    expect(vi.mocked(execFile)).not.toHaveBeenCalled();
  });
});

describe('deleteForce', () => {
  it.each([true, false])('describes deletion with worktree=%s', async (hasWorktree) => {
    const agents = [{ id: 'durable_force', name: 'force', color: 'indigo', branch: 'force/standby', ...(hasWorktree && { worktreePath: '/test/wt' }), createdAt: '2024-01-01' }];
    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      const s = String(p);
      if (s.endsWith('agents.json')) return true;
      if (s.endsWith('.git')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(execFile).mockImplementation((_file: any, _args: any, _opts: any, cb: any) => { cb(null, '', ''); return {} as any; });

    const result = await deleteForce(PROJECT_PATH, 'durable_force');
    expect(result.message).toBe(hasWorktree ? 'Deleted the agent and its worktree' : 'Deleted the agent');
    expect(result.ok).toBe(true);
  });
});

describe('getDurableConfig', () => {
  it('returns correct agent by id', async () => {
    const agents = [
      { id: 'durable_1', name: 'agent-one', color: 'indigo', branch: 'one/standby', worktreePath: '/test/wt1', createdAt: '2024-01-01' },
      { id: 'durable_2', name: 'agent-two', color: 'emerald', branch: 'two/standby', worktreePath: '/test/wt2', createdAt: '2024-01-01' },
    ];
    mockAgentsFile(agents);
    const result = await getDurableConfig(PROJECT_PATH, 'durable_2');
    expect(result).not.toBeNull();
    expect(result!.name).toBe('agent-two');
  });

  it('returns null for unknown agent', async () => {
    const agents = [
      { id: 'durable_1', name: 'agent-one', color: 'indigo', branch: 'one/standby', worktreePath: '/test/wt1', createdAt: '2024-01-01' },
    ];
    mockAgentsFile(agents);
    const result = await getDurableConfig(PROJECT_PATH, 'nonexistent');
    expect(result).toBeNull();
  });

  it('returns null when no agents file', async () => {
    mockNoAgentsFile();
    const result = await getDurableConfig(PROJECT_PATH, 'durable_1');
    expect(result).toBeNull();
  });
});

describe('updateDurableConfig', () => {
  it('keeps unset defaults and unrelated settings, and persists only explicit policy choices (#3686)', async () => {
    const before = { id: 'policy', name: 'Policy', color: 'indigo', createdAt: '', access: 'auto' as const, freeAgentMode: true, orchestrator: 'codex-cli', model: 'default', mcpIds: ['clubhouse', 'external'], orchestration: { maxHelpers: 2 } };
    mockAgentsFile([before]);
    await updateDurableConfig(PROJECT_PATH, 'policy', { idleSleep: 15 });
    expect(await getDurableConfig(PROJECT_PATH, 'policy')).not.toHaveProperty('sandbox');
    expect(await getDurableConfig(PROJECT_PATH, 'policy')).not.toHaveProperty('approvalPolicy');
    await updateDurableConfig(PROJECT_PATH, 'policy', { sandbox: 'read-only', approvalPolicy: 'never' });
    expect(await getDurableConfig(PROJECT_PATH, 'policy')).toMatchObject({ ...before, sandbox: 'read-only', approvalPolicy: 'never' });
    await updateDurableConfig(PROJECT_PATH, 'policy', { access: 'full_access' });
    expect(await getDurableConfig(PROJECT_PATH, 'policy')).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never', mcpIds: before.mcpIds });
    await updateDurableConfig(PROJECT_PATH, 'policy', { sandbox: null, approvalPolicy: null });
    expect(await getDurableConfig(PROJECT_PATH, 'policy')).not.toHaveProperty('sandbox');
    expect(await getDurableConfig(PROJECT_PATH, 'policy')).not.toHaveProperty('approvalPolicy');
  });

  it('rejects malformed policies atomically before any settings write (#3686)', async () => {
    const before = { id: 'policy', name: 'Policy', color: 'indigo', createdAt: '', model: 'old' };
    mockAgentsFile([before]);
    await expect(updateDurableConfig(PROJECT_PATH, 'policy', { model: 'new', sandbox: 'full' as never })).rejects.toThrow('Unknown sandbox');
    expect(await getDurableConfig(PROJECT_PATH, 'policy')).toMatchObject(before);
  });

  it('publishes native template settings and policy as one mutation (#3486)', async () => {
    mockAgentsFile([{ id: 'consumer', name: 'consumer', color: 'indigo', createdAt: '', model: 'old-model', effort: 'low', orchestration: { maxHelpers: 1 } }]);
    await getDurableConfig(PROJECT_PATH, 'consumer');
    const observed: unknown[] = [];
    const unsubscribe = onAgentConfigChanged(() => observed.push(structuredClone(peekCachedDurableConfig(PROJECT_PATH, 'consumer'))));
    try {
      await setOrchestrationConfig(PROJECT_PATH, 'consumer', { maxHelpers: 2 }, undefined, { model: 'new-model', effort: 'high' });
      expect(observed).toHaveLength(1);
      expect(observed[0]).toMatchObject({ model: 'new-model', effort: 'high', orchestration: { maxHelpers: 2 } });
    } finally {
      unsubscribe();
    }
  });

  it('leaves every setting intact when combined template authorization is refused (#3486)', async () => {
    const before = { id: 'consumer', name: 'consumer', color: 'indigo', createdAt: '', model: 'old-model', effort: 'low', orchestration: { maxHelpers: 1 } };
    mockAgentsFile([before]);
    const guard = { prepare: vi.fn(async () => {}), check: vi.fn(() => { throw new Error('Connection changed'); }) };
    await expect(setOrchestrationConfig(PROJECT_PATH, 'consumer', { maxHelpers: 2 }, guard, { model: 'new-model', effort: 'high' }))
      .rejects.toThrow('Connection changed');
    expect(await getDurableConfig(PROJECT_PATH, 'consumer')).toMatchObject(before);
  });

  it('persists quickAgentDefaults and round-trips', async () => {
    const agents = [
      { id: 'durable_upd', name: 'upd', color: 'indigo', branch: 'upd/standby', worktreePath: '/test/wt', createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      return writtenData[String(p)] || '[]';
    });
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    const defaults = { systemPrompt: 'Be concise', allowedTools: ['Bash(npm test:*)'], defaultModel: 'sonnet' };
    await updateDurableConfig(PROJECT_PATH, 'durable_upd', { quickAgentDefaults: defaults });

    // Read back
    const result = await getDurableConfig(PROJECT_PATH, 'durable_upd');
    expect(result).not.toBeNull();
    expect(result!.quickAgentDefaults).toEqual(defaults);
  });

  it('no-op for unknown agent', async () => {
    const agents = [
      { id: 'durable_1', name: 'one', color: 'indigo', branch: 'one/standby', worktreePath: '/test/wt', createdAt: '2024-01-01' },
    ];
    mockAgentsFile(agents);
    // Should not throw
    await expect(updateDurableConfig(PROJECT_PATH, 'nonexistent', { quickAgentDefaults: { systemPrompt: 'x' } })).resolves.not.toThrow();
  });

  it('persists model field and round-trips', async () => {
    const agents = [
      { id: 'durable_model', name: 'model-agent', color: 'indigo', createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      return writtenData[String(p)] || '[]';
    });
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateDurableConfig(PROJECT_PATH, 'durable_model', { model: 'sonnet' });

    const result = await getDurableConfig(PROJECT_PATH, 'durable_model');
    expect(result).not.toBeNull();
    expect(result!.model).toBe('sonnet');
  });

  it('tells open windows when a managed agent\'s model or Free Agent Mode changes, so its bar refreshes (#2819)', async () => {
    const managed = { version: 1, blocks: [], skills: [], mcps: [] };
    const agents = [
      { id: 'durable_managed', name: 'managed-one', color: 'indigo', createdAt: '2024-01-01', managed },
      { id: 'durable_plain', name: 'plain-one', color: 'indigo', createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = { [path.join(PROJECT_PATH, '.clubhouse', 'agents.json')]: JSON.stringify(agents) };
    vi.mocked(pathExists).mockImplementation(async (p: any) => String(p).endsWith('agents.json'));
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => writtenData[String(p)] || '[]');
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => { writtenData[String(p)] = String(data); });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(noteManagedSettingsChanged).mockClear();
    await updateDurableConfig(PROJECT_PATH, 'durable_managed', { model: 'sonnet' });
    await updateDurableConfig(PROJECT_PATH, 'durable_managed', { freeAgentMode: true });
    // The effort is passed at launch, so the bar compares it too (#2895).
    await updateDurableConfig(PROJECT_PATH, 'durable_managed', { effort: 'high' });
    expect(noteManagedSettingsChanged).toHaveBeenCalledTimes(3);
    // Auto-sleep and the helper template apply at once, but Settings and Preview show them (#2895).
    await updateDurableConfig(PROJECT_PATH, 'durable_managed', { idleSleep: 15 });
    await updateDurableConfig(PROJECT_PATH, 'durable_managed', { helperTemplateId: 'builtin-template-helper' });
    expect(noteManagedSettingsChanged).toHaveBeenCalledTimes(5);
    // Not for a field neither shows, nor for an unmanaged agent.
    await updateDurableConfig(PROJECT_PATH, 'durable_managed', { buildCommand: 'make' });
    await updateDurableConfig(PROJECT_PATH, 'durable_plain', { model: 'sonnet' });
    expect(noteManagedSettingsChanged).toHaveBeenCalledTimes(5);
  });

  it('persists and clears the per-agent auto-sleep, and applies it live (#2143)', async () => {
    const agents = [
      { id: 'durable_idle', name: 'idle-agent', color: 'indigo', createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);
    vi.mocked(pathExists).mockImplementation(async (p: any) => String(p).endsWith('agents.json'));
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => writtenData[String(p)] || '[]');
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(setAgentIdleSleep).mockClear();

    await updateDurableConfig(PROJECT_PATH, 'durable_idle', { idleSleep: 15 });
    expect((await getDurableConfig(PROJECT_PATH, 'durable_idle'))!.idleSleep).toBe(15);
    expect(setAgentIdleSleep).toHaveBeenLastCalledWith('durable_idle', 15);

    await updateDurableConfig(PROJECT_PATH, 'durable_idle', { idleSleep: 'never' });
    expect((await getDurableConfig(PROJECT_PATH, 'durable_idle'))!.idleSleep).toBe('never');

    // A bad value inherits rather than being stored.
    await updateDurableConfig(PROJECT_PATH, 'durable_idle', { idleSleep: -1 as never });
    expect((await getDurableConfig(PROJECT_PATH, 'durable_idle'))!.idleSleep).toBeUndefined();

    await updateDurableConfig(PROJECT_PATH, 'durable_idle', { idleSleep: 60 });
    await updateDurableConfig(PROJECT_PATH, 'durable_idle', { idleSleep: null });
    const cleared = await getDurableConfig(PROJECT_PATH, 'durable_idle');
    expect(cleared).not.toHaveProperty('idleSleep');
    expect(setAgentIdleSleep).toHaveBeenLastCalledWith('durable_idle', undefined);

    // Other updates leave the live value alone.
    vi.mocked(setAgentIdleSleep).mockClear();
    await updateDurableConfig(PROJECT_PATH, 'durable_idle', { model: 'sonnet' });
    expect(setAgentIdleSleep).not.toHaveBeenCalled();
  });

  it('removes model field when set to "default"', async () => {
    const agents = [
      { id: 'durable_defmodel', name: 'def-model', color: 'indigo', model: 'opus', createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      return writtenData[String(p)] || '[]';
    });
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateDurableConfig(PROJECT_PATH, 'durable_defmodel', { model: 'default' });

    const result = await getDurableConfig(PROJECT_PATH, 'durable_defmodel');
    expect(result).not.toBeNull();
    expect(result!.model).toBeUndefined();
  });

  it('persists freeAgentMode when set to true', async () => {
    const agents = [
      { id: 'durable_fam', name: 'fam-agent', color: 'indigo', createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      return writtenData[String(p)] || '[]';
    });
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateDurableConfig(PROJECT_PATH, 'durable_fam', { freeAgentMode: true });

    const result = await getDurableConfig(PROJECT_PATH, 'durable_fam');
    expect(result).not.toBeNull();
    expect(result!.freeAgentMode).toBe(true);
  });

  it('removes freeAgentMode field when set to false', async () => {
    const agents = [
      { id: 'durable_fam_off', name: 'fam-off', color: 'indigo', freeAgentMode: true, createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      return writtenData[String(p)] || '[]';
    });
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateDurableConfig(PROJECT_PATH, 'durable_fam_off', { freeAgentMode: false });

    const result = await getDurableConfig(PROJECT_PATH, 'durable_fam_off');
    expect(result).not.toBeNull();
    expect(result!.freeAgentMode).toBeUndefined();
  });

  describe('Access updates (#2761)', () => {
    const written: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    const seed = (agent: Record<string, unknown>) => {
      written[agentsJsonPath] = JSON.stringify([{ name: 'acc', color: 'indigo', createdAt: '2024-01-01', ...agent }]);
      vi.mocked(pathExists).mockImplementation(async (p: any) => String(p).endsWith('agents.json'));
      vi.mocked(fsp.readFile).mockImplementation(async (p: any) => written[String(p)] || '[]');
      vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => { written[String(p)] = String(data); });
      vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
        written[String(dest)] = written[String(src)] || '';
        delete written[String(src)];
      });
      vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    };

    it.each([
      ['plan', undefined],
      ['ask', undefined],
      ['auto_edit', undefined],
      ['auto', true],
      ['full_access', true],
    ] as const)('saves %s and writes the legacy flag beside it', async (level, legacy) => {
      const id = `durable_acc_${level}`;
      seed({ id, freeAgentMode: true });
      await updateDurableConfig(PROJECT_PATH, id, { access: level });
      const result = await getDurableConfig(PROJECT_PATH, id);
      expect(result!.access).toBe(level);
      expect(result!.freeAgentMode).toBe(legacy);
    });

    it('moves a legacy on/off (an older phone) to the nearest level', async () => {
      const base = { name: 'acc', color: 'indigo', createdAt: '2024-01-01' };
      seed({ id: 'unused' });
      written[agentsJsonPath] = JSON.stringify([
        { ...base, id: 'durable_acc_plan_on', access: 'plan' },
        { ...base, id: 'durable_acc_auto_on', access: 'auto', freeAgentMode: true },
        { ...base, id: 'durable_acc_edits_off', access: 'auto_edit' },
        { ...base, id: 'durable_acc_auto_off', access: 'auto', freeAgentMode: true },
      ]);
      await updateDurableConfig(PROJECT_PATH, 'durable_acc_plan_on', { freeAgentMode: true });
      await updateDurableConfig(PROJECT_PATH, 'durable_acc_auto_on', { freeAgentMode: true });
      await updateDurableConfig(PROJECT_PATH, 'durable_acc_edits_off', { freeAgentMode: false });
      await updateDurableConfig(PROJECT_PATH, 'durable_acc_auto_off', { freeAgentMode: false });
      // The old mode is skip-all by default.
      expect(await getDurableConfig(PROJECT_PATH, 'durable_acc_plan_on')).toMatchObject({ access: 'full_access', freeAgentMode: true });
      expect((await getDurableConfig(PROJECT_PATH, 'durable_acc_auto_on'))!.access).toBe('auto');
      expect((await getDurableConfig(PROJECT_PATH, 'durable_acc_edits_off'))!.access).toBe('auto_edit');
      const off = await getDurableConfig(PROJECT_PATH, 'durable_acc_auto_off');
      expect(off!.access).toBe('ask');
      expect(off!.freeAgentMode).toBeUndefined();
    });
  });

  it('persists lastSessionId and round-trips', async () => {
    const agents = [
      { id: 'durable_sess', name: 'sess-agent', color: 'indigo', createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      return writtenData[String(p)] || '[]';
    });
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateDurableConfig(PROJECT_PATH, 'durable_sess', { lastSessionId: 'sess-abc-123' });

    const result = await getDurableConfig(PROJECT_PATH, 'durable_sess');
    expect(result).not.toBeNull();
    expect(result!.lastSessionId).toBe('sess-abc-123');
  });

  it('removes lastSessionId field when set to null', async () => {
    const agents = [
      { id: 'durable_clearsess', name: 'clearsess', color: 'indigo', lastSessionId: 'old-session', createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      return writtenData[String(p)] || '[]';
    });
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateDurableConfig(PROJECT_PATH, 'durable_clearsess', { lastSessionId: null });

    const result = await getDurableConfig(PROJECT_PATH, 'durable_clearsess');
    expect(result).not.toBeNull();
    expect(result!.lastSessionId).toBeUndefined();
  });

  it('persists mission field and round-trips', async () => {
    const agents = [
      { id: 'durable_mission', name: 'msn', color: 'indigo', createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => String(p).endsWith('agents.json'));
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => writtenData[String(p)] || '[]');
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateDurableConfig(PROJECT_PATH, 'durable_mission', { mission: 'investigate-and-report' });

    const result = await getDurableConfig(PROJECT_PATH, 'durable_mission');
    expect(result).not.toBeNull();
    expect(result!.mission).toBe('investigate-and-report');
  });

  it('removes mission field when set to empty string', async () => {
    const agents = [
      { id: 'durable_clearmsn', name: 'clearmsn', color: 'indigo', mission: 'old-mission', createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => String(p).endsWith('agents.json'));
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => writtenData[String(p)] || '[]');
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateDurableConfig(PROJECT_PATH, 'durable_clearmsn', { mission: '' });

    const result = await getDurableConfig(PROJECT_PATH, 'durable_clearmsn');
    expect(result).not.toBeNull();
    expect(result!.mission).toBeUndefined();
  });

  it('keeps a legacy persona field and no longer writes it (#2901)', async () => {
    const agents = [
      { id: 'durable_clearpersona', name: 'clearper', color: 'indigo', persona: 'qa', createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => String(p).endsWith('agents.json'));
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => writtenData[String(p)] || '[]');
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateDurableConfig(PROJECT_PATH, 'durable_clearpersona', { persona: '', model: 'opus' } as never);

    const result = await getDurableConfig(PROJECT_PATH, 'durable_clearpersona');
    expect(result).not.toBeNull();
    expect(result!.persona).toBe('qa');
    expect(result!.model).toBe('opus');
  });

  it('persists per-agent command + provider wildcard overrides', async () => {
    const agents = [
      { id: 'durable_wc', name: 'wc', color: 'indigo', createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => String(p).endsWith('agents.json'));
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => writtenData[String(p)] || '[]');
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => { writtenData[String(p)] = String(data); });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateDurableConfig(PROJECT_PATH, 'durable_wc', {
      buildCommand: 'make build',
      testCommand: 'make test',
      lintCommand: 'make lint',
      sourceControlProvider: 'azure-devops',
    });

    const result = await getDurableConfig(PROJECT_PATH, 'durable_wc');
    expect(result!.buildCommand).toBe('make build');
    expect(result!.testCommand).toBe('make test');
    expect(result!.lintCommand).toBe('make lint');
    expect(result!.sourceControlProvider).toBe('azure-devops');
  });

  it('clears command + provider overrides when blank/null', async () => {
    const agents = [
      {
        id: 'durable_wc_clear', name: 'wcc', color: 'indigo', createdAt: '2024-01-01',
        buildCommand: 'make build', testCommand: 'make test', lintCommand: 'make lint', sourceControlProvider: 'azure-devops',
      },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => String(p).endsWith('agents.json'));
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => writtenData[String(p)] || '[]');
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => { writtenData[String(p)] = String(data); });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateDurableConfig(PROJECT_PATH, 'durable_wc_clear', {
      buildCommand: '', testCommand: '', lintCommand: '', sourceControlProvider: null,
    });

    const result = await getDurableConfig(PROJECT_PATH, 'durable_wc_clear');
    expect(result!.buildCommand).toBeUndefined();
    expect(result!.testCommand).toBeUndefined();
    expect(result!.lintCommand).toBeUndefined();
    expect(result!.sourceControlProvider).toBeUndefined();
  });
});

describe('updateSessionId', () => {
  it('persists a session ID via updateSessionId helper', async () => {
    const agents = [
      { id: 'durable_sid', name: 'sid-agent', color: 'indigo', createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      return writtenData[String(p)] || '[]';
    });
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateSessionId(PROJECT_PATH, 'durable_sid', 'session-uuid-789');

    const result = await getDurableConfig(PROJECT_PATH, 'durable_sid');
    expect(result).not.toBeNull();
    expect(result!.lastSessionId).toBe('session-uuid-789');
  });

  it('clears session ID when null', async () => {
    const agents = [
      { id: 'durable_clr', name: 'clr-agent', color: 'indigo', lastSessionId: 'old-sess', createdAt: '2024-01-01' },
    ];
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      return writtenData[String(p)] || '[]';
    });
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateSessionId(PROJECT_PATH, 'durable_clr', null);

    const result = await getDurableConfig(PROJECT_PATH, 'durable_clr');
    expect(result).not.toBeNull();
    expect(result!.lastSessionId).toBeUndefined();
  });
});

describe('updateDurableConfig: a new CLI (#2593)', () => {
  const entry = (sessionId: string, orchestrator?: string) => ({
    sessionId, startedAt: '2024-06-01T00:00:00Z', lastActiveAt: '2024-06-01T00:00:00Z', ...(orchestrator && { orchestrator }),
  });

  function setup(extra: Record<string, unknown>) {
    const written: Record<string, string> = {
      [path.join(PROJECT_PATH, '.clubhouse', 'agents.json')]: JSON.stringify([
        { id: 'durable_cli', name: 'cli', color: 'indigo', createdAt: '2024-01-01', ...extra },
      ]),
    };
    vi.mocked(pathExists).mockImplementation(async (p: any) => String(p).endsWith('agents.json'));
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => written[String(p)] || '[]');
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => { written[String(p)] = String(data); });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      written[String(dest)] = written[String(src)] || '';
      delete written[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    return written;
  }
  it('persists guided transition evidence across reload, keeps it for same-provider choices and clears it on another provider', async () => {
    const marker = { version: 2 as const, provider: 'codex-cli' as const, agentId: 'durable_cli', delivery: 'read_only_managed' as const, composition: '1'.repeat(64), nativeFingerprint: '2'.repeat(64) };
    setup({ orchestrator: 'claude-code', lastSessionId: 'old', sessionHistory: [entry('old', 'claude-code')] });
    await expect(updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'codex-cli', providerTransition: marker })).rejects.toThrow('guided commit');
    expect((await getDurableConfig(PROJECT_PATH, 'durable_cli'))!.orchestrator).toBe('claude-code');
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'codex-cli', providerTransition: marker }, async () => {});
    clearAgentConfigCache(PROJECT_PATH);
    expect(await getDurableConfig(PROJECT_PATH, 'durable_cli')).toMatchObject({ orchestrator: 'codex-cli', providerTransition: marker, sessionHistory: [entry('old', 'claude-code')] });
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { model: 'fixture' });
    expect((await getDurableConfig(PROJECT_PATH, 'durable_cli'))!.providerTransition).toEqual(marker);
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'claude-code' });
    expect((await getDurableConfig(PROJECT_PATH, 'durable_cli'))!.providerTransition).toBeUndefined();
    // Guided null clears an older marker on the same provider; unguided null is refused (#5886).
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'codex-cli', providerTransition: marker }, async () => {});
    await expect(updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'codex-cli', providerTransition: null })).rejects.toThrow('guided commit');
    expect((await getDurableConfig(PROJECT_PATH, 'durable_cli'))!.providerTransition).toEqual(marker);
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'codex-cli', providerTransition: null }, async () => {});
    expect((await getDurableConfig(PROJECT_PATH, 'durable_cli'))!.providerTransition).toBeUndefined();
  });
  it('acknowledges a detached durable snapshot only after flush and ignores receipt observer exceptions', async () => {
    setup({ orchestrator: 'claude-code', model: 'opus', sessionHistory: [entry('old', 'claude-code')] });
    const rename = vi.mocked(fsp.rename).getMockImplementation()!;
    const receipt = vi.fn((snapshot) => {
      expect(vi.mocked(fsp.rename)).toHaveBeenCalled();
      expect(snapshot).toMatchObject({ orchestrator: 'codex-cli', sessionHistory: [entry('old', 'claude-code')] });
      snapshot.sessionHistory[0].sessionId = 'observer-local';
      throw new Error('observer failed');
    });
    vi.mocked(fsp.rename).mockImplementation(async (...args) => { expect(receipt).not.toHaveBeenCalled(); return rename(...args); });
    await expect(updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'codex-cli' }, async () => {}, undefined, receipt)).resolves.toBeUndefined();
    expect(receipt).toHaveBeenCalledTimes(1);
    expect((await getDurableConfig(PROJECT_PATH, 'durable_cli'))!.sessionHistory![0].sessionId).toBe('old');
    clearAgentConfigCache(PROJECT_PATH);
    expect((await getDurableConfig(PROJECT_PATH, 'durable_cli'))!.sessionHistory![0].sessionId).toBe('old');
  });
  it('acknowledges the actual external provider merge during same-provider model flush', async () => {
    const written = setup({ orchestrator: 'codex-cli', model: 'old-model' });
    const file = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    const receipt = vi.fn();
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'codex-cli', model: 'new-model' }, () => {
      const rows = JSON.parse(written[file]); rows[0].orchestrator = 'claude-code'; written[file] = JSON.stringify(rows);
    }, undefined, receipt);
    expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ orchestrator: 'claude-code', model: 'new-model' }));
    expect(JSON.parse(written[file])[0]).toMatchObject({ orchestrator: 'claude-code', model: 'new-model' });
  });
  it.each([
    { field: 'model', initial: { model: 'reviewed-model', effort: 'low' }, updates: { model: 'reviewed-model', effort: 'high' }, external: 'external-model' },
    { field: 'effort', initial: { model: 'old-model', effort: 'high' }, updates: { model: 'new-model', effort: 'high' }, external: 'low' },
  ])('acknowledges an external unchanged $field merge without overwriting it', async ({ field, initial, updates, external }) => {
    const written = setup({ orchestrator: 'codex-cli', ...initial });
    const file = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    const receipt = vi.fn();
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'codex-cli', ...updates }, () => {
      const rows = JSON.parse(written[file]); rows[0][field] = external; written[file] = JSON.stringify(rows);
    }, undefined, receipt);
    expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ [field]: external }));
    expect(JSON.parse(written[file])[0][field]).toBe(external);
  });
  it.each([['lastSessionId', 'external-native'], ['contextWindow', 'external-context'], ['routing', { reason: 'external' }]])('preserves an external %s introduced while a provider reset flushes', async (field, value) => {
    const written = setup({ orchestrator: 'claude-code' });
    const file = path.join(PROJECT_PATH, '.clubhouse', 'agents.json'); const receipt = vi.fn();
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'codex-cli' }, () => {
      const rows = JSON.parse(written[file]); rows[0][field as string] = value; written[file] = JSON.stringify(rows);
    }, undefined, receipt);
    expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ orchestrator: 'codex-cli', [field as string]: value }));
    expect(JSON.parse(written[file])[0][field as string]).toEqual(value);
  });
  it('clears legacy stored default effort and routing at the acknowledged writer boundary', async () => {
    setup({ orchestrator: 'claude-code', model: 'default', effort: 'high', routing: { reason: 'legacy-default' } });
    const receipt = vi.fn();
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'claude-code', model: 'default' }, () => {}, undefined, receipt);
    const saved = receipt.mock.calls[0][0];
    expect(saved.model).toBeUndefined(); expect(saved.effort).toBeUndefined(); expect(saved.routing).toBeUndefined();
  });
  it('never acknowledges a failed guided flush', async () => {
    setup({ orchestrator: 'claude-code' });
    vi.mocked(fsp.rename).mockRejectedValueOnce(new Error('receipt disk failure'));
    const receipt = vi.fn();
    await expect(updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'codex-cli' }, async () => {}, undefined, receipt)).rejects.toThrow('receipt disk failure');
    expect(receipt).not.toHaveBeenCalled();
  });

  it('rolls back marker and provider together when guided persistence fails', async () => {
    setup({ orchestrator: 'claude-code', lastSessionId: 'old', sessionHistory: [entry('old')] });
    const marker = { version: 2 as const, provider: 'codex-cli' as const, agentId: 'durable_cli', delivery: 'read_only_managed' as const, composition: '1'.repeat(64), nativeFingerprint: '2'.repeat(64) };
    vi.mocked(fsp.rename).mockRejectedValueOnce(new Error('disk failed'));
    await expect(updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'codex-cli', providerTransition: marker }, async () => {})).rejects.toThrow('disk failed');
    expect(await getDurableConfig(PROJECT_PATH, 'durable_cli')).toMatchObject({ orchestrator: 'claude-code', lastSessionId: 'old', sessionHistory: [entry('old')] });
    expect((await getDurableConfig(PROJECT_PATH, 'durable_cli'))!.providerTransition).toBeUndefined();
  });

  it('rolls back a failed guided provider persistence without rejecting the old provider wake', async () => {
    setup({ orchestrator: 'claude-code', lastSessionId: 'claude-native', model: 'opus' });
    noteProviderSelection('durable_cli', 'claude-code');
    vi.mocked(fsp.rename).mockRejectedValueOnce(new Error('disk write failed'));
    await expect(updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'codex-cli' }, async () => {})).rejects.toThrow('disk write failed');
    expect(await getDurableConfig(PROJECT_PATH, 'durable_cli')).toMatchObject({ orchestrator: 'claude-code', lastSessionId: 'claude-native', model: 'opus' });
    expect(() => assertProviderSelection('durable_cli', 'claude-code')).not.toThrow();
    expect(() => assertProviderSelection('durable_cli', 'codex-cli')).toThrow('changing state');
    await flushAgentConfig(PROJECT_PATH);
    clearAgentConfigCache(PROJECT_PATH);
    expect(await getDurableConfig(PROJECT_PATH, 'durable_cli')).toMatchObject({ orchestrator: 'claude-code', lastSessionId: 'claude-native' });
  });

  it('drops the old CLI\'s resume id and model, and marks its sessions as its own', async () => {
    setup({
      orchestrator: 'codex-cli', model: 'gpt-5', lastSessionId: 'codex-2',
      sessionHistory: [entry('codex-1'), entry('codex-2', 'codex-cli'), entry('older', 'github-copilot')],
    });
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'claude-code' });
    const config = await getDurableConfig(PROJECT_PATH, 'durable_cli');
    expect(config!.orchestrator).toBe('claude-code');
    expect(config!.lastSessionId).toBeUndefined();
    expect(config!.model).toBeUndefined();
    expect(config!.sessionHistory!.map((s) => s.orchestrator)).toEqual(['codex-cli', 'codex-cli', 'github-copilot']);
  });

  it('clears a start\'s routing when the CLI or model changes, so it never names what isn\'t used (#2671)', async () => {
    const after = async (updates: Parameters<typeof updateDurableConfig>[2]) => {
      setup({ orchestrator: 'claude-code', model: 'opus', routing: { reason: 'preset_on_cli' } });
      clearAgentConfigCache(PROJECT_PATH);
      await updateDurableConfig(PROJECT_PATH, 'durable_cli', updates);
      return (await getDurableConfig(PROJECT_PATH, 'durable_cli'))!.routing;
    };
    expect(await after({ orchestrator: 'codex-cli' })).toBeUndefined();
    expect(await after({ model: 'sonnet' })).toBeUndefined();
    expect(await after({ model: 'opus' })).toEqual({ reason: 'preset_on_cli' });
  });

  it('clears an effort when the CLI or the model changes, and keeps it otherwise (#2671)', async () => {
    const effortAfter = async (updates: Parameters<typeof updateDurableConfig>[2]) => {
      setup({ orchestrator: 'claude-code', model: 'opus', effort: 'high' });
      clearAgentConfigCache(PROJECT_PATH);
      await updateDurableConfig(PROJECT_PATH, 'durable_cli', updates);
      return (await getDurableConfig(PROJECT_PATH, 'durable_cli'))!.effort;
    };
    expect(await effortAfter({ orchestrator: 'codex-cli' })).toBeUndefined();
    expect(await effortAfter({ orchestrator: 'codex-cli', model: 'opus' })).toBeUndefined();
    expect(await effortAfter({ model: 'sonnet' })).toBeUndefined();
    expect(await effortAfter({ model: 'default' })).toBeUndefined();
    expect(await effortAfter({ model: 'opus' })).toBe('high');
    expect(await effortAfter({ orchestrator: 'claude-code' })).toBe('high');
    expect(await effortAfter({ name: 'renamed' } as never)).toBe('high');
  });

  it('sets and clears an effort, keeps one set with a new model, and refuses a bad one without changing anything (#2895)', async () => {
    const after = async (updates: Parameters<typeof updateDurableConfig>[2]) => {
      setup({ orchestrator: 'claude-code', model: 'opus', effort: 'high' });
      clearAgentConfigCache(PROJECT_PATH);
      await updateDurableConfig(PROJECT_PATH, 'durable_cli', updates);
      return getDurableConfig(PROJECT_PATH, 'durable_cli');
    };
    expect((await after({ effort: 'low' }))!.effort).toBe('low');
    expect((await after({ effort: null }))!.effort).toBeUndefined();
    // A level chosen with a new model is for that model, so the model's change doesn't clear it.
    const both = await after({ model: 'sonnet', effort: 'medium' });
    expect([both!.model, both!.effort]).toEqual(['sonnet', 'medium']);
    setup({ orchestrator: 'claude-code', model: 'opus', effort: 'high' });
    clearAgentConfigCache(PROJECT_PATH);
    await expect(updateDurableConfig(PROJECT_PATH, 'durable_cli', { model: 'sonnet', effort: 'High; rm -rf' })).rejects.toThrow(/effort/);
    const unchanged = await getDurableConfig(PROJECT_PATH, 'durable_cli');
    expect([unchanged!.model, unchanged!.effort]).toEqual(['opus', 'high']);
  });

  it('sets and clears the helper template its helpers start from (#2895)', async () => {
    setup({ orchestrator: 'claude-code' });
    clearAgentConfigCache(PROJECT_PATH);
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { helperTemplateId: 'builtin-template-quality-assurance' });
    expect((await getDurableConfig(PROJECT_PATH, 'durable_cli'))!.helperTemplateId).toBe('builtin-template-quality-assurance');
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { helperTemplateId: null });
    expect((await getDurableConfig(PROJECT_PATH, 'durable_cli'))!.helperTemplateId).toBeUndefined();
  });

  it('keeps a model chosen in the same update', async () => {
    setup({ orchestrator: 'claude-code', model: 'opus', lastSessionId: 's1' });
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'codex-cli', model: 'gpt-5' });
    const config = await getDurableConfig(PROJECT_PATH, 'durable_cli');
    expect(config!.model).toBe('gpt-5');
    expect(config!.lastSessionId).toBeUndefined();
  });

  it('changes nothing when the CLI stays the same', async () => {
    setup({ orchestrator: 'claude-code', model: 'opus', lastSessionId: 's1', sessionHistory: [entry('s1')] });
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'claude-code' });
    const config = await getDurableConfig(PROJECT_PATH, 'durable_cli');
    expect(config!.model).toBe('opus');
    expect(config!.lastSessionId).toBe('s1');
    expect(config!.sessionHistory![0].orchestrator).toBeUndefined();
  });

  it('counts an agent with no CLI of its own as on the default one', async () => {
    registerProvider({ id: 'claude-code' } as never);
    setup({ model: 'opus', lastSessionId: 's1', sessionHistory: [entry('s1')] });
    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'claude-code' });
    let config = await getDurableConfig(PROJECT_PATH, 'durable_cli');
    expect(config!.lastSessionId).toBe('s1');
    expect(config!.model).toBe('opus');

    await updateDurableConfig(PROJECT_PATH, 'durable_cli', { orchestrator: 'codex-cli' });
    config = await getDurableConfig(PROJECT_PATH, 'durable_cli');
    expect(config!.lastSessionId).toBeUndefined();
    expect(config!.sessionHistory![0].orchestrator).toBe('claude-code');
  });
});

describe('addSessionEntry', () => {
  function setupWritableAgents(agents: any[]) {
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      return writtenData[String(p)] || '[]';
    });
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    return writtenData;
  }

  it('persists nothing when the final session-history commit fence refuses', async () => {
    const original = { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01', lastSessionId: 'old', sessionHistory: [{ sessionId: 'old', startedAt: 'old', lastActiveAt: 'old' }] };
    const writes = setupWritableAgents([original]);
    const before = JSON.stringify(writes);
    await expect(addSessionEntry(PROJECT_PATH, 'durable_1', { sessionId: 'new', startedAt: 'new', lastActiveAt: 'new' }, () => { throw new Error('Control access changed'); })).rejects.toThrow('Control access changed');
    expect(JSON.stringify(writes)).toBe(before);
    expect(await getDurableConfig(PROJECT_PATH, 'durable_1')).toMatchObject({ lastSessionId: 'old', sessionHistory: original.sessionHistory });
  });

  it('commits session history after a successful final fence', async () => {
    setupWritableAgents([{ id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01' }]);
    const fence = vi.fn();
    await addSessionEntry(PROJECT_PATH, 'durable_1', { sessionId: 'new', startedAt: 'new', lastActiveAt: 'new' }, fence);
    expect(fence).toHaveBeenCalledTimes(1);
    expect(await getDurableConfig(PROJECT_PATH, 'durable_1')).toMatchObject({ lastSessionId: 'new', sessionHistory: [expect.objectContaining({ sessionId: 'new' })] });
  });

  it('adds a new session entry to an agent with no history', async () => {
    setupWritableAgents([
      { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01' },
    ]);

    await addSessionEntry(PROJECT_PATH, 'durable_1', {
      sessionId: 'sess-001',
      startedAt: '2024-06-01T00:00:00Z',
      lastActiveAt: '2024-06-01T01:00:00Z',
    });

    const config = await getDurableConfig(PROJECT_PATH, 'durable_1');
    expect(config!.sessionHistory).toHaveLength(1);
    expect(config!.sessionHistory![0].sessionId).toBe('sess-001');
    expect(config!.lastSessionId).toBe('sess-001');
  });

  it('retains late old-provider history without restoring its resume pointer', async () => {
    setupWritableAgents([{ id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01', orchestrator: 'codex-cli', lastSessionId: 'codex-new' }]);
    await addSessionEntry(PROJECT_PATH, 'durable_1', { sessionId: 'claude-old', orchestrator: 'claude-code', startedAt: '2024-06-01', lastActiveAt: '2024-06-01' });
    const config = await getDurableConfig(PROJECT_PATH, 'durable_1');
    expect(config!.lastSessionId).toBe('codex-new');
    expect(config!.sessionHistory).toEqual([expect.objectContaining({ sessionId: 'claude-old', orchestrator: 'claude-code' })]);
  });

  it('updates existing session entry and preserves friendly name', async () => {
    setupWritableAgents([
      {
        id: 'durable_2', name: 'agent-2', color: 'indigo', createdAt: '2024-01-01',
        sessionHistory: [
          { sessionId: 'sess-001', startedAt: '2024-06-01T00:00:00Z', lastActiveAt: '2024-06-01T01:00:00Z', friendlyName: 'My Session' },
        ],
      },
    ]);

    await addSessionEntry(PROJECT_PATH, 'durable_2', {
      sessionId: 'sess-001',
      startedAt: '2024-06-01T00:00:00Z',
      lastActiveAt: '2024-06-02T00:00:00Z',
    });

    const config = await getDurableConfig(PROJECT_PATH, 'durable_2');
    expect(config!.sessionHistory).toHaveLength(1);
    expect(config!.sessionHistory![0].lastActiveAt).toBe('2024-06-02T00:00:00Z');
    expect(config!.sessionHistory![0].friendlyName).toBe('My Session');
  });

  it('does nothing for unknown agent', async () => {
    setupWritableAgents([]);
    await addSessionEntry(PROJECT_PATH, 'nonexistent', {
      sessionId: 'sess-001',
      startedAt: '2024-06-01T00:00:00Z',
      lastActiveAt: '2024-06-01T01:00:00Z',
    });
    // Should not throw
  });

  describe('touchSessionEntry (chat sessions, #2157)', () => {
    it('adds a session that has no entry yet, started and active now', async () => {
      setupWritableAgents([{ id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01' }]);

      await touchSessionEntry(PROJECT_PATH, 'durable_1', 'chat-1', 'claude-code', '2024-06-01T00:00:00Z');

      const config = await getDurableConfig(PROJECT_PATH, 'durable_1');
      expect(config!.sessionHistory).toEqual([
        { sessionId: 'chat-1', startedAt: '2024-06-01T00:00:00Z', lastActiveAt: '2024-06-01T00:00:00Z', orchestrator: 'claude-code' },
      ]);
      expect(config!.lastSessionId).toBe('chat-1');
    });

    it('moves only lastActiveAt for a known session, keeping when it started and its name', async () => {
      setupWritableAgents([{
        id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01',
        sessionHistory: [
          { sessionId: 'chat-1', startedAt: '2024-06-01T00:00:00Z', lastActiveAt: '2024-06-01T01:00:00Z', friendlyName: 'Refactor' },
          { sessionId: 'other', startedAt: '2024-05-01T00:00:00Z', lastActiveAt: '2024-05-01T00:00:00Z' },
        ],
      }]);

      await touchSessionEntry(PROJECT_PATH, 'durable_1', 'chat-1', 'claude-code', '2024-06-03T00:00:00Z');

      const config = await getDurableConfig(PROJECT_PATH, 'durable_1');
      expect(config!.sessionHistory).toHaveLength(2);
      expect(config!.sessionHistory!.find((s) => s.sessionId === 'chat-1')).toEqual({
        sessionId: 'chat-1', startedAt: '2024-06-01T00:00:00Z', lastActiveAt: '2024-06-03T00:00:00Z', orchestrator: 'claude-code', friendlyName: 'Refactor',
      });
    });
  });
  describe('quarantineSession (#3240)', () => {
    it('clears the resume id and keeps the session in history', async () => {
      setupWritableAgents([{
        id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01', lastSessionId: 'bad',
        sessionHistory: [{ sessionId: 'bad', startedAt: '2024-06-01', lastActiveAt: '2024-06-01' }],
      }]);

      expect(await quarantineSession(PROJECT_PATH, 'durable_1', 'bad')).toBe(true);

      const config = await getDurableConfig(PROJECT_PATH, 'durable_1');
      expect(config!.lastSessionId).toBeUndefined();
      expect(config!.quarantinedSessionIds).toEqual(['bad']);
      expect(config!.sessionHistory).toHaveLength(1);
      expect(await isSessionQuarantined(PROJECT_PATH, 'durable_1', 'bad')).toBe(true);
    });

    it('a late session end never makes a quarantined session the resume id again', async () => {
      setupWritableAgents([{ id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01', lastSessionId: 'bad' }]);
      await quarantineSession(PROJECT_PATH, 'durable_1', 'bad');

      // What a chat run's end and a terminal run's exit write.
      await touchSessionEntry(PROJECT_PATH, 'durable_1', 'bad', 'claude-code', '2024-06-03T00:00:00Z');
      await addSessionEntry(PROJECT_PATH, 'durable_1', { sessionId: 'bad', startedAt: '2024-06-01', lastActiveAt: '2024-06-04' });
      await updateSessionId(PROJECT_PATH, 'durable_1', 'bad');

      const config = await getDurableConfig(PROJECT_PATH, 'durable_1');
      expect(config!.lastSessionId).toBeUndefined();
      expect(config!.sessionHistory!.map((s) => s.sessionId)).toEqual(['bad']);
    });

    it('a new session after the quarantine becomes the resume id as usual', async () => {
      setupWritableAgents([{ id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01', lastSessionId: 'bad' }]);
      await quarantineSession(PROJECT_PATH, 'durable_1', 'bad');
      await touchSessionEntry(PROJECT_PATH, 'durable_1', 'fresh', 'claude-code');
      expect((await getDurableConfig(PROJECT_PATH, 'durable_1'))!.lastSessionId).toBe('fresh');
    });

    it('leaves a newer resume id alone and keeps only the latest quarantined ids', async () => {
      setupWritableAgents([{ id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01', lastSessionId: 'newer' }]);
      for (let i = 0; i < 25; i++) await quarantineSession(PROJECT_PATH, 'durable_1', `old-${i}`);
      expect(await quarantineSession(PROJECT_PATH, 'durable_1', 'old-24')).toBe(false);
      const config = await getDurableConfig(PROJECT_PATH, 'durable_1');
      expect(config!.lastSessionId).toBe('newer');
      expect(config!.quarantinedSessionIds).toHaveLength(20);
      expect(config!.quarantinedSessionIds!.at(-1)).toBe('old-24');
    });
  });
});

describe('removeSessionEntries (#2156)', () => {
  function setup(agents: any[]) {
    const written: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    written[agentsJsonPath] = JSON.stringify(agents);
    vi.mocked(pathExists).mockImplementation(async (p: any) => String(p).endsWith('agents.json'));
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => written[String(p)] || '[]');
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => { written[String(p)] = String(data); });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      written[String(dest)] = written[String(src)] || '';
      delete written[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
  }
  const entry = (id: string) => ({ sessionId: id, startedAt: '2026-10-17T00:00:00Z', lastActiveAt: '2026-10-17T01:00:00Z' });

  it('drops the given history entries and a resume id that points at one of them', async () => {
    setup([{ id: 'durable_cp', name: 'lucky-mantis', color: 'indigo', createdAt: '2024-01-01', lastSessionId: 'dead-2',
      sessionHistory: [entry('dead-1'), entry('real-1'), entry('dead-2')] }]);
    await removeSessionEntries(PROJECT_PATH, 'durable_cp', ['dead-1', 'dead-2']);
    const config = await getDurableConfig(PROJECT_PATH, 'durable_cp');
    expect(config!.sessionHistory!.map((s) => s.sessionId)).toEqual(['real-1']);
    expect(config!.lastSessionId ?? null).toBeNull();
  });

  it('keeps a resume id that is still valid', async () => {
    setup([{ id: 'durable_cp2', name: 'x', color: 'indigo', createdAt: '2024-01-01', lastSessionId: 'real-1',
      sessionHistory: [entry('dead-1'), entry('real-1')] }]);
    await removeSessionEntries(PROJECT_PATH, 'durable_cp2', ['dead-1']);
    const config = await getDurableConfig(PROJECT_PATH, 'durable_cp2');
    expect(config!.lastSessionId).toBe('real-1');
    expect(config!.sessionHistory).toHaveLength(1);
  });
});

describe('updateSessionName', () => {
  it('sets a friendly name on an existing session', async () => {
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify([
      {
        id: 'durable_n1', name: 'agent-n1', color: 'indigo', createdAt: '2024-01-01',
        sessionHistory: [
          { sessionId: 'sess-001', startedAt: '2024-06-01T00:00:00Z', lastActiveAt: '2024-06-01T01:00:00Z' },
        ],
      },
    ]);
    vi.mocked(pathExists).mockResolvedValue(true);
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => writtenData[String(p)] || '[]');
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => { writtenData[String(p)] = String(data); });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateSessionName(PROJECT_PATH, 'durable_n1', 'sess-001', 'Bug Fix Session');

    const config = await getDurableConfig(PROJECT_PATH, 'durable_n1');
    expect(config!.sessionHistory![0].friendlyName).toBe('Bug Fix Session');
  });

  it('clears a friendly name when null', async () => {
    const writtenData: Record<string, string> = {};
    const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    writtenData[agentsJsonPath] = JSON.stringify([
      {
        id: 'durable_n2', name: 'agent-n2', color: 'indigo', createdAt: '2024-01-01',
        sessionHistory: [
          { sessionId: 'sess-002', startedAt: '2024-06-01T00:00:00Z', lastActiveAt: '2024-06-01T01:00:00Z', friendlyName: 'Old Name' },
        ],
      },
    ]);
    vi.mocked(pathExists).mockResolvedValue(true);
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => writtenData[String(p)] || '[]');
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => { writtenData[String(p)] = String(data); });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await updateSessionName(PROJECT_PATH, 'durable_n2', 'sess-002', null);

    const config = await getDurableConfig(PROJECT_PATH, 'durable_n2');
    expect(config!.sessionHistory![0].friendlyName).toBeUndefined();
  });
});

describe('getSessionHistory', () => {
  it('returns sessions sorted by most recently active', async () => {
    const agents = [
      {
        id: 'durable_h1', name: 'agent-h1', color: 'indigo', createdAt: '2024-01-01',
        sessionHistory: [
          { sessionId: 'old', startedAt: '2024-01-01T00:00:00Z', lastActiveAt: '2024-01-01T01:00:00Z' },
          { sessionId: 'new', startedAt: '2024-06-01T00:00:00Z', lastActiveAt: '2024-06-01T01:00:00Z' },
          { sessionId: 'mid', startedAt: '2024-03-01T00:00:00Z', lastActiveAt: '2024-03-01T01:00:00Z' },
        ],
      },
    ];
    vi.mocked(pathExists).mockResolvedValue(true);
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));

    const history = await getSessionHistory(PROJECT_PATH, 'durable_h1');
    expect(history).toHaveLength(3);
    expect(history[0].sessionId).toBe('new');
    expect(history[1].sessionId).toBe('mid');
    expect(history[2].sessionId).toBe('old');
  });

  it('returns empty array for agent without session history', async () => {
    const agents = [
      { id: 'durable_h2', name: 'agent-h2', color: 'indigo', createdAt: '2024-01-01' },
    ];
    vi.mocked(pathExists).mockResolvedValue(true);
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(agents));

    const history = await getSessionHistory(PROJECT_PATH, 'durable_h2');
    expect(history).toEqual([]);
  });

  it('returns empty array for unknown agent', async () => {
    vi.mocked(pathExists).mockResolvedValue(true);
    vi.mocked(fsp.readFile).mockResolvedValue('[]');

    const history = await getSessionHistory(PROJECT_PATH, 'nonexistent');
    expect(history).toEqual([]);
  });
});

describe('ensureGitignore edge cases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(fsp.appendFile).mockResolvedValue(undefined);
    // Default async exec mock for createDurable
    mockGitCmd((_cmd: any, cb: any) => {
      cb(null, '', '');
      return {} as any;
    });
  });

  it('leaves an existing .gitignore alone (#3623)', async () => {
    vi.mocked(pathExists).mockImplementation(async (p: any) => String(p).endsWith('.gitignore') || String(p).endsWith('.git'));
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      if (/agents\.json(?:\.bak)?$/.test(String(p))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return String(p).endsWith('.gitignore') ? 'node_modules/\n' : '[]';
    });

    await createDurable(PROJECT_PATH, 'append-test', 'indigo');
    expect(gitignoreWrites()).toEqual([]);
  });

  it('does not create a .gitignore when none exists (#3623)', async () => {
    vi.mocked(pathExists).mockImplementation(async (p: any) => String(p).endsWith('.git'));
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      if (String(p).endsWith('.gitignore')) throw new Error('not found');
      if (/agents\.json(?:\.bak)?$/.test(String(p))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return '[]';
    });

    await createDurable(PROJECT_PATH, 'create-gitignore-test', 'indigo');
    expect(gitignoreWrites()).toEqual([]);
  });
});

describe('saveAgentIcon', () => {
  const AGENT_ID = 'test-agent-123';

  beforeEach(() => {
    vi.mocked(pathExists).mockResolvedValue(true);
    vi.mocked(fsp.readdir).mockResolvedValue([]);
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json'))
        return JSON.stringify([{ id: AGENT_ID, name: 'Test Agent' }]);
      return '';
    });
  });

  it('strips standard png data URL prefix', async () => {
    const base64Content = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIABQAB';
    const dataUrl = `data:image/png;base64,${base64Content}`;

    await saveAgentIcon(PROJECT_PATH, AGENT_ID, dataUrl);

    const writeCalls = vi.mocked(fsp.writeFile).mock.calls;
    const iconWrite = writeCalls.find((c) => path.basename(String(c[0])).startsWith(`${AGENT_ID}.`) && String(c[0]).endsWith('.png'));
    expect(iconWrite).toBeDefined();
    // The written buffer should be the decoded base64, not still contain the prefix
    expect(Buffer.isBuffer(iconWrite![1])).toBe(true);
    expect(iconWrite![1]).toEqual(Buffer.from(base64Content, 'base64'));
  });

  it('strips svg+xml data URL prefix (issue #190)', async () => {
    const base64Content = 'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjwvc3ZnPg==';
    const dataUrl = `data:image/svg+xml;base64,${base64Content}`;

    await saveAgentIcon(PROJECT_PATH, AGENT_ID, dataUrl);

    const writeCalls = vi.mocked(fsp.writeFile).mock.calls;
    const iconWrite = writeCalls.find((c) => path.basename(String(c[0])).startsWith(`${AGENT_ID}.`) && String(c[0]).endsWith('.png'));
    expect(iconWrite).toBeDefined();
    expect(iconWrite![1]).toEqual(Buffer.from(base64Content, 'base64'));
  });

  it('strips jpeg data URL prefix', async () => {
    const base64Content = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQ==';
    const dataUrl = `data:image/jpeg;base64,${base64Content}`;

    await saveAgentIcon(PROJECT_PATH, AGENT_ID, dataUrl);

    const writeCalls = vi.mocked(fsp.writeFile).mock.calls;
    const iconWrite = writeCalls.find((c) => path.basename(String(c[0])).startsWith(`${AGENT_ID}.`) && String(c[0]).endsWith('.png'));
    expect(iconWrite).toBeDefined();
    expect(iconWrite![1]).toEqual(Buffer.from(base64Content, 'base64'));
  });

  it('strips webp data URL prefix', async () => {
    const base64Content = 'UklGRlYAAABXRUJQVlA4IEoAAADQAQCdASoBAAEAAkA=';
    const dataUrl = `data:image/webp;base64,${base64Content}`;

    await saveAgentIcon(PROJECT_PATH, AGENT_ID, dataUrl);

    const writeCalls = vi.mocked(fsp.writeFile).mock.calls;
    const iconWrite = writeCalls.find((c) => path.basename(String(c[0])).startsWith(`${AGENT_ID}.`) && String(c[0]).endsWith('.png'));
    expect(iconWrite).toBeDefined();
    expect(iconWrite![1]).toEqual(Buffer.from(base64Content, 'base64'));
  });

  it('atomically replaces an emoji with the saved image', async () => {
    vi.mocked(fsp.readFile).mockImplementation(async p => String(p).endsWith('agents.json')
      ? JSON.stringify([{ id: AGENT_ID, name: 'Test Agent', emoji: '🛰️' }]) : '');
    const filename = await saveAgentIcon(PROJECT_PATH, AGENT_ID, 'data:image/png;base64,aW1hZ2U=');
    await flushAgentConfig(PROJECT_PATH);
    const writes = vi.mocked(fsp.writeFile).mock.calls.filter(call => String(call[0]).includes('.agents.json.tmp-'));
    expect(writes.length).toBeGreaterThan(0);
    for (const write of writes) {
      const [saved] = JSON.parse(String(write[1]));
      expect(saved.icon === filename).toBe(true); expect('emoji' in saved).toBe(false);
    }
  });

  it('atomically replaces an image with an emoji', async () => {
    vi.mocked(fsp.readFile).mockImplementation(async p => String(p).endsWith('agents.json')
      ? JSON.stringify([{ id: AGENT_ID, name: 'Test Agent', icon: `${AGENT_ID}.old.png` }]) : '');
    await updateDurable(PROJECT_PATH, AGENT_ID, { emoji: '🛰️' });
    await flushAgentConfig(PROJECT_PATH);
    const writes = vi.mocked(fsp.writeFile).mock.calls.filter(call => String(call[0]).includes('.agents.json.tmp-'));
    expect(writes.length).toBeGreaterThan(0);
    for (const write of writes) {
      const [saved] = JSON.parse(String(write[1]));
      expect(saved.emoji === '🛰️').toBe(true); expect('icon' in saved).toBe(false);
    }
  });

  it.each(['identity', 'settings'] as const)('a late %s acceptance refusal leaves the native cache unchanged', async axis => {
    const before = structuredClone(await getDurableConfig(PROJECT_PATH, AGENT_ID));
    const beforeWrites = vi.mocked(fsp.writeFile).mock.calls.length;
    let checks = 0, notifications = 0;
    const unsubscribe = onAgentConfigChanged(() => { notifications++; });
    const guard = { check: () => { if (++checks === 2) throw new Error('fixture superseded'); } };
    try {
      const write = axis === 'identity'
        ? updateDurable(PROJECT_PATH, AGENT_ID, { name: 'Changed identity' }, guard)
        : updateDurableConfig(PROJECT_PATH, AGENT_ID, { runtimeMode: 'chat' }, undefined, undefined, undefined, undefined, guard);
      await expect(write).rejects.toThrow('fixture superseded');
      expect(checks).toBe(2); expect(notifications).toBe(0);
      expect(await getDurableConfig(PROJECT_PATH, AGENT_ID)).toEqual(before);
      expect(vi.mocked(fsp.writeFile).mock.calls.slice(beforeWrites).some(call => String(call[0]).includes('.agents.json.tmp-'))).toBe(false);
    } finally { unsubscribe(); }
  });

  it('updates agent icon field in agents.json', async () => {
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';

    const filename = await saveAgentIcon(PROJECT_PATH, AGENT_ID, dataUrl);
    await flushAgentConfig(PROJECT_PATH);

    // Atomic write goes to a temp file — find the agents.json temp write
    const writeCalls = vi.mocked(fsp.writeFile).mock.calls;
    const agentsWrite = writeCalls.find((c) => String(c[0]).includes('.agents.json.tmp-'));
    expect(agentsWrite).toBeDefined();
    const agents = JSON.parse(String(agentsWrite![1]));
    expect(agents[0].icon).toBe(filename);
  });
});

describe('write-back cache', () => {
  const agentsJsonPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');

  function setupCacheTest(agents: any[]) {
    const writtenData: Record<string, string> = {};
    writtenData[agentsJsonPath] = JSON.stringify(agents);

    vi.mocked(pathExists).mockImplementation(async (p: any) => {
      if (String(p).endsWith('agents.json')) return true;
      return false;
    });
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      return writtenData[String(p)] || '[]';
    });
    vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
      writtenData[String(p)] = String(data);
    });
    vi.mocked(fsp.rename).mockImplementation(async (src: any, dest: any) => {
      writtenData[String(dest)] = writtenData[String(src)] || '';
      delete writtenData[String(src)];
    });
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    return writtenData;
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects an Access save when its canonical disk flush fails, before acknowledging cached readback (#4259 B1)', async () => {
    const disk = setupCacheTest([{ id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01', access: 'ask' }]);
    vi.mocked(fsp.writeFile).mockRejectedValue(new Error('synthetic disk full'));
    try {
      await expect(updateDurableConfig(PROJECT_PATH, 'durable_1', { access: 'auto' })).rejects.toThrow('synthetic disk full');
      expect((await getDurableConfig(PROJECT_PATH, 'durable_1'))?.access).toBe('ask');
      expect(JSON.parse(disk[agentsJsonPath])[0].access).toBe('ask');
    } finally { clearAgentConfigCache(); }
  });

  it('rejects a Context save and restores the confirmed choice when the flush fails (#4259 B1)', async () => {
    const disk = setupCacheTest([{ id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01', contextWindow: '500000' }]);
    vi.mocked(fsp.writeFile).mockRejectedValue(new Error('synthetic disk full'));
    try {
      await expect(updateDurableConfig(PROJECT_PATH, 'durable_1', { contextWindow: null })).rejects.toThrow('synthetic disk full');
      expect((await getDurableConfig(PROJECT_PATH, 'durable_1'))?.contextWindow).toBe('500000');
      expect(JSON.parse(disk[agentsJsonPath])[0].contextWindow).toBe('500000');
    } finally { clearAgentConfigCache(); }
  });

  it('does not acknowledge Access before its pending native flush has reached disk (#4259 B1)', async () => {
    const disk = setupCacheTest([{ id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01', access: 'ask' }]);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const write = vi.mocked(fsp.writeFile).getMockImplementation()!;
    vi.mocked(fsp.writeFile).mockImplementation(async (...args: any[]) => { await pending; return (write as any)(...args); });
    let acknowledged = false;
    const save = updateDurableConfig(PROJECT_PATH, 'durable_1', { access: 'auto' }).then(() => { acknowledged = true; });
    try {
      await vi.waitFor(() => expect(fsp.writeFile).toHaveBeenCalled());
      expect(acknowledged).toBe(false);
      expect(JSON.parse(disk[agentsJsonPath])[0].access).toBe('ask');
      release(); await save;
      expect(JSON.parse(disk[agentsJsonPath])[0]).toMatchObject({ access: 'auto', freeAgentMode: true });
    } finally { release(); await save; clearAgentConfigCache(); }
  });

  it.each([false, true])('preserves a later same-value legacy Access writer after an older flush fails (guided=%s) (#4259 B2)', async (guided) => {
    const disk = setupCacheTest([{ id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01', access: 'ask' }]);
    let entered!: () => void, release!: () => void;
    const writing = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const write = vi.mocked(fsp.writeFile).getMockImplementation()!;
    let first = true;
    vi.mocked(fsp.writeFile).mockImplementation(async (...args: any[]) => {
      if (String(args[0]).includes('.agents.json.tmp-') && first) { first = false; entered(); await blocked; throw new Error('synthetic disk full'); }
      return (write as any)(...args);
    });
    const save = guided
      ? updateDurableConfig(PROJECT_PATH, 'durable_1', { access: 'auto', orchestrator: 'claude-code' }, () => {})
      : updateDurableConfig(PROJECT_PATH, 'durable_1', { access: 'auto' });
    const failed = expect(save).rejects.toThrow('synthetic disk full');
    try {
      await writing;
      await updateDurableConfig(PROJECT_PATH, 'durable_1', { freeAgentMode: true });
      release(); await failed;
      await flushAgentConfig(PROJECT_PATH);
      expect(JSON.parse(disk[agentsJsonPath])[0]).toMatchObject({ access: 'auto', freeAgentMode: true });
    } finally { release(); await failed; clearAgentConfigCache(); }
  });

  it('preserves a later CLI generation that clears the same Context value when an older clear fails (#4259 B2)', async () => {
    const disk = setupCacheTest([{ id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01', orchestrator: 'claude-code', contextWindow: '500000' }]);
    let entered!: () => void, release!: () => void;
    const writing = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const write = vi.mocked(fsp.writeFile).getMockImplementation()!;
    let first = true;
    vi.mocked(fsp.writeFile).mockImplementation(async (...args: any[]) => {
      if (String(args[0]).includes('.agents.json.tmp-') && first) { first = false; entered(); await blocked; throw new Error('synthetic disk full'); }
      return (write as any)(...args);
    });
    const failed = expect(updateDurableConfig(PROJECT_PATH, 'durable_1', { contextWindow: null })).rejects.toThrow('synthetic disk full');
    try {
      await writing;
      await updateDurableConfig(PROJECT_PATH, 'durable_1', { orchestrator: 'copilot-cli' });
      release(); await failed;
      await flushAgentConfig(PROJECT_PATH);
      const saved = JSON.parse(disk[agentsJsonPath])[0];
      expect(saved.orchestrator).toBe('copilot-cli');
      expect(saved.contextWindow).toBeUndefined();
    } finally { release(); await failed; clearAgentConfigCache(); }
  });

  it('does not resurrect a refused Context ancestor when overlapping clear generations both fail (#4259 B2)', async () => {
    const disk = setupCacheTest([{ id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01', contextWindow: '500000' }]);
    let entered!: () => void, release!: () => void;
    const writing = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(fsp.writeFile).mockImplementation(async () => { entered(); await blocked; throw new Error('synthetic disk full'); });
    const changes = vi.fn(); const off = onAgentConfigChanged(changes);
    const first = expect(updateDurableConfig(PROJECT_PATH, 'durable_1', { contextWindow: null })).rejects.toThrow('synthetic disk full');
    let second: Promise<void> | undefined;
    try {
      await writing;
      second = expect(updateDurableConfig(PROJECT_PATH, 'durable_1', { contextWindow: null })).rejects.toThrow('synthetic disk full');
      await vi.waitFor(() => expect(changes).toHaveBeenCalledTimes(2));
      release(); await Promise.all([first, second]);
      expect((await getDurableConfig(PROJECT_PATH, 'durable_1'))?.contextWindow).toBe('500000');
      expect(JSON.parse(disk[agentsJsonPath])[0].contextWindow).toBe('500000');
    } finally { release(); await Promise.all([first, second]); off(); clearAgentConfigCache(); }
  });

  it('does not populate mutable cache from passive lists', async () => {
    setupCacheTest([
      { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01' },
    ]);

    // First read populates cache
    const result1 = await listDurable(PROJECT_PATH);
    expect(result1).toHaveLength(1);

    // Second read should come from cache
    const result2 = await getDurableConfig(PROJECT_PATH, 'durable_1');
    expect(result2!.name).toBe('agent-1');

    // Passive reads do not populate a mutable cache.
    const readCalls = vi.mocked(fsp.readFile).mock.calls
      .filter((c) => String(c[0]).endsWith('agents.json'));
    expect(readCalls).toHaveLength(2);
  });

  it('invalidates a clean read cache when agents.json changes externally', async () => {
    const diskAgents = [
      { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01' },
    ];
    mockAgentsFile(diskAgents);

    expect((await listDurable(PROJECT_PATH))[0].name).toBe('agent-1');
    expect(watch).toHaveBeenCalledWith(path.join(PROJECT_PATH, '.clubhouse'), expect.any(Function));

    diskAgents[0].name = 'renamed-outside-clubhouse';
    const watcherCallback = vi.mocked(watch).mock.calls[0][1] as (eventType: string, filename: string) => void;
    watcherCallback('change', 'agents.json');

    expect((await listDurable(PROJECT_PATH))[0].name).toBe('renamed-outside-clubhouse');
    const readCalls = vi.mocked(fsp.readFile).mock.calls
      .filter((call) => String(call[0]).endsWith('agents.json'));
    expect(readCalls).toHaveLength(2);
  });

  it('coalesces multiple writes into one disk write on flush', async () => {
    setupCacheTest([
      { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01' },
    ]);

    // Perform multiple sequential modifications
    await renameDurable(PROJECT_PATH, 'durable_1', 'renamed');
    await updateDurable(PROJECT_PATH, 'durable_1', { color: 'emerald' });

    // No disk writes yet (debounced) — atomic writes go to temp files
    const writesBefore = vi.mocked(fsp.writeFile).mock.calls
      .filter((c) => String(c[0]).includes('.agents.json.tmp-'));
    expect(writesBefore).toHaveLength(0);

    // Flush writes to disk
    await flushAgentConfig(PROJECT_PATH);

    // Only one atomic write should have occurred (temp file)
    const writesAfter = vi.mocked(fsp.writeFile).mock.calls
      .filter((c) => String(c[0]).includes('.agents.json.tmp-'));
    expect(writesAfter).toHaveLength(1);

    // The single write should contain both modifications
    const written = JSON.parse(String(writesAfter[0][1]));
    expect(written[0].name).toBe('renamed');
    expect(written[0].color).toBe('emerald');
  });

  it('serves updated data from cache before flush', async () => {
    setupCacheTest([
      { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01' },
    ]);

    await renameDurable(PROJECT_PATH, 'durable_1', 'cached-name');

    // Read should return the cached (updated) data without flushing
    const config = await getDurableConfig(PROJECT_PATH, 'durable_1');
    expect(config!.name).toBe('cached-name');

    // readFile should only have been called once (initial cache population)
    const readCalls = vi.mocked(fsp.readFile).mock.calls
      .filter((c) => String(c[0]).endsWith('agents.json'));
    expect(readCalls).toHaveLength(1);
  });

  it('preserves external edits made before a debounced flush', async () => {
    const writtenData = setupCacheTest([
      { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01' },
    ]);

    await renameDurable(PROJECT_PATH, 'durable_1', 'renamed-in-app');
    writtenData[agentsJsonPath] = JSON.stringify([{
      id: 'durable_1',
      name: 'agent-1',
      color: 'indigo',
      persona: 'hand-edited persona',
      createdAt: '2024-01-01',
    }]);

    await flushAgentConfig(PROJECT_PATH);

    const tempWrite = vi.mocked(fsp.writeFile).mock.calls
      .find((call) => String(call[0]).includes('.agents.json.tmp-'));
    expect(tempWrite).toBeDefined();
    const persisted = JSON.parse(String(tempWrite![1]));
    expect(persisted[0].name).toBe('renamed-in-app');
    expect(persisted[0].persona).toBe('hand-edited persona');
  });

  it('does not resurrect a locally deleted agent after an external edit', async () => {
    const writtenData = setupCacheTest([
      { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01' },
    ]);

    await deleteDurable(PROJECT_PATH, 'durable_1');
    writtenData[agentsJsonPath] = JSON.stringify([{
      id: 'durable_1',
      name: 'renamed-outside-clubhouse',
      color: 'indigo',
      createdAt: '2024-01-01',
    }]);

    await flushAgentConfig(PROJECT_PATH);

    const tempWrite = vi.mocked(fsp.writeFile).mock.calls
      .find((call) => String(call[0]).includes('.agents.json.tmp-'));
    expect(tempWrite).toBeDefined();
    expect(JSON.parse(String(tempWrite![1]))).toEqual([]);
  });

  it('clearAgentConfigCache discards pending writes', async () => {
    setupCacheTest([
      { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01' },
    ]);

    await renameDurable(PROJECT_PATH, 'durable_1', 'will-be-discarded');
    clearAgentConfigCache();

    // No disk write should have occurred
    const writes = vi.mocked(fsp.writeFile).mock.calls
      .filter((c) => String(c[0]).endsWith('agents.json'));
    expect(writes).toHaveLength(0);

    // Next read should go to disk again (cache was cleared)
    const config = await getDurableConfig(PROJECT_PATH, 'durable_1');
    expect(config!.name).toBe('agent-1'); // original name from disk
  });

  it('flushAgentConfig is idempotent when no changes pending', async () => {
    setupCacheTest([
      { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01' },
    ]);

    // Read to populate cache
    await listDurable(PROJECT_PATH);

    // Flush with no pending writes
    await flushAgentConfig(PROJECT_PATH);
    await flushAgentConfig(PROJECT_PATH);

    // No disk writes should have occurred
    const writes = vi.mocked(fsp.writeFile).mock.calls
      .filter((c) => String(c[0]).endsWith('agents.json'));
    expect(writes).toHaveLength(0);
  });

  it('sequential operations only read from disk once', async () => {
    setupCacheTest([
      { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01' },
      { id: 'durable_2', name: 'agent-2', color: 'amber', createdAt: '2024-01-02' },
    ]);

    // Perform a sequence of read-modify-write operations
    await renameDurable(PROJECT_PATH, 'durable_1', 'renamed-1');
    await renameDurable(PROJECT_PATH, 'durable_2', 'renamed-2');
    await updateDurable(PROJECT_PATH, 'durable_1', { color: 'emerald' });
    await updateDurable(PROJECT_PATH, 'durable_2', { color: 'rose' });

    // Only one readFile for agents.json (initial cache population)
    const readCalls = vi.mocked(fsp.readFile).mock.calls
      .filter((c) => String(c[0]).endsWith('agents.json'));
    expect(readCalls).toHaveLength(1);

    // No disk writes yet — atomic writes go to temp files
    const writesBefore = vi.mocked(fsp.writeFile).mock.calls
      .filter((c) => String(c[0]).includes('.agents.json.tmp-'));
    expect(writesBefore).toHaveLength(0);

    // Flush and verify all changes persisted
    await flushAgentConfig(PROJECT_PATH);

    const writesAfter = vi.mocked(fsp.writeFile).mock.calls
      .filter((c) => String(c[0]).includes('.agents.json.tmp-'));
    expect(writesAfter).toHaveLength(1);

    const written = JSON.parse(String(writesAfter[0][1]));
    expect(written[0].name).toBe('renamed-1');
    expect(written[0].color).toBe('emerald');
    expect(written[1].name).toBe('renamed-2');
    expect(written[1].color).toBe('rose');
  });
});

// ── Backup and Recovery ──────────────────────────────────────────────

describe('backup and recovery', () => {
  const BACKUP_AGENTS = [
    { id: 'durable_1', name: 'agent-one', color: 'indigo', createdAt: '2024-01-01' },
    { id: 'durable_2', name: 'agent-two', color: 'rose', createdAt: '2024-01-02' },
    { id: 'durable_3', name: 'agent-three', color: 'emerald', createdAt: '2024-01-03' },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
    vi.mocked(fsp.rename).mockResolvedValue(undefined);
    vi.mocked(fsp.copyFile).mockResolvedValue(undefined);
  });

  describe('#5485 state-file backup invariants', () => {
    const primaryPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
    const backupPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json.bak');
    const primaryBody = JSON.stringify([BACKUP_AGENTS[0]]);
    const backupBody = JSON.stringify(BACKUP_AGENTS);
    const files = new Map<string, string>();
    const unreadable = new Set<string>();

    beforeEach(() => {
      files.clear();
      unreadable.clear();
      vi.mocked(pathExists).mockImplementation(async file => files.has(String(file)));
      vi.mocked(fsp.readFile).mockImplementation(async file => {
        const name = String(file);
        if (unreadable.has(name)) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        const body = files.get(name);
        if (body === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return body;
      });
      vi.mocked(fsp.writeFile).mockImplementation(async (file, body) => { files.set(String(file), String(body)); });
      vi.mocked(fsp.rename).mockImplementation(async (from, to) => {
        const body = files.get(String(from));
        if (body === undefined) throw new Error('Missing staged bytes');
        files.set(String(to), body);
        files.delete(String(from));
      });
    });

    it.each(['corrupt', 'unreadable', 'missing'])('reads a good backup for a %s primary without repairing it or using it for launch', async damage => {
      if (damage !== 'missing') files.set(primaryPath, damage === 'corrupt' ? '{broken' : primaryBody);
      if (damage === 'unreadable') unreadable.add(primaryPath);
      files.set(backupPath, backupBody);
      const originalPrimary = files.get(primaryPath);

      expect(await listDurable(PROJECT_PATH)).toEqual(BACKUP_AGENTS);
      expect(await getBackupInfo(PROJECT_PATH)).toEqual({ backupAgents: BACKUP_AGENTS, currentCount: 0, recoveryRequired: true });
      vi.mocked(fsp.readFile).mockClear();
      await expect(getDurableConfig(PROJECT_PATH, 'durable_1', { forLaunch: true })).rejects.toThrow('Cannot verify the saved execution policy.');

      expect(vi.mocked(fsp.readFile).mock.calls.some(([file]) => String(file) === backupPath)).toBe(false);
      expect(files.get(primaryPath)).toBe(originalPrimary);
      expect(files.get(backupPath)).toBe(backupBody);
      expect(fsp.writeFile).not.toHaveBeenCalled();
      expect(fsp.rename).not.toHaveBeenCalled();
    });

    it.each(['corrupt', 'unreadable'])('keeps empty/error behavior when both files are %s', async damage => {
      files.set(primaryPath, '{broken');
      files.set(backupPath, '{broken');
      if (damage === 'unreadable') { unreadable.add(primaryPath); unreadable.add(backupPath); }

      expect(await listDurable(PROJECT_PATH)).toEqual([]);
      expect(await getBackupInfo(PROJECT_PATH)).toEqual({ backupAgents: [], currentCount: 0, recoveryRequired: true });
      await expect(restoreFromBackup(PROJECT_PATH)).rejects.toThrow('No valid backup is available.');
      expect(files.get(backupPath)).toBe('{broken');
      expect(fsp.writeFile).not.toHaveBeenCalled();
    });

    it('reads and writes normally with a missing backup and reports no restore', async () => {
      files.set(primaryPath, primaryBody);
      expect(await listDurable(PROJECT_PATH)).toEqual([BACKUP_AGENTS[0]]);
      expect(await getBackupInfo(PROJECT_PATH)).toBeNull();
      expect(await restoreFromBackup(PROJECT_PATH)).toEqual({ restoredCount: 0, agents: [BACKUP_AGENTS[0]] });
      expect(fsp.writeFile).not.toHaveBeenCalled();

      await updateDurableConfig(PROJECT_PATH, 'durable_1', { access: 'ask' });
      expect(JSON.parse(files.get(primaryPath)!)[0].access).toBe('ask');
      expect(files.get(backupPath)).toBe(primaryBody);
    });

    it('keeps both missing files empty without offering recovery', async () => {
      expect(await listDurable(PROJECT_PATH)).toEqual([]);
      expect(await getBackupInfo(PROJECT_PATH)).toBeNull();
      expect(await restoreFromBackup(PROJECT_PATH)).toEqual({ restoredCount: 0, agents: [] });
      expect(fsp.writeFile).not.toHaveBeenCalled();
    });

    it.each(['staging', 'publication'])('preserves the last-good backup when primary %s fails', async stage => {
      files.set(primaryPath, primaryBody);
      files.set(backupPath, backupBody);
      const error = new Error('primary write failed');
      if (stage === 'staging') vi.mocked(fsp.writeFile).mockRejectedValue(error);
      else vi.mocked(fsp.rename).mockRejectedValue(error);

      await expect(updateDurableConfig(PROJECT_PATH, 'durable_1', { access: 'ask' })).rejects.toThrow('primary write failed');

      expect(files.get(primaryPath)).toBe(primaryBody);
      expect(files.get(backupPath)).toBe(backupBody);
      expect(vi.mocked(fsp.rename).mock.calls.every(([, to]) => String(to) === primaryPath)).toBe(true);
      expect(vi.mocked(fsp.writeFile).mock.calls.some(([file]) => String(file).includes('.agents.json.bak.tmp-'))).toBe(false);
    });

    it('reports backup authority retirement after committing the primary and preserves the existing backup', async () => {
      files.set(primaryPath, primaryBody);
      files.set(backupPath, backupBody);
      let retired = false;
      const check = () => { if (retired) throw new Error('authority retired'); };
      vi.mocked(fsp.rename).mockImplementation(async (from, to) => {
        const body = files.get(String(from));
        if (body === undefined) throw new Error('Missing staged bytes');
        files.set(String(to), body);
        files.delete(String(from));
        if (String(to) === primaryPath) retired = true;
      });
      const precondition = { prepare: async () => {}, check, persistence: { prepare: async () => {}, check } };

      await expect(updateDurableConfig(PROJECT_PATH, 'durable_1', { access: 'ask' }, undefined, precondition))
        .rejects.toThrow('Primary agent records were committed, but backup refresh was refused after its authority retired.');

      expect(JSON.parse(files.get(primaryPath)!)[0].access).toBe('ask');
      expect(files.get(backupPath)).toBe(backupBody);
      expect(vi.mocked(fsp.rename).mock.calls.some(([, to]) => String(to) === backupPath)).toBe(false);
    });

    it.each(['corrupt', 'missing'])('explicitly restores a %s primary and retains the backup bytes', async damage => {
      if (damage === 'corrupt') files.set(primaryPath, '{broken');
      files.set(backupPath, backupBody);

      const result = await restoreFromBackup(PROJECT_PATH);

      expect(result).toEqual({ restoredCount: 3, agents: BACKUP_AGENTS });
      expect(JSON.parse(files.get(primaryPath)!)).toEqual(BACKUP_AGENTS);
      expect(files.get(backupPath)).toBe(backupBody);
      expect(vi.mocked(fsp.rename).mock.calls.some(([, to]) => String(to) === backupPath)).toBe(false);
      expect(await getBackupInfo(PROJECT_PATH)).toBeNull();
    });
  });

  describe('passive backup visibility for corrupt agents.json', () => {
    it('shows backup records without repairing a corrupt primary', async () => {
      const backupPath = path.join(PROJECT_PATH, '.clubhouse', 'agents.json.bak');
      let backupContents = JSON.stringify(BACKUP_AGENTS);

      vi.mocked(pathExists).mockImplementation(async (p: any) => {
        const s = String(p);
        if (s.endsWith('agents.json.bak')) return true;
        if (s.endsWith('agents.json')) return true;
        return false;
      });
      vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
        const s = String(p);
        if (s.endsWith('agents.json.bak')) return backupContents;
        if (s.endsWith('agents.json')) return '{{corrupt';
        return '';
      });
      vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
        const s = String(p);
        if (s.endsWith('agents.json.bak')) {
          backupContents = String(data);
        }
        return undefined;
      });

      const result = await listDurable(PROJECT_PATH);
      expect(result).toHaveLength(3);
      expect(result[0].name).toBe('agent-one');

      const mainWrite = vi.mocked(fsp.writeFile).mock.calls.find(([p]) => String(p).includes('.agents.json.tmp-'));
      expect(mainWrite).toBeUndefined();
      expect(backupContents).toBe(JSON.stringify(BACKUP_AGENTS));
      expect(vi.mocked(fsp.writeFile).mock.calls.some(([p]) => String(p).includes('agents.json.bak'))).toBe(false);
      expect(vi.mocked(fsp.readFile).mock.calls.some(([p]) => String(p) === backupPath)).toBe(true);
    });

    it('shows backup records without repairing a missing primary', async () => {
      vi.mocked(pathExists).mockImplementation(async (p: any) => {
        const s = String(p);
        if (s.endsWith('agents.json.bak')) return true;
        if (s.endsWith('agents.json')) return false;
        return false;
      });
      vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
        if (String(p).endsWith('agents.json.bak')) return JSON.stringify(BACKUP_AGENTS);
        return '';
      });

      const result = await listDurable(PROJECT_PATH);
      expect(result).toHaveLength(3);
    });

    it('returns [] when both main and backup are corrupt', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      vi.mocked(fsp.readFile).mockResolvedValue('{{corrupt');

      const result = await listDurable(PROJECT_PATH);
      expect(result).toEqual([]);
    });
  });

  describe('atomic writes', () => {
    it('writeAgentsToDisk uses temp file + rename', async () => {
      // Mock: no existing file
      vi.mocked(pathExists).mockImplementation(async (p: any) => {
        if (String(p).endsWith('agents.json')) return false;
        if (String(p).endsWith('agents.json.bak')) return false;
        if (String(p).endsWith('.git')) return true;
        if (String(p).endsWith('.gitignore')) return false;
        return false;
      });
      vi.mocked(fsp.readFile).mockImplementation(async (p) => {
        if (/agents\.json(?:\.bak)?$/.test(String(p))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return '[]';
      });
      vi.mocked(isInsideGitRepo).mockResolvedValue(true);
      mockGitCmd((_cmd: any, cb: any) => {
        cb(null, '', '');
        return {} as any;
      });

      await createDurable(PROJECT_PATH, 'test-agent', 'blue');
      await flushAgentConfig(PROJECT_PATH);

      // Verify temp file was written and then renamed
      const writeCall = vi.mocked(fsp.writeFile).mock.calls.find(
        (call) => String(call[0]).includes('.tmp-'),
      );
      expect(writeCall).toBeDefined();
      expect(vi.mocked(fsp.rename)).toHaveBeenCalled();
    });

    it('updates the backup only after the main file rename succeeds', async () => {
      vi.mocked(pathExists).mockImplementation(async (p: any) => {
        const s = String(p);
        if (s.endsWith('agents.json')) return true;
        if (s.endsWith('agents.json.bak')) return false;
        if (s.endsWith('.git')) return true;
        if (s.endsWith('.gitignore')) return false;
        return false;
      });
      vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
        if (String(p).endsWith('agents.json')) return JSON.stringify(BACKUP_AGENTS);
        return '';
      });

      await listDurable(PROJECT_PATH); // populate cache

      // Trigger a write by renaming an agent (this calls writeAgents internally)
      await renameDurable(PROJECT_PATH, 'durable_1', 'renamed-agent');
      await flushAgentConfig(PROJECT_PATH);

      const renameCalls = vi.mocked(fsp.rename).mock.calls;
      const mainRenameIndex = renameCalls.findIndex(([, to]) => String(to).endsWith('agents.json'));
      const backupRenameIndex = renameCalls.findIndex(([, to]) => String(to).endsWith('agents.json.bak'));

      expect(mainRenameIndex).toBeGreaterThan(-1);
      expect(backupRenameIndex).toBeGreaterThan(-1);
      expect(mainRenameIndex).toBeLessThan(backupRenameIndex);
      expect(vi.mocked(fsp.writeFile).mock.calls.some(([p]) => String(p).includes('agents.json.bak'))).toBe(true);
    });
  });

  describe('getBackupInfo', () => {
    it('returns null when no backup exists', async () => {
      vi.mocked(pathExists).mockImplementation(async (p: any) => {
        if (String(p).endsWith('agents.json.bak')) return false;
        if (String(p).endsWith('agents.json')) return true;
        return false;
      });
      vi.mocked(fsp.readFile).mockResolvedValue('[]');

      expect(await getBackupInfo(PROJECT_PATH)).toBeNull();
    });

    it('returns null when backup has same count as current', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      vi.mocked(fsp.readFile).mockImplementation(async () => {
        return JSON.stringify(BACKUP_AGENTS);
      });

      expect(await getBackupInfo(PROJECT_PATH)).toBeNull();
    });

    it('returns info when backup has more agents than current', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
        const s = String(p);
        if (s.endsWith('agents.json.bak')) return JSON.stringify(BACKUP_AGENTS);
        // Current only has 1 agent
        return JSON.stringify([BACKUP_AGENTS[0]]);
      });

      const info = await getBackupInfo(PROJECT_PATH);
      expect(info).not.toBeNull();
      expect(info!.backupAgents).toHaveLength(3);
      expect(info!.currentCount).toBe(1);
    });
  });

  describe('restoreFromBackup', () => {
    it('restores missing agents from backup', async () => {
      const writtenData: Record<string, string> = {};
      vi.mocked(pathExists).mockResolvedValue(true);
      vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
        const s = String(p);
        if (writtenData[s]) return writtenData[s];
        if (s.endsWith('agents.json.bak')) return JSON.stringify(BACKUP_AGENTS);
        // Current only has first agent
        return JSON.stringify([BACKUP_AGENTS[0]]);
      });
      vi.mocked(fsp.writeFile).mockImplementation(async (p: any, data: any) => {
        writtenData[String(p)] = String(data);
      });

      const result = await restoreFromBackup(PROJECT_PATH);
      expect(result.restoredCount).toBe(2);
      expect(result.agents).toHaveLength(3);
    });

    it('returns 0 restored when no backup exists', async () => {
      vi.mocked(pathExists).mockImplementation(async (p: any) => {
        if (String(p).endsWith('agents.json.bak')) return false;
        if (String(p).endsWith('agents.json')) return true;
        return false;
      });
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify([BACKUP_AGENTS[0]]));

      const result = await restoreFromBackup(PROJECT_PATH);
      expect(result.restoredCount).toBe(0);
    });

    it('does not duplicate agents already present', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      vi.mocked(fsp.readFile).mockImplementation(async () => {
        // Both have all 3 agents
        return JSON.stringify(BACKUP_AGENTS);
      });

      const result = await restoreFromBackup(PROJECT_PATH);
      expect(result.restoredCount).toBe(0);
    });
  });

  // P-C-2: O(1) Map index — behavioral correctness at scale
  describe('P-C-2: getDurableConfig with 100-agent corpus', () => {
    it('returns the correct agent from a 100-agent list without linear scan regression', async () => {
      const AGENT_COUNT = 100;
      const agents = Array.from({ length: AGENT_COUNT }, (_, i) => ({
        id: `durable_${i + 1}_abc`,
        name: `Agent ${i + 1}`,
        color: 'indigo',
        branch: `agent-${i + 1}/standby`,
        worktreePath: `/test/agents/agent-${i + 1}`,
        createdAt: '2024-01-01',
      }));

      mockAgentsFile(agents);

      // Target agent is in the middle of the list — would require ~50 iterations with find()
      const targetAgent = agents[49];
      const result = await getDurableConfig(PROJECT_PATH, targetAgent.id);

      expect(result).not.toBeNull();
      expect(result!.id).toBe(targetAgent.id);
      expect(result!.name).toBe(targetAgent.name);
    });

    it('returns null for an unknown ID in a large corpus', async () => {
      const agents = Array.from({ length: 100 }, (_, i) => ({
        id: `durable_${i + 1}_abc`,
        name: `Agent ${i + 1}`,
        color: 'indigo',
        createdAt: '2024-01-01',
      }));
      mockAgentsFile(agents);

      const result = await getDurableConfig(PROJECT_PATH, 'durable_nonexistent_xyz');
      expect(result).toBeNull();
    });
  });
});

describe('writeAgentIconFile (#2597)', () => {
  beforeEach(() => {
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
    vi.mocked(fsp.unlink).mockClear();
  });

  it('stages a unique content-tagged image without deleting earlier images', async () => {
    vi.mocked(fsp.readdir).mockResolvedValue(['a1.png', 'a1.abc.svg', 'a11.png'] as never);
    const bytes = new Uint8Array([1, 2, 3]);
    const name = await writeAgentIconFile('a1', bytes, 'webp');
    expect(name).toMatch(/^a1\.[0-9a-f]{12}\.[0-9a-f-]{36}\.webp$/);
    expect(fsp.writeFile).toHaveBeenCalledWith(expect.stringContaining(name), bytes, { flag: 'wx' });
    const removed = vi.mocked(fsp.unlink).mock.calls.map(([file]) => path.basename(String(file)));
    expect(removed).toEqual([]);
  });

  it('reads an icon back with the type its name says', async () => {
    vi.mocked(pathExists).mockResolvedValue(true);
    vi.mocked(fsp.readFile).mockResolvedValue(Buffer.from('x') as never);
    expect(await readAgentIconData('a1.abc.svg')).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(await readAgentIconData('a1.abc.jpg')).toMatch(/^data:image\/jpeg;base64,/);
    expect(await readAgentIconData('a1.png')).toMatch(/^data:image\/png;base64,/);
  });
});
