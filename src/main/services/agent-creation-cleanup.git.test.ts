import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../../test/temp-dir';
import type { DurableAgentConfig, DurableCreationEvent } from '../../shared/types';
import { cancelDurableCreation, onDurableCreationEvent, startDurableCreation } from './agent-creation';
import {
  clearAgentConfigCache, deleteDurable, deleteForce, deleteUnregister, disposeHelper, flushAgentConfig, getWorktreeStatus,
  initializeDurableProject, INTERRUPTED_CREATION_REASON, recoverInterruptedCreations,
} from './agent-config';
import { captureCreatedCheckout, captureCreationBranch, pinCreationRepository, removeCreatedCheckout } from './agent-durable-creation-cleanup';
import { agentFolderIdentity, pinAgentStorage } from './agent-folder-review';
import { agentScratchDir } from './agent-scratch';
import { getControllerHelperWorktreePath, getDispatcherHelpersPath } from './dispatcher/dispatcher-paths';
import { projectGitEnv } from './project-git-env';
import * as gitRepo from './git-repo';
import * as watches from './watch-with-backstop';

const execCalls = vi.hoisted(() => [] as unknown[][]);
vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('child_process')>();
  // A proxy keeps execFile's custom promisify behavior for the other callers.
  const execFile = new Proxy(actual.execFile, {
    apply(target, self, input: unknown[]) {
      execCalls.push(input);
      return Reflect.apply(target, self, input);
    },
  });
  return { ...actual, execFile, default: { ...actual, execFile } };
});
// Every host uses Windows' null device name here, so cleanup cannot lean on the POSIX one.
vi.mock('os', async importOriginal => {
  const actual = await importOriginal<typeof import('os')>();
  const devNull = '\\\\.\\nul';
  return { ...actual, devNull, default: { ...actual, devNull } };
});
vi.mock('./base-dir', () => ({ getBaseDirPath: () => path.join(root, 'home', '.clubhouse-test') }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const params = { name: 'candidate', color: 'blue' };
const branch = 'candidate/standby';
const ref = `refs/heads/${branch}`;
const setupError = 'fixture setup failed';
let root: string;
let project: string;
let checkout: string;
let common: string;
let start: string;
let originalRegistrations: string;
let unsubscribe: () => void;
const events: DurableCreationEvent[] = [];

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: project, env: projectGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const registrations = () => git('worktree', 'list', '--porcelain', '-z');
const registeredCheckout = () => `worktree ${checkout.split(path.sep).join('/')}\0`;
const tracked = () => path.join(checkout, 'tracked.txt');
const diskAgents = (folder = path.join(project, '.clubhouse')) =>
  JSON.parse(fs.readFileSync(path.join(folder, 'agents.json'), 'utf8')) as DurableAgentConfig[];

function seedInterruptedAgent(store: string, agent: DurableAgentConfig): string {
  const configDir = path.join(store, '.clubhouse');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'agents.json'), JSON.stringify([agent]));
  return configDir;
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-create-rollback-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', home);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(home, 'gitconfig'));
  project = path.join(root, 'project');
  common = path.join(project, '.git');
  checkout = path.join(project, '.clubhouse', 'agents', params.name);
  fs.mkdirSync(project);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture User');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  fs.mkdirSync(path.join(project, 'nested'));
  fs.writeFileSync(path.join(project, 'nested', 'tracked.txt'), 'nested content\n');
  fs.writeFileSync(path.join(project, 'tracked.txt'), 'initial content\n');
  fs.writeFileSync(path.join(project, '.gitignore'), 'ignored.cache\n');
  git('add', '--', 'tracked.txt', 'nested/tracked.txt', '.gitignore');
  git('commit', '-qm', 'Initial commit');
  start = git('rev-parse', 'HEAD').trim();
  originalRegistrations = registrations();
  unsubscribe = onDurableCreationEvent(event => events.push(event));
});

afterEach(async () => {
  unsubscribe();
  events.length = 0;
  clearAgentConfigCache();
  vi.unstubAllEnvs();
  await removeTestTempDir(root);
});

async function failAfterAdd(change: () => void = () => {}) {
  const started = await startDurableCreation(project, params, {
    injectRequired: true,
    inject: async () => {
      change();
      throw new Error(setupError);
    },
  });
  expect(await started.done).toBe('failed');
  return started;
}

function expectCheckoutRemoved() {
  expect(fs.existsSync(checkout)).toBe(false);
  expect(fs.existsSync(path.join(common, 'worktrees', params.name))).toBe(false);
  expect(registrations()).toBe(originalRegistrations);
  expect(git('rev-parse', 'HEAD').trim()).toBe(start);
}

describe('creation rollback of a real linked checkout', () => {
  it('cancels after add, removes checkout and registration, and frees the folder and branch', async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = await startDurableCreation(project, params, { inject: async () => { enter(); await gate; } });
    let cancelled: Promise<boolean> | undefined;
    try {
      await Promise.race([entered, started.done.then(() => { throw new Error('Creation ended before injection'); })]);
      expect(fs.readFileSync(tracked(), 'utf8')).toBe('initial content\n');
      expect(registrations()).toContain(registeredCheckout());
      expect(git('rev-parse', ref).trim()).toBe(start);
      cancelled = cancelDurableCreation(project, started.agentId);
    } finally {
      release();
    }
    await expect(cancelled).resolves.toBe(true);
    expect(await started.done).toBe('cancelled');
    expectCheckoutRemoved();
    expect(() => git('show-ref', '--verify', ref)).toThrow();
    expect(events.at(-1)).toMatchObject({ stage: 'cancelled', agentId: started.agentId });
    expect(diskAgents()).toEqual([]);

    const again = await startDurableCreation(project, params);
    expect(await again.done).toBe('ready');
    expect(registrations()).toContain(registeredCheckout());
  });

  it('rolls back a required setup failure and leaves a deletable failure record', async () => {
    let checkedOut = false;
    const started = await failAfterAdd(() => {
      checkedOut = fs.existsSync(tracked()) && registrations().includes(registeredCheckout());
    });
    expect(checkedOut).toBe(true);
    expectCheckoutRemoved();
    expect(() => git('show-ref', '--verify', ref)).toThrow();
    const failed = diskAgents()[0];
    expect(failed.creation).toMatchObject({ state: 'failed', reason: `Could not set up the new agent: ${setupError}` });
    expect(failed.creation?.cleanupPending).toBeUndefined();
    expect(failed.worktreePath).toBeUndefined();
    expect(failed.branch).toBeUndefined();
    await deleteDurable(project, started.agentId);
    await flushAgentConfig(project);
    expect(diskAgents()).toEqual([]);
  });

  it('removes a clean checkout on a reused branch and retains the branch', async () => {
    git('branch', '--', branch);
    await failAfterAdd();
    expectCheckoutRemoved();
    expect(git('rev-parse', ref).trim()).toBe(start);
    expect(diskAgents()[0].creation?.cleanupPending).toBeUndefined();
  });

  const changes = [
    ['a tracked edit', () => {
      fs.writeFileSync(tracked(), 'local work');
      return () => expect(fs.readFileSync(tracked(), 'utf8')).toBe('local work');
    }],
    ['an ignored file', () => {
      const ignored = path.join(checkout, 'ignored.cache');
      fs.writeFileSync(ignored, 'ignored local work');
      git('-C', checkout, 'check-ignore', '--', 'ignored.cache');
      return () => expect(fs.readFileSync(ignored, 'utf8')).toBe('ignored local work');
    }],
    ['a staged edit with the checkout restored', () => {
      fs.writeFileSync(tracked(), 'staged local work');
      git('-C', checkout, 'add', '--', 'tracked.txt');
      fs.writeFileSync(tracked(), 'initial content\n');
      return () => expect(git('-C', checkout, 'show', ':tracked.txt')).toBe('staged local work');
    }],
    ['an assume-unchanged entry', () => {
      git('-C', checkout, 'update-index', '--assume-unchanged', 'tracked.txt');
      fs.writeFileSync(tracked(), 'hidden local work');
      return () => expect(fs.readFileSync(tracked(), 'utf8')).toBe('hidden local work');
    }],
    ['an unexpected empty directory', () => {
      const extra = path.join(checkout, '.extra');
      fs.mkdirSync(extra);
      return () => expect(fs.statSync(extra).isDirectory()).toBe(true);
    }],
    ['a changed Git link', () => {
      const link = path.join(checkout, '.git');
      // Git for Windows hides this file, and the default write flag cannot replace a hidden file there.
      fs.truncateSync(link);
      fs.writeFileSync(link, 'gitdir: nowhere\n', { flag: 'r+' });
      return () => expect(fs.readFileSync(link, 'utf8')).toBe('gitdir: nowhere\n');
    }],
    ['a locked registration', () => {
      git('worktree', 'lock', '--reason', 'fixture lock', '--', checkout);
      return () => expect(registrations()).toContain('locked fixture lock\0');
    }],
    ['a changed branch tip', () => {
      git('-C', checkout, 'commit', '--allow-empty', '-qm', 'Local commit');
      const tip = git('rev-parse', ref);
      return () => { expect(tip.trim()).not.toBe(start); expect(git('rev-parse', ref)).toBe(tip); };
    }],
  ] as const;

  it.each(changes)('retains %s for explicit review', async (_description, change) => {
    let verify: (() => void) | undefined;
    const started = await failAfterAdd(() => { verify = change(); });
    expect(verify).toBeTypeOf('function');
    verify!();
    expect(registrations()).toContain(registeredCheckout());
    expect(git('show-ref', '--verify', ref)).toContain(ref);
    expect(diskAgents()[0]).toMatchObject({ worktreePath: checkout, branch, creation: { state: 'failed', cleanupPending: true } });
    if (_description === 'a changed Git link') return;
    await expect(deleteDurable(project, started.agentId)).rejects.toThrow(/preserved/i);
    await expect(deleteUnregister(project, started.agentId)).resolves.toMatchObject({ ok: true, branch: { status: 'kept' } });
    await flushAgentConfig(project);
    expect(diskAgents()).toEqual([]);
    expect(registrations()).toContain(registeredCheckout());
    verify!();
  });

  it.each([
    ['a ref only this checkout has', () => git('-C', checkout, 'update-ref', 'refs/worktree/keep', start),
      () => expect(git('-C', checkout, 'rev-parse', 'refs/worktree/keep').trim()).toBe(start)],
    ['a changed repository config', () => git('config', 'fixture.changed', 'true'),
      () => expect(git('config', '--get', 'fixture.changed').trim()).toBe('true')],
  ] as const)('does not roll back with %s', async (_description, change, verify) => {
    await failAfterAdd(() => { change(); });
    verify();
    expect(registrations()).toContain(registeredCheckout());
    expect(fs.readFileSync(tracked(), 'utf8')).toBe('initial content\n');
    expect(git('rev-parse', ref).trim()).toBe(start);
    expect(diskAgents()[0].creation).toMatchObject({ state: 'failed', cleanupPending: true });
  });

  it('saves a failed state when the checkout parent moves but record storage is still safe', async () => {
    const moved = path.join(project, 'moved-agents');
    const started = await failAfterAdd(() => fs.renameSync(path.dirname(checkout), moved));
    expect(fs.readFileSync(path.join(moved, params.name, 'tracked.txt'), 'utf8')).toBe('initial content\n');
    expect(git('show-ref', '--verify', ref)).toContain(ref);
    expect(events.at(-1)).toMatchObject({ stage: 'failed', agentId: started.agentId, config: { creation: { cleanupPending: true } } });
    expect(diskAgents()[0].creation).toMatchObject({ state: 'failed', cleanupPending: true });
  });

  it('reports failure without writing a replacement record store', async () => {
    const moved = path.join(project, 'original-storage');
    const clubhouse = path.join(project, '.clubhouse');
    const started = await failAfterAdd(() => {
      fs.renameSync(clubhouse, moved);
      fs.mkdirSync(clubhouse);
    });
    expect(events.at(-1)).toMatchObject({
      stage: 'failed', agentId: started.agentId, config: { creation: { state: 'failed', cleanupPending: true } },
      reason: expect.stringContaining('Restore access'),
    });
    expect(fs.readdirSync(clubhouse)).toEqual([]);
    expect(diskAgents(moved)[0].creation?.state).toBe('creating');
    expect(fs.readFileSync(path.join(moved, 'agents', params.name, 'tracked.txt'), 'utf8')).toBe('initial content\n');
    expect(git('show-ref', '--verify', ref)).toContain(ref);
  });
});

describe('startup recovery of interrupted creation', () => {
  const id = 'durable_1_interrupted';
  const startedAt = '2025-01-01T00:00:00.000Z';

  it.each([
    { claim: 'a branch and an empty checkout folder', branchOwned: true, folderOwned: true },
    { claim: 'a branch before claiming a folder', branchOwned: true, folderOwned: false },
    { claim: 'an empty checkout folder on a reused branch', branchOwned: false, folderOwned: true },
  ])('preserves $claim when a controller helper target is replaced', async ({ branchOwned, folderOwned }) => {
    const original = path.join(root, 'original');
    const replacement = path.join(root, 'replacement');
    git('clone', '-q', '--local', '--no-hardlinks', '--', project, replacement);
    git('update-ref', '--create-reflog', '-m', 'Original branch', ref, start);
    git('-C', replacement, '-c', 'user.name=Replacement Fixture', '-c', 'user.email=replacement@example.invalid',
      'update-ref', '--create-reflog', '-m', 'Replacement branch', ref, start);
    const branchState = (repo: string) => ({
      tip: git('-C', repo, 'rev-parse', '--verify', ref).trim(),
      reflog: git('-C', repo, 'reflog', 'show', '--format=%H %gs', ref),
    });
    const originalBranch = branchState(project);
    const replacementBranch = branchState(replacement);
    expect(originalBranch).toEqual({ tip: start, reflog: expect.stringContaining('Original branch') });
    expect(replacementBranch).toEqual({ tip: start, reflog: expect.stringContaining('Replacement branch') });

    const helpers = getDispatcherHelpersPath();
    const worktreePath = getControllerHelperWorktreePath(id);
    if (folderOwned) fs.mkdirSync(worktreePath, { recursive: true });
    const folderIdentity = folderOwned ? agentFolderIdentity(worktreePath) : undefined;
    if (folderOwned) expect(folderIdentity).toBeDefined();
    const claim = { startedAt, requestId: 'interrupted-request', ...(folderOwned && { folderOwned, folderIdentity }) };
    const record: DurableAgentConfig = {
      ...params, id, createdAt: startedAt, controllerHelper: true, targetProjectPath: project, worktreePath,
      branch, branchOwned, ...(branchOwned && { branchStartSha: start }), createdFromCommit: start,
      creation: { ...claim, state: 'creating', stage: 'config_created', owner: { pid: process.pid, instanceId: 'old' }, heartbeatAt: startedAt },
    };
    const configDir = seedInterruptedAgent(helpers, record);
    fs.renameSync(project, original);
    fs.renameSync(replacement, project);

    const gitCallCount = execCalls.length;
    await initializeDurableProject(helpers);

    const reason = 'Agent creation was interrupted. Cleanup was incomplete. Review the retained folder and branch before trying again.';
    const failed = { ...record, creation: { ...claim, state: 'failed', stage: 'failed', reason, cleanupPending: true } };
    expect(execCalls.slice(gitCallCount)).toEqual([]);
    expect(diskAgents(configDir)).toStrictEqual([failed]);
    expect(events).toEqual([expect.objectContaining({ agentId: id, stage: 'failed', reason, config: failed })]);

    clearAgentConfigCache(helpers);
    await expect(recoverInterruptedCreations(helpers)).resolves.toEqual([]);
    await expect(startDurableCreation(helpers, { ...params, controllerHelper: true, targetProjectPath: project }))
      .rejects.toThrow(/already uses the branch/);
    expect(execCalls.slice(gitCallCount)).toEqual([]);
    expect(events).toHaveLength(1);
    expect(diskAgents(configDir)).toStrictEqual([failed]);
    const expectClaimsPreserved = () => {
      expect(fs.existsSync(worktreePath)).toBe(folderOwned);
      if (folderOwned) expect(agentFolderIdentity(worktreePath)).toBe(folderIdentity);
      expect(branchState(original)).toEqual(originalBranch);
      expect(branchState(project)).toEqual(replacementBranch);
    };
    expectClaimsPreserved();

    const scratch = path.join(agentScratchDir(id)!, 'temporary');
    git('worktree', 'add', '-q', '--detach', '--', scratch, start);
    const replacementRegistrations = registrations();
    expect(replacementRegistrations).toContain(`worktree ${scratch.split(path.sep).join('/')}\0`);

    const expectOnDiskState = async (rows = [failed]) => {
      await flushAgentConfig(helpers);
      expect(diskAgents(configDir)).toStrictEqual(rows);
      expectClaimsPreserved();
      expect(registrations()).toBe(replacementRegistrations);
      expect(fs.readFileSync(path.join(scratch, 'tracked.txt'), 'utf8')).toBe('initial content\n');
    };

    const review = 'Clubhouse could not verify the original repository for this interrupted helper. Review its folder and branch, or choose Leave files.';
    await expect(getWorktreeStatus(helpers, id)).resolves.toMatchObject({ branch, checkError: review });
    await expectOnDiskState();

    await expect(deleteForce(helpers, id)).resolves.toMatchObject({ ok: false, message: review });
    await expectOnDiskState();

    await expect(disposeHelper(helpers, id, { force: true })).resolves.toMatchObject({
      ok: false, message: expect.stringContaining(review),
    });
    await expectOnDiskState();

    await expect(deleteUnregister(helpers, id)).resolves.toMatchObject({ ok: true, branch: { status: 'kept' } });
    await expectOnDiskState([]);
  });

  // Seed the record with a real file. Drive its native notification explicitly:
  // macOS can deliver the original write after the new watch opens.
  async function recoverOrdinaryAgent(notifyDuringProbe: boolean) {
    git('branch', '--', branch, start);
    fs.mkdirSync(checkout, { recursive: true });
    const folderIdentity = agentFolderIdentity(checkout);
    expect(folderIdentity).toBeDefined();
    const record: DurableAgentConfig = {
      ...params, id, createdAt: startedAt, worktreePath: checkout, branch, branchOwned: true,
      branchStartSha: start, createdFromCommit: start,
      creation: { state: 'creating', startedAt, stage: 'config_created', folderOwned: true, folderIdentity },
    };
    const configDir = seedInterruptedAgent(project, record);
    let notify: (() => void) | undefined;
    const watch = watches.watchWithBackstop;
    const watching = vi.spyOn(watches, 'watchWithBackstop').mockImplementation((dir, changed, options) => {
      if (dir !== configDir) return watch(dir, changed, options);
      return watch(dir, changed, {
        ...options,
        watchFn: (_dir, listener) => {
          notify = () => listener('agents.json');
          return { close() {}, on() {} };
        },
      });
    });
    const probe = gitRepo.probeGitRepo;
    const probing = vi.spyOn(gitRepo, 'probeGitRepo').mockImplementation(async (...args) => {
      const result = await probe(...args);
      if (notifyDuringProbe) notify?.();
      return result;
    });
    try {
      await initializeDurableProject(project);
      expect(notify).toBeTypeOf('function');
      expect(probing).toHaveBeenCalledExactlyOnceWith(project, false, true);
    } finally {
      probing.mockRestore();
      watching.mockRestore();
    }
    expectCheckoutRemoved();
    return record;
  }

  it('still removes a claimed empty folder and owned branch for an ordinary agent', async () => {
    await recoverOrdinaryAgent(false);
    expect(() => git('show-ref', '--verify', ref)).toThrow();
    expect(diskAgents()).toStrictEqual([{
      ...params, id, createdAt: startedAt,
      creation: { startedAt, state: 'failed', stage: 'failed', reason: INTERRUPTED_CREATION_REASON },
    }]);
  });

  it('keeps the ordinary branch pending review if the file watcher retires the record during the probe', async () => {
    const record = await recoverOrdinaryAgent(true);
    expect(git('rev-parse', '--verify', ref).trim()).toBe(start);
    expect(diskAgents()).toStrictEqual([{
      ...record,
      creation: {
        ...record.creation, state: 'failed', stage: 'failed', cleanupPending: true,
        reason: 'Agent creation was interrupted. Cleanup was incomplete. Review the retained folder and branch before trying again.',
      },
    }]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ agentId: id, stage: 'failed' });
  });
});

/** Select the project a different way; `top` and `gitDir` are what Git itself uses for it. */
type Layout = () => { top: string; gitDir: string };

const select = (folder: string) => {
  project = folder;
  checkout = path.join(project, '.clubhouse', 'agents', params.name);
  originalRegistrations = registrations();
};

function linkedWorktree(below = ''): ReturnType<Layout> {
  const top = path.join(root, 'linked');
  git('worktree', 'add', '-q', '-b', 'selected', '--', top);
  const gitDir = path.join(common, 'worktrees', 'linked');
  select(path.join(top, below));
  return { top, gitDir };
}

function separateGitDirectory(below = ''): ReturnType<Layout> {
  const top = project;
  common = path.join(root, 'store.git');
  git('init', '-q', `--separate-git-dir=${common}`);
  select(path.join(top, below));
  return { top, gitDir: common };
}

const layouts: ReadonlyArray<readonly [string, Layout]> = [
  ['the Git root', () => ({ top: project, gitDir: common })],
  ['a folder below the Git root', () => {
    const top = project;
    select(path.join(top, 'nested'));
    return { top, gitDir: common };
  }],
  ['a linked worktree', () => linkedWorktree()],
  ['a folder below a linked worktree', () => linkedWorktree('nested')],
  ['a separate Git directory', () => separateGitDirectory()],
  ['a folder below a separate Git directory work tree', () => separateGitDirectory('nested')],
  ['a separate Git directory that names its work tree', () => {
    const layout = separateGitDirectory();
    git('config', 'core.worktree', layout.top);
    return layout;
  }],
];

function pinProject() {
  const storage = pinAgentStorage(project);
  return pinCreationRepository(storage.canonical, storage);
}

/** Drive the evidence directly, so a test controls what changes between each capture. */
function addCapturedCheckout(prepare: (admin: string) => void = () => {}) {
  const repository = pinProject()!;
  expect(repository).toBeDefined();
  git('branch', '--no-track', '--', branch, start);
  const captured = captureCreationBranch(repository, branch, start);
  fs.mkdirSync(path.dirname(checkout), { recursive: true });
  git('worktree', 'add', '-q', '--', checkout, branch);
  prepare(path.join(common, 'worktrees', params.name));
  return captureCreatedCheckout(repository, checkout, agentFolderIdentity(checkout)!, captured);
}

function expectHeld() {
  expect(fs.existsSync(tracked())).toBe(true);
  expect(registrations()).toContain(registeredCheckout());
  expect(git('show-ref', '--verify', ref)).toContain(ref);
  expect(diskAgents()[0]).toMatchObject({ worktreePath: checkout, branch, creation: { state: 'failed', cleanupPending: true } });
}

describe.each(layouts)('creation rollback for %s', (_layout, arrange) => {
  let layout: ReturnType<Layout>;
  beforeEach(() => { layout = arrange(); });

  it('pins the locations Git itself reports', () => {
    expect(pinProject()).toMatchObject({ root: project, top: layout.top, gitDir: layout.gitDir, common });
  });

  it('removes a pristine checkout and its new branch after a required setup failure', async () => {
    let added = false;
    await failAfterAdd(() => { added = fs.existsSync(tracked()) && registrations().includes(registeredCheckout()); });
    expect(added).toBe(true);
    expectCheckoutRemoved();
    expect(() => git('show-ref', '--verify', ref)).toThrow();
    expect(diskAgents()[0].creation?.cleanupPending).toBeUndefined();
    expect(diskAgents()[0].worktreePath).toBeUndefined();
  });

  it('removes a pristine checkout after cancellation and frees the folder and branch', async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = await startDurableCreation(project, params, { inject: async () => { enter(); await gate; } });
    let cancelled: Promise<boolean> | undefined;
    try {
      await Promise.race([entered, started.done.then(() => { throw new Error('Creation ended before injection'); })]);
      cancelled = cancelDurableCreation(project, started.agentId);
    } finally {
      release();
    }
    await expect(cancelled).resolves.toBe(true);
    expect(await started.done).toBe('cancelled');
    expectCheckoutRemoved();
    expect(() => git('show-ref', '--verify', ref)).toThrow();
    expect(diskAgents()).toEqual([]);
  });

  it('holds a checkout with an ignored file', async () => {
    const ignored = () => path.join(checkout, 'ignored.cache');
    await failAfterAdd(() => { fs.writeFileSync(ignored(), 'ignored local work'); });
    expect(fs.readFileSync(ignored(), 'utf8')).toBe('ignored local work');
    expectHeld();
  });

  it('holds a checkout whose branch tip moved', async () => {
    await failAfterAdd(() => { git('-C', checkout, 'commit', '--allow-empty', '-qm', 'Local commit'); });
    expect(git('rev-parse', ref).trim()).not.toBe(start);
    expectHeld();
  });

  it('accepts an empty refs folder in the checkout registration', async () => {
    const captured = addCapturedCheckout(admin => fs.mkdirSync(path.join(admin, 'refs'), { recursive: true }));
    await removeCreatedCheckout(captured, () => {});
    expectCheckoutRemoved();
  });
});

describe('creation rollback when Git locations change after capture', () => {
  const rewrite = (file: string, content = fs.readFileSync(file, 'utf8')) => {
    fs.chmodSync(file, 0o600);
    fs.rmSync(file);
    fs.writeFileSync(file, content);
  };

  it.each([
    ['a nearer Git entry below the root', () => {
      select(path.join(project, 'nested'));
      return () => { fs.mkdirSync(path.join(project, '.git')); };
    }],
    ['a replaced project marker of a linked worktree', () => {
      linkedWorktree();
      return () => rewrite(path.join(project, '.git'));
    }],
    ['a replaced common pointer that resolves to the same place', () => {
      const { gitDir } = linkedWorktree();
      return () => rewrite(path.join(gitDir, 'commondir'), `${common}\n`);
    }],
    ['a replaced back pointer', () => {
      const { gitDir } = linkedWorktree();
      return () => rewrite(path.join(gitDir, 'gitdir'));
    }],
    ['a replaced marker of a separate Git directory', () => {
      separateGitDirectory();
      return () => rewrite(path.join(project, '.git'));
    }],
    ['a new common pointer in a separate Git directory', () => {
      separateGitDirectory();
      return () => fs.writeFileSync(path.join(common, 'commondir'), '.\n');
    }],
    ['a redirected work tree setting', () => {
      separateGitDirectory();
      return () => { git('config', 'core.worktree', path.join(root, 'elsewhere')); };
    }],
  ] as const)('refuses removal after %s', async (_description, arrange) => {
    const change = arrange();
    const captured = addCapturedCheckout();
    change();
    await expect(removeCreatedCheckout(captured, () => {})).rejects.toThrow(/could not be verified|not a trusted directory/);
    expect(fs.readFileSync(tracked(), 'utf8')).toBe('initial content\n');
    expect(fs.existsSync(path.join(common, 'worktrees', params.name, 'HEAD'))).toBe(true);
  });

  it('holds the checkout when the project marker is replaced during setup', async () => {
    linkedWorktree();
    await failAfterAdd(() => rewrite(path.join(project, '.git')));
    expectHeld();
  });

  it('holds an ordinary repository that names its own work tree', async () => {
    git('config', 'core.worktree', project);
    await failAfterAdd();
    expectHeld();
  });

  it('gives no evidence for a submodule-style Git directory', () => {
    const modules = path.join(root, 'super', '.git', 'modules');
    fs.mkdirSync(modules, { recursive: true });
    git('init', '-q', `--separate-git-dir=${path.join(modules, 'store')}`);
    expect(pinProject()).toBeUndefined();
  });
});

describe('creation rollback Git isolation', () => {
  it('gives Git its own empty-file name for every configuration file it reads', async () => {
    const captured = addCapturedCheckout();
    execCalls.length = 0;
    await removeCreatedCheckout(captured, () => {});
    expectCheckoutRemoved();
    expect(os.devNull).toBe('\\\\.\\nul');
    expect(execCalls.length).toBeGreaterThan(0);
    for (const call of execCalls) {
      const [, args, options] = call as [string, string[], { env: NodeJS.ProcessEnv }];
      expect(options.env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
      expect(args).toEqual(expect.arrayContaining(['core.attributesFile=/dev/null', 'core.excludesFile=/dev/null']));
    }
  });
});

// Removal compares the files with the committed bytes, so converted line endings are never taken as unchanged.
describe('creation rollback with global line-ending conversion', () => {
  it('holds the converted checkout for an explicit retry', async () => {
    git('config', '--unset', 'core.autocrlf');
    git('config', '--global', 'core.autocrlf', 'true');
    await failAfterAdd();
    expect(fs.readFileSync(tracked(), 'utf8')).toBe('initial content\r\n');
    expectHeld();
  });
});
