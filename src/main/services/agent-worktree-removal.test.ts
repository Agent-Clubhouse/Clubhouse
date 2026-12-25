import * as path from 'path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig, GitLogEntry } from '../../shared/types';
import type { UncommittedChange } from './clubhouse-owned-files';
import type { WorktreeWitness } from './clubhouse-delivered-files';

const fspMocks = vi.hoisted(() => ({
  rm: vi.fn<(...args: unknown[]) => Promise<void>>(),
  rmdir: vi.fn<(...args: unknown[]) => Promise<void>>(),
  lstat: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

const mocks = vi.hoisted(() => ({
  assertRemoteManagementAuthority: vi.fn<() => void>(),
  appLog: vi.fn(),
  logFailure: vi.fn(),
  pathExists: vi.fn<(p: string) => Promise<boolean>>(),
  isInsideGitRepo: vi.fn<(p: string) => Promise<boolean>>(),
  stepUnderFlow: vi.fn<(_name: string, fn: () => Promise<unknown>) => Promise<unknown>>(),
  uncommittedChanges: vi.fn<(cwd: string) => Promise<UncommittedChange[]>>(),
  assertSameWorktree: vi.fn<(w: WorktreeWitness | null, wt: string, opts?: { goneIsFine?: boolean; folderOnly?: boolean }) => Promise<void>>(),
  forgetDeliveredFiles: vi.fn<(w: WorktreeWitness | null) => Promise<void>>(),
  witnessWorktree: vi.fn<(wt: string) => Promise<WorktreeWitness | null>>(),
  commitsLostWith: vi.fn<(agent: DurableAgentConfig, cwd: string, wtExists: boolean, alsoDeleted: string[]) => Promise<{ commits: GitLogEntry[]; hasRemote: boolean } | null>>(),
  probeGitWorkTree: vi.fn<(dir: string) => Promise<boolean>>(),
  assertDeleteReview: vi.fn<(projectPath: string, agentId: string) => Promise<void>>(),
  noteDeleteReviewEffect: vi.fn<() => void>(),
  ownsAgentBranch: vi.fn<(agent: Pick<DurableAgentConfig, 'branch' | 'branchOwned' | 'worktreePath'>) => boolean>(),
  execGitFileAsync: vi.fn<(args: string[], cwd: string) => Promise<string>>(),
  isInsideDispatcherHelpersDir: vi.fn<(dir: string) => boolean>(),
  peekDurableConfigs: vi.fn<(projectPath: string) => Promise<DurableAgentConfig[]>>(),
}));

vi.mock('fs/promises', () => fspMocks);
vi.mock('./remote-management-authority', () => ({ assertRemoteManagementAuthority: mocks.assertRemoteManagementAuthority }));
vi.mock('./log-service', () => ({ appLog: mocks.appLog }));
vi.mock('./log-failure', () => ({ logFailure: mocks.logFailure }));
vi.mock('./fs-utils', () => ({ pathExists: mocks.pathExists }));
vi.mock('./git-service', () => ({ isInsideGitRepo: mocks.isInsideGitRepo }));
vi.mock('../telemetry/workspace', () => ({ stepUnderFlow: mocks.stepUnderFlow }));
vi.mock('./clubhouse-owned-files', () => ({ uncommittedChanges: mocks.uncommittedChanges }));
vi.mock('./clubhouse-delivered-files', () => ({
  assertSameWorktree: mocks.assertSameWorktree,
  forgetDeliveredFiles: mocks.forgetDeliveredFiles,
  witnessWorktree: mocks.witnessWorktree,
}));
vi.mock('./agent-loss-checks', () => ({
  commitsLostWith: mocks.commitsLostWith,
  probeGitWorkTree: mocks.probeGitWorkTree,
  SHA_PATTERN: /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i,
}));
vi.mock('./delete-review-guard', () => ({
  assertDeleteReview: mocks.assertDeleteReview,
  noteDeleteReviewEffect: mocks.noteDeleteReviewEffect,
}));
vi.mock('./agent-git', () => ({
  ownsAgentBranch: mocks.ownsAgentBranch,
  execGitFileAsync: mocks.execGitFileAsync,
}));
vi.mock('./agent-worktree-plan', () => ({
  isInsideDispatcherHelpersDir: mocks.isInsideDispatcherHelpersDir,
}));
vi.mock('./agent-config-queries', () => ({
  peekDurableConfigs: mocks.peekDurableConfigs,
}));

import {
  deleteAgentBranch,
  getWorktreeStatus,
  removeAgentWorktree,
  savePatchScope,
  type SavePatchScope,
} from './agent-worktree-removal';

const PROJECT = path.resolve('/projects/app');
const TARGET_PROJECT = path.resolve('/projects/target');
const WORKTREE = path.join(PROJECT, '.clubhouse', 'agents', 'helper-1');
const SCRATCH_DIR = path.resolve('/base/dispatcher-helpers/helper-1');
const CONTROLLER_WT = path.join(SCRATCH_DIR, 'worktree');
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const SHA_64 = 'd'.repeat(64);

function makeAgent(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'agent-1',
    name: 'Helper 1',
    color: 'blue',
    createdAt: '2026-01-01T00:00:00Z',
    branch: 'helper-1/standby',
    branchOwned: true,
    branchStartSha: SHA_A,
    worktreePath: WORKTREE,
    ...overrides,
  };
}

function makeWitness(real = WORKTREE): WorktreeWitness {
  return { real, file: `${real}.receipt.json`, identity: 'v2:1:2:0:dir:1:3' };
}

function makePatchScope(overrides: Partial<SavePatchScope> = {}): SavePatchScope {
  return {
    savePath: '/tmp/out.patch',
    witness: makeWitness(),
    removalAttempted: false,
    worktreeRemoved: false,
    recordRemoved: false,
    check: vi.fn(),
    patchIntact: vi.fn(() => true),
    beforeRemoval: vi.fn(async () => undefined),
    ...overrides,
  };
}

function enoent(): NodeJS.ErrnoException {
  return Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
}

beforeEach(() => {
  fspMocks.rm.mockResolvedValue(undefined);
  fspMocks.rmdir.mockResolvedValue(undefined);
  fspMocks.lstat.mockRejectedValue(enoent());

  mocks.assertRemoteManagementAuthority.mockImplementation(() => undefined);
  mocks.pathExists.mockResolvedValue(false);
  mocks.isInsideGitRepo.mockResolvedValue(true);
  mocks.stepUnderFlow.mockImplementation((_name, fn) => fn());
  mocks.uncommittedChanges.mockResolvedValue([]);
  mocks.assertSameWorktree.mockResolvedValue(undefined);
  mocks.forgetDeliveredFiles.mockResolvedValue(undefined);
  mocks.witnessWorktree.mockResolvedValue(makeWitness());
  mocks.commitsLostWith.mockResolvedValue({ commits: [], hasRemote: false });
  mocks.probeGitWorkTree.mockResolvedValue(true);
  mocks.assertDeleteReview.mockResolvedValue(undefined);
  mocks.noteDeleteReviewEffect.mockImplementation(() => undefined);
  mocks.ownsAgentBranch.mockReturnValue(true);
  mocks.execGitFileAsync.mockResolvedValue('');
  mocks.isInsideDispatcherHelpersDir.mockReturnValue(false);
  mocks.peekDurableConfigs.mockResolvedValue([]);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('deleteAgentBranch', () => {
  it('returns false without reporting or invoking git when branch is missing', async () => {
    const report = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent({ branch: undefined }), report);
    expect(deleted).toBe(false);
    expect(report).not.toHaveBeenCalled();
    expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
  });

  it('keeps branch and skips git when Clubhouse does not own it', async () => {
    mocks.ownsAgentBranch.mockReturnValue(false);
    const report = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent({ branchOwned: false }), report);
    expect(deleted).toBe(false);
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'Clubhouse did not create it' });
    expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
  });

  it('keeps branch when branchStartSha is defined but not a valid commit SHA', async () => {
    const report = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent({ branchStartSha: 'not-a-sha' }), report);
    expect(deleted).toBe(false);
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'its recorded start commit is not a commit id' });
    expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
  });

  it('deletes an unmoved branch with -D using case-insensitive SHA comparison', async () => {
    mocks.execGitFileAsync.mockImplementation(async (args, cwd) => {
      if (args[0] === 'rev-parse') {
        if (cwd === PROJECT && args[3] === 'refs/heads/helper-1/standby') return `${SHA_A.toUpperCase()}\n`;
        return `${SHA_B}\n`;
      }
      return '';
    });
    const report = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent({ branchStartSha: SHA_A }), report);
    expect(deleted).toBe(true);
    expect(report).toHaveBeenCalledWith({ status: 'removed' });
    expect(mocks.execGitFileAsync).toHaveBeenNthCalledWith(1, ['rev-parse', '--verify', '--quiet', 'refs/heads/helper-1/standby'], PROJECT);
    expect(mocks.execGitFileAsync).toHaveBeenNthCalledWith(2, ['branch', '-D', '--', 'helper-1/standby'], PROJECT);
    // Must not check upstream when tip matches recorded start commit.
    expect(mocks.execGitFileAsync).toHaveBeenCalledTimes(2);
  });

  it('supports uppercase branchStartSha matching lowercase tip and 64-char SHA-256 commits', async () => {
    mocks.execGitFileAsync.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse') return `${SHA_64}\n`;
      return '';
    });
    const report = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent({ branchStartSha: SHA_64.toUpperCase() }), report);
    expect(deleted).toBe(true);
    expect(report).toHaveBeenCalledWith({ status: 'removed' });
  });

  it('uses safe git branch -d for legacy owned branches without branchStartSha', async () => {
    const report = vi.fn();
    const stillCurrent = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent({ branchStartSha: undefined }), report, stillCurrent);
    expect(deleted).toBe(true);
    expect(stillCurrent).toHaveBeenCalledTimes(1);
    expect(mocks.execGitFileAsync).toHaveBeenCalledWith(['branch', '-d', '--', 'helper-1/standby'], PROJECT);
    expect(report).toHaveBeenCalledWith({ status: 'removed' });
  });

  it('reports removed and returns false when branch no longer exists and no stillCurrent fence is set', async () => {
    mocks.execGitFileAsync.mockRejectedValue(new Error('not found'));
    const report = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent(), report);
    expect(deleted).toBe(false);
    expect(report).toHaveBeenCalledWith({ status: 'removed' });
    expect(mocks.execGitFileAsync).toHaveBeenCalledTimes(1);
  });

  it('keeps branch when rev-parse fails and stillCurrent fence is provided (unverifiable start commit)', async () => {
    mocks.execGitFileAsync.mockRejectedValue(new Error('not found'));
    const report = vi.fn();
    const stillCurrent = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent(), report, stillCurrent);
    expect(deleted).toBe(false);
    expect(stillCurrent).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'its recorded start commit could not be verified' });
  });

  it('propagates stillCurrent failure when rev-parse fails', async () => {
    mocks.execGitFileAsync.mockRejectedValue(new Error('not found'));
    const fenceErr = new Error('authority retired');
    const report = vi.fn();
    await expect(
      deleteAgentBranch(PROJECT, makeAgent(), report, () => { throw fenceErr; }),
    ).rejects.toThrow('authority retired');
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'original authority changed before branch deletion' });
  });

  it('propagates stillCurrent failure right after rev-parse succeeds without calling git branch', async () => {
    mocks.execGitFileAsync.mockResolvedValue(`${SHA_A}\n`);
    const fenceErr = new Error('stale fence');
    const report = vi.fn();
    await expect(
      deleteAgentBranch(PROJECT, makeAgent(), report, () => { throw fenceErr; }),
    ).rejects.toThrow('stale fence');
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'original authority changed before branch deletion' });
    expect(mocks.execGitFileAsync).toHaveBeenCalledTimes(1);
  });

  it('propagates stillCurrent failure right before git branch -D/-d executes', async () => {
    let calls = 0;
    const stillCurrent = vi.fn(() => {
      calls++;
      if (calls === 2) throw new Error('retired before delete');
    });
    mocks.execGitFileAsync.mockResolvedValue(`${SHA_A}\n`);
    const report = vi.fn();
    await expect(deleteAgentBranch(PROJECT, makeAgent(), report, stillCurrent)).rejects.toThrow('retired before delete');
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'original authority changed before branch deletion' });
    expect(mocks.execGitFileAsync).toHaveBeenCalledTimes(1);
  });

  it('deletes a moved branch when tip is an ancestor of a refs/remotes/ upstream and unchanged on recheck', async () => {
    const seenCalls: Array<{ args: string[]; cwd: string }> = [];
    mocks.execGitFileAsync.mockImplementation(async (args, cwd) => {
      seenCalls.push({ args, cwd });
      if (args[0] === 'rev-parse') {
        if (args[3] === 'refs/heads/helper-1/standby') return `${SHA_B}\n`;
        return `${SHA_A}\n`;
      }
      if (args[0] === '--no-replace-objects' && args[2] === '--symbolic-full-name') {
        if (args[6] === 'helper-1/standby@{upstream}') return 'refs/remotes/origin/helper-1/standby\n';
        return 'refs/remotes/origin/main\n';
      }
      if (args[0] === '--no-replace-objects' && args[4] === 'refs/remotes/origin/helper-1/standby^{commit}') return `${SHA_C}\n`;
      if (args[0] === '--no-replace-objects' && args[4] === 'refs/remotes/origin/main^{commit}') return `${SHA_A}\n`;
      if (args[0] === '--no-replace-objects' && args[1] === 'merge-base') {
        if (args[3] === SHA_B && args[4] === SHA_C) return '';
        throw new Error('not ancestor');
      }
      if (args[0] === '--no-replace-objects' && args[4] === 'refs/heads/helper-1/standby') return `${SHA_B}\n`;
      if (args[0] === 'branch') return '';
      throw new Error(`unexpected git args: ${args.join(' ')}`);
    });
    const stillCurrent = vi.fn();
    const report = vi.fn();

    const deleted = await deleteAgentBranch(PROJECT, makeAgent(), report, stillCurrent);

    expect(deleted).toBe(true);
    expect(report).toHaveBeenCalledWith({ status: 'removed' });
    // Assert exact arguments (including --no-replace-objects, --end-of-options, actual helper ref) and cwd.
    expect(seenCalls).toEqual([
      { args: ['rev-parse', '--verify', '--quiet', 'refs/heads/helper-1/standby'], cwd: PROJECT },
      { args: ['--no-replace-objects', 'rev-parse', '--symbolic-full-name', '--verify', '--quiet', '--end-of-options', 'helper-1/standby@{upstream}'], cwd: PROJECT },
      { args: ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/helper-1/standby^{commit}'], cwd: PROJECT },
      { args: ['--no-replace-objects', 'merge-base', '--is-ancestor', SHA_B, SHA_C], cwd: PROJECT },
      { args: ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', 'refs/heads/helper-1/standby'], cwd: PROJECT },
      { args: ['branch', '-D', '--', 'helper-1/standby'], cwd: PROJECT },
    ]);
    // 1 after initial rev-parse + 4 in read() finally + 1 before branch -D = 6
    expect(stillCurrent).toHaveBeenCalledTimes(6);
  });

  it('keeps moved branch when tip is not a valid commit SHA', async () => {
    mocks.execGitFileAsync.mockResolvedValue('malformed-tip\n');
    const report = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent(), report);
    expect(deleted).toBe(false);
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'its branch tip is not a commit id' });
    expect(mocks.execGitFileAsync).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['refs/heads/main'],
    ['refs/tags/refs/remotes/origin/main'],
  ])('keeps moved branch when upstream %s does not start with refs/remotes/', async (upstream) => {
    mocks.execGitFileAsync.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse') return `${SHA_B}\n`;
      if (args[2] === '--symbolic-full-name') return `${upstream}\n`;
      // Allow subsequent verification commands to succeed so ONLY the refs/remotes/ prefix guard prevents deletion.
      if (args[4]?.endsWith('^{commit}')) return `${SHA_C}\n`;
      if (args[1] === 'merge-base') return '';
      if (args[4] === 'refs/heads/helper-1/standby') return `${SHA_B}\n`;
      if (args[0] === 'branch') return '';
      throw new Error(`unexpected git args: ${args.join(' ')}`);
    });
    const report = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent(), report);
    expect(deleted).toBe(false);
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'it has moved since the agent was created' });
    expect(mocks.execGitFileAsync).not.toHaveBeenCalledWith(expect.arrayContaining(['branch']), expect.anything());
  });

  it('keeps moved branch when upstream commit SHA is invalid', async () => {
    mocks.execGitFileAsync.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse') return `${SHA_B}\n`;
      if (args[2] === '--symbolic-full-name') return 'refs/remotes/origin/helper-1/standby\n';
      if (args[4]?.endsWith('^{commit}')) return 'not-a-sha\n';
      throw new Error(`unexpected git args: ${args.join(' ')}`);
    });
    const report = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent(), report);
    expect(deleted).toBe(false);
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'its upstream commit could not be verified' });
  });

  it('keeps moved branch when merge-base --is-ancestor fails (unpushed commits)', async () => {
    mocks.execGitFileAsync.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse') return `${SHA_B}\n`;
      if (args[2] === '--symbolic-full-name') return 'refs/remotes/origin/helper-1/standby\n';
      if (args[4]?.endsWith('^{commit}')) return `${SHA_C}\n`;
      if (args[1] === 'merge-base') throw new Error('exit 1');
      throw new Error(`unexpected git args: ${args.join(' ')}`);
    });
    const report = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent(), report);
    expect(deleted).toBe(false);
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'it has moved since the agent was created' });
  });

  it('keeps moved branch when branch tip changes concurrently before deletion (TOCTOU)', async () => {
    mocks.execGitFileAsync.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse') return `${SHA_B}\n`;
      if (args[2] === '--symbolic-full-name') return 'refs/remotes/origin/helper-1/standby\n';
      if (args[4]?.endsWith('^{commit}')) return `${SHA_C}\n`;
      if (args[1] === 'merge-base') return '';
      if (args[4] === 'refs/heads/helper-1/standby') return `${SHA_C}\n`;
      throw new Error(`unexpected git args: ${args.join(' ')}`);
    });
    const report = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent(), report);
    expect(deleted).toBe(false);
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'its branch tip changed before deletion' });
  });

  it('propagates stillCurrent failure occurring inside moved-branch verification read()', async () => {
    let fenceCalls = 0;
    const stillCurrent = vi.fn(() => {
      fenceCalls++;
      if (fenceCalls === 2) throw new Error('fence lost mid-read');
    });
    mocks.execGitFileAsync.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse') return `${SHA_B}\n`;
      if (args[2] === '--symbolic-full-name') return 'refs/remotes/origin/helper-1/standby\n';
      return '';
    });
    const report = vi.fn();
    await expect(deleteAgentBranch(PROJECT, makeAgent(), report, stillCurrent)).rejects.toThrow('fence lost mid-read');
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'original authority changed before branch deletion' });
  });

  it('keeps branch without throwing when git branch -D/-d refuses (checked out or unmerged)', async () => {
    mocks.execGitFileAsync.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse') return `${SHA_A}\n`;
      if (args[0] === 'branch') throw new Error('cannot delete checked out branch');
      return '';
    });
    const report = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent(), report);
    expect(deleted).toBe(false);
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'git refused (checked out, or unmerged)' });
  });
});

describe('removeAgentWorktree', () => {
  it('returns undefined and skips witnessWorktree when agent has no worktreePath', async () => {
    const result = await removeAgentWorktree(PROJECT, makeAgent({ worktreePath: undefined }));
    expect(result).toBeUndefined();
    expect(mocks.witnessWorktree).not.toHaveBeenCalled();
    expect(mocks.forgetDeliveredFiles).toHaveBeenCalledWith(null);
    expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    expect(fspMocks.rm).not.toHaveBeenCalled();
  });

  it('uses admitted witness directly (including null) without calling witnessWorktree, and forgets it in finally', async () => {
    const admitted = makeWitness('/custom/witness');
    mocks.execGitFileAsync.mockResolvedValue(`${SHA_A}\n`);

    await removeAgentWorktree(PROJECT, makeAgent(), admitted);
    expect(mocks.witnessWorktree).not.toHaveBeenCalled();
    expect(mocks.assertSameWorktree).toHaveBeenCalledWith(admitted, WORKTREE, { goneIsFine: true });
    expect(mocks.forgetDeliveredFiles).toHaveBeenCalledWith(admitted);

    vi.clearAllMocks();
    mocks.isInsideGitRepo.mockResolvedValue(false);
    mocks.pathExists.mockResolvedValue(false);
    await removeAgentWorktree(PROJECT, makeAgent(), null);
    expect(mocks.witnessWorktree).not.toHaveBeenCalled();
    expect(mocks.assertSameWorktree).toHaveBeenCalledWith(null, WORKTREE, { goneIsFine: true });
    expect(mocks.forgetDeliveredFiles).toHaveBeenCalledWith(null);
  });

  it('witnesses worktree when admitted is omitted and forgets witness even on failure', async () => {
    const witnessed = makeWitness();
    mocks.witnessWorktree.mockResolvedValue(witnessed);
    mocks.assertDeleteReview.mockRejectedValue(new Error('review required'));

    await expect(removeAgentWorktree(PROJECT, makeAgent())).rejects.toThrow('review required');
    expect(mocks.witnessWorktree).toHaveBeenCalledWith(WORKTREE);
    expect(mocks.forgetDeliveredFiles).toHaveBeenCalledWith(witnessed);
  });

  describe('non-project controller helper scratch dir removal', () => {
    const scratchAgent = () => makeAgent({
      controllerHelper: true,
      targetProjectPath: undefined,
      branch: '',
      worktreePath: SCRATCH_DIR,
    });

    it('removes scratch dir inside dispatcher-helpers after delete-review, authority, and witness checks in order', async () => {
      const order: string[] = [];
      mocks.isInsideDispatcherHelpersDir.mockImplementation((dir) => dir === SCRATCH_DIR);
      mocks.pathExists.mockImplementation(async (p) => p === SCRATCH_DIR);
      mocks.assertDeleteReview.mockImplementation(async () => { order.push('assertDeleteReview'); });
      mocks.noteDeleteReviewEffect.mockImplementation(() => { order.push('noteDeleteReviewEffect'); });
      mocks.assertRemoteManagementAuthority.mockImplementation(() => { order.push('assertRemoteManagementAuthority'); });
      mocks.assertSameWorktree.mockImplementation(async () => { order.push('assertSameWorktree'); });
      fspMocks.rm.mockImplementation(async () => { order.push('fsp.rm'); });

      const witness = makeWitness(SCRATCH_DIR);
      const result = await removeAgentWorktree(PROJECT, scratchAgent(), witness);

      expect(result).toBeUndefined();
      expect(order).toEqual([
        'assertDeleteReview',
        'noteDeleteReviewEffect',
        'assertRemoteManagementAuthority',
        'assertSameWorktree',
        'fsp.rm',
      ]);
      expect(mocks.isInsideDispatcherHelpersDir).toHaveBeenCalledWith(SCRATCH_DIR);
      expect(mocks.assertDeleteReview).toHaveBeenCalledWith(PROJECT, 'agent-1');
      expect(mocks.assertSameWorktree).toHaveBeenCalledWith(witness, SCRATCH_DIR, { goneIsFine: true });
      expect(fspMocks.rm).toHaveBeenCalledWith(SCRATCH_DIR, { recursive: true, force: true });
      expect(mocks.isInsideGitRepo).not.toHaveBeenCalled();
      expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    });

    it('refuses to remove scratch dir outside dispatcher-helpers dir', async () => {
      const outsideDir = path.resolve('/outside/not-a-dispatcher-helper');
      // Return true for PROJECT to prove containment checks worktreePath, never projectPath.
      mocks.isInsideDispatcherHelpersDir.mockImplementation((dir) => dir === PROJECT);
      mocks.pathExists.mockResolvedValue(true);

      const outsideAgent = makeAgent({
        controllerHelper: true,
        targetProjectPath: undefined,
        branch: '',
        worktreePath: outsideDir,
      });
      const result = await removeAgentWorktree(PROJECT, outsideAgent, makeWitness(outsideDir));
      expect(result).toBeUndefined();
      expect(mocks.isInsideDispatcherHelpersDir).toHaveBeenCalledWith(outsideDir);
      expect(fspMocks.rm).not.toHaveBeenCalled();
      expect(mocks.assertDeleteReview).not.toHaveBeenCalled();
      expect(mocks.isInsideGitRepo).not.toHaveBeenCalled();
    });

    it('skips removal when scratch dir does not exist on disk', async () => {
      mocks.isInsideDispatcherHelpersDir.mockReturnValue(true);
      mocks.pathExists.mockResolvedValue(false);

      const result = await removeAgentWorktree(PROJECT, scratchAgent(), makeWitness(SCRATCH_DIR));
      expect(result).toBeUndefined();
      expect(fspMocks.rm).not.toHaveBeenCalled();
      expect(mocks.assertDeleteReview).not.toHaveBeenCalled();
    });

    it('does not use scratch-dir shortcut when branch is set on a controllerHelper without targetProjectPath', async () => {
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.pathExists.mockResolvedValue(false);
      mocks.execGitFileAsync.mockResolvedValue(`${SHA_A}\n`);

      const result = await removeAgentWorktree(
        PROJECT,
        makeAgent({ controllerHelper: true, targetProjectPath: undefined, branch: 'helper-1/standby', worktreePath: SCRATCH_DIR }),
        makeWitness(SCRATCH_DIR),
      );
      expect(mocks.isInsideGitRepo).toHaveBeenCalledWith(PROJECT);
      expect(result).toEqual({ status: 'removed' });
    });
  });

  describe('git worktree removal, manual fallback, and branch cleanup', () => {
    it('removes git worktree via git worktree remove --force and deletes owned branch', async () => {
      const order: string[] = [];
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.pathExists.mockResolvedValue(false);
      mocks.assertDeleteReview.mockImplementation(async () => { order.push('assertDeleteReview'); });
      mocks.assertSameWorktree.mockImplementation(async () => { order.push('assertSameWorktree'); });
      mocks.noteDeleteReviewEffect.mockImplementation(() => { order.push('noteDeleteReviewEffect'); });
      mocks.execGitFileAsync.mockImplementation(async (args) => {
        order.push(`git:${args[0]}`);
        if (args[0] === 'rev-parse') return `${SHA_A}\n`;
        return '';
      });

      const result = await removeAgentWorktree(PROJECT, makeAgent(), makeWitness());

      expect(result).toEqual({ status: 'removed' });
      expect(order).toEqual([
        'assertDeleteReview',
        'assertSameWorktree',
        'noteDeleteReviewEffect',
        'git:worktree',
        'git:rev-parse',
        'git:branch',
      ]);
      expect(mocks.execGitFileAsync).toHaveBeenCalledWith(['worktree', 'remove', '--force', '--', WORKTREE], PROJECT);
      expect(fspMocks.rm).not.toHaveBeenCalled();
      expect(mocks.assertRemoteManagementAuthority).not.toHaveBeenCalled();
    });

    it('falls back to manual fsp.rm with folderOnly witness check when git worktree remove fails', async () => {
      const order: string[] = [];
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.pathExists.mockResolvedValue(true);
      mocks.assertDeleteReview.mockImplementation(async () => { order.push('assertDeleteReview'); });
      mocks.assertSameWorktree.mockImplementation(async (_w, _wt, opts) => {
        order.push(`assertSameWorktree:${opts?.folderOnly ? 'folderOnly' : 'full'}:${opts?.goneIsFine}`);
      });
      mocks.noteDeleteReviewEffect.mockImplementation(() => { order.push('noteDeleteReviewEffect'); });
      mocks.assertRemoteManagementAuthority.mockImplementation(() => { order.push('assertRemoteManagementAuthority'); });
      fspMocks.rm.mockImplementation(async () => { order.push('fsp.rm'); });
      mocks.execGitFileAsync.mockImplementation(async (args) => {
        if (args[0] === 'worktree') throw new Error('worktree locked');
        if (args[0] === 'rev-parse') return `${SHA_A}\n`;
        return '';
      });

      const witness = makeWitness();
      const result = await removeAgentWorktree(PROJECT, makeAgent(), witness);

      expect(result).toEqual({ status: 'removed' });
      expect(mocks.logFailure).toHaveBeenCalledWith(
        'core:agent-config',
        'Git worktree removal failed, will clean up manually',
        expect.any(Error),
        { agentId: 'agent-1', worktreePath: WORKTREE },
      );
      expect(order).toEqual([
        'assertDeleteReview',
        'assertSameWorktree:full:true',
        'noteDeleteReviewEffect',
        'assertDeleteReview',
        'assertSameWorktree:folderOnly:true',
        'noteDeleteReviewEffect',
        'assertRemoteManagementAuthority',
        'fsp.rm',
      ]);
      expect(mocks.assertSameWorktree).toHaveBeenNthCalledWith(1, witness, WORKTREE, { goneIsFine: true });
      expect(mocks.assertSameWorktree).toHaveBeenNthCalledWith(2, witness, WORKTREE, { goneIsFine: true, folderOnly: true });
      expect(fspMocks.rm).toHaveBeenCalledWith(WORKTREE, { recursive: true, force: true });
    });

    it('propagates manual fsp.rm error (e.g. EBUSY) before deleting branch and still forgets delivered files', async () => {
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.pathExists.mockResolvedValue(true);
      mocks.execGitFileAsync.mockImplementation(async (args) => {
        if (args[0] === 'worktree') throw new Error('locked');
        return '';
      });
      fspMocks.rm.mockRejectedValue(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }));
      const witness = makeWitness();

      await expect(removeAgentWorktree(PROJECT, makeAgent(), witness)).rejects.toThrow('EBUSY');
      // Branch must NOT be deleted when folder removal fails.
      expect(mocks.execGitFileAsync).not.toHaveBeenCalledWith(expect.arrayContaining(['branch']), expect.anything());
      expect(mocks.forgetDeliveredFiles).toHaveBeenCalledWith(witness);
    });

    it('skips git commands and branch deletion when gitRoot is not a git repo, but removes leftover folder', async () => {
      mocks.isInsideGitRepo.mockResolvedValue(false);
      mocks.pathExists.mockResolvedValue(true);
      const patch = makePatchScope();

      const result = await savePatchScope.run(patch, () => removeAgentWorktree(PROJECT, makeAgent(), makeWitness()));

      expect(result).toBeUndefined();
      expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
      expect(fspMocks.rm).toHaveBeenCalledWith(WORKTREE, { recursive: true, force: true });
      // beforeRemoval runs only in the manual removal path, not the skipped git path.
      expect(patch.beforeRemoval).toHaveBeenCalledTimes(1);
      expect(patch.removalAttempted).toBe(true);
      expect(patch.worktreeRemoved).toBe(true);
    });

    it('does not delete branch when agent has no branch even in a git repo', async () => {
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.pathExists.mockResolvedValue(false);

      const result = await removeAgentWorktree(PROJECT, makeAgent({ branch: '' }), makeWitness());

      expect(result).toBeUndefined();
      expect(mocks.execGitFileAsync).toHaveBeenCalledTimes(1);
      expect(mocks.execGitFileAsync).toHaveBeenCalledWith(['worktree', 'remove', '--force', '--', WORKTREE], PROJECT);
    });

    it('uses targetProjectPath as gitRoot and removes empty enclosing dispatcher-helpers dir for project-targeted controller helpers', async () => {
      const agent = makeAgent({
        controllerHelper: true,
        targetProjectPath: TARGET_PROJECT,
        worktreePath: CONTROLLER_WT,
      });
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.isInsideDispatcherHelpersDir.mockImplementation((dir) => dir === SCRATCH_DIR);
      mocks.pathExists.mockImplementation(async (p) => p === SCRATCH_DIR);
      mocks.execGitFileAsync.mockImplementation(async (args) => {
        if (args[0] === 'rev-parse') return `${SHA_A}\n`;
        return '';
      });

      const result = await removeAgentWorktree(PROJECT, agent, makeWitness(CONTROLLER_WT));

      expect(result).toEqual({ status: 'removed' });
      expect(mocks.isInsideGitRepo).toHaveBeenCalledWith(TARGET_PROJECT);
      expect(mocks.execGitFileAsync).toHaveBeenCalledWith(['worktree', 'remove', '--force', '--', CONTROLLER_WT], TARGET_PROJECT);
      expect(mocks.execGitFileAsync).toHaveBeenCalledWith(['branch', '-D', '--', 'helper-1/standby'], TARGET_PROJECT);
      expect(fspMocks.rmdir).toHaveBeenCalledWith(SCRATCH_DIR);
    });

    it('ignores non-empty enclosing dir rmdir error and never rmdirs outside dispatcher-helpers or for regular agents', async () => {
      const agent = makeAgent({
        controllerHelper: true,
        targetProjectPath: TARGET_PROJECT,
        worktreePath: CONTROLLER_WT,
      });
      mocks.isInsideGitRepo.mockResolvedValue(false);
      mocks.isInsideDispatcherHelpersDir.mockReturnValue(true);
      mocks.pathExists.mockImplementation(async (p) => p === SCRATCH_DIR);
      fspMocks.rmdir.mockRejectedValue(Object.assign(new Error('ENOTEMPTY'), { code: 'ENOTEMPTY' }));

      await expect(removeAgentWorktree(PROJECT, agent, makeWitness(CONTROLLER_WT))).resolves.toBeUndefined();
      expect(fspMocks.rmdir).toHaveBeenCalledWith(SCRATCH_DIR);

      // Enclosing dir outside dispatcher-helpers must not be rmdir'd.
      vi.clearAllMocks();
      mocks.isInsideGitRepo.mockResolvedValue(false);
      mocks.isInsideDispatcherHelpersDir.mockReturnValue(false);
      mocks.pathExists.mockImplementation(async (p) => p === SCRATCH_DIR);
      await removeAgentWorktree(PROJECT, agent, makeWitness(CONTROLLER_WT));
      expect(fspMocks.rmdir).not.toHaveBeenCalled();

      // Non-controller agent must never rmdir its parent directory.
      vi.clearAllMocks();
      mocks.isInsideGitRepo.mockResolvedValue(false);
      mocks.isInsideDispatcherHelpersDir.mockReturnValue(true);
      mocks.pathExists.mockImplementation(async (p) => p === path.dirname(WORKTREE));
      await removeAgentWorktree(PROJECT, makeAgent({ controllerHelper: undefined }), makeWitness());
      expect(fspMocks.rmdir).not.toHaveBeenCalled();
    });

    it('skips rmdir when enclosing dispatcher-helpers dir does not exist', async () => {
      const agent = makeAgent({
        controllerHelper: true,
        targetProjectPath: TARGET_PROJECT,
        worktreePath: CONTROLLER_WT,
      });
      mocks.isInsideGitRepo.mockResolvedValue(false);
      mocks.isInsideDispatcherHelpersDir.mockReturnValue(true);
      mocks.pathExists.mockResolvedValue(false);

      await removeAgentWorktree(PROJECT, agent, makeWitness(CONTROLLER_WT));
      expect(fspMocks.rmdir).not.toHaveBeenCalled();
    });
  });

  describe('savePatchScope integration', () => {
    it('enforces patch.check, patch.beforeRemoval, removalAttempted, worktreeRemoved, and branch fence', async () => {
      const order: string[] = [];
      let attemptedBeforeGitWorktree = false;
      const patch = makePatchScope({
        check: vi.fn(() => { order.push('patch.check'); }),
        beforeRemoval: vi.fn(async () => { order.push('patch.beforeRemoval'); }),
      });
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.pathExists.mockResolvedValue(false);
      fspMocks.lstat.mockRejectedValue(enoent());
      mocks.execGitFileAsync.mockImplementation(async (args) => {
        if (args[0] === 'worktree') {
          order.push('git.worktree');
          attemptedBeforeGitWorktree = patch.removalAttempted;
          return '';
        }
        if (args[0] === 'rev-parse') return `${SHA_A}\n`;
        return '';
      });
      fspMocks.rm.mockImplementation(async () => { order.push('fsp.rm'); });

      const agent = makeAgent();
      const result = await savePatchScope.run(patch, () => removeAgentWorktree(PROJECT, agent, makeWitness()));

      expect(result).toEqual({ status: 'removed' });
      expect(attemptedBeforeGitWorktree).toBe(true);
      expect(patch.removalAttempted).toBe(true);
      expect(patch.worktreeRemoved).toBe(true);
      expect(patch.branch).toEqual({ status: 'removed' });
      expect(patch.check).toHaveBeenCalledWith(PROJECT, 'agent-1', agent);
      // Initial patch.check + 2 inside deleteAgentBranch (after rev-parse and before branch -D)
      expect(patch.check).toHaveBeenCalledTimes(3);
      expect(patch.beforeRemoval).toHaveBeenCalledTimes(1);
      expect(order.indexOf('patch.check')).toBe(0);
      expect(order.indexOf('patch.beforeRemoval')).toBeLessThan(order.indexOf('git.worktree'));
    });

    it('awaits second patch.beforeRemoval before manual fallback fsp.rm when git worktree remove leaves folder behind', async () => {
      let resolveSecond!: () => void;
      const secondGate = new Promise<void>((resolve) => { resolveSecond = resolve; });
      let beforeRemovalCalls = 0;
      const patch = makePatchScope({
        beforeRemoval: vi.fn(() => {
          beforeRemovalCalls++;
          return beforeRemovalCalls === 2 ? secondGate : Promise.resolve();
        }),
      });
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.pathExists.mockResolvedValue(true);
      mocks.execGitFileAsync.mockImplementation(async (args) => {
        if (args[0] === 'rev-parse') return `${SHA_A}\n`;
        return '';
      });

      const pending = savePatchScope.run(patch, () => removeAgentWorktree(PROJECT, makeAgent(), makeWitness()));
      await vi.waitFor(() => { expect(patch.beforeRemoval).toHaveBeenCalledTimes(2); });
      expect(fspMocks.rm).not.toHaveBeenCalled();
      resolveSecond();
      await pending;
      expect(fspMocks.rm).toHaveBeenCalledWith(WORKTREE, { recursive: true, force: true });
    });

    it('aborts before manual fallback fsp.rm and skips branch deletion when second patch.beforeRemoval rejects', async () => {
      let beforeRemovalCalls = 0;
      const patch = makePatchScope({
        beforeRemoval: vi.fn(async () => {
          beforeRemovalCalls++;
          if (beforeRemovalCalls === 2) throw new Error('worktree_changed_during_fallback');
        }),
      });
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.pathExists.mockResolvedValue(true);
      mocks.execGitFileAsync.mockResolvedValue('');

      await expect(
        savePatchScope.run(patch, () => removeAgentWorktree(PROJECT, makeAgent(), makeWitness())),
      ).rejects.toThrow('worktree_changed_during_fallback');
      expect(patch.beforeRemoval).toHaveBeenCalledTimes(2);
      expect(fspMocks.rm).not.toHaveBeenCalled();
      expect(mocks.execGitFileAsync).not.toHaveBeenCalledWith(expect.arrayContaining(['branch']), expect.anything());
    });

    it('records worktreeRemoved=false when lstat still sees the worktree path', async () => {
      const patch = makePatchScope();
      mocks.isInsideGitRepo.mockResolvedValue(false);
      mocks.pathExists.mockResolvedValue(false);
      fspMocks.lstat.mockResolvedValue({ isDirectory: () => true });

      await savePatchScope.run(patch, () => removeAgentWorktree(PROJECT, makeAgent(), makeWitness()));
      expect(patch.worktreeRemoved).toBe(false);
      expect(patch.removalAttempted).toBe(false);
    });

    it('aborts before git worktree remove if patch.beforeRemoval throws', async () => {
      const patch = makePatchScope({
        beforeRemoval: vi.fn(async () => { throw new Error('worktree_changed'); }),
      });
      mocks.isInsideGitRepo.mockResolvedValue(true);

      await expect(
        savePatchScope.run(patch, () => removeAgentWorktree(PROJECT, makeAgent(), makeWitness())),
      ).rejects.toThrow('worktree_changed');
      expect(patch.removalAttempted).toBe(false);
      expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    });

    it('aborts before any removal if initial patch.check throws', async () => {
      const patch = makePatchScope({
        check: vi.fn(() => { throw new Error('patch_changed'); }),
      });

      await expect(
        savePatchScope.run(patch, () => removeAgentWorktree(PROJECT, makeAgent(), makeWitness())),
      ).rejects.toThrow('patch_changed');
      expect(mocks.isInsideGitRepo).not.toHaveBeenCalled();
      expect(mocks.assertDeleteReview).not.toHaveBeenCalled();
    });

    it('propagates patch.check fence error during deleteAgentBranch and records kept branch on patch', async () => {
      let checkCount = 0;
      const patch = makePatchScope({
        check: vi.fn(() => {
          checkCount++;
          if (checkCount === 2) throw new Error('patch altered');
        }),
      });
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.pathExists.mockResolvedValue(false);
      mocks.execGitFileAsync.mockImplementation(async (args) => {
        if (args[0] === 'rev-parse') return `${SHA_A}\n`;
        return '';
      });

      await expect(
        savePatchScope.run(patch, () => removeAgentWorktree(PROJECT, makeAgent(), makeWitness())),
      ).rejects.toThrow('patch altered');
      expect(patch.branch).toEqual({ status: 'kept', reason: 'original authority changed before branch deletion' });
    });
  });
});

describe('getWorktreeStatus', () => {
  it('returns invalid empty status when agent is not found or has no worktreePath', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent({ id: 'other' })]);
    expect(await getWorktreeStatus(PROJECT, 'agent-1')).toEqual({
      isValid: false, branch: '', uncommittedFiles: [], unpushedCommits: [], hasRemote: false,
    });

    mocks.peekDurableConfigs.mockResolvedValue([makeAgent({ worktreePath: undefined })]);
    expect(await getWorktreeStatus(PROJECT, 'agent-1')).toEqual({
      isValid: false, branch: '', uncommittedFiles: [], unpushedCommits: [], hasRemote: false,
    });
  });

  it('fails closed when worktree folder exists without a .git entry', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    mocks.pathExists.mockImplementation(async (p) => p === WORKTREE);

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status).toEqual({
      isValid: true,
      branch: 'helper-1/standby',
      uncommittedFiles: [],
      unpushedCommits: [],
      hasRemote: false,
      checkError: `its folder is not a git worktree: ${WORKTREE} has no .git`,
    });
    expect(status.worktreeMissing).toBeUndefined();
  });

  it('returns invalid without error when worktree is missing and project is not a git repo', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent({ branch: undefined })]);
    mocks.pathExists.mockResolvedValue(false);
    mocks.probeGitWorkTree.mockResolvedValue(false);

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status).toEqual({
      isValid: false, branch: '', uncommittedFiles: [], unpushedCommits: [], hasRemote: false,
    });
    expect(mocks.commitsLostWith).not.toHaveBeenCalled();
  });

  it('fails closed with worktreeMissing when worktree is missing and probeGitWorkTree throws', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    mocks.pathExists.mockResolvedValue(false);
    mocks.probeGitWorkTree.mockRejectedValue(new Error('git binary missing'));

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status).toEqual({
      isValid: false,
      worktreeMissing: true,
      branch: 'helper-1/standby',
      uncommittedFiles: [],
      unpushedCommits: [],
      hasRemote: false,
      checkError: "couldn't read the project's repository: git binary missing",
    });
  });

  it('checks commits from projectPath with worktreeMissing=true when folder is gone but branch remains', async () => {
    const agent = makeAgent();
    const commit: GitLogEntry = { hash: SHA_B, shortHash: 'bbbbbbb', subject: 'wip', author: 'Dev', date: '2026-01-01' };
    mocks.peekDurableConfigs.mockResolvedValue([agent]);
    mocks.pathExists.mockResolvedValue(false);
    mocks.probeGitWorkTree.mockResolvedValue(true);
    mocks.commitsLostWith.mockResolvedValue({ commits: [commit], hasRemote: true });

    const status = await getWorktreeStatus(PROJECT, 'agent-1', ['sibling/standby']);
    expect(mocks.uncommittedChanges).not.toHaveBeenCalled();
    expect(mocks.commitsLostWith).toHaveBeenCalledWith(agent, PROJECT, false, ['sibling/standby']);
    expect(status).toEqual({
      isValid: true,
      worktreeMissing: true,
      branch: 'helper-1/standby',
      uncommittedFiles: [],
      unpushedCommits: [commit],
      hasRemote: true,
    });
  });

  it('returns invalid when both worktree folder and branch are gone (commitsLostWith returns null)', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    mocks.pathExists.mockResolvedValue(false);
    mocks.probeGitWorkTree.mockResolvedValue(true);
    mocks.commitsLostWith.mockResolvedValue(null);

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status).toEqual({
      isValid: false,
      branch: 'helper-1/standby',
      uncommittedFiles: [],
      unpushedCommits: [],
      hasRemote: false,
    });
  });

  it('maps uncommitted files (with and without hiddenByGit) and unpushed commits for an existing worktree', async () => {
    const agent = makeAgent();
    const commit: GitLogEntry = { hash: SHA_B, shortHash: 'bbbbbbb', subject: 'feat', author: 'Dev', date: '2026-01-01' };
    mocks.peekDurableConfigs.mockResolvedValue([agent]);
    mocks.pathExists.mockResolvedValue(true);
    mocks.uncommittedChanges.mockResolvedValue([
      { path: 'a.ts', status: 'M', staged: true, line: 'M  a.ts' },
      { path: 'b.ts', status: 'M', staged: false, hiddenByGit: 'skip-worktree' },
    ]);
    mocks.commitsLostWith.mockResolvedValue({ commits: [commit], hasRemote: false });

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(mocks.probeGitWorkTree).not.toHaveBeenCalled();
    expect(mocks.uncommittedChanges).toHaveBeenCalledWith(WORKTREE);
    expect(mocks.commitsLostWith).toHaveBeenCalledWith(agent, WORKTREE, true, []);
    expect(status).toEqual({
      isValid: true,
      branch: 'helper-1/standby',
      uncommittedFiles: [
        { path: 'a.ts', status: 'M', staged: true },
        { path: 'b.ts', status: 'M', staged: false, hiddenByGit: 'skip-worktree' },
      ],
      unpushedCommits: [commit],
      hasRemote: false,
    });
    expect('hiddenByGit' in status.uncommittedFiles[0]).toBe(false);
    expect('worktreeMissing' in status).toBe(false);
  });

  it('fails closed when uncommittedChanges rejects', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    mocks.pathExists.mockResolvedValue(true);
    mocks.uncommittedChanges.mockRejectedValue(new Error('index corrupt'));

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status).toEqual({
      isValid: true,
      branch: 'helper-1/standby',
      uncommittedFiles: [],
      unpushedCommits: [],
      hasRemote: false,
      checkError: "couldn't read its uncommitted files: index corrupt",
    });
  });

  it('fails closed when commitsLostWith rejects', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    mocks.pathExists.mockResolvedValue(true);
    mocks.commitsLostWith.mockRejectedValue(new Error('remote never fetched'));

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status).toEqual({
      isValid: true,
      branch: 'helper-1/standby',
      uncommittedFiles: [],
      unpushedCommits: [],
      hasRemote: false,
      checkError: "couldn't list the commits deleting it would lose: remote never fetched",
    });
  });
});
