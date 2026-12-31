import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import { watch } from 'fs';

// In-memory filesystem plus a scriptable git, so the helper cascade (#2224)
// can be exercised against dirty, unpushed, unmerged and broken worktrees.
const files = new Map<string, string>();
const dirs = new Set<string>();
const gitLinks = new Map<string, string>();
const gitBackLinks = new Map<string, string>();
const inodes = new Map<string, bigint>();
const openFiles = new Map<number, string>();
let nextFd = 1;

// The final identity check reads both directions of the worktree link
// synchronously. Expose the same files as the earlier async inspection.
function gitPointer(file: string): string | undefined {
  return gitLinks.get(file) ?? gitBackLinks.get(file);
}

function storageStat(file: string) {
  const link = gitPointer(file);
  if (link === undefined && !dirs.has(file)) return undefined;
  if (!inodes.has(file)) inodes.set(file, BigInt(inodes.size + 1));
  return {
    dev: 1n, ino: inodes.get(file)!, birthtimeNs: 1n, ctimeNs: 1n, mtimeNs: 1n,
    size: BigInt(Buffer.byteLength(link ?? '')),
    isDirectory: () => link === undefined,
    isFile: () => link !== undefined,
    isSymbolicLink: () => false,
  };
}

interface FakeRepo {
  branch: string;
  dirty: number;
  /** Commits on no remote. */
  unpushed: number;
  /** Commits on no other local branch; defaults to `unpushed`. */
  localOnly?: number;
  /** Commits not in the base branch. */
  unmerged: number;
  /** Simulate `git merge-tree --write-tree` failure code (e.g. 129 on old git). */
  mergeTreeErrorCode?: number;
  /** Git commands starting with this fail in this repo. */
  failOn?: string;
}
const repoByWorktree = new Map<string, FakeRepo>();
const repoByBranch = new Map<string, FakeRepo>();
const branches = new Set<string>();
const rmFailures = new Set<string>();
/** Runs before a `git branch -d/-D` answers: after the worktree went, before disposeAgent re-reads. */
const hooks = { beforeBranchDelete: null as null | (() => Promise<void>) };
let remoteConfigured = true;
let baseBranch: string | null = 'main';
let showRefBroken = false;
let remoteFetched = true;
let probeError: string | null = null;
const gitCalls: Array<{ args: string[]; cwd: string }> = [];
const START_SHA = 'a'.repeat(40);
const MOVED_SHA = 'b'.repeat(40);
const movedBranches = new Set<string>();

function exitError(code: number, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function repoForRefs(args: string[]): FakeRepo | undefined {
  for (const arg of args) {
    if (arg.startsWith('refs/heads/')) {
      const repo = repoByBranch.get(arg.slice('refs/heads/'.length));
      if (repo) return repo;
    }
  }
  return undefined;
}

function gitOutput(args: string[], cwd: string): string {
  const cmd = args.join(' ');
  const repo = repoByWorktree.get(cwd) ?? repoForRefs(args);
  if (repo?.failOn && cmd.startsWith(repo.failOn)) throw exitError(128, `fatal: simulated failure of git ${repo.failOn}`);
  if (cmd.startsWith('show-ref --verify --quiet refs/heads/')) {
    if (showRefBroken) throw exitError(128, 'fatal: not a git repository');
    const name = cmd.slice('show-ref --verify --quiet refs/heads/'.length);
    if (name === baseBranch || branches.has(name)) return '';
    throw exitError(1, '');
  }
  if (cmd.startsWith('rev-parse --verify --quiet refs/heads/')) {
    // An owned branch's tip (#2226): unmoved unless a test moves it.
    const rawName = args[3].slice('refs/heads/'.length).replace(/\^\{commit\}$/, '');
    if (branches.has(rawName) || rawName === baseBranch) return `${movedBranches.has(rawName) ? MOVED_SHA : START_SHA}\n`;
    throw exitError(1, '');
  }
  if (cmd.startsWith('rev-parse --verify --quiet refs/remotes/')) {
    const rawName = args[3].slice('refs/remotes/'.length).replace(/\^\{commit\}$/, '');
    if (remoteConfigured && remoteFetched && baseBranch && rawName === `origin/${baseBranch}`) return `${START_SHA}\n`;
    throw exitError(1, '');
  }
  if (cmd.startsWith('rev-parse --verify --quiet HEAD')) {
    if (!repo) throw exitError(1, '');
    return `${START_SHA}\n`;
  }
  if (cmd.startsWith('rev-parse --verify --quiet ') && args[3]?.endsWith('^{tree}')) {
    return `${'e'.repeat(40)}\n`;
  }
  if (cmd.startsWith('rev-parse --verify --quiet ') && args[3]?.endsWith('^{commit}')) {
    return `${START_SHA}\n`;
  }
  if (cmd.startsWith('rev-parse --verify')) {
    if (args[2] === baseBranch) return 'abc\n';
    throw exitError(128, 'unknown revision');
  }
  if (cmd.startsWith('symbolic-ref --quiet refs/remotes/')) {
    if (remoteConfigured && remoteFetched && baseBranch && args[2] === 'refs/remotes/origin/HEAD') {
      return `refs/remotes/origin/${baseBranch}\n`;
    }
    throw exitError(1, '');
  }
  if (cmd.startsWith('merge-tree --write-tree')) {
    if (repo?.mergeTreeErrorCode) throw exitError(repo.mergeTreeErrorCode, `error: unknown option 'write-tree'`);
    throw exitError(1, '');
  }
  if (cmd.startsWith('log ')) {
    return '';
  }
  if (cmd === 'rev-parse --git-common-dir') return '.git\n';
  if (cmd === 'rev-parse --show-toplevel') return cwd + '\n';
  if (cmd === 'rev-parse --absolute-git-dir' || cmd === 'rev-parse --path-format=absolute --git-common-dir') return path.join(cwd, '.git') + '\n';
  if (cmd === 'worktree list --porcelain -z') {
    const record = (dir: string, branch: string) => `worktree ${dir}\0HEAD ${START_SHA}\0branch refs/heads/${branch}\0\0`;
    let output = record(cwd, 'main');
    for (const [folder, linked] of repoByWorktree) {
      const admin = path.join(cwd, '.git', 'worktrees', path.basename(folder));
      if (gitBackLinks.get(path.join(admin, 'gitdir')) === path.join(folder, '.git') + '\n') {
        output += record(folder, linked.branch);
      }
    }
    return output;
  }
  if (cmd.startsWith('branch -D') || cmd.startsWith('branch -d')) {
    branches.delete(args[args.length - 1]);
    return '';
  }
  if (cmd === 'remote') return remoteConfigured ? 'origin\n' : '';
  if (cmd.startsWith('for-each-ref')) return remoteFetched ? 'refs/remotes/origin/main\n' : '';
  if (cmd === 'rev-parse --is-inside-work-tree') {
    if (probeError) throw exitError(128, probeError);
    return 'true\n';
  }
  if (cmd === 'symbolic-ref --quiet HEAD') {
    if (!repo) throw exitError(1, '');
    return `refs/heads/${repo.branch}\n`;
  }
  if (!repo) return '';
  if (cmd === 'status --porcelain --untracked-files=normal') return Array.from({ length: repo.dirty }, (_, i) => ` M file${i}.ts`).join('\n');
  if (args[0] === 'rev-list' && args[1] === '--count') {
    if (args.includes('--remotes')) return `${repo.unpushed}\n`;
    if (args.includes('--branches')) return `${repo.localOnly ?? repo.unpushed}\n`;
    return `${repo.unmerged}\n`;
  }
  return '';
}

vi.mock('child_process', () => ({
  exec: vi.fn((_cmd: string, _opts: unknown, cb: (...args: unknown[]) => void) => { cb(null, ''); return {}; }),
  execFile: vi.fn((_f: string, args: string[], opts: { cwd: string }, cb: (...args: unknown[]) => void) => {
    gitCalls.push({ args, cwd: opts.cwd });
    const hook = args[0] === 'branch' ? hooks.beforeBranchDelete : null;
    if (hook) {
      hooks.beforeBranchDelete = null;
      void hook().then(() => {
        try { cb(null, gitOutput(args, opts.cwd)); } catch (err) { cb(err, ''); }
      });
      return {};
    }
    let out: string;
    try {
      out = gitOutput(args, opts.cwd);
    } catch (err) {
      cb(err, '', (err as Error).message);
      return {};
    }
    cb(null, out);
    return {};
  }),
}));

vi.mock('./free-agent-settings');
vi.mock('fs', async () => ({
  promises: await import('fs/promises'),
  constants: (await vi.importActual<typeof import('fs')>('fs')).constants,
  watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })),
  lstatSync: vi.fn((file: string) => storageStat(file)),
  realpathSync: { native: (file: string) => file },
  openSync: (file: string) => {
    if (gitPointer(file) === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const fd = nextFd++;
    openFiles.set(fd, file);
    return fd;
  },
  fstatSync: (fd: number) => storageStat(openFiles.get(fd)!),
  readSync: (fd: number, buffer: Buffer) => Buffer.from(gitPointer(openFiles.get(fd)!)!).copy(buffer),
  closeSync: (fd: number) => { openFiles.delete(fd); },
}));

// Before the final identity check, verification reads through the confined reader.
vi.mock('./read-only-worktree-file', () => ({
  readOnlyWorktreeFile: async (root: string, rel: string) => {
    const target = gitBackLinks.get(path.join(root, rel));
    return target ? { state: 'ok', bytes: Buffer.from(target) } : { state: 'missing' };
  },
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

vi.mock('fs/promises', async () => {
  const { withAtomicFsPromises } = await import('../../../test/atomic-fs-mock');
  return withAtomicFsPromises({
    lstat: vi.fn(async (file: string) => {
      const stat = storageStat(file);
      if (stat) return stat;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }),
    realpath: vi.fn(async (file: string) => file),
    readFile: vi.fn(async (p: string) => {
      const data = files.get(String(p));
      if (data === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return data;
    }),
    writeFile: vi.fn(async (p: string, data: string) => { files.set(String(p), String(data)); }),
    rename: vi.fn(async (src: string, dest: string) => {
      const data = files.get(String(src));
      if (data !== undefined) files.set(String(dest), data);
      files.delete(String(src));
    }),
    stat: vi.fn(async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
    copyFile: vi.fn(async () => undefined),
    appendFile: vi.fn(async () => undefined),
    mkdir: vi.fn(async () => undefined),
    rm: vi.fn(async (p: string) => {
      if (rmFailures.has(String(p))) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      dirs.delete(String(p));
      gitLinks.delete(path.join(String(p), '.git'));
    }),
    readdir: vi.fn(async () => []),
    unlink: vi.fn(async () => undefined),
  });
});

vi.mock('./fs-utils', () => ({
  pathExists: vi.fn(async (p: string) => files.has(String(p)) || dirs.has(String(p)) || gitLinks.has(String(p))),
}));

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./git-service', () => ({ isInsideGitRepo: vi.fn(async () => true) }));
vi.mock('./agent-settings-service', () => ({
  readProjectAgentDefaults: vi.fn(async () => ({})),
}));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn() }));
const contextCheck = vi.hoisted(() => vi.fn());
const auditCalls = vi.hoisted(() => [] as unknown[][]);
vi.mock('./settings-audit', async (importOriginal) => ({
  ...await importOriginal<typeof import('./settings-audit')>(),
  auditChanges: async (...args: unknown[]) => { auditCalls.push(args); },
}));
vi.mock('./context-window', () => ({ contextWindowCheck: contextCheck }));
vi.mock('./chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));
/** Folders moved to the Trash, in order. The real move is covered in agent-folder-removal.git.test.ts. */
const trashed = vi.hoisted(() => [] as string[]);
vi.mock('./agent-folder-removal', async importOriginal => ({
  ...await importOriginal<typeof import('./agent-folder-removal')>(),
  removeAgentFolder: async (_gitRoot: string, folder: string, { authorize }: { authorize: () => void }) => {
    authorize();
    trashed.push(folder);
    if (rmFailures.has(folder)) throw new Error('The folder could not be moved.');
    dirs.delete(folder);
    gitLinks.delete(path.join(folder, '.git'));
    return { link: false, worktree: true, keptNote: '' };
  },
}));
/** Project paths the project store lists (#2511). */
const registeredProjects: string[] = [];
vi.mock('./project-store', () => ({
  list: vi.fn(async () => registeredProjects.map((p, i) => ({ id: `proj_${i}`, name: path.basename(p), path: p }))),
}));

import {
  clearAgentConfigCache,
  deleteDurable,
  deleteUnregister,
  disposeHelper,
  setDeletionCleanup,
  flushAllAgentConfigs,
  getDisposeChecks,
  getDurableConfig,
  getWorktreeStatus,
  helperCreationBlock,
  listDurable,
  initializeDurableProject,
  listHelpers,
  normalizeHelperFields,
  onAgentConfigChanged,
  renameDurable,
  resolveHelpersForDelete,
  setHelperStartFields,
  setOrchestrationConfig,
  setHelperHandoff,
  transferHelperParent,
  updateDurable,
  updateDurableConfig,
} from './agent-config';
import { _resetHelperAutoStateForTesting, commitAutoDecision, reservationSummary, reservedLoad, reserveAutoDecision, settleAutoDecision } from './helper-auto-state';
import { assertProviderSelection, noteProviderSelection } from './agent-transition';
import { withHandoffControlAuthority } from './handoff-control-authority';
import type { DurableAgentConfig } from '../../shared/types';
import { delivered } from './managed-agents/delivery-records';
import {
  _resetGrantRequestsForTesting, listGrantRequests, onGrantRequestsChanged, recordGrantRequest,
} from './grant-requests';

const PROJECT_PATH = path.resolve('helpers-project');
const CONFIG_PATH = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
const OTHER_PROJECT_PATH = path.resolve('helpers-other-project');
const OTHER_CONFIG_PATH = path.join(OTHER_PROJECT_PATH, '.clubhouse', 'agents.json');
const DISPOSED_AT = '2026-10-18T01:00:00.000Z';

function worktree(name: string, projectPath = PROJECT_PATH): string {
  return path.join(projectPath, '.clubhouse', 'agents', name);
}

function agent(id: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return { id, name: id, color: 'blue', createdAt: '2026-10-18T00:00:00.000Z', ...extra };
}

/** An agent with a worktree and branch whose git state is `repo`. */
function withWorktree(id: string, repo: Partial<FakeRepo> = {}, extra: Partial<DurableAgentConfig> = {}, projectPath = PROJECT_PATH): DurableAgentConfig {
  const wt = worktree(id, projectPath);
  const branch = `${id}/standby`;
  const gitDir = path.join(projectPath, '.git', 'worktrees', id);
  // Both paths must be reachable through real directories. The storage check
  // walks the project and the Git metadata from their respective roots.
  for (const leaf of [wt, gitDir]) {
    for (let dir = leaf; ; dir = path.dirname(dir)) {
      dirs.add(dir);
      if (dir === path.dirname(dir)) break;
    }
  }
  gitLinks.set(path.join(wt, '.git'), `gitdir: ${gitDir}\n`);
  gitBackLinks.set(path.join(gitDir, 'gitdir'), `${path.join(wt, '.git')}\n`);
  gitBackLinks.set(path.join(gitDir, 'commondir'), '../..\n');
  branches.add(branch);
  const fake: FakeRepo = { branch, dirty: 0, unpushed: 0, unmerged: 0, ...repo };
  repoByWorktree.set(wt, fake);
  repoByBranch.set(branch, fake);
  return agent(id, { worktreePath: wt, branch, ...extra });
}

function seed(agents: DurableAgentConfig[], configPath = CONFIG_PATH): void {
  files.set(configPath, JSON.stringify(agents, null, 2));
}

function disk(configPath = CONFIG_PATH): DurableAgentConfig[] {
  return JSON.parse(files.get(configPath) ?? '[]') as DurableAgentConfig[];
}

function onDisk(id: string): DurableAgentConfig | undefined {
  return disk().find((a) => a.id === id);
}

function worktreeRemovals(): string[] {
  return [...trashed];
}

beforeEach(() => {
  clearAgentConfigCache();
  files.clear();
  dirs.clear();
  gitLinks.clear();
  gitBackLinks.clear();
  inodes.clear();
  openFiles.clear();
  repoByWorktree.clear();
  repoByBranch.clear();
  branches.clear();
  rmFailures.clear();
  hooks.beforeBranchDelete = null;
  movedBranches.clear();
  remoteConfigured = true;
  baseBranch = 'main';
  showRefBroken = false;
  remoteFetched = true;
  probeError = null;
  gitCalls.length = 0;
  trashed.length = 0;
  registeredProjects.length = 0;
});

afterEach(() => {
  _resetGrantRequestsForTesting();
});

describe('grant requests when an agent leaves', () => {
  function request(agentId: string) {
    const result = recordGrantRequest(agentId, {
      kind: 'grant', agentId, agentName: agentId, projectPath: PROJECT_PATH,
      actions: ['settings.app.write'], where: 'the app',
    });
    if (!result.ok) throw new Error('Grant request was not recorded');
    return result.request;
  }

  it.each(['delete', 'unregister', 'dispose'] as const)('%s withdraws requests only for that agent and notifies subscribers', async (mode) => {
    seed([
      agent('durable_parent'),
      withWorktree('durable_helper', {}, { parentAgentId: 'durable_parent' }),
      agent('durable_other'),
    ]);
    const mine = request('durable_helper');
    const other = request('durable_other');
    const changed = vi.fn();
    onGrantRequestsChanged(changed);

    if (mode === 'delete') await deleteDurable(PROJECT_PATH, 'durable_helper');
    else if (mode === 'unregister') expect(await deleteUnregister(PROJECT_PATH, 'durable_helper')).toMatchObject({ ok: true });
    else expect(await disposeHelper(PROJECT_PATH, 'durable_helper')).toMatchObject({ ok: true });

    expect(listGrantRequests()).toEqual([other]);
    expect(changed).toHaveBeenCalledExactlyOnceWith({
      kind: 'closed', requestIds: [mine.requestId], reason: 'withdrawn',
    });
  });

  it('keeps requests when disposal is refused or deletion fails', async () => {
    seed([withWorktree('durable_helper', { dirty: 1 }, { parentAgentId: 'durable_parent' })]);
    const mine = request('durable_helper');
    const changed = vi.fn();
    onGrantRequestsChanged(changed);

    expect(await disposeHelper(PROJECT_PATH, 'durable_helper')).toMatchObject({ ok: false });
    rmFailures.add(worktree('durable_helper'));
    await expect(deleteDurable(PROJECT_PATH, 'durable_helper')).rejects.toThrow();

    expect(listGrantRequests()).toEqual([mine]);
    expect(changed).not.toHaveBeenCalled();
  });
});

describe('helper fields round-trip', () => {
  it('keeps parentAgentId, disposable and disposedAt across a restart and other writes', async () => {
    seed([
      agent('durable_1_orch'),
      agent('durable_2_help', { parentAgentId: 'durable_1_orch', disposable: true }),
      agent('durable_3_gone', { parentAgentId: 'durable_1_orch', disposable: true, disposedAt: DISPOSED_AT }),
    ]);

    await listDurable(PROJECT_PATH);
    await renameDurable(PROJECT_PATH, 'durable_2_help', 'renamed');
    await updateDurableConfig(PROJECT_PATH, 'durable_2_help', { model: 'opus' });
    await flushAllAgentConfigs();

    clearAgentConfigCache();
    const reloaded = await listDurable(PROJECT_PATH);
    expect(reloaded.find((a) => a.id === 'durable_2_help')).toMatchObject({
      name: 'renamed', model: 'opus', parentAgentId: 'durable_1_orch', disposable: true,
    });
    expect(reloaded.find((a) => a.id === 'durable_3_gone')).toMatchObject({
      parentAgentId: 'durable_1_orch', disposedAt: DISPOSED_AT,
    });
    expect(onDisk('durable_2_help')).toMatchObject({ parentAgentId: 'durable_1_orch', disposable: true });
  });

  it('keeps unknown fields on rows it rewrites', async () => {
    seed([agent('durable_1_a', { futureField: 'kept' } as Partial<DurableAgentConfig>)]);
    await renameDurable(PROJECT_PATH, 'durable_1_a', 'renamed');
    await flushAllAgentConfigs();
    expect(onDisk('durable_1_a')).toMatchObject({ name: 'renamed', futureField: 'kept' });
  });
});

describe('helper handoff (#2229)', () => {
  beforeEach(() => {
    seed([
      agent('durable_1_orch'),
      agent('durable_2_help', { parentAgentId: 'durable_1_orch', disposable: true }),
      agent('durable_3_other'),
      agent('durable_4_gone', { parentAgentId: 'durable_1_orch', disposedAt: DISPOSED_AT }),
    ]);
  });

  it('persists on the helper across a restart and other writes', async () => {
    const record = await setHelperHandoff(PROJECT_PATH, 'durable_2_help', 'durable_1_orch', { how: 'merged', note: 'PR #12' });
    expect(record).toMatchObject({ how: 'merged', note: 'PR #12' });
    expect(Number.isNaN(Date.parse(record.at))).toBe(false);

    await updateDurableConfig(PROJECT_PATH, 'durable_2_help', { model: 'opus' });
    await flushAllAgentConfigs();
    clearAgentConfigCache();
    const reloaded = (await listDurable(PROJECT_PATH)).find((a) => a.id === 'durable_2_help');
    expect(reloaded).toMatchObject({ handoff: record, parentAgentId: 'durable_1_orch', model: 'opus' });
    expect(reloaded?.disposedAt).toBeUndefined();
    expect(onDisk('durable_2_help')?.handoff).toEqual(record);
  });

  it('only for a live helper of the caller', async () => {
    await expect(setHelperHandoff(PROJECT_PATH, 'durable_3_other', 'durable_1_orch', { how: 'pushed', note: '' }))
      .rejects.toThrow(/Not a helper/);
    await expect(setHelperHandoff(PROJECT_PATH, 'durable_2_help', 'durable_3_other', { how: 'pushed', note: '' }))
      .rejects.toThrow(/Not a helper/);
    await expect(setHelperHandoff(PROJECT_PATH, 'durable_4_gone', 'durable_1_orch', { how: 'pushed', note: '' }))
      .rejects.toThrow(/already deleted/);
    await expect(setHelperHandoff(PROJECT_PATH, 'durable_2_help', 'durable_1_orch', { how: 'emailed' as 'pushed', note: '' }))
      .rejects.toThrow(/Unknown handoff/);
    await expect(setHelperHandoff(PROJECT_PATH, 'durable_2_help', 'durable_1_orch', { how: 'merged', note: '', landingCommit: '--exec=bad' }))
      .rejects.toThrow(/Invalid landingCommit/);
    await expect(setHelperHandoff(PROJECT_PATH, 'durable_2_help', 'durable_1_orch', { how: 'merged', note: '', landingCommit: 'main' }))
      .rejects.toThrow(/Invalid landingCommit/);
    await expect(setHelperHandoff(PROJECT_PATH, 'durable_2_help', 'durable_1_orch', { how: 'merged', note: '', landingCommit: 'abc' }))
      .rejects.toThrow(/Invalid landingCommit/);
    expect(onDisk('durable_2_help')?.handoff).toBeUndefined();

    const withLanding = await setHelperHandoff(PROJECT_PATH, 'durable_2_help', 'durable_1_orch', {
      how: 'merged', note: 'squash PR #12', landingCommit: 'ABCDEF1234',
    });
    expect(withLanding).toMatchObject({ how: 'merged', note: 'squash PR #12', landingCommit: 'abcdef1234' });
  });

  it('is dropped when malformed and when the helper is released', async () => {
    const rows = [
      agent('durable_1_orch'),
      agent('durable_2_help', { parentAgentId: 'durable_1_orch', handoff: { how: 'teleported', note: 1 } as unknown as DurableAgentConfig['handoff'] }),
      agent('durable_3_bad_sha', { parentAgentId: 'durable_1_orch', handoff: { how: 'merged', note: '', at: DISPOSED_AT, landingCommit: '--bad' } }),
      agent('durable_4_bad_head', { parentAgentId: 'durable_1_orch', handoff: { how: 'merged', note: '', at: DISPOSED_AT, headSha: 'not-a-sha' } }),
    ];
    expect(normalizeHelperFields(rows)).toBe(3);
    expect(rows[1]).not.toHaveProperty('handoff');
    expect(rows[2]).not.toHaveProperty('handoff');
    expect(rows[3]).not.toHaveProperty('handoff');

    await setHelperHandoff(PROJECT_PATH, 'durable_2_help', 'durable_1_orch', { how: 'copied', note: '' });
    await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'keep');
    expect((await listDurable(PROJECT_PATH)).find((a) => a.id === 'durable_2_help')).not.toHaveProperty('handoff');
  });
});

describe('old configs', () => {
  it('loads agents without helper fields unchanged and does not rewrite the file', async () => {
    const old = [agent('durable_1_a', { worktreePath: worktree('a'), branch: 'a/standby' }), agent('durable_2_b')];
    seed(old);
    const before = files.get(CONFIG_PATH);

    const loaded = await listDurable(PROJECT_PATH);
    await flushAllAgentConfigs();

    expect(loaded).toEqual(old);
    for (const a of loaded) {
      expect(a).not.toHaveProperty('parentAgentId');
      expect(a).not.toHaveProperty('disposable');
      expect(a).not.toHaveProperty('disposedAt');
    }
    expect(files.get(CONFIG_PATH)).toBe(before);
    expect(await listHelpers(PROJECT_PATH, 'durable_1_a')).toEqual([]);
  });

  it('repairs self-parenting, cycles, malformed values and live orphans during verified initialization', async () => {
    seed([
      agent('durable_1_self', { parentAgentId: 'durable_1_self' }),
      agent('durable_2_x', { parentAgentId: 'durable_3_y' }),
      agent('durable_3_y', { parentAgentId: 'durable_2_x' }),
      agent('durable_4_orphan', { parentAgentId: 'durable_9_missing', disposable: true }),
      agent('durable_5_disposed', { parentAgentId: 'durable_9_missing', disposedAt: DISPOSED_AT }),
      agent('durable_6_bad', { parentAgentId: 42, disposable: 'yes', disposedAt: '' } as unknown as Partial<DurableAgentConfig>),
    ]);

    await initializeDurableProject(PROJECT_PATH);
    const loaded = await listDurable(PROJECT_PATH);
    const byId = new Map(loaded.map((a) => [a.id, a]));

    expect(byId.get('durable_1_self')).not.toHaveProperty('parentAgentId');
    // Exactly one link of the two-agent cycle is broken.
    const cycleLinks = [byId.get('durable_2_x')?.parentAgentId, byId.get('durable_3_y')?.parentAgentId].filter(Boolean);
    expect(cycleLinks).toHaveLength(1);
    expect(byId.get('durable_4_orphan')).not.toHaveProperty('parentAgentId');
    expect(byId.get('durable_4_orphan')).not.toHaveProperty('disposable');
    // A disposed helper keeps its link for history.
    expect(byId.get('durable_5_disposed')?.parentAgentId).toBe('durable_9_missing');
    expect(byId.get('durable_6_bad')).toEqual(agent('durable_6_bad'));
    // The repair is persisted.
    expect(disk().find((a) => a.id === 'durable_1_self')).not.toHaveProperty('parentAgentId');
  });

  it('normalizeHelperFields leaves valid links alone', () => {
    const agents = [agent('durable_1_a'), agent('durable_2_b', { parentAgentId: 'durable_1_a', disposable: true })];
    expect(normalizeHelperFields(agents)).toBe(0);
    expect(agents[1]).toMatchObject({ parentAgentId: 'durable_1_a', disposable: true });
  });

  it('normalizeHelperFields keeps one index of the agents, however many helpers there are', () => {
    let idReads = 0;
    const count = 400;
    const agents = Array.from({ length: count }, (_, i) => {
      const id = `durable_${i}_a`;
      const row = agent(id, i > 0 ? { parentAgentId: 'durable_0_a' } : {});
      return Object.defineProperty(row, 'id', { enumerable: true, get: () => { idReads++; return id; } });
    });
    expect(normalizeHelperFields(agents)).toBe(0);
    expect(idReads).toBeLessThan(count * 10);
  });

  it('normalizeHelperFields sees a link it already cleared when it checks the next one', () => {
    const agents = [
      agent('durable_1_x', { parentAgentId: 'durable_3_z' }),
      agent('durable_2_y', { parentAgentId: 'durable_1_x' }),
      agent('durable_3_z', { parentAgentId: 'durable_2_y' }),
      agent('durable_4_w', { parentAgentId: 'durable_3_z' }),
    ];
    // Clearing the first link breaks the loop, so the rest stay.
    expect(normalizeHelperFields(agents)).toBe(1);
    expect(agents.map((a) => a.parentAgentId)).toEqual([undefined, 'durable_1_x', 'durable_2_y', 'durable_3_z']);
  });

  it('moves a helper with its parent when the parent ID is reassigned', async () => {
    seed([agent('durable_1_shared')], OTHER_CONFIG_PATH);
    await initializeDurableProject(OTHER_PROJECT_PATH);

    seed([agent('durable_1_shared'), agent('durable_2_help', { parentAgentId: 'durable_1_shared' })]);
    await initializeDurableProject(PROJECT_PATH);
    const loaded = await listDurable(PROJECT_PATH);
    const parent = loaded.find((a) => a.name === 'durable_1_shared');
    expect(parent?.id).not.toBe('durable_1_shared');
    expect(loaded.find((a) => a.id === 'durable_2_help')?.parentAgentId).toBe(parent?.id);
  });
});

describe('helper links', () => {
  beforeEach(() => {
    seed([agent('durable_1_a'), agent('durable_2_b'), agent('durable_3_c'), agent('durable_4_d', { disposedAt: DISPOSED_AT })]);
  });

  it('lists a helper, and releasing it drops its link', async () => {
    seed([agent('durable_1_a'), agent('durable_2_b', { parentAgentId: 'durable_1_a', disposable: true })]);
    expect((await listHelpers(PROJECT_PATH, 'durable_1_a')).map((a) => a.id)).toEqual(['durable_2_b']);

    await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_a', 'keep');
    const released = (await listDurable(PROJECT_PATH)).find((a) => a.id === 'durable_2_b');
    expect(released).not.toHaveProperty('parentAgentId');
    expect(released).not.toHaveProperty('disposable');
  });

  it('notifies agent config listeners with the project path (#2225)', async () => {
    const listener = vi.fn();
    const stop = onAgentConfigChanged(listener);
    await renameDurable(PROJECT_PATH, 'durable_2_b', 'Renamed');
    expect(listener).toHaveBeenCalledWith(PROJECT_PATH);
    stop();
    listener.mockClear();
    await renameDurable(PROJECT_PATH, 'durable_2_b', 'Renamed again');
    expect(listener).not.toHaveBeenCalled();
  });

  it('notifies listeners when the agents.json watcher sees an external edit (#2225)', async () => {
    await listDurable(PROJECT_PATH); // loads the cache and starts the watcher
    const call = vi.mocked(watch).mock.calls.filter((c) => c[0] === path.join(PROJECT_PATH, '.clubhouse')).at(-1);
    expect(call).toBeDefined();
    const watcherCallback = call![1] as unknown as (eventType: string, filename: string) => void;
    const listener = vi.fn();
    const stop = onAgentConfigChanged(listener);

    // Another process makes durable_2_b a helper of durable_1_a.
    seed([agent('durable_1_a'), agent('durable_2_b', { parentAgentId: 'durable_1_a' }), agent('durable_3_c'), agent('durable_4_d', { disposedAt: DISPOSED_AT })]);
    watcherCallback('change', 'other-file.json');
    expect(listener).not.toHaveBeenCalled();
    watcherCallback('change', 'agents.json');
    expect(listener).toHaveBeenCalledWith(PROJECT_PATH);
    // The listener reads the edit, not the stale cache.
    expect((await getDurableConfig(PROJECT_PATH, 'durable_2_b'))?.parentAgentId).toBe('durable_1_a');
    stop();
  });

  describe('moving a helper to another manager', () => {
    const move = (helperId: string, from: string, to: string) => transferHelperParent(PROJECT_PATH, helperId, {
      expectedParentId: from, newParentId: to, newParentProjectPath: PROJECT_PATH,
    });
    beforeEach(() => {
      seed([
        agent('durable_1_a'), agent('durable_2_b', { parentAgentId: 'durable_1_a' }), agent('durable_3_c', { parentAgentId: 'durable_2_b' }),
        agent('durable_4_d', { parentAgentId: 'durable_3_c' }), agent('durable_5_gone', { disposedAt: DISPOSED_AT }),
      ]);
    });

    it('refuses the helper itself', async () => {
      await expect(move('durable_2_b', 'durable_1_a', 'durable_2_b')).rejects.toThrow(/own parent/);
    });

    it('refuses its own helpers, direct and further down', async () => {
      await expect(move('durable_2_b', 'durable_1_a', 'durable_3_c')).rejects.toThrow(/cycle/);
      await expect(move('durable_2_b', 'durable_1_a', 'durable_4_d')).rejects.toThrow(/cycle/);
      expect((await getDurableConfig(PROJECT_PATH, 'durable_2_b'))?.parentAgentId).toBe('durable_1_a');
    });

    it('refuses unknown and deleted agents', async () => {
      await expect(move('durable_2_b', 'durable_1_a', 'durable_9_missing')).rejects.toThrow(/not found/);
      await expect(move('durable_9_missing', 'durable_1_a', 'durable_1_a')).rejects.toThrow(/not found/);
      await expect(move('durable_2_b', 'durable_1_a', 'durable_5_gone')).rejects.toThrow(/disposed/);
    });
  });

  it('lists every helper below an agent with recursive', async () => {
    seed([agent('durable_1_a'), agent('durable_2_b', { parentAgentId: 'durable_1_a' }), agent('durable_3_c', { parentAgentId: 'durable_2_b' })]);
    expect((await listHelpers(PROJECT_PATH, 'durable_1_a', { recursive: true })).map((a) => a.id))
      .toEqual(['durable_2_b', 'durable_3_c']);
  });
});

describe('start_helper fields (#2227)', () => {
  beforeEach(() => {
    seed([agent('durable_1_orch'), agent('durable_2_help', { parentAgentId: 'durable_1_orch', disposable: true })]);
  });

  it('sets and clears the pending task and the requested access independently', async () => {
    await setHelperStartFields(PROJECT_PATH, 'durable_2_help', { pendingTask: 'Fix it', requestedAccess: 'standard' });
    await flushAllAgentConfigs();
    expect(onDisk('durable_2_help')).toMatchObject({ pendingTask: 'Fix it', requestedAccess: 'standard' });

    await setHelperStartFields(PROJECT_PATH, 'durable_2_help', { pendingTask: null });
    await flushAllAgentConfigs();
    expect(onDisk('durable_2_help')).not.toHaveProperty('pendingTask');
    expect(onDisk('durable_2_help')?.requestedAccess).toBe('standard');
  });

  it('keeps helper requestedAccess in sync with canonical saved access across save, readback and restart-equivalent reload (#5260)', async () => {
    seed([
      agent('durable_1_orch'),
      agent('durable_2_help', {
        parentAgentId: 'durable_1_orch',
        disposable: true,
        access: 'auto',
        freeAgentMode: true,
        requestedAccess: 'auto',
        sandbox: 'workspace-write',
      }),
    ]);

    // Person raises helper Access to Full access (preserving retained explicit sandbox).
    await updateDurableConfig(PROJECT_PATH, 'durable_2_help', { access: 'full_access' });
    await flushAllAgentConfigs();
    expect(await getDurableConfig(PROJECT_PATH, 'durable_2_help')).toMatchObject({
      access: 'full_access',
      freeAgentMode: true,
      requestedAccess: 'bypass',
      sandbox: 'workspace-write',
    });

    // Restart-equivalent cold read from disk preserves the synced canonical state.
    clearAgentConfigCache();
    expect(await getDurableConfig(PROJECT_PATH, 'durable_2_help', { forLaunch: true })).toMatchObject({
      access: 'full_access',
      freeAgentMode: true,
      requestedAccess: 'bypass',
      sandbox: 'workspace-write',
    });

    // Person lowers helper Access to Auto-accept edits, then Plan.
    await updateDurableConfig(PROJECT_PATH, 'durable_2_help', { access: 'auto_edit' });
    await flushAllAgentConfigs();
    clearAgentConfigCache();
    const afterAutoEdit = await getDurableConfig(PROJECT_PATH, 'durable_2_help', { forLaunch: true });
    expect(afterAutoEdit).toMatchObject({ access: 'auto_edit', requestedAccess: 'auto_edit', sandbox: 'workspace-write' });
    expect(afterAutoEdit?.freeAgentMode).toBeUndefined();

    await updateDurableConfig(PROJECT_PATH, 'durable_2_help', { access: 'plan' });
    await flushAllAgentConfigs();
    clearAgentConfigCache();
    const afterPlan = await getDurableConfig(PROJECT_PATH, 'durable_2_help', { forLaunch: true });
    expect(afterPlan).toMatchObject({ access: 'plan', requestedAccess: 'plan', sandbox: 'workspace-write' });
    expect(afterPlan?.freeAgentMode).toBeUndefined();

    // Re-saving Full access on a pre-#5260 diverged record heals stale requestedAccess.
    seed([
      agent('durable_1_orch'),
      agent('durable_2_help', {
        parentAgentId: 'durable_1_orch',
        disposable: true,
        access: 'full_access',
        freeAgentMode: true,
        requestedAccess: 'auto',
      }),
    ]);
    clearAgentConfigCache();
    await updateDurableConfig(PROJECT_PATH, 'durable_2_help', { access: 'full_access' });
    await flushAllAgentConfigs();
    clearAgentConfigCache();
    expect(await getDurableConfig(PROJECT_PATH, 'durable_2_help', { forLaunch: true })).toMatchObject({
      access: 'full_access',
      freeAgentMode: true,
      requestedAccess: 'bypass',
    });

    // Absence control: editing Access on a non-helper does not synthesize requestedAccess.
    await updateDurableConfig(PROJECT_PATH, 'durable_1_orch', { access: 'full_access' });
    await flushAllAgentConfigs();
    clearAgentConfigCache();
    const nonHelper = await getDurableConfig(PROJECT_PATH, 'durable_1_orch', { forLaunch: true });
    expect(nonHelper).toMatchObject({ access: 'full_access', freeAgentMode: true });
    expect(nonHelper).not.toHaveProperty('requestedAccess');
  });

  it('records a start\'s context outcome on its routing, only when it has one (#2671)', async () => {
    await initializeDurableProject(PROJECT_PATH);
    const entry = (await listDurable(PROJECT_PATH)).find((a) => a.id === 'durable_2_help')!;
    await setHelperStartFields(PROJECT_PATH, 'durable_2_help', { routingContext: 'reset' });
    expect((await listDurable(PROJECT_PATH)).find((a) => a.id === 'durable_2_help')).not.toHaveProperty('routing');
    entry.routing = { context: { status: 'none' } } as never;
    await setHelperStartFields(PROJECT_PATH, 'durable_2_help', { routingContext: 'reset' });
    expect((await listDurable(PROJECT_PATH)).find((a) => a.id === 'durable_2_help')!.routing?.context.status).toBe('reset');
  });

  it('a released helper loses its effort and routing too: an ordinary agent has no way to see or clear them (#2671)', async () => {
    await initializeDurableProject(PROJECT_PATH);
    const entry = (await listDurable(PROJECT_PATH)).find((a) => a.id === 'durable_2_help')!;
    entry.effort = 'high';
    entry.routing = { context: { status: 'none' } } as never;
    await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'keep');
    const released = (await listDurable(PROJECT_PATH)).find((a) => a.id === 'durable_2_help');
    expect(released).not.toHaveProperty('effort');
    expect(released).not.toHaveProperty('routing');
  });

  it('clears both when the parent is deleted and its helpers are kept', async () => {
    await setHelperStartFields(PROJECT_PATH, 'durable_2_help', { pendingTask: 'Fix it', requestedAccess: 'auto' });
    await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'keep');
    const released = (await listDurable(PROJECT_PATH)).find((a) => a.id === 'durable_2_help');
    expect(released).not.toHaveProperty('parentAgentId');
    expect(released).not.toHaveProperty('pendingTask');
    expect(released).not.toHaveProperty('requestedAccess');
  });

  it('applies reroute on wake: switches CLI/model/effort, preserves worktree/branch/identity, clears stale resume id on CLI change', async () => {
    seed([
      agent('durable_1_orch'),
      agent('durable_2_help', {
        parentAgentId: 'durable_1_orch',
        disposable: true,
        orchestrator: 'codex-cli',
        model: 'gpt-6.1-sol',
        effort: 'high',
        branch: 'helper/branch',
        worktreePath: '/tmp/wt/helper',
        lastSessionId: 'codex-sess-1',
        contextWindow: '1m',
        sessionHistory: [{ sessionId: 'codex-sess-1', startedAt: '2026-12-06T00:00:00.000Z', lastActiveAt: '2026-12-06T00:05:00.000Z' }],
      }),
    ]);
    await setHelperStartFields(PROJECT_PATH, 'durable_2_help', {
      reroute: {
        orchestrator: 'claude-code',
        model: 'opus',
        effort: 'high',
        routing: {
          mode: 'auto',
          balanced: true,
          decidedAt: '2026-12-06T01:00:00.000Z',
          policyVersion: 4,
          requested: { provider: 'auto', model: null, effort: null, difficulty: 'hard' },
          resolved: { provider: 'claude-code', model: 'opus', effort: 'high', difficulty: 'hard' },
          source: { provider: 'auto', model: 'builtin_mapping', effort: 'builtin_mapping' },
          reason: 'rerouted_on_wake',
          fallback: 'candidate_skipped',
          context: { status: 'none' },
        },
      },
    });
    await flushAllAgentConfigs();
    const updated = onDisk('durable_2_help')!;
    expect(updated).toMatchObject({
      id: 'durable_2_help',
      name: 'durable_2_help',
      branch: 'helper/branch',
      worktreePath: '/tmp/wt/helper',
      parentAgentId: 'durable_1_orch',
      orchestrator: 'claude-code',
      model: 'opus',
      effort: 'high',
      routing: { mode: 'auto', reason: 'rerouted_on_wake', resolved: { provider: 'claude-code', model: 'opus' } },
    });
    expect(updated).not.toHaveProperty('lastSessionId');
    expect(updated).not.toHaveProperty('contextWindow');
    expect(updated.contextWindowNotice).toContain('another CLI');
    expect(updated.sessionHistory?.[0]?.orchestrator).toBe('codex-cli');
  });

  it('keeps lastSessionId when reroute stays on the same CLI and only updates model/effort', async () => {
    seed([
      agent('durable_1_orch'),
      agent('durable_2_help', {
        parentAgentId: 'durable_1_orch',
        orchestrator: 'claude-code',
        model: 'sonnet',
        effort: 'medium',
        lastSessionId: 'claude-sess-1',
      }),
    ]);
    await setHelperStartFields(PROJECT_PATH, 'durable_2_help', {
      reroute: {
        orchestrator: 'claude-code',
        model: 'opus',
        effort: 'high',
        routing: {
          mode: 'auto',
          balanced: true,
          decidedAt: '2026-12-06T01:00:00.000Z',
          policyVersion: 4,
          requested: { provider: 'auto', model: null, effort: null, difficulty: 'hard' },
          resolved: { provider: 'claude-code', model: 'opus', effort: 'high', difficulty: 'hard' },
          source: { provider: 'auto', model: 'builtin_mapping', effort: 'builtin_mapping' },
          reason: 'rerouted_on_wake',
          fallback: 'none',
          context: { status: 'none' },
        },
      },
    });
    await flushAllAgentConfigs();
    const updated = onDisk('durable_2_help')!;
    expect(updated).toMatchObject({ orchestrator: 'claude-code', model: 'opus', effort: 'high', lastSessionId: 'claude-sess-1' });
  });

  it('leaves cache and selectedProviders untouched if writeAgents rejects during reroute', async () => {
    seed([
      agent('durable_1_orch'),
      agent('durable_2_help', {
        parentAgentId: 'durable_1_orch',
        orchestrator: 'codex-cli',
        model: 'gpt-6.1-sol',
        effort: 'high',
        lastSessionId: 'codex-sess-keep',
        contextWindow: '1m',
        routing: {
          mode: 'auto',
          balanced: true,
          decidedAt: '2026-12-06T00:00:00.000Z',
          policyVersion: 4,
          requested: { provider: 'auto', model: null, effort: null, difficulty: 'hard' },
          resolved: { provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', difficulty: 'hard' },
          source: { provider: 'auto', model: 'builtin_mapping', effort: 'builtin_mapping' },
          reason: 'lower_pressure',
          fallback: 'none',
          context: { status: 'none' },
        },
      }),
    ]);
    noteProviderSelection('durable_2_help', 'codex-cli');

    await expect(
      withHandoffControlAuthority(
        () => { throw new Error('simulated writeAgents rejection'); },
        () => setHelperStartFields(PROJECT_PATH, 'durable_2_help', {
          reroute: {
            orchestrator: 'claude-code',
            model: 'opus',
            effort: 'high',
            routing: {
              mode: 'auto',
              balanced: true,
              decidedAt: '2026-12-06T01:00:00.000Z',
              policyVersion: 4,
              requested: { provider: 'auto', model: null, effort: null, difficulty: 'hard' },
              resolved: { provider: 'claude-code', model: 'opus', effort: 'high', difficulty: 'hard' },
              source: { provider: 'auto', model: 'builtin_mapping', effort: 'builtin_mapping' },
              reason: 'rerouted_on_wake',
              fallback: 'candidate_skipped',
              context: { status: 'none' },
            },
          },
        }),
      ),
    ).rejects.toThrow('simulated writeAgents rejection');

    // Cache and selectedProviders must stay completely unchanged so fallback launch on codex-cli succeeds.
    const cached = await getDurableConfig(PROJECT_PATH, 'durable_2_help');
    expect(cached).toMatchObject({
      orchestrator: 'codex-cli',
      model: 'gpt-6.1-sol',
      effort: 'high',
      lastSessionId: 'codex-sess-keep',
      contextWindow: '1m',
      routing: { reason: 'lower_pressure', resolved: { provider: 'codex-cli' } },
    });
    expect(() => assertProviderSelection('durable_2_help', 'codex-cli')).not.toThrow();
  });

  it('enforces serialized setHelperStartFields guard against reparenting, release, disposal, task replacement, and concurrent edits (#5260)', async () => {
    seed([
      agent('durable_1_orch'),
      agent('durable_3_other'),
      agent('durable_2_help', {
        parentAgentId: 'durable_1_orch',
        disposable: true,
        pendingTask: 'Task A',
        orchestrator: 'claude-code',
        model: 'sonnet',
        effort: 'medium',
        access: 'auto',
      }),
    ]);

    // Mismatched expectedPendingTask refuses clear and preserves the stored task.
    await expect(setHelperStartFields(PROJECT_PATH, 'durable_2_help', {
      pendingTask: null,
      guard: { parentAgentId: 'durable_1_orch', expectedPendingTask: 'Stale task' },
    })).resolves.toBe(false);
    await flushAllAgentConfigs();
    expect(onDisk('durable_2_help')?.pendingTask).toBe('Task A');

    // Exact owner + task clear succeeds.
    await expect(setHelperStartFields(PROJECT_PATH, 'durable_2_help', {
      pendingTask: null,
      guard: { parentAgentId: 'durable_1_orch', expectedPendingTask: 'Task A' },
    })).resolves.toBe(true);
    await flushAllAgentConfigs();
    expect(onDisk('durable_2_help')).not.toHaveProperty('pendingTask');

    // A replacement task written before an old parent tries to restoreTask cannot be overwritten.
    await expect(setHelperStartFields(PROJECT_PATH, 'durable_2_help', {
      pendingTask: 'Task B',
      guard: { parentAgentId: 'durable_1_orch', expectedPendingTask: null },
    })).resolves.toBe(true);
    await expect(setHelperStartFields(PROJECT_PATH, 'durable_2_help', {
      pendingTask: 'Task A',
      guard: { parentAgentId: 'durable_1_orch', expectedPendingTask: null },
    })).resolves.toBe(false);
    await flushAllAgentConfigs();
    expect(onDisk('durable_2_help')?.pendingTask).toBe('Task B');

    // Reparenting blocks old parent from clearing or restoring pendingTask.
    await transferHelperParent(PROJECT_PATH, 'durable_2_help', {
      expectedParentId: 'durable_1_orch', newParentId: 'durable_3_other', newParentProjectPath: PROJECT_PATH,
    });
    await expect(setHelperStartFields(PROJECT_PATH, 'durable_2_help', {
      pendingTask: null,
      guard: { parentAgentId: 'durable_1_orch', expectedPendingTask: 'Task B' },
    })).resolves.toBe(false);
    await expect(setHelperStartFields(PROJECT_PATH, 'durable_2_help', {
      pendingTask: 'Old parent task',
      guard: { parentAgentId: 'durable_1_orch', expectedPendingTask: null },
    })).resolves.toBe(false);
    await flushAllAgentConfigs();
    expect(onDisk('durable_2_help')?.parentAgentId).toBe('durable_3_other');
    expect(onDisk('durable_2_help')?.pendingTask).toBe('Task B');

    // Releasing blocks old parent from mutating the released agent.
    await resolveHelpersForDelete(PROJECT_PATH, 'durable_3_other', 'keep');
    await expect(setHelperStartFields(PROJECT_PATH, 'durable_2_help', {
      pendingTask: 'Old parent task',
      guard: { parentAgentId: 'durable_3_other', expectedPendingTask: null },
    })).resolves.toBe(false);
    await flushAllAgentConfigs();
    expect(onDisk('durable_2_help')).not.toHaveProperty('pendingTask');

    // Disposed helper is rejected by parentAgentId guard even if parentAgentId is still stored.
    seed([
      agent('durable_1_orch'),
      agent('durable_2_help', {
        parentAgentId: 'durable_1_orch',
        disposedAt: DISPOSED_AT,
      }),
    ]);
    clearAgentConfigCache();
    await expect(setHelperStartFields(PROJECT_PATH, 'durable_2_help', {
      pendingTask: 'Should not write',
      guard: { parentAgentId: 'durable_1_orch', expectedPendingTask: null },
    })).resolves.toBe(false);
    await flushAllAgentConfigs();
    expect(onDisk('durable_2_help')).not.toHaveProperty('pendingTask');

    // guard.match sees a concurrent updateDurableConfig edit under withAgentActivity and aborts stale reroute.
    seed([
      agent('durable_1_orch'),
      agent('durable_2_help', {
        parentAgentId: 'durable_1_orch',
        orchestrator: 'codex-cli',
        model: 'gpt-6.1-sol',
        effort: 'medium',
        access: 'auto',
      }),
    ]);
    clearAgentConfigCache();
    await updateDurableConfig(PROJECT_PATH, 'durable_2_help', { sandbox: 'workspace-write', approvalPolicy: 'on-request' });
    await expect(setHelperStartFields(PROJECT_PATH, 'durable_2_help', {
      reroute: {
        orchestrator: 'antigravity-cli',
        model: null,
        effort: null,
        routing: {
          mode: 'auto',
          balanced: true,
          decidedAt: '2026-12-08T01:00:00.000Z',
          policyVersion: 4,
          requested: { provider: 'auto', model: null, effort: null, difficulty: 'medium' },
          resolved: { provider: 'antigravity-cli', model: null, effort: null, difficulty: 'medium' },
          source: { provider: 'auto', model: 'builtin_mapping', effort: 'builtin_mapping' },
          reason: 'rerouted_on_wake',
          fallback: 'none',
          context: { status: 'none' },
        },
      },
      guard: {
        parentAgentId: 'durable_1_orch',
        match: (row) => row.sandbox === undefined && row.approvalPolicy === undefined,
      },
    })).resolves.toBe(false);
    await flushAllAgentConfigs();
    expect(onDisk('durable_2_help')).toMatchObject({
      orchestrator: 'codex-cli',
      model: 'gpt-6.1-sol',
      effort: 'medium',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
    });
  });

  it('normalizeHelperFields drops malformed values', () => {
    const agents = [agent('durable_2_help', {
      parentAgentId: 'durable_1_orch',
      pendingTask: '' as string,
      requestedAccess: 'root' as unknown as DurableAgentConfig['requestedAccess'],
    }), agent('durable_1_orch')];
    expect(normalizeHelperFields(agents)).toBe(1);
    expect(agents[0]).not.toHaveProperty('pendingTask');
    expect(agents[0]).not.toHaveProperty('requestedAccess');
  });
});

describe('orchestration config (#2228)', () => {
  it('stores the policy fields across a restart and other writes, and clears them', async () => {
    seed([agent('durable_1_orch')]);
    await setOrchestrationConfig(PROJECT_PATH, 'durable_1_orch', { orchestrate: true, control: 'ask-before-start' });
    await updateDurableConfig(PROJECT_PATH, 'durable_1_orch', { model: 'opus' });
    await flushAllAgentConfigs();
    clearAgentConfigCache();
    expect((await listDurable(PROJECT_PATH))[0]).toMatchObject({
      model: 'opus', orchestration: { orchestrate: true, control: 'ask-before-start' },
    });

    await setOrchestrationConfig(PROJECT_PATH, 'durable_1_orch', undefined);
    await flushAllAgentConfigs();
    expect(onDisk('durable_1_orch')).not.toHaveProperty('orchestration');
  });

  it('is not written by updateDurableConfig', async () => {
    seed([agent('durable_1_orch')]);
    await updateDurableConfig(PROJECT_PATH, 'durable_1_orch', { orchestration: { orchestrate: true } } as never);
    expect((await listDurable(PROJECT_PATH))[0]).not.toHaveProperty('orchestration');
  });

  it('never writes a persona: a legacy one stays as it was for the switch to read (#2901)', async () => {
    seed([agent('durable_1_orch', { persona: 'orchestrator' })]);
    await updateDurableConfig(PROJECT_PATH, 'durable_1_orch', { persona: 'developer', model: 'opus' } as never);
    expect((await listDurable(PROJECT_PATH))[0]).toMatchObject({ persona: 'orchestrator', model: 'opus' });
    await updateDurableConfig(PROJECT_PATH, 'durable_1_orch', { persona: '' } as never);
    expect((await listDurable(PROJECT_PATH))[0].persona).toBe('orchestrator');
  });

  it('throws for an unknown agent', async () => {
    seed([]);
    await expect(setOrchestrationConfig(PROJECT_PATH, 'durable_9_missing', { orchestrate: true })).rejects.toThrow(/not found/);
  });
});

describe('delete cascade', () => {
  function seedFamily(helperRepos: Record<string, Partial<FakeRepo>>): void {
    seed([
      withWorktree('durable_1_orch'),
      ...Object.entries(helperRepos).map(([id, repo]) =>
        withWorktree(id, repo, { parentAgentId: 'durable_1_orch', disposable: true })),
    ]);
  }

  function branchDeletions(): string[] {
    return gitCalls.filter((c) => c.args[0] === 'branch' && (c.args[1] === '-D' || c.args[1] === '-d')).map((c) => c.args[c.args.length - 1]);
  }

  it('reports the dirty, unpushed and unmerged checks for a worktree', async () => {
    seedFamily({ durable_2_h: { dirty: 2, unpushed: 1, unmerged: 3 } });
    expect(await getDisposeChecks(PROJECT_PATH, 'durable_2_h')).toEqual({ dirty: 2, unpushed: 1, unmerged: 3, unmergedBase: 'origin/main' });
  });

  it('fails closed when git merge-tree --write-tree is unsupported or errors (#5883)', async () => {
    seedFamily({ durable_2_oldgit: { unpushed: 2, unmerged: 2, mergeTreeErrorCode: 129 } });
    const checks = await getDisposeChecks(PROJECT_PATH, 'durable_2_oldgit');
    expect(checks).toEqual({ dirty: 0, unpushed: 2, unmerged: 2, unmergedBase: 'origin/main' });
    expect(checks.landedProof).toBeUndefined();
    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose');
    expect(result.ok).toBe(false);
    expect(result.blocked?.map((b) => b.agentId)).toEqual(['durable_2_oldgit']);
  });

  it('delete: blocks on a dirty helper and changes nothing', async () => {
    seedFamily({ durable_2_dirty: { dirty: 1 }, durable_3_clean: {} });

    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose');

    expect(result.ok).toBe(false);
    expect(result.blocked).toEqual([
      { agentId: 'durable_2_dirty', name: 'durable_2_dirty', checks: { dirty: 1, unpushed: 0, unmerged: 0, unmergedBase: 'origin/main' } },
    ]);
    expect(worktreeRemovals()).toEqual([]);
    expect(branchDeletions()).toEqual([]);
    const helpers = await listHelpers(PROJECT_PATH, 'durable_1_orch');
    expect(helpers.map((a) => a.id)).toEqual(['durable_2_dirty', 'durable_3_clean']);
    expect(helpers.every((a) => !a.disposedAt && a.worktreePath)).toBe(true);
  });

  it('delete: blocks on an unpushed helper', async () => {
    seedFamily({ durable_2_unpushed: { unpushed: 2, unmerged: 2 } });
    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose');
    expect(result.ok).toBe(false);
    expect(result.blocked?.map((b) => b.agentId)).toEqual(['durable_2_unpushed']);
    expect(worktreeRemovals()).toEqual([]);
  });

  it('delete: allows a pushed helper whose work is not merged, and reports the unmerged count', async () => {
    seedFamily({ durable_2_pushed: { unpushed: 0, unmerged: 3 } });
    expect(await getDisposeChecks(PROJECT_PATH, 'durable_2_pushed')).toEqual({ dirty: 0, unpushed: 0, unmerged: 3, unmergedBase: 'origin/main' });

    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose');

    expect(result).toMatchObject({ ok: true, helperIds: ['durable_2_pushed'] });
    expect(branchDeletions()).toEqual(['durable_2_pushed/standby']);
  });

  it('B1: a missing worktree folder still checks the branch, and blocks on its unpushed commits', async () => {
    seedFamily({ durable_2_h: { unpushed: 2, unmerged: 2 } });
    dirs.delete(worktree('durable_2_h'));
    gitLinks.delete(path.join(worktree('durable_2_h'), '.git'));

    // The counts stay; the registration it cannot remove also blocks.
    expect(await getDisposeChecks(PROJECT_PATH, 'durable_2_h')).toEqual({
      dirty: 0, unpushed: 2, unmerged: 2, unmergedBase: 'origin/main',
      error: expect.stringContaining('missing worktree registration'),
    });
    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose');

    expect(result.ok).toBe(false);
    expect(result.blocked?.map((b) => b.agentId)).toEqual(['durable_2_h']);
    expect(branchDeletions()).toEqual([]);
    // The branch was checked from the project, not the missing folder.
    expect(gitCalls.some((c) => c.cwd === PROJECT_PATH && c.args.includes('refs/heads/durable_2_h/standby') && c.args[0] === 'rev-list')).toBe(true);
  });

  it('B1: a missing worktree folder and branch leave nothing to lose once registration is gone', async () => {
    seed([
      withWorktree('durable_1_orch'),
      withWorktree('durable_2_h', {}, {
        parentAgentId: 'durable_1_orch', disposable: true, branchOwned: true, branchStartSha: START_SHA,
      }),
    ]);
    const admin = path.join(PROJECT_PATH, '.git', 'worktrees', 'durable_2_h');
    dirs.delete(worktree('durable_2_h'));
    gitLinks.delete(path.join(worktree('durable_2_h'), '.git'));
    dirs.delete(admin);
    gitBackLinks.delete(path.join(admin, 'gitdir'));
    gitBackLinks.delete(path.join(admin, 'commondir'));
    branches.delete('durable_2_h/standby');

    expect(await getDisposeChecks(PROJECT_PATH, 'durable_2_h')).toEqual({ dirty: 0, unpushed: 0, unmerged: 0 });
    expect(await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose')).toMatchObject({ ok: true, helperIds: ['durable_2_h'] });
    await flushAllAgentConfigs();
    const disposed = onDisk('durable_2_h');
    expect(disposed?.disposedAt).toEqual(expect.any(String));
    expect(disposed).not.toHaveProperty('worktreePath');
    expect(disposed?.parentAgentId).toBe('durable_1_orch');
    expect(worktreeRemovals()).toEqual([]);
    expect(branchDeletions()).toEqual([]);
  });

  it.each([false, true])('B1: a legacy registration without provenance blocks every helper before any effect (force: %s)', async force => {
    seedFamily({ durable_2_clean: {}, durable_3_h: {} });
    dirs.delete(worktree('durable_3_h'));
    gitLinks.delete(path.join(worktree('durable_3_h'), '.git'));
    branches.delete('durable_3_h/standby');
    const before = disk();
    const error = expect.stringContaining('missing worktree registration');

    expect(await getDisposeChecks(PROJECT_PATH, 'durable_3_h')).toEqual({ dirty: 0, unpushed: 0, unmerged: 0, error });
    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose', { force });

    expect(result).toMatchObject({ ok: false, blocked: [{ agentId: 'durable_3_h', checks: { error } }] });
    expect(result.helperIds).toBeUndefined();
    expect(result.failed).toBeUndefined();
    await flushAllAgentConfigs();
    expect(disk()).toEqual(before);
    expect(worktreeRemovals()).toEqual([]);
    expect(branchDeletions()).toEqual([]);
  });

  it('a project git says is not a repository has nothing to lose', async () => {
    seedFamily({ durable_2_h: {} });
    dirs.delete(worktree('durable_2_h'));
    probeError = 'fatal: not a git repository (or any of the parent directories): .git';
    expect(await getDisposeChecks(PROJECT_PATH, 'durable_2_h')).toEqual({ dirty: 0, unpushed: 0, unmerged: 0 });
  });

  it('any other failure of the repository probe blocks', async () => {
    seedFamily({ durable_2_h: {} });
    dirs.delete(worktree('durable_2_h'));
    probeError = 'fatal: detected dubious ownership in repository /private/host/path';
    const checks = await getDisposeChecks(PROJECT_PATH, 'durable_2_h');
    expect(checks.error).toBe("Clubhouse couldn't check the helper folder or its Git history");
    expect((await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose')).ok).toBe(false);
  });

  it('blocks when the remote was never fetched', async () => {
    remoteFetched = false;
    seedFamily({ durable_2_h: { unpushed: 4210 } });
    expect((await getDisposeChecks(PROJECT_PATH, 'durable_2_h')).error).toMatch(/never been fetched/);
  });

  it('blocks a worktree folder with an unrelated Git link, even forced', async () => {
    seedFamily({ durable_2_h: {} });
    const wt = worktree('durable_2_h');
    gitLinks.set(path.join(wt, '.git'), `gitdir: ${path.join(OTHER_PROJECT_PATH, '.git')}\n`);
    const checks = await getDisposeChecks(PROJECT_PATH, 'durable_2_h');
    expect(checks.error).toContain('The folder’s Git link does not match a worktree of the project');
    expect((await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose', { force: true })).ok).toBe(false);
    expect(worktreeRemovals()).toEqual([]);
    expect(dirs.has(wt)).toBe(true);
  });

  it('B2: with no remote and no main or master, blocks on commits found on no other branch', async () => {
    remoteConfigured = false;
    baseBranch = null;
    seedFamily({ durable_2_h: { unpushed: 5, localOnly: 2, unmerged: 9 } });

    const checks = await getDisposeChecks(PROJECT_PATH, 'durable_2_h');

    // The unmerged count falls back to the orchestrator's branch.
    expect(checks).toEqual({ dirty: 0, unpushed: 2, unmerged: 9, unmergedBase: 'durable_1_orch/standby' });
    const revList = gitCalls.find((c) => c.args[0] === 'rev-list' && c.args.includes('--branches'));
    expect(revList?.args).toEqual([
      'rev-list', '--count', 'refs/heads/durable_2_h/standby', 'HEAD', '--not', '--exclude=durable_2_h/standby', '--branches',
    ]);
    expect((await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose')).ok).toBe(false);
    expect(branchDeletions()).toEqual([]);
  });

  it('B2: with no remote, work saved on another branch can be deleted', async () => {
    remoteConfigured = false;
    baseBranch = null;
    seedFamily({ durable_2_h: { unpushed: 5, localOnly: 0, unmerged: 0 } });
    expect(await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose')).toMatchObject({ ok: true });
  });

  it('reports unmerged as unknown when no base branch can be found', async () => {
    baseBranch = null;
    seed([agent('durable_1_orch'), withWorktree('durable_2_h', {}, { parentAgentId: 'durable_1_orch' })]);
    expect(await getDisposeChecks(PROJECT_PATH, 'durable_2_h')).toEqual({ dirty: 0, unpushed: 0, unmerged: null });
  });

  it.each([
    ['git status', 'status'],
    ['git remote', 'remote'],
    ['git rev-list', 'rev-list'],
  ])('B3: a failing %s blocks with the reason', async (_label, failOn) => {
    seedFamily({ durable_2_h: { failOn } });

    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose');

    expect(result.ok).toBe(false);
    expect(result.blocked?.[0].checks.error).toBe("Clubhouse couldn't check the helper folder or its Git history");
    expect(worktreeRemovals()).toEqual([]);
    expect(branchDeletions()).toEqual([]);
  });

  it('force overrides work at risk but never a check that couldn\'t run (#2228)', async () => {
    seedFamily({ durable_2_dirty: { dirty: 1 }, durable_3_broken: { failOn: 'status' } });

    for (const dryRun of [true, false]) {
      const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose', { force: true, dryRun });
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/even with force/);
      expect(result.blocked?.map((b) => b.agentId)).toEqual(['durable_3_broken']);
    }
    expect(worktreeRemovals()).toEqual([]);
    expect(branchDeletions()).toEqual([]);

    // With every check able to run, force does dispose work at risk.
    seedFamily({ durable_2_dirty: { dirty: 1 } });
    clearAgentConfigCache();
    expect(await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose', { force: true })).toMatchObject({ ok: true });
  });

  it('B3: a branch lookup that fails (not a missing branch) blocks', async () => {
    seedFamily({ durable_2_h: {} });
    showRefBroken = true;
    const checks = await getDisposeChecks(PROJECT_PATH, 'durable_2_h');
    expect(checks.error).toBe("Clubhouse couldn't check the helper folder or its Git history");
  });

  it('B4: a helper another Clubhouse instance is still creating is never deleted, even forced', async () => {
    seed([
      withWorktree('durable_1_orch'),
      withWorktree('durable_2_new', {}, {
        parentAgentId: 'durable_1_orch',
        // Owned by a live process with a fresh heartbeat, so recovery leaves it alone (#2226).
        creation: { state: 'creating', startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), owner: { pid: process.ppid, instanceId: 'other-window' } },
      }),
    ]);
    expect(helperCreationBlock((await listDurable(PROJECT_PATH))[1])).toMatch(/being created/);

    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose');
    expect(result.ok).toBe(false);
    expect(result.blocked?.[0].checks.error).toMatch(/being created/);

    expect(await disposeHelper(PROJECT_PATH, 'durable_2_new', { force: true })).toMatchObject({ ok: false });
    // Nor through the cascade (orchestrate turn-off with force, #2228).
    const forced = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose', { force: true });
    expect(forced.ok).toBe(false);
    expect(forced.blocked?.[0].checks.error).toMatch(/being created/);
    expect(worktreeRemovals()).toEqual([]);
    expect((await listDurable(PROJECT_PATH)).find((a) => a.id === 'durable_2_new')?.disposedAt).toBeUndefined();
  });

  it('deletes an owned helper branch only while it is unmoved (#2226)', async () => {
    seed([
      withWorktree('durable_1_orch'),
      withWorktree('durable_2_owned', {}, { parentAgentId: 'durable_1_orch', branchOwned: true, branchStartSha: START_SHA }),
      withWorktree('durable_3_moved', {}, { parentAgentId: 'durable_1_orch', branchOwned: true, branchStartSha: START_SHA }),
      withWorktree('durable_4_theirs', {}, { parentAgentId: 'durable_1_orch', branchOwned: false }),
    ]);
    movedBranches.add('durable_3_moved/standby');

    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose');

    expect(result).toMatchObject({ ok: true, helperIds: ['durable_2_owned', 'durable_3_moved', 'durable_4_theirs'] });
    // Only the unmoved owned branch goes, with -D after the tip check; the folders all go first.
    expect(branchDeletions()).toEqual(['durable_2_owned/standby']);
    expect(gitCalls.map((c) => c.args)).toContainEqual(['branch', '-D', '--', 'durable_2_owned/standby']);
    expect(worktreeRemovals()).toHaveLength(3);
  });

  it('reports exactly which helpers were deleted when one fails part way', async () => {
    seedFamily({ durable_2_ok: {}, durable_3_busy: {}, durable_4_ok: {} });
    rmFailures.add(worktree('durable_3_busy'));

    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose');
    await flushAllAgentConfigs();

    expect(result.ok).toBe(false);
    expect(result.helperIds).toEqual(['durable_2_ok', 'durable_4_ok']);
    expect(result.failed).toEqual([
      { agentId: 'durable_3_busy', name: 'durable_3_busy', reason: 'The folder could not be moved.' },
    ]);
    expect(onDisk('durable_2_ok')?.disposedAt).toEqual(expect.any(String));
    expect(onDisk('durable_4_ok')?.disposedAt).toEqual(expect.any(String));
    // The failed helper keeps its row, worktree path and branch.
    expect(onDisk('durable_3_busy')).not.toHaveProperty('disposedAt');
    expect(onDisk('durable_3_busy')?.worktreePath).toBe(worktree('durable_3_busy'));
    expect(branchDeletions()).not.toContain('durable_3_busy/standby');
  });

  it('delete: a dry run reports without changing anything', async () => {
    seedFamily({ durable_2_clean: {} });
    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose', { dryRun: true });
    expect(result).toMatchObject({ ok: true, helperIds: ['durable_2_clean'] });
    expect(worktreeRemovals()).toEqual([]);
    expect((await listHelpers(PROJECT_PATH, 'durable_1_orch')).map((a) => a.id)).toEqual(['durable_2_clean']);
  });

  it('delete: removes clean helpers worktrees, helpers of helpers too, and keeps their rows', async () => {
    seed([
      withWorktree('durable_1_orch'),
      withWorktree('durable_2_h', {}, {
        parentAgentId: 'durable_1_orch',
        sessionHistory: [{ sessionId: 's1', startedAt: 'a', lastActiveAt: 'b' }],
      }),
      withWorktree('durable_3_nested', {}, { parentAgentId: 'durable_2_h' }),
    ]);

    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose');
    await flushAllAgentConfigs();

    expect(result).toMatchObject({ ok: true, helperIds: ['durable_2_h', 'durable_3_nested'] });
    expect(worktreeRemovals()).toEqual([worktree('durable_2_h'), worktree('durable_3_nested')]);
    for (const id of ['durable_2_h', 'durable_3_nested']) {
      const row = onDisk(id);
      expect(row?.disposedAt).toEqual(expect.any(String));
      expect(row).not.toHaveProperty('worktreePath');
    }
    expect(onDisk('durable_2_h')?.sessionHistory).toHaveLength(1);
    expect(onDisk('durable_2_h')?.parentAgentId).toBe('durable_1_orch');

    // The orchestrator delete that follows leaves the disposed rows in place.
    await deleteDurable(PROJECT_PATH, 'durable_1_orch');
    await flushAllAgentConfigs();
    expect(disk().map((a) => a.id)).toEqual(['durable_2_h', 'durable_3_nested']);
  });

  it('keep: releases dirty and unpushed helpers as ordinary agents without touching worktrees', async () => {
    seedFamily({ durable_2_dirty: { dirty: 3 }, durable_3_unpushed: { unpushed: 1, unmerged: 1 } });
    // A passive inventory must not be required to create the mutation baseline.
    await listDurable(PROJECT_PATH);

    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'keep');
    await deleteDurable(PROJECT_PATH, 'durable_1_orch');
    await flushAllAgentConfigs();

    expect(result).toMatchObject({ ok: true, helperIds: ['durable_2_dirty', 'durable_3_unpushed'] });
    expect(worktreeRemovals()).toEqual([worktree('durable_1_orch')]);
    for (const id of ['durable_2_dirty', 'durable_3_unpushed']) {
      const row = onDisk(id);
      expect(row?.worktreePath).toBe(worktree(id));
      expect(row).not.toHaveProperty('parentAgentId');
      expect(row).not.toHaveProperty('disposable');
      expect(row).not.toHaveProperty('disposedAt');
    }
  });

  it('keep: refuses corrupt primary storage instead of releasing helpers from a backup', async () => {
    seedFamily({ durable_2_dirty: { dirty: 3 } });
    const backup = files.get(CONFIG_PATH)!;
    files.set(`${CONFIG_PATH}.bak`, backup);
    files.set(CONFIG_PATH, '{corrupt primary');
    await expect(resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'keep')).rejects.toThrow('Cannot verify');
    expect(files.get(CONFIG_PATH)).toBe('{corrupt primary');
    expect(files.get(`${CONFIG_PATH}.bak`)).toBe(backup);
    expect(worktreeRemovals()).toEqual([]);
  });

  it('keep: a helper keeps its own helpers attached', async () => {
    seed([
      agent('durable_1_orch'),
      agent('durable_2_h', { parentAgentId: 'durable_1_orch' }),
      agent('durable_3_nested', { parentAgentId: 'durable_2_h' }),
    ]);
    await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'keep');
    expect((await listHelpers(PROJECT_PATH, 'durable_2_h')).map((a) => a.id)).toEqual(['durable_3_nested']);
  });

  it('a delete without a choice never leaves a helper pointing at a deleted parent', async () => {
    seed([
      agent('durable_1_orch'),
      agent('durable_2_h', { parentAgentId: 'durable_1_orch', disposable: true }),
      agent('durable_3_gone', { parentAgentId: 'durable_1_orch', disposedAt: DISPOSED_AT }),
      agent('durable_4_orch'),
      agent('durable_5_h', { parentAgentId: 'durable_4_orch' }),
    ]);

    await deleteDurable(PROJECT_PATH, 'durable_1_orch');
    await deleteUnregister(PROJECT_PATH, 'durable_4_orch');
    const agents = await listDurable(PROJECT_PATH);

    expect(agents.find((a) => a.id === 'durable_2_h')).not.toHaveProperty('parentAgentId');
    expect(agents.find((a) => a.id === 'durable_5_h')).not.toHaveProperty('parentAgentId');
    expect(agents.find((a) => a.id === 'durable_3_gone')?.parentAgentId).toBe('durable_1_orch');
  });

  describe('an Auto reservation ends with the helper (#2887)', () => {
    // A count that hasn't seen any of these rows: only a confirmed end may release.
    const unseen = { live: new Set<string>(), notRunning: new Set<string>() };
    const hold = (helperId: string, started = true) => {
      reserveAutoDecision(`d-${helperId}`, { provider: 'claude-code', key: 'claude-code:default' });
      commitAutoDecision(`d-${helperId}`, helperId);
      if (started) settleAutoDecision(`d-${helperId}`, 'started');
    };
    beforeEach(() => { _resetHelperAutoStateForTesting(); });

    it('a disposal through the shared path releases it before any count, however it was asked for', async () => {
      seedFamily({ durable_2_h: {} });
      hold('durable_2_h');
      expect(reservedLoad(unseen)).toEqual({ 'claude-code': 1 });
      // The same call the UI and the MCP tool make, with nothing after it.
      expect(await disposeHelper(PROJECT_PATH, 'durable_2_h')).toMatchObject({ ok: true });
      expect(reservationSummary().held).toBe(0);
      expect(reservedLoad(unseen)).toEqual({});
    });

    it('a disposal frees what the helper\'s managed sessions kept: it never starts again (D79)', async () => {
      seedFamily({ durable_2_h: {} });
      delivered.set('durable_2_h', { fingerprint: 'f', deliveredAt: 't', parts: {}, order: [] });
      expect(await disposeHelper(PROJECT_PATH, 'durable_2_h')).toMatchObject({ ok: true });
      expect(delivered.has('durable_2_h')).toBe(false);
    });

    it('a disposal ends the helper’s connections once it is saved, in a cascade too, and never for one that was refused (#4598)', async () => {
      const saved: unknown[] = [];
      const undo = setDeletionCleanup(async (id) => { saved.push([id, (await getDurableConfig(PROJECT_PATH, id))?.disposedAt]); });
      try {
        seedFamily({ durable_2_h: {}, durable_3_a: {}, durable_4_b: {}, durable_5_dirty: { dirty: 1 } });
        expect(await disposeHelper(PROJECT_PATH, 'durable_5_dirty')).toMatchObject({ ok: false });
        expect(saved).toEqual([]);
        expect(await disposeHelper(PROJECT_PATH, 'durable_2_h')).toMatchObject({ ok: true });
        expect(saved).toEqual([['durable_2_h', expect.any(String)]]);
        expect(await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose', { force: true })).toMatchObject({ ok: true });
        expect(saved.map((entry) => (entry as string[])[0]).sort()).toEqual(['durable_2_h', 'durable_3_a', 'durable_4_b', 'durable_5_dirty']);
      } finally { undo(); }
    });

    it('a helper stays deleted when its connections could not be ended (#4598)', async () => {
      const undo = setDeletionCleanup(async () => { throw new Error('ENOSPC'); });
      try {
        seedFamily({ durable_2_h: {} });
        expect(await disposeHelper(PROJECT_PATH, 'durable_2_h')).toMatchObject({ ok: true, message: 'Deleted. Its folder is in the Trash.' });
        expect((await getDurableConfig(PROJECT_PATH, 'durable_2_h'))?.disposedAt).toEqual(expect.any(String));
      } finally { undo(); }
    });

    it('a cascade disposal releases each helper it deleted', async () => {
      seedFamily({ durable_2_a: {}, durable_3_b: {} });
      hold('durable_2_a');
      hold('durable_3_b', false);
      expect(await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose')).toMatchObject({ ok: true });
      expect(reservationSummary().held).toBe(0);
    });

    it('a refused disposal releases nothing', async () => {
      seedFamily({ durable_2_dirty: { dirty: 1 } });
      hold('durable_2_dirty');
      expect(await disposeHelper(PROJECT_PATH, 'durable_2_dirty')).toMatchObject({ ok: false });
      expect(reservedLoad(unseen)).toEqual({ 'claude-code': 1 });
    });

    it('a helper deleted, removed from the list, or released to an ordinary agent releases it', async () => {
      seed([
        agent('durable_1_orch'),
        agent('durable_2_h', { parentAgentId: 'durable_1_orch' }),
        agent('durable_3_orch'),
        agent('durable_4_h', { parentAgentId: 'durable_3_orch' }),
        agent('durable_5_h', { parentAgentId: 'durable_3_orch' }),
        agent('durable_6_h', { parentAgentId: 'durable_3_orch' }),
      ]);
      for (const id of ['durable_2_h', 'durable_4_h', 'durable_5_h', 'durable_6_h']) hold(id);
      await deleteDurable(PROJECT_PATH, 'durable_2_h');
      expect(reservationSummary().held).toBe(3);
      await deleteUnregister(PROJECT_PATH, 'durable_5_h');
      expect(reservationSummary().held).toBe(2);
      // Its parent deleted: the helper stays as an ordinary agent, and isn't Auto's load.
      await deleteDurable(PROJECT_PATH, 'durable_3_orch');
      expect(reservationSummary().held).toBe(0);
    });

    it('a helper moved to another parent is still a helper, and keeps it', async () => {
      seed([agent('durable_1_a'), agent('durable_2_b'), agent('durable_3_h', { parentAgentId: 'durable_1_a' })]);
      hold('durable_3_h');
      await transferHelperParent(PROJECT_PATH, 'durable_3_h', {
        expectedParentId: 'durable_1_a', newParentId: 'durable_2_b', newParentProjectPath: PROJECT_PATH,
      });
      expect(reservationSummary().held).toBe(1);
    });
  });

  it('disposeHelper honours the checks unless forced', async () => {
    seedFamily({ durable_2_dirty: { dirty: 1 } });
    expect(await disposeHelper(PROJECT_PATH, 'durable_2_dirty')).toMatchObject({ ok: false, checks: { dirty: 1 } });
    expect(worktreeRemovals()).toEqual([]);
    expect(await disposeHelper(PROJECT_PATH, 'durable_2_dirty', { force: true })).toMatchObject({ ok: true });
    expect(worktreeRemovals()).toEqual([worktree('durable_2_dirty')]);
  });

  it('disposeHelper: force never overrides a check that could not run (#2229)', async () => {
    seedFamily({ durable_2_broken: { dirty: 1, failOn: 'rev-list' } });
    const result = await disposeHelper(PROJECT_PATH, 'durable_2_broken', { force: true });
    expect(result).toMatchObject({ ok: false, checks: { error: expect.stringMatching(/couldn't check/) } });
    expect(worktreeRemovals()).toEqual([]);
    expect(branchDeletions()).toEqual([]);
    await flushAllAgentConfigs();
    expect(onDisk('durable_2_broken')?.disposedAt).toBeUndefined();
  });

  it('disposeHelper removes the worktree folder and local branch, never a remote branch (#2229)', async () => {
    seedFamily({ durable_2_done: { unmerged: 2 } });
    expect(await disposeHelper(PROJECT_PATH, 'durable_2_done')).toMatchObject({ ok: true, checks: { unmerged: 2 } });
    expect(worktreeRemovals()).toEqual([worktree('durable_2_done')]);
    expect(branchDeletions()).toEqual(['durable_2_done/standby']);
    expect(gitCalls.some((c) => c.args[0] === 'push')).toBe(false);
    await flushAllAgentConfigs();
    expect(onDisk('durable_2_done')).toMatchObject({ parentAgentId: 'durable_1_orch', disposedAt: expect.any(String) });
    expect(onDisk('durable_2_done')).not.toHaveProperty('worktreePath');
  });

  it('disposeHelper with expectedParentId refuses a helper released or moved meanwhile (#2229)', async () => {
    seedFamily({ durable_2_h: {} });
    await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'keep');
    expect(await disposeHelper(PROJECT_PATH, 'durable_2_h', { force: true, expectedParentId: 'durable_1_orch' }))
      .toMatchObject({ ok: false, message: expect.stringMatching(/no longer a helper/) });
    expect(worktreeRemovals()).toEqual([]);
    expect(branchDeletions()).toEqual([]);
    expect((await listDurable(PROJECT_PATH)).find((a) => a.id === 'durable_2_h')?.disposedAt).toBeUndefined();

    expect(await disposeHelper(PROJECT_PATH, 'durable_1_orch', { expectedParentId: 'durable_2_h' }))
      .toMatchObject({ ok: false });
    expect(worktreeRemovals()).toEqual([]);
  });

  it('a helper released while git ran is not marked deleted, and its worktreePath is cleared (#2229)', async () => {
    seedFamily({ durable_2_h: {} });
    hooks.beforeBranchDelete = async () => { await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'keep'); };

    const result = await disposeHelper(PROJECT_PATH, 'durable_2_h', { expectedParentId: 'durable_1_orch' });

    expect(result).toMatchObject({ ok: false, worktreeRemoved: true, message: expect.stringMatching(/worktree folder was already removed/) });
    expect(worktreeRemovals()).toEqual([worktree('durable_2_h')]);
    await flushAllAgentConfigs();
    const row = onDisk('durable_2_h');
    expect(row?.disposedAt).toBeUndefined();
    expect(row).not.toHaveProperty('worktreePath');
    expect(row).not.toHaveProperty('parentAgentId');
  });

  it('a failed folder removal keeps the branch on a plain delete too', async () => {
    seed([withWorktree('durable_1_a')]);
    rmFailures.add(worktree('durable_1_a'));
    await expect(deleteDurable(PROJECT_PATH, 'durable_1_a')).rejects.toThrow('The folder could not be moved.');
    expect(branchDeletions()).toEqual([]);
  });
});

describe('deleted rows', () => {
  beforeEach(() => {
    seed([
      agent('durable_1_orch'),
      agent('durable_2_gone', { parentAgentId: 'durable_1_orch', disposable: true, disposedAt: DISPOSED_AT, branch: 'gone/standby' }),
    ]);
  });

  it('reads as a row with no worktree', async () => {
    expect(await getWorktreeStatus(PROJECT_PATH, 'durable_2_gone')).toMatchObject({ isValid: false });
    expect(await getDisposeChecks(PROJECT_PATH, 'durable_2_gone')).toEqual({ dirty: 0, unpushed: 0, unmerged: 0 });
    expect(gitCalls).toEqual([]);
  });

  it('is left out of helper lists unless asked for', async () => {
    expect(await listHelpers(PROJECT_PATH, 'durable_1_orch')).toEqual([]);
    expect((await listHelpers(PROJECT_PATH, 'durable_1_orch', { includeDisposed: true })).map((a) => a.id))
      .toEqual(['durable_2_gone']);
    expect(await listHelpers(PROJECT_PATH, 'durable_1_orch', { recursive: true })).toEqual([]);
  });

  it('is not deleted twice and is skipped by the cascade', async () => {
    expect(await disposeHelper(PROJECT_PATH, 'durable_2_gone')).toMatchObject({ ok: true, message: 'Already deleted' });
    expect(await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose')).toMatchObject({ ok: true, helperIds: [] });
    expect(gitCalls).toEqual([]);
  });

  it('can be removed by the user without touching git', async () => {
    await deleteDurable(PROJECT_PATH, 'durable_2_gone');
    expect((await listDurable(PROJECT_PATH)).map((a) => a.id)).toEqual(['durable_1_orch']);
    expect(gitCalls).toEqual([]);
  });
});

describe('helpers in another project (#2511)', () => {
  /** The orchestrator in PROJECT_PATH, one helper beside it, one in OTHER_PROJECT_PATH with a helper of its own. */
  function seedAcross(otherRepo: Partial<FakeRepo> = {}): void {
    registeredProjects.push(PROJECT_PATH, OTHER_PROJECT_PATH);
    dirs.add(PROJECT_PATH);
    dirs.add(OTHER_PROJECT_PATH);
    seed([
      withWorktree('durable_1_orch'),
      withWorktree('durable_2_local', {}, { parentAgentId: 'durable_1_orch', disposable: true }),
    ]);
    seed([
      withWorktree('durable_3_far', otherRepo, { parentAgentId: 'durable_1_orch', parentProjectPath: PROJECT_PATH, disposable: true }, OTHER_PROJECT_PATH),
      withWorktree('durable_4_nested', {}, { parentAgentId: 'durable_3_far' }, OTHER_PROJECT_PATH),
      agent('durable_5_own'),
    ], OTHER_CONFIG_PATH);
  }

  const otherOnDisk = (id: string) => disk(OTHER_CONFIG_PATH).find((a) => a.id === id);

  it('keeps the link across a reload and does not rewrite the file', async () => {
    seedAcross();
    const before = files.get(OTHER_CONFIG_PATH);
    const loaded = await listDurable(OTHER_PROJECT_PATH);
    expect(loaded.find((a) => a.id === 'durable_3_far')).toMatchObject({ parentAgentId: 'durable_1_orch', parentProjectPath: PROJECT_PATH });

    clearAgentConfigCache();
    await listDurable(OTHER_PROJECT_PATH);
    await flushAllAgentConfigs();
    expect(files.get(OTHER_CONFIG_PATH)).toBe(before);
  });

  it('never unparents a helper whose parent project was removed', async () => {
    seedAcross();
    registeredProjects.splice(0);
    dirs.delete(PROJECT_PATH);
    files.delete(CONFIG_PATH);

    const loaded = await listDurable(OTHER_PROJECT_PATH);
    await flushAllAgentConfigs();
    expect(loaded.find((a) => a.id === 'durable_3_far')?.parentAgentId).toBe('durable_1_orch');
    expect(otherOnDisk('durable_3_far')).toMatchObject({ parentAgentId: 'durable_1_orch', parentProjectPath: PROJECT_PATH });
  });

  it('normalizeHelperFields drops a malformed parent project and one without a parent', () => {
    const agents = [
      agent('durable_1_a', { parentProjectPath: PROJECT_PATH }),
      agent('durable_2_b', { parentAgentId: 'durable_9_far', parentProjectPath: '' }),
      agent('durable_3_c', { parentAgentId: 'durable_9_far', parentProjectPath: PROJECT_PATH }),
    ];
    expect(normalizeHelperFields(agents)).toBe(2);
    expect(agents[0]).toEqual(agent('durable_1_a'));
    // Without a parent project the link is local, and dangling, so it is released.
    expect(agents[1]).toEqual(agent('durable_2_b'));
    expect(agents[2]).toMatchObject({ parentAgentId: 'durable_9_far', parentProjectPath: PROJECT_PATH });
  });

  it('local helper lists leave out helpers in other projects', async () => {
    seedAcross();
    expect((await listHelpers(PROJECT_PATH, 'durable_1_orch')).map((a) => a.id)).toEqual(['durable_2_local']);
    expect((await listHelpers(OTHER_PROJECT_PATH, 'durable_1_orch')).map((a) => a.id)).toEqual([]);
  });

  it('delete: the cascade deletes helpers in every project, helpers of helpers too', async () => {
    seedAcross();
    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose');
    await flushAllAgentConfigs();

    expect(result).toMatchObject({ ok: true, helperIds: ['durable_2_local', 'durable_3_far', 'durable_4_nested'] });
    expect(result.disposedAgents).toEqual([
      { projectPath: PROJECT_PATH, agentId: 'durable_2_local' },
      { projectPath: OTHER_PROJECT_PATH, agentId: 'durable_3_far' },
      { projectPath: OTHER_PROJECT_PATH, agentId: 'durable_4_nested' },
    ]);
    expect(worktreeRemovals()).toEqual([
      worktree('durable_2_local'),
      worktree('durable_3_far', OTHER_PROJECT_PATH),
      worktree('durable_4_nested', OTHER_PROJECT_PATH),
    ]);
    expect(otherOnDisk('durable_3_far')?.disposedAt).toEqual(expect.any(String));
    expect(otherOnDisk('durable_4_nested')?.disposedAt).toEqual(expect.any(String));
    expect(otherOnDisk('durable_5_own')).toEqual(agent('durable_5_own'));
  });

  it('delete: a helper at risk in another project blocks the whole cascade before anything is deleted', async () => {
    seedAcross({ dirty: 2 });
    const dry = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose', { dryRun: true });
    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'dispose');

    expect(dry).toMatchObject({ ok: false, blocked: [{ agentId: 'durable_3_far', checks: { dirty: 2 } }] });
    expect(result).toMatchObject({ ok: false, blocked: [{ agentId: 'durable_3_far' }] });
    expect(worktreeRemovals()).toEqual([]);
  });

  it('keep: releases direct helpers in every project; their own helpers stay attached', async () => {
    seedAcross();
    const result = await resolveHelpersForDelete(PROJECT_PATH, 'durable_1_orch', 'keep');
    await flushAllAgentConfigs();

    expect(result).toMatchObject({ ok: true, helperIds: ['durable_2_local', 'durable_3_far'] });
    expect(onDisk('durable_2_local')).not.toHaveProperty('parentAgentId');
    expect(otherOnDisk('durable_3_far')).not.toHaveProperty('parentAgentId');
    expect(otherOnDisk('durable_3_far')).not.toHaveProperty('parentProjectPath');
    expect(otherOnDisk('durable_4_nested')?.parentAgentId).toBe('durable_3_far');
    expect(worktreeRemovals()).toEqual([]);
  });

  it('a delete without a choice releases helpers in other projects too', async () => {
    seedAcross();
    await deleteUnregister(PROJECT_PATH, 'durable_1_orch');
    await flushAllAgentConfigs();
    expect(otherOnDisk('durable_3_far')).not.toHaveProperty('parentAgentId');
    expect(otherOnDisk('durable_3_far')).not.toHaveProperty('parentProjectPath');
  });

  it('moving a helper to a local parent drops the parent project', async () => {
    seedAcross();
    await transferHelperParent(OTHER_PROJECT_PATH, 'durable_3_far', {
      expectedParentId: 'durable_1_orch', newParentId: 'durable_5_own', newParentProjectPath: OTHER_PROJECT_PATH,
    });
    await flushAllAgentConfigs();
    expect(otherOnDisk('durable_3_far')?.parentAgentId).toBe('durable_5_own');
    expect(otherOnDisk('durable_3_far')).not.toHaveProperty('parentProjectPath');
  });
});

describe('the settings audit (#2671)', () => {
  const list = async () => (await listDurable(PROJECT_PATH)).find((a) => a.id === 'durable_1_a')!;

  beforeEach(() => { auditCalls.length = 0; });

  it('a settings change hands the audit before and after, with commands and env marked as changed only', async () => {
    seed([agent('durable_1_a', { orchestrator: 'claude-code', model: 'opus', mcpConfigs: { x: { TOKEN: 'secret' } } })]);
    await list();
    await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { model: 'sonnet', buildCommand: 'make secret' });
    const [[scope, prefix, target, before, after, catalog]] = auditCalls as [[string, string, string, Record<string, unknown>, Record<string, unknown>, Record<string, string>]];
    expect([scope, prefix, target]).toEqual(['agent', 'agent', 'durable_1_a']);
    expect(before.model).toBe('opus');
    expect(after.model).toBe('sonnet');
    expect(catalog).toMatchObject({ model: 'value', effort: 'value', buildCommand: 'changed', mcpConfigs: 'changed' });
    expect(catalog).not.toHaveProperty('lastSleep');
    expect(catalog).not.toHaveProperty('lastSessionId');
  });

  it('a rename marks the name as changed only', async () => {
    seed([agent('durable_1_a')]);
    await updateDurable(PROJECT_PATH, 'durable_1_a', { name: 'new-name', color: 'red' });
    expect(auditCalls.at(-1)?.[5]).toEqual({ name: 'changed', color: 'value', icon: 'changed', emoji: 'changed' });
  });
});

describe('the saved context choice (#2660)', () => {
  const saved = async (id: string) => (await listDurable(PROJECT_PATH)).find((a) => a.id === id)!;
  beforeEach(() => { contextCheck.mockReset(); });

  it('saves a choice on offer and clears with null', async () => {
    seed([agent('durable_1_a', { orchestrator: 'claude-code' })]);
    contextCheck.mockResolvedValue({ state: 'ok' });
    await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { contextWindow: '500000' });
    expect((await saved('durable_1_a')).contextWindow).toBe('500000');
    await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { contextWindow: null });
    expect(await saved('durable_1_a')).not.toHaveProperty('contextWindow');
  });

  it('refuses a choice the model does not offer, or one it cannot check', async () => {
    seed([agent('durable_1_a', { orchestrator: 'claude-code' })]);
    contextCheck.mockResolvedValue({ state: 'refused', message: 'not offered' });
    await expect(updateDurableConfig(PROJECT_PATH, 'durable_1_a', { contextWindow: '500000' })).rejects.toThrow('not offered');
    contextCheck.mockResolvedValue({ state: 'unknown', message: 'no catalog' });
    await expect(updateDurableConfig(PROJECT_PATH, 'durable_1_a', { contextWindow: '500000' })).rejects.toThrow('no catalog');
    expect(await saved('durable_1_a')).not.toHaveProperty('contextWindow');
  });

  it('a new model keeps a choice it offers, and clears one it does not, saying why', async () => {
    seed([agent('durable_1_a', { orchestrator: 'claude-code', contextWindow: '500000' })]);
    contextCheck.mockResolvedValue({ state: 'ok' });
    await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { model: 'opus' });
    expect((await saved('durable_1_a')).contextWindow).toBe('500000');
    contextCheck.mockResolvedValue({ state: 'refused', message: 'not on haiku' });
    await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { model: 'haiku' });
    const after = await saved('durable_1_a');
    expect(after).not.toHaveProperty('contextWindow');
    expect(after.contextWindowNotice).toBe('not on haiku');
    contextCheck.mockResolvedValue({ state: 'ok' });
    await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { contextWindow: '100000' });
    expect(await saved('durable_1_a')).not.toHaveProperty('contextWindowNotice');
  });

  describe('with a saved effort (#2671)', () => {
    const both = { orchestrator: 'claude-code' as const, model: 'opus', effort: 'high', contextWindow: '500000' };

    it('a new model clears the effort and keeps a context choice it offers', async () => {
      seed([agent('durable_1_a', both)]);
      contextCheck.mockResolvedValue({ state: 'ok' });
      await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { model: 'sonnet' });
      const after = await saved('durable_1_a');
      expect(after).not.toHaveProperty('effort');
      expect(after.contextWindow).toBe('500000');
      expect(after).not.toHaveProperty('contextWindowNotice');
    });

    it('a new model clears the effort and a context choice it does not offer, saying why for the choice', async () => {
      seed([agent('durable_1_a', both)]);
      contextCheck.mockResolvedValue({ state: 'refused', message: 'not on haiku' });
      await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { model: 'haiku' });
      const after = await saved('durable_1_a');
      expect(after).not.toHaveProperty('effort');
      expect(after).not.toHaveProperty('contextWindow');
      expect(after.contextWindowNotice).toBe('not on haiku');
    });

    it('a new CLI clears both', async () => {
      seed([agent('durable_1_a', both)]);
      await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { orchestrator: 'codex-cli' });
      const after = await saved('durable_1_a');
      expect(after).not.toHaveProperty('effort');
      expect(after).not.toHaveProperty('contextWindow');
    });

    it('changing the context choice leaves the effort alone, and a refused one changes nothing', async () => {
      seed([agent('durable_1_a', both)]);
      contextCheck.mockResolvedValue({ state: 'ok' });
      await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { contextWindow: '300000' });
      expect(await saved('durable_1_a')).toMatchObject({ effort: 'high', contextWindow: '300000' });
      await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { contextWindow: null });
      expect((await saved('durable_1_a')).effort).toBe('high');
      contextCheck.mockResolvedValue({ state: 'refused', message: 'not offered' });
      await expect(updateDurableConfig(PROJECT_PATH, 'durable_1_a', { model: 'sonnet', contextWindow: '900000' })).rejects.toThrow('not offered');
      expect(await saved('durable_1_a')).toMatchObject({ model: 'opus', effort: 'high' });
    });
  });

  it('a new model keeps a choice it cannot check; launch decides', async () => {
    seed([agent('durable_1_a', { orchestrator: 'claude-code', contextWindow: '500000' })]);
    contextCheck.mockResolvedValue({ state: 'unknown', message: 'no catalog' });
    await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { model: 'opus' });
    expect((await saved('durable_1_a')).contextWindow).toBe('500000');
  });

  it('a refused choice leaves the rest of the update unapplied, in the cache and on disk', async () => {
    seed([agent('durable_1_a', { orchestrator: 'claude-code', model: 'opus', lastSessionId: 's1' })]);
    await listDurable(PROJECT_PATH);
    contextCheck.mockResolvedValue({ state: 'refused', message: 'not on haiku' });
    await expect(updateDurableConfig(PROJECT_PATH, 'durable_1_a', { model: 'haiku', contextWindow: '500000' })).rejects.toThrow('not on haiku');
    await expect(updateDurableConfig(PROJECT_PATH, 'durable_1_a', { orchestrator: 'codex-cli', contextWindow: '500000' })).rejects.toThrow('not on haiku');

    const unchanged = { orchestrator: 'claude-code', model: 'opus', lastSessionId: 's1' };
    expect(await saved('durable_1_a')).toMatchObject(unchanged);
    // A later write mustn't carry the refused update with it.
    await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { freeAgentMode: true });
    await flushAllAgentConfigs();
    expect(onDisk('durable_1_a')).toMatchObject({ ...unchanged, freeAgentMode: true });
    expect(onDisk('durable_1_a')).not.toHaveProperty('contextWindow');
  });

  it('checks against the CLI and model the update ends with, before changing anything', async () => {
    seed([agent('durable_1_a', { orchestrator: 'claude-code', model: 'opus' })]);
    let modelDuringCheck: string | undefined;
    contextCheck.mockImplementation(async () => {
      modelDuringCheck = (await saved('durable_1_a')).model;
      return { state: 'ok' };
    });
    await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { orchestrator: 'codex-cli', model: 'gpt-6-astra', contextWindow: '500000' });
    expect(contextCheck).toHaveBeenCalledWith(PROJECT_PATH, 'codex-cli', 'gpt-6-astra', '500000');
    expect(modelDuringCheck).toBe('opus');
    expect(await saved('durable_1_a')).toMatchObject({ orchestrator: 'codex-cli', model: 'gpt-6-astra', contextWindow: '500000' });
  });

  it('a clear on a model change is not undone by a choice saved during the check', async () => {
    seed([agent('durable_1_a', { orchestrator: 'claude-code', contextWindow: '500000' })]);
    contextCheck.mockImplementation(async () => {
      contextCheck.mockResolvedValue({ state: 'ok' });
      await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { contextWindow: '100000' });
      return { state: 'refused', message: 'not on haiku' };
    });
    await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { model: 'haiku' });
    expect(await saved('durable_1_a')).toMatchObject({ model: 'haiku', contextWindow: '100000' });
  });

  it('a new CLI clears it without asking the old catalog, and says why', async () => {
    seed([agent('durable_1_a', { orchestrator: 'claude-code', contextWindow: '500000' })]);
    await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { orchestrator: 'codex-cli', model: 'default' });
    const after = await saved('durable_1_a');
    expect(after).not.toHaveProperty('contextWindow');
    expect(after.contextWindowNotice).toMatch(/another CLI/);
    expect(contextCheck).not.toHaveBeenCalled();
  });

  it('a setting unrelated to the model reads no catalog', async () => {
    seed([agent('durable_1_a', { orchestrator: 'claude-code', contextWindow: '500000' })]);
    await updateDurableConfig(PROJECT_PATH, 'durable_1_a', { freeAgentMode: true });
    expect(contextCheck).not.toHaveBeenCalled();
    expect((await saved('durable_1_a')).contextWindow).toBe('500000');
  });
});
