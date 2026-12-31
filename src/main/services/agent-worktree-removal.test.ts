import * as path from 'path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig, GitLogEntry, GitOperation } from '../../shared/types';
import { FolderInspectionRefusal } from './agent-errors';
import { REAPPEARED, TrashFailedError } from './agent-folder-removal';
import type { LinkedWorktreeWitness } from './agent-folder-review';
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
  deleteReviewForceAllowed: vi.fn<() => boolean>(),
  hasDeleteReview: vi.fn<() => boolean>(),
  noteDeleteReviewEffect: vi.fn<() => void>(),
  noteDeleteReviewProgress: vi.fn<(progress: string) => void>(),
  ownsAgentBranch: vi.fn<(agent: Pick<DurableAgentConfig, 'branch' | 'branchOwned' | 'worktreePath'>) => boolean>(),
  execGitFileAsync: vi.fn<(args: string[], cwd: string) => Promise<string>>(),
  isInsideDispatcherHelpersDir: vi.fn<(dir: string) => boolean>(),
  peekDurableConfigs: vi.fn<(projectPath: string) => Promise<DurableAgentConfig[]>>(),
  holdsUnsaved: vi.fn<(folder: string) => Promise<boolean>>(),
  removeAgentFolder: vi.fn<typeof import('./agent-folder-removal').removeAgentFolder>(),
  unfinishedGitOperation: vi.fn<(folder: string) => GitOperation | undefined>(),
}));

const folderReviewMocks = vi.hoisted(() => ({
  agentFolderIdentity: vi.fn((): string | undefined => '1:2:3'),
  agentFolderKind: vi.fn(),
  assertCheckoutCurrent: vi.fn<() => void>(),
  assertRepositoryCurrent: vi.fn<() => void>(),
  removeReviewedPlainAgentFolder: vi.fn(),
  pinAgentStorage: vi.fn(),
  WORKTREE_CHANGED: 'The worktree changed during review.',
}));
const trashItem = vi.hoisted(() => vi.fn<(file: string) => Promise<void>>());
vi.mock('electron', async importOriginal => ({ ...await importOriginal<typeof import('electron')>(), shell: { trashItem } }));
vi.mock('./agent-folder-review', () => ({
  ...folderReviewMocks,
  reviewPlainAgentFolder: vi.fn(async () => ({ entries: [], complete: true, exists: true })),
  plainFolderReviewMessage: vi.fn(),
}));
vi.mock('fs/promises', () => fspMocks);
vi.mock('./remote-management-authority', () => ({ assertRemoteManagementAuthority: mocks.assertRemoteManagementAuthority }));
vi.mock('./log-service', () => ({ appLog: mocks.appLog }));
vi.mock('./agent-scratch', () => ({ existingScratchDirectory: vi.fn() }));
vi.mock('./agent-scratch-cleanup', () => ({ scratchInUse: vi.fn() }));
vi.mock('./fs-utils', () => ({ pathExists: mocks.pathExists }));
vi.mock('./git-service', () => ({ isInsideGitRepo: mocks.isInsideGitRepo }));
vi.mock('../telemetry/workspace', () => ({ stepUnderFlow: mocks.stepUnderFlow }));
vi.mock('./clubhouse-owned-files', () => ({ uncommittedChanges: mocks.uncommittedChanges }));
// The mocked Git answers every call alike; the real move is covered in agent-folder-removal.git.test.ts.
vi.mock('./agent-folder-removal', async importOriginal => ({
  ...await importOriginal<typeof import('./agent-folder-removal')>(), holdsUnsaved: mocks.holdsUnsaved, removeAgentFolder: mocks.removeAgentFolder,
}));
vi.mock('./unfinished-git-operation', () => ({ unfinishedGitOperation: mocks.unfinishedGitOperation, unfinishedInRecord: vi.fn() }));
vi.mock('./clubhouse-delivered-files', () => ({
  assertSameWorktree: mocks.assertSameWorktree,
  forgetDeliveredFiles: mocks.forgetDeliveredFiles,
  witnessWorktree: mocks.witnessWorktree,
}));
vi.mock('./agent-loss-checks', () => ({
  commitsLostWith: mocks.commitsLostWith,
  nestedWorkAtRisk: vi.fn(async () => []),
  probeGitWorkTree: mocks.probeGitWorkTree,
  SHA_PATTERN: /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i,
}));
vi.mock('./delete-review-guard', () => ({
  assertDeleteReview: mocks.assertDeleteReview,
  assertDeleteReviewCurrent: vi.fn(),
  deleteReviewForceAllowed: mocks.deleteReviewForceAllowed,
  hasDeleteReview: mocks.hasDeleteReview,
  noteDeleteReviewEffect: mocks.noteDeleteReviewEffect,
  noteDeleteReviewProgress: mocks.noteDeleteReviewProgress,
}));
vi.mock('./agent-git', () => ({
  ownsAgentBranch: mocks.ownsAgentBranch,
  execGitFileAsync: mocks.execGitFileAsync,
}));
vi.mock('./agent-worktree-plan', async importOriginal => ({
  ...await importOriginal<typeof import('./agent-worktree-plan')>(),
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
const moved = { link: false, worktree: true, keptNote: '' };
const unconfirmed = { permanent: false, confirmed: false, home: expect.anything(), authorize: expect.any(Function) };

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
  mocks.deleteReviewForceAllowed.mockReturnValue(true);
  mocks.hasDeleteReview.mockReturnValue(false);
  mocks.noteDeleteReviewEffect.mockImplementation(() => undefined);
  mocks.ownsAgentBranch.mockReturnValue(true);
  mocks.execGitFileAsync.mockResolvedValue('');
  mocks.isInsideDispatcherHelpersDir.mockReturnValue(false);
  mocks.peekDurableConfigs.mockResolvedValue([]);
  mocks.holdsUnsaved.mockResolvedValue(false);
  mocks.unfinishedGitOperation.mockReturnValue(undefined);
  mocks.removeAgentFolder.mockImplementation(async (_gitRoot, _folder, { authorize }) => { authorize(); return moved; });
  trashItem.mockResolvedValue(undefined);
  // These paths are not real. Real-Git suites cover what a verified missing folder allows.
  folderReviewMocks.pinAgentStorage.mockImplementation(() => { throw new Error('Agent storage is not a trusted directory.'); });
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
    expect(mocks.noteDeleteReviewProgress).not.toHaveBeenCalled();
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
      if (args[0] === 'branch') throw new Error('cannot delete checked out branch in /private/other-user/project');
      return '';
    });
    const report = vi.fn();
    const deleted = await deleteAgentBranch(PROJECT, makeAgent(), report);
    expect(deleted).toBe(false);
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'git refused (checked out, or unmerged)' });
    expect(JSON.stringify(mocks.appLog.mock.calls)).not.toContain('/private/other-user');
  });
});

describe('removeAgentWorktree', () => {
  beforeEach(() => {
    folderReviewMocks.assertCheckoutCurrent.mockReset();
    folderReviewMocks.assertRepositoryCurrent.mockReset();
    folderReviewMocks.agentFolderKind.mockImplementation(async (_root, agent: DurableAgentConfig, _purpose, capture?: (value: LinkedWorktreeWitness) => void) => {
      if (!agent.worktreePath) return 'missing';
      if (agent.controllerHelper && !agent.targetProjectPath && !agent.branch) return 'plain';
      capture?.({
        evidence: 'checkout', assertCurrent: folderReviewMocks.assertCheckoutCurrent,
        assertRepositoryCurrent: folderReviewMocks.assertRepositoryCurrent,
      });
      return 'git';
    });
    folderReviewMocks.removeReviewedPlainAgentFolder.mockImplementation(async (_dir, _review, check) => check());
  });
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
    mocks.probeGitWorkTree.mockResolvedValue(false);
    mocks.pathExists.mockResolvedValue(false);
    folderReviewMocks.agentFolderKind.mockResolvedValueOnce('missing');
    await removeAgentWorktree(PROJECT, makeAgent({ branchStartSha: undefined }), null);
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

  it('holds a missing folder without checkout provenance when its storage cannot be verified', async () => {
    folderReviewMocks.agentFolderKind.mockResolvedValueOnce('missing');
    await expect(removeAgentWorktree(PROJECT, makeAgent({ branchStartSha: undefined }), null))
      .rejects.toThrow('The missing worktree could not be checked.');
    expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    expect(fspMocks.rm).not.toHaveBeenCalled();
  });

  it.each(['absent folder', 'repository probe', 'agent storage'])('keeps a host path out of the delete result on an unreadable %s', async step => {
    folderReviewMocks.agentFolderKind.mockResolvedValueOnce('missing');
    const failure = Object.assign(new Error('EACCES /private/host/path'), { code: 'EACCES' });
    if (step === 'absent folder') fspMocks.lstat.mockRejectedValueOnce(failure);
    if (step === 'repository probe') mocks.probeGitWorkTree.mockRejectedValueOnce(failure);
    if (step === 'agent storage') folderReviewMocks.pinAgentStorage.mockImplementationOnce(() => { throw failure; });
    const record = makeAgent({ branchStartSha: undefined, ...(step === 'absent folder' && { branch: undefined }) });

    await expect(removeAgentWorktree(PROJECT, record, null)).rejects.toHaveProperty('message',
      'The missing worktree could not be checked. Review it in the project repository, or choose Leave files.');
    expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    expect(mocks.noteDeleteReviewEffect).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.appLog.mock.calls)).not.toContain('/private/host/path');
  });

  it('reports the original authority refusal if it retired during a missing folder check', async () => {
    folderReviewMocks.agentFolderKind.mockResolvedValueOnce('missing');
    const expired = new Error('authority retired');
    mocks.probeGitWorkTree.mockImplementationOnce(async () => {
      mocks.assertRemoteManagementAuthority.mockImplementationOnce(() => { throw expired; });
      throw new Error('Git failed in /private/host/path');
    });
    await expect(removeAgentWorktree(PROJECT, makeAgent({ branchStartSha: undefined }), null)).rejects.toBe(expired);
    expect(mocks.noteDeleteReviewEffect).not.toHaveBeenCalled();
  });

  it('refuses a missing checkout in a similarly named directory outside the selected agent storage', async () => {
    const selected = path.join(PROJECT, 'packages', 'app');
    const agent = makeAgent({ worktreePath: path.join(selected, '.clubhouse', 'agents-extra', 'helper-1') });
    folderReviewMocks.agentFolderKind.mockResolvedValueOnce('missing');
    folderReviewMocks.pinAgentStorage.mockReturnValueOnce({ canonical: selected, resolve: (dir: string) => dir });

    await expect(removeAgentWorktree(selected, agent, null)).rejects.toThrow('registration');

    expect(folderReviewMocks.pinAgentStorage).toHaveBeenCalledWith(selected);
    expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    expect(mocks.noteDeleteReviewEffect).not.toHaveBeenCalled();
  });

  it('holds a present interrupted checkout', async () => {
    const agent = makeAgent({ creation: { state: 'failed', startedAt: '', cleanupPending: true } });
    await expect(removeAgentWorktree(PROJECT, agent, makeWitness())).rejects.toThrow('interrupted checkout was preserved');
    expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    expect(fspMocks.rm).not.toHaveBeenCalled();
  });

  it('keeps the agent and its branch when something new is at the path after the move', async () => {
    fspMocks.lstat.mockResolvedValue({ isDirectory: () => true });

    await expect(removeAgentWorktree(PROJECT, makeAgent(), makeWitness())).rejects.toHaveProperty('message', REAPPEARED);

    expect(mocks.removeAgentFolder).toHaveBeenCalledTimes(1);
    expect(fspMocks.rm).not.toHaveBeenCalled();
    expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
  });

  it('says so, without the path, when it cannot check the path after the move', async () => {
    fspMocks.lstat.mockRejectedValueOnce(Object.assign(new Error('EACCES /private/host/path'), { code: 'EACCES' }));
    await expect(removeAgentWorktree(PROJECT, makeAgent(), makeWitness())).rejects.toHaveProperty('message',
      'Clubhouse moved the agent folder to the Trash but could not check that nothing is left at its path. The agent and its branch were kept. Check that path, then try again, or choose Leave files.');
    expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    expect(mocks.noteDeleteReviewProgress).toHaveBeenCalledExactlyOnceWith('checkout');
    expect(fspMocks.rm).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.appLog.mock.calls)).not.toContain('/private/host/path');
  });

  describe('a plain folder removal that stops part way', () => {
    const trashFailed = 'A verified delivery could not be moved to Trash. Review the remaining files and try again, or choose Leave files.';
    const gainedItems = 'The agent folder gained new items during removal. Review it again or choose Leave files.';
    const alreadyMoved = ' Earlier deliveries were already moved to Trash and can be restored from there.';

    /** Trashes two deliveries, then ends as the final directory removal would. */
    function removePlain(after?: Error): Promise<unknown> {
      folderReviewMocks.agentFolderKind.mockResolvedValueOnce('plain');
      folderReviewMocks.removeReviewedPlainAgentFolder.mockImplementationOnce(async (_dir, _review, _authorize, trash) => {
        await trash('first');
        await trash('second');
        if (after) throw after;
      });
      return removeAgentWorktree(PROJECT, makeAgent(), { plainIdentity: '1:2:3' }).then(
        () => { throw new Error('expected a refusal'); },
        (error: Error) => error.message,
      );
    }

    afterEach(() => {
      expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
      expect(fspMocks.rm).not.toHaveBeenCalled();
      expect(fspMocks.rmdir).not.toHaveBeenCalled();
    });

    it('claims nothing moved when the first Trash call fails', async () => {
      trashItem.mockRejectedValue(new Error('EPERM /private/first'));
      expect(await removePlain()).toBe(trashFailed);
      expect(trashItem).toHaveBeenCalledTimes(1);
      expect(mocks.noteDeleteReviewProgress).not.toHaveBeenCalled();
    });

    it('says earlier deliveries moved when a later Trash call fails', async () => {
      trashItem.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('EPERM /private/second'));
      expect(await removePlain()).toBe(trashFailed + alreadyMoved);
      expect(trashItem).toHaveBeenCalledTimes(2);
      expect(mocks.noteDeleteReviewProgress).toHaveBeenCalledExactlyOnceWith('trash');
    });

    it.each(['ENOTEMPTY', 'EEXIST'])('says deliveries moved when %s follows them', async code => {
      expect(await removePlain(Object.assign(new Error(`${code} /private/folder`), { code }))).toBe(gainedItems + alreadyMoved);
      expect(trashItem).toHaveBeenCalledTimes(2);
      expect(mocks.noteDeleteReviewProgress.mock.calls).toEqual([['trash'], ['trash']]);
    });

    it.each(['EACCES', 'EPERM', 'EBUSY'])('keeps the folder path out of a %s refusal after Trash', async code => {
      const error = Object.assign(new Error(`${code} /private/folder`), { code, syscall: 'rmdir', path: '/private/folder' });
      expect(await removePlain(error)).toBe(
        'The agent folder could not be removed. Review the remaining files and try again, or choose Leave files.' + alreadyMoved,
      );
      expect(trashItem).toHaveBeenCalledTimes(2);
    });

    it('checks approval again after each Trash call', async () => {
      folderReviewMocks.agentFolderKind.mockResolvedValueOnce('plain');
      folderReviewMocks.removeReviewedPlainAgentFolder.mockImplementationOnce(async (_dir, _review, authorize, trash) => {
        authorize();
        await trash('first');
        authorize();
        await trash('second');
      });
      trashItem.mockImplementationOnce(async () => {
        mocks.noteDeleteReviewEffect.mockImplementation(() => { throw new Error('Approval expired'); });
      });
      await expect(removeAgentWorktree(PROJECT, makeAgent(), { plainIdentity: '1:2:3' })).rejects.toHaveProperty('message', 'Approval expired' + alreadyMoved);
      expect(trashItem).toHaveBeenCalledExactlyOnceWith('first');
    });

    it.each(['Authority retired', 'The agent folder changed during removal.'])('keeps the refusal and Trash recovery advice after %s', async reason => {
      expect(await removePlain(new Error(reason))).toBe(reason + alreadyMoved);
    });

    it('claims nothing moved when new items appear before any delivery', async () => {
      folderReviewMocks.agentFolderKind.mockResolvedValueOnce('plain');
      folderReviewMocks.removeReviewedPlainAgentFolder.mockRejectedValueOnce(Object.assign(new Error('ENOTEMPTY'), { code: 'ENOTEMPTY' }));
      await expect(removeAgentWorktree(PROJECT, makeAgent(), { plainIdentity: '1:2:3' })).rejects.toHaveProperty('message', gainedItems);
      expect(trashItem).not.toHaveBeenCalled();
    });
  });

  it('removes an empty scratch folder through the same guarded operation as a plain helper', async () => {
    const scratch = makeAgent({ controllerHelper: true, branch: '', worktreePath: SCRATCH_DIR });
    const order: string[] = [];
    mocks.assertDeleteReview.mockImplementation(async () => { order.push('review'); });
    mocks.assertSameWorktree.mockImplementation(async () => { order.push('witness'); });
    mocks.noteDeleteReviewEffect.mockImplementation(() => { order.push('effect'); });
    mocks.noteDeleteReviewProgress.mockImplementation(progress => { order.push(progress); });
    mocks.assertRemoteManagementAuthority.mockImplementation(() => { order.push('authority'); });
    folderReviewMocks.removeReviewedPlainAgentFolder.mockImplementationOnce(async (_dir, _review, authorize) => {
      authorize();
      order.push('empty removal');
    });
    const witness = makeWitness(SCRATCH_DIR);
    await expect(removeAgentWorktree(PROJECT, scratch, witness)).resolves.toBeUndefined();
    expect(order).toEqual(['review', 'witness', 'review', 'effect', 'authority', 'empty removal', 'plain']);
    expect(mocks.assertDeleteReview).toHaveBeenCalledWith(PROJECT, scratch.id);
    expect(folderReviewMocks.removeReviewedPlainAgentFolder).toHaveBeenCalledWith(SCRATCH_DIR, expect.anything(), expect.any(Function), expect.any(Function));
    expect(fspMocks.rm).not.toHaveBeenCalled();
    expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
  });

  it('does not attempt removal when the controller folder fails scope admission', async () => {
    const outsideDir = path.resolve('/outside/not-a-dispatcher-helper');
    const scratch = makeAgent({ controllerHelper: true, branch: '', worktreePath: outsideDir });
    folderReviewMocks.agentFolderKind.mockRejectedValueOnce(new Error('outside expected storage'));
    await expect(removeAgentWorktree(PROJECT, scratch, makeWitness(outsideDir))).rejects.toThrow('outside expected storage');
    expect(folderReviewMocks.removeReviewedPlainAgentFolder).not.toHaveBeenCalled();
    expect(mocks.assertDeleteReview).not.toHaveBeenCalled();
    expect(fspMocks.rm).not.toHaveBeenCalled();
    expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
  });

  it('refuses a plain folder replaced after admission and before removal', async () => {
    const agent = makeAgent({ branch: undefined });
    folderReviewMocks.agentFolderKind.mockResolvedValueOnce('plain');
    folderReviewMocks.agentFolderIdentity
      .mockReturnValueOnce('1:2:3')
      .mockReturnValueOnce('1:4:5');

    await expect(removeAgentWorktree(PROJECT, agent, { plainIdentity: '1:2:3' }))
      .rejects.toThrow('folder was replaced during review');
    expect(mocks.noteDeleteReviewEffect).not.toHaveBeenCalled();
    expect(fspMocks.rm).not.toHaveBeenCalled();
    expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
  });

  it('skips a missing scratch folder without Git or filesystem removal', async () => {
    folderReviewMocks.agentFolderKind.mockResolvedValueOnce('missing');
    const scratch = makeAgent({ controllerHelper: true, branch: '', worktreePath: SCRATCH_DIR });
    await expect(removeAgentWorktree(PROJECT, scratch, makeWitness(SCRATCH_DIR))).resolves.toBeUndefined();
    expect(fspMocks.rm).not.toHaveBeenCalled();
    expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    expect(folderReviewMocks.removeReviewedPlainAgentFolder).not.toHaveBeenCalled();
  });

  it('checks the project repository for a controller helper with a verified Git worktree and no target', async () => {
    mocks.execGitFileAsync.mockResolvedValue(`${SHA_A}\n`);
    const scratch = makeAgent({ controllerHelper: true, branch: 'helper-1/standby', worktreePath: SCRATCH_DIR });
    await expect(removeAgentWorktree(PROJECT, scratch, makeWitness(SCRATCH_DIR))).resolves.toEqual({ status: 'removed' });
    expect(mocks.isInsideGitRepo).toHaveBeenCalledWith(PROJECT, true);
    expect(folderReviewMocks.removeReviewedPlainAgentFolder).not.toHaveBeenCalled();
  });

  describe('git worktree removal and branch cleanup', () => {
    it('moves the folder to the Trash and deletes the owned branch outside review', async () => {
      const order: string[] = [];
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.pathExists.mockResolvedValue(false);
      mocks.assertDeleteReview.mockImplementation(async () => { order.push('assertDeleteReview'); });
      mocks.assertSameWorktree.mockImplementation(async () => { order.push('assertSameWorktree'); });
      mocks.noteDeleteReviewEffect.mockImplementation(() => { order.push('noteDeleteReviewEffect'); });
      mocks.removeAgentFolder.mockImplementation(async (_gitRoot, _folder, { authorize }) => { authorize(); order.push('move'); return moved; });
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
        'assertSameWorktree',
        'noteDeleteReviewEffect',
        'move',
        'git:rev-parse',
        'git:branch',
      ]);
      expect(mocks.removeAgentFolder.mock.calls).toEqual([[PROJECT, WORKTREE, unconfirmed]]);
      expect(mocks.holdsUnsaved).not.toHaveBeenCalled();
      expect(fspMocks.rm).not.toHaveBeenCalled();
    });

    it('checks a reviewed checkout inside the removal step and moves it synchronously after the effect', async () => {
      const order: string[] = [];
      const agent = makeAgent();
      mocks.hasDeleteReview.mockReturnValue(true);
      mocks.deleteReviewForceAllowed.mockReturnValue(false);
      folderReviewMocks.agentFolderKind.mockImplementation(async (_root, _agent, _purpose, capture?: (value: LinkedWorktreeWitness) => void) => {
        order.push('classify');
        capture?.({
          evidence: 'checkout', assertCurrent: () => { order.push('identity'); },
          assertRepositoryCurrent: () => { order.push('repository'); },
        });
        return 'git';
      });
      mocks.assertDeleteReview.mockImplementation(async () => { order.push('review'); });
      mocks.assertSameWorktree.mockImplementation(async () => { order.push('witness'); });
      mocks.stepUnderFlow.mockImplementation((_name, run) => { order.push('step'); return run(); });
      mocks.noteDeleteReviewEffect.mockImplementation(() => {
        order.push('effect');
        queueMicrotask(() => { order.push('after effect'); });
      });
      mocks.holdsUnsaved.mockImplementation(async () => { order.push('unsaved?'); return false; });
      mocks.removeAgentFolder.mockImplementation(async (_gitRoot, _folder, { authorize }) => {
        authorize();
        order.push('move');
        await Promise.resolve();
        return moved;
      });
      mocks.execGitFileAsync.mockImplementation(async args => {
        order.push(`git ${args[0]}`);
        return args[0] === 'rev-parse' ? `${SHA_A}\n` : '';
      });
      mocks.noteDeleteReviewProgress.mockImplementation(progress => { order.push(progress); });

      await expect(removeAgentWorktree(PROJECT, agent, makeWitness())).resolves.toEqual({ status: 'removed' });

      expect(order).toEqual([
        'classify', 'review', 'witness', 'classify', 'witness', 'step', 'review', 'unsaved?', 'identity', 'effect', 'identity', 'move',
        'after effect', 'checkout', 'repository', 'git rev-parse', 'repository', 'git branch', 'branch',
      ]);
      expect(mocks.assertDeleteReview.mock.calls).toEqual([[PROJECT, agent.id], [PROJECT, agent.id]]);
      expect(fspMocks.rm).not.toHaveBeenCalled();
    });

    it('refuses unsaved work in a review without force, before the effect', async () => {
      mocks.hasDeleteReview.mockReturnValue(true);
      mocks.deleteReviewForceAllowed.mockReturnValue(false);
      mocks.holdsUnsaved.mockResolvedValue(true);

      await expect(removeAgentWorktree(PROJECT, makeAgent(), makeWitness())).rejects.toThrow('so nothing was deleted');

      expect(mocks.noteDeleteReviewEffect).not.toHaveBeenCalled();
      expect(mocks.removeAgentFolder).not.toHaveBeenCalled();
      expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    });

    it('refuses before the effect when the checkout changes inside the telemetry step', async () => {
      mocks.hasDeleteReview.mockReturnValue(true);
      const changed = new FolderInspectionRefusal(folderReviewMocks.WORKTREE_CHANGED);
      mocks.stepUnderFlow.mockImplementation(async (_name, run) => {
        await Promise.resolve();
        folderReviewMocks.assertCheckoutCurrent.mockImplementation(() => { throw changed; });
        return run();
      });

      await expect(removeAgentWorktree(PROJECT, makeAgent(), makeWitness())).rejects.toBe(changed);

      expect(mocks.assertDeleteReview).toHaveBeenCalledTimes(2);
      expect(mocks.noteDeleteReviewEffect).not.toHaveBeenCalled();
      expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    });

    it('keeps the branch and still forgets delivered files when the folder can\'t be removed', async () => {
      const refusal = new FolderInspectionRefusal('Its commits could not be kept.');
      mocks.removeAgentFolder.mockRejectedValue(refusal);
      const witness = makeWitness();

      await expect(removeAgentWorktree(PROJECT, makeAgent(), witness)).rejects.toBe(refusal);

      expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
      expect(mocks.noteDeleteReviewProgress).not.toHaveBeenCalled();
      expect(mocks.forgetDeliveredFiles).toHaveBeenCalledWith(witness);
    });

    it.each([
      ['an agent, whose folder is then listed as a leftover', {}, true],
      ['no controller helper, whose folder is in no list', { controllerHelper: true, targetProjectPath: TARGET_PROJECT, worktreePath: CONTROLLER_WT }, false],
    ] as const)('when the Trash refuses, lets go of %s', async (_who, fields, removed) => {
      mocks.removeAgentFolder.mockRejectedValue(new TrashFailedError('no Trash'));
      const result = removeAgentWorktree(PROJECT, makeAgent(fields), makeWitness());

      if (removed) await expect(result).resolves.toEqual({ status: 'kept', reason: 'its folder was kept' });
      else await expect(result).rejects.toThrow('no Trash');
      expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    });

    it('moves nothing once authority is retired', async () => {
      mocks.assertRemoteManagementAuthority.mockImplementation(() => { throw new Error('authority retired'); });

      await expect(removeAgentWorktree(PROJECT, makeAgent(), makeWitness())).rejects.toThrow('authority retired');

      expect(mocks.noteDeleteReviewEffect).not.toHaveBeenCalled();
      expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    });

    it('preserves a Git checkout when its repository becomes unavailable', async () => {
      mocks.isInsideGitRepo.mockResolvedValue(false);
      mocks.pathExists.mockResolvedValue(true);
      await expect(removeAgentWorktree(PROJECT, makeAgent(), makeWitness())).rejects.toThrow('repository is unavailable');
      expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
      expect(fspMocks.rm).not.toHaveBeenCalled();
    });

    it('does not delete branch when agent has no branch even in a git repo', async () => {
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.pathExists.mockResolvedValue(false);

      const result = await removeAgentWorktree(PROJECT, makeAgent({ branch: '' }), makeWitness());

      expect(result).toBeUndefined();
      expect(mocks.removeAgentFolder).toHaveBeenCalledTimes(1);
      expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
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
      expect(mocks.isInsideGitRepo).toHaveBeenCalledWith(TARGET_PROJECT, true);
      expect(mocks.removeAgentFolder).toHaveBeenCalledWith(TARGET_PROJECT, CONTROLLER_WT, unconfirmed);
      expect(mocks.execGitFileAsync).toHaveBeenCalledWith(['branch', '-D', '--', 'helper-1/standby'], TARGET_PROJECT);
      expect(fspMocks.rmdir).toHaveBeenCalledWith(SCRATCH_DIR);
    });

    it('ignores non-empty enclosing dir rmdir error and never rmdirs outside dispatcher-helpers or for regular agents', async () => {
      const agent = makeAgent({
        branch: undefined,
        controllerHelper: true,
        targetProjectPath: TARGET_PROJECT,
        worktreePath: CONTROLLER_WT,
      });
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.isInsideDispatcherHelpersDir.mockReturnValue(true);
      mocks.pathExists.mockImplementation(async (p) => p === SCRATCH_DIR);
      fspMocks.rmdir.mockRejectedValue(Object.assign(new Error('ENOTEMPTY'), { code: 'ENOTEMPTY' }));

      await expect(removeAgentWorktree(PROJECT, agent, makeWitness(CONTROLLER_WT))).resolves.toBeUndefined();
      expect(fspMocks.rmdir).toHaveBeenCalledWith(SCRATCH_DIR);

      // Enclosing dir outside dispatcher-helpers must not be rmdir'd.
      vi.clearAllMocks();
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.isInsideDispatcherHelpersDir.mockReturnValue(false);
      mocks.pathExists.mockImplementation(async (p) => p === SCRATCH_DIR);
      await removeAgentWorktree(PROJECT, agent, makeWitness(CONTROLLER_WT));
      expect(fspMocks.rmdir).not.toHaveBeenCalled();

      // Non-controller agent must never rmdir its parent directory.
      vi.clearAllMocks();
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.isInsideDispatcherHelpersDir.mockReturnValue(true);
      mocks.pathExists.mockImplementation(async (p) => p === path.dirname(WORKTREE));
      await removeAgentWorktree(PROJECT, makeAgent({ controllerHelper: undefined, branch: undefined }), makeWitness());
      expect(fspMocks.rmdir).not.toHaveBeenCalled();
    });

    it('skips rmdir when enclosing dispatcher-helpers dir does not exist', async () => {
      const agent = makeAgent({
        branch: undefined,
        controllerHelper: true,
        targetProjectPath: TARGET_PROJECT,
        worktreePath: CONTROLLER_WT,
      });
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.isInsideDispatcherHelpersDir.mockReturnValue(true);
      mocks.pathExists.mockResolvedValue(false);

      await removeAgentWorktree(PROJECT, agent, makeWitness(CONTROLLER_WT));
      expect(fspMocks.rmdir).not.toHaveBeenCalled();
    });
  });

  describe('savePatchScope integration', () => {
    it('enforces patch.check, patch.beforeRemoval, removalAttempted, worktreeRemoved, and branch fence', async () => {
      const order: string[] = [];
      let attemptedBeforeMove = false;
      const patch = makePatchScope({
        check: vi.fn(() => { order.push('patch.check'); }),
        beforeRemoval: vi.fn(async () => { order.push('patch.beforeRemoval'); }),
      });
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.pathExists.mockResolvedValue(false);
      fspMocks.lstat.mockRejectedValue(enoent());
      mocks.removeAgentFolder.mockImplementation(async (_gitRoot, _folder, { authorize }) => {
        authorize();
        order.push('move');
        attemptedBeforeMove = patch.removalAttempted;
        return moved;
      });
      mocks.execGitFileAsync.mockImplementation(async (args) => {
        if (args[0] === 'rev-parse') return `${SHA_A}\n`;
        return '';
      });
      fspMocks.rm.mockImplementation(async () => { order.push('fsp.rm'); });

      const agent = makeAgent();
      const result = await savePatchScope.run(patch, () => removeAgentWorktree(PROJECT, agent, makeWitness()));

      expect(result).toEqual({ status: 'removed' });
      expect(attemptedBeforeMove).toBe(true);
      expect(patch.removalAttempted).toBe(true);
      expect(patch.worktreeRemoved).toBe(true);
      expect(patch.branch).toEqual({ status: 'removed' });
      expect(patch.check).toHaveBeenCalledWith(PROJECT, 'agent-1', agent);
      // Initial patch.check + 2 inside deleteAgentBranch (after rev-parse and before branch -D)
      expect(patch.check).toHaveBeenCalledTimes(3);
      expect(patch.beforeRemoval).toHaveBeenCalledTimes(1);
      expect(order.indexOf('patch.check')).toBe(0);
      expect(order.indexOf('patch.beforeRemoval')).toBeLessThan(order.indexOf('move'));
    });

    it('does not report a removal attempt when approval expires before the move', async () => {
      const patch = makePatchScope();
      const refusal = new Error('Approval expired');
      mocks.noteDeleteReviewEffect.mockImplementationOnce(() => { throw refusal; });

      await expect(savePatchScope.run(patch, () => removeAgentWorktree(PROJECT, makeAgent(), makeWitness())))
        .rejects.toBe(refusal);
      expect(patch.beforeRemoval).toHaveBeenCalledTimes(1);
      expect(patch.removalAttempted).toBe(false);
      expect(patch.worktreeRemoved).toBe(false);
      expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    });

    it('keeps the patch accounting, the agent and the branch when the Trash refuses', async () => {
      const patch = makePatchScope();
      mocks.pathExists.mockResolvedValue(true);
      mocks.removeAgentFolder.mockImplementation(async (_gitRoot, _folder, { authorize }) => { authorize(); throw new TrashFailedError('no Trash'); });

      await expect(
        savePatchScope.run(patch, () => removeAgentWorktree(PROJECT, makeAgent(), makeWitness())),
      ).rejects.toThrow('no Trash');

      expect(patch.beforeRemoval).toHaveBeenCalledTimes(1);
      expect(patch.removalAttempted).toBe(true);
      expect(patch.worktreeRemoved).toBe(false);
      expect(patch.branch).toBeUndefined();
      expect(mocks.execGitFileAsync).not.toHaveBeenCalled();
    });

    it('records worktreeRemoved=false when lstat still sees the worktree path', async () => {
      const patch = makePatchScope();
      mocks.isInsideGitRepo.mockResolvedValue(true);
      mocks.pathExists.mockResolvedValue(false);
      fspMocks.lstat.mockResolvedValue({ isDirectory: () => true });

      await expect(savePatchScope.run(patch, () => removeAgentWorktree(PROJECT, makeAgent(), makeWitness())))
        .rejects.toThrow('something new is at its path');
      expect(patch.worktreeRemoved).toBe(false);
      expect(patch.removalAttempted).toBe(true);
      expect(mocks.execGitFileAsync).not.toHaveBeenCalledWith(expect.arrayContaining(['branch']), expect.anything());
    });

    it('aborts before the move if patch.beforeRemoval throws', async () => {
      const patch = makePatchScope({
        beforeRemoval: vi.fn(async () => { throw new Error('worktree_changed'); }),
      });
      mocks.isInsideGitRepo.mockResolvedValue(true);

      await expect(
        savePatchScope.run(patch, () => removeAgentWorktree(PROJECT, makeAgent(), makeWitness())),
      ).rejects.toThrow('worktree_changed');
      expect(patch.removalAttempted).toBe(false);
      expect(mocks.removeAgentFolder).not.toHaveBeenCalled();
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
  const unchecked = 'The missing worktree could not be checked. Review it in the project repository, or choose Leave files.';
  const privatePath = '/private/fixture/worktree';
  const storageRefusal = 'The plain agent folder is outside its expected storage.';

  beforeEach(() => {
    folderReviewMocks.agentFolderKind.mockImplementation(async (_root, agent: DurableAgentConfig) => {
      const wt = agent.worktreePath;
      if (!wt || !await mocks.pathExists(wt)) return 'missing';
      return await mocks.pathExists(path.join(wt, '.git')) ? 'git' : 'plain';
    });
  });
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

  it('reviews an empty folder independently of the project repository', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    mocks.pathExists.mockImplementation(async (p) => p === WORKTREE);

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status).toEqual({
      isValid: true,
      branch: '',
      uncommittedFiles: [],
      unpushedCommits: [],
      hasRemote: false,
      plainFolder: true,
    });
    expect(status.worktreeMissing).toBeUndefined();
    expect(mocks.probeGitWorkTree).not.toHaveBeenCalled();
    expect(mocks.commitsLostWith).not.toHaveBeenCalled();
  });

  it('returns invalid without probing Git when a branchless folder is missing', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent({ branch: undefined })]);
    mocks.pathExists.mockResolvedValue(false);

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status).toEqual({
      isValid: false, branch: '', uncommittedFiles: [], unpushedCommits: [], hasRemote: false,
    });
    expect(mocks.commitsLostWith).not.toHaveBeenCalled();
    expect(mocks.probeGitWorkTree).not.toHaveBeenCalled();
  });

  it('fails closed with worktreeMissing when worktree is missing and probeGitWorkTree throws', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    mocks.pathExists.mockResolvedValue(false);
    mocks.probeGitWorkTree.mockRejectedValue(new Error(`git could not start in ${privatePath}`));

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status).toEqual({
      isValid: false,
      worktreeMissing: true,
      branch: 'helper-1/standby',
      uncommittedFiles: [],
      unpushedCommits: [],
      hasRemote: false,
      checkError: unchecked,
    });
    expect(JSON.stringify(mocks.appLog.mock.calls)).not.toContain(privatePath);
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
      checkError: unchecked,
    });
  });

  it('keeps an unverifiable missing folder blocked even when its branch is gone', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    mocks.pathExists.mockResolvedValue(false);
    mocks.commitsLostWith.mockResolvedValue(null);

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status).toEqual({
      isValid: true,
      worktreeMissing: true,
      branch: 'helper-1/standby',
      uncommittedFiles: [],
      unpushedCommits: [],
      hasRemote: false,
      checkError: unchecked,
    });
  });

  it('only lists the branch commits of an agent whose creation a delete would cancel', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent({ creation: { state: 'creating', startedAt: '' } })]);
    mocks.pathExists.mockResolvedValue(false);

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status.checkError).toBeUndefined();
    expect(status).toMatchObject({ isValid: true, worktreeMissing: true });
    expect(folderReviewMocks.pinAgentStorage).not.toHaveBeenCalled();
  });

  it('reports a present interrupted checkout using the fixed refusal', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent({
      creation: { state: 'failed', startedAt: '', cleanupPending: true, reason: `Cleanup failed in ${privatePath}` },
    })]);
    mocks.pathExists.mockResolvedValue(true);

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status).toMatchObject({ isValid: true,
      checkError: 'The interrupted checkout was preserved. Back it up before removing it with Git, or choose Leave files.',
    });
    expect(JSON.stringify(status)).not.toContain(privatePath);
    expect(JSON.stringify(mocks.appLog.mock.calls)).not.toContain(privatePath);
    expect(mocks.commitsLostWith).not.toHaveBeenCalled();
  });

  it.each<[string, Error, string]>([
    ['native error', Object.assign(new Error(`EACCES ${privatePath}`), { path: privatePath }), 'could not inspect its folder'],
    ['storage refusal', new FolderInspectionRefusal(storageRefusal), `could not inspect its folder: ${storageRefusal}`],
  ])('fails closed for a folder inspection %s', async (_case, error, checkError) => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    folderReviewMocks.agentFolderKind.mockRejectedValueOnce(error);

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status).toMatchObject({ isValid: true, checkError });
    expect(JSON.stringify(status)).not.toContain(privatePath);
    expect(JSON.stringify(mocks.appLog.mock.calls)).not.toContain(privatePath);
    expect(mocks.uncommittedChanges).not.toHaveBeenCalled();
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
    expect('unfinished' in status).toBe(false);
  });

  it('reports an unfinished Git operation, and fails closed when that can\'t be checked', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    mocks.pathExists.mockResolvedValue(true);
    mocks.unfinishedGitOperation.mockReturnValue('rebase');
    expect(await getWorktreeStatus(PROJECT, 'agent-1')).toMatchObject({ uncommittedFiles: [], unfinished: 'rebase' });

    mocks.unfinishedGitOperation.mockImplementation(() => { throw new Error(`EACCES ${privatePath}`); });
    expect(await getWorktreeStatus(PROJECT, 'agent-1')).toMatchObject({ checkError: "couldn't check for an unfinished Git operation" });
  });

  it('fails closed without exposing a Git status error', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    mocks.pathExists.mockResolvedValue(true);
    mocks.uncommittedChanges.mockRejectedValue(new Error(`fatal: corrupt index in ${privatePath}`));

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status).toEqual({
      isValid: true,
      branch: 'helper-1/standby',
      uncommittedFiles: [],
      unpushedCommits: [],
      hasRemote: false,
      checkError: "couldn't read its uncommitted files",
    });
    expect(JSON.stringify(mocks.appLog.mock.calls)).not.toContain(privatePath);
  });

  it('fails closed without exposing a Git commit listing error', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    mocks.pathExists.mockResolvedValue(true);
    mocks.commitsLostWith.mockRejectedValue(new Error(`fatal: bad object in ${privatePath}`));

    const status = await getWorktreeStatus(PROJECT, 'agent-1');
    expect(status).toEqual({
      isValid: true,
      branch: 'helper-1/standby',
      uncommittedFiles: [],
      unpushedCommits: [],
      hasRemote: false,
      checkError: "couldn't list the commits deleting it would lose",
    });
    expect(JSON.stringify(mocks.appLog.mock.calls)).not.toContain(privatePath);
  });

  it('keeps the specific refusal for a remote that has never been fetched', async () => {
    mocks.peekDurableConfigs.mockResolvedValue([makeAgent()]);
    mocks.pathExists.mockResolvedValue(true);
    mocks.commitsLostWith.mockRejectedValue(new FolderInspectionRefusal('its remote has never been fetched'));

    expect(await getWorktreeStatus(PROJECT, 'agent-1')).toMatchObject({ isValid: true,
      checkError: "couldn't list the commits deleting it would lose: its remote has never been fetched",
    });
  });
});
