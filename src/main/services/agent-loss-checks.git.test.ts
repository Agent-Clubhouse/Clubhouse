import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let testHomeDir = '';
let realpathHook: ((p: string) => Promise<string> | undefined) | null = null;

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    realpath: async (p: Parameters<typeof actual.realpath>[0], ...rest: unknown[]) => {
      if (realpathHook) {
        const overridden = realpathHook(String(p));
        if (overridden) return overridden;
      }
      return (actual.realpath as (...args: unknown[]) => Promise<string>)(p, ...rest);
    },
  };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => testHomeDir,
  },
}));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('./log-failure', () => ({
  logFailure: vi.fn(),
}));

import * as agentGit from './agent-git';
import { agentRegistry } from './agent-registry';
import { agentScratchDir } from './agent-scratch';
import { withDeleteReview } from './delete-review-guard';
import { appLog } from './log-service';
import { withRemoteManagementAuthority } from './remote-management-authority';
import {
  LANDING_COMMIT_PATTERN,
  SHA_PATTERN,
  branchesDisposedWith,
  commitsLostWith,
  hasWorkAtRisk,
  probeGitWorkTree,
  removeScratchWorktrees,
  workLostWith,
} from './agent-loss-checks';

const tempDirs: string[] = [];
let seedRoot = '';
let seedLocalRepo = '';
let seedOriginBare = '';
let seedOriginRepo = '';

function mkTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initRepo(dir: string, defaultBranch = 'main'): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', defaultBranch);
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'config', 'commit.gpgsign', 'false');
}

function commitFile(dir: string, relPath: string, content: string, message: string): string {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf-8');
  git(dir, 'add', relPath);
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

function cloneSeedLocal(baseDir: string): string {
  const repo = path.join(baseDir, 'repo');
  fs.cpSync(seedLocalRepo, repo, { recursive: true });
  return repo;
}

function cloneSeedWithOrigin(baseDir: string): { repo: string; bare: string } {
  const bare = path.join(baseDir, 'origin.git');
  const repo = path.join(baseDir, 'repo');
  fs.cpSync(seedOriginBare, bare, { recursive: true });
  fs.cpSync(seedOriginRepo, repo, { recursive: true });
  // Point the copied repo's origin remote to its own isolated bare copy
  git(repo, 'remote', 'set-url', 'origin', bare);
  return { repo, bare };
}

function makeAgent(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'agent_1',
    name: 'Helper',
    color: 'blue',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('agent-loss-checks', () => {
  beforeAll(() => {
    seedRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'alc-seed-')));
    seedLocalRepo = path.join(seedRoot, 'local');
    initRepo(seedLocalRepo, 'main');
    commitFile(seedLocalRepo, 'README.md', 'base\n', 'initial commit');

    seedOriginBare = path.join(seedRoot, 'origin.git');
    fs.mkdirSync(seedOriginBare, { recursive: true });
    git(seedOriginBare, 'init', '--bare', '-b', 'main');

    seedOriginRepo = path.join(seedRoot, 'with-origin');
    fs.cpSync(seedLocalRepo, seedOriginRepo, { recursive: true });
    git(seedOriginRepo, 'remote', 'add', 'origin', seedOriginBare);
    git(seedOriginRepo, 'push', '-q', '-u', 'origin', 'main');
    git(seedOriginRepo, 'remote', 'set-head', 'origin', 'main');
  });

  afterAll(() => {
    if (seedRoot) removeTestTempDirSync(seedRoot);
  });

  beforeEach(() => {
    realpathHook = null;
    testHomeDir = mkTempDir('alc-home-');
  });

  afterEach(() => {
    realpathHook = null;
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      removeTestTempDirSync(dir);
    }
  });

  describe('pure pattern and risk predicates', () => {
    it('validates full SHA-1 and SHA-256 hex strings with SHA_PATTERN', () => {
      expect(SHA_PATTERN.test('a'.repeat(40))).toBe(true);
      expect(SHA_PATTERN.test('A1b2'.repeat(16))).toBe(true);
      expect(SHA_PATTERN.test('a'.repeat(39))).toBe(false);
      expect(SHA_PATTERN.test('a'.repeat(41))).toBe(false);
      expect(SHA_PATTERN.test('a'.repeat(63))).toBe(false);
      expect(SHA_PATTERN.test('a'.repeat(65))).toBe(false);
      expect(SHA_PATTERN.test(`${'a'.repeat(39)}g`)).toBe(false);
    });

    it('validates abbreviated and full SHAs with LANDING_COMMIT_PATTERN', () => {
      expect(LANDING_COMMIT_PATTERN.test('0123456')).toBe(true);
      expect(LANDING_COMMIT_PATTERN.test('AbCdEf0123456789')).toBe(true);
      expect(LANDING_COMMIT_PATTERN.test('f'.repeat(64))).toBe(true);
      expect(LANDING_COMMIT_PATTERN.test('012345')).toBe(false);
      expect(LANDING_COMMIT_PATTERN.test('f'.repeat(65))).toBe(false);
      expect(LANDING_COMMIT_PATTERN.test('HEAD~1')).toBe(false);
      expect(LANDING_COMMIT_PATTERN.test('--all')).toBe(false);
    });

    it('reports work at risk only for dirty files, unpushed commits, or check errors (not unmerged)', () => {
      expect(hasWorkAtRisk({ dirty: 0, unpushed: 0, unmerged: 0 })).toBe(false);
      expect(hasWorkAtRisk({ dirty: 0, unpushed: 0, unmerged: 12 })).toBe(false);
      expect(hasWorkAtRisk({ dirty: 0, unpushed: 0, unmerged: null, error: '' })).toBe(false);
      expect(hasWorkAtRisk({ dirty: 1, unpushed: 0, unmerged: 0 })).toBe(true);
      expect(hasWorkAtRisk({ dirty: 0, unpushed: 1, unmerged: 0 })).toBe(true);
      expect(hasWorkAtRisk({ dirty: 0, unpushed: 0, unmerged: 0, error: 'git failed' })).toBe(true);
    });
  });

  describe('probeGitWorkTree and branchesDisposedWith', () => {
    it('detects git worktrees vs non-git folders vs bare repos and fails closed on real git errors', async () => {
      const root = mkTempDir('alc-probe-');
      const repo = cloneSeedLocal(root);
      const sub = path.join(repo, 'nested');
      fs.mkdirSync(sub);

      expect(await probeGitWorkTree(repo)).toBe(true);
      expect(await probeGitWorkTree(sub)).toBe(true);

      const plain = path.join(root, 'plain');
      fs.mkdirSync(plain);
      expect(await probeGitWorkTree(plain)).toBe(false);

      const bare = path.join(root, 'bare.git');
      fs.cpSync(seedOriginBare, bare, { recursive: true });
      await expect(probeGitWorkTree(bare)).rejects.toThrow('outside its worktree');

      // Missing directory fails closed (throws rather than reading as false)
      await expect(probeGitWorkTree(path.join(root, 'does-not-exist'))).rejects.toThrow();
    });

    it('collects recorded branch and checked-out worktree branch, handling detached HEAD and missing worktrees', async () => {
      const root = mkTempDir('alc-branches-');
      const repo = cloneSeedLocal(root);
      const sha = git(repo, 'rev-parse', 'HEAD');

      const wt = path.join(root, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'wt-branch', wt);

      expect(await branchesDisposedWith(makeAgent({ branch: 'rec-branch' }))).toEqual(['rec-branch']);
      expect(await branchesDisposedWith(makeAgent())).toEqual([]);
      expect(await branchesDisposedWith(makeAgent({ branch: 'rec-branch', worktreePath: wt }))).toEqual(['rec-branch', 'wt-branch']);
      expect(await branchesDisposedWith(makeAgent({ worktreePath: path.join(root, 'missing') }))).toEqual([]);

      // Detached HEAD contributes no branch name
      git(wt, 'checkout', '-q', '--detach', sha);
      expect(await branchesDisposedWith(makeAgent({ branch: 'rec-branch', worktreePath: wt }))).toEqual(['rec-branch']);
      expect(await branchesDisposedWith(makeAgent({ worktreePath: wt }))).toEqual([]);
    });
  });

  describe('commitsLostWith', () => {
    it('returns null when neither worktree nor recorded branch exists', async () => {
      const root = mkTempDir('alc-commits-null-');
      const repo = cloneSeedLocal(root);
      expect(await commitsLostWith(makeAgent({ branch: 'nonexistent' }), repo, false, [])).toBeNull();
    });

    it('lists lost commits without a remote, preserves pipe characters in subjects, and respects surviving vs alsoDeleted branches', async () => {
      const root = mkTempDir('alc-commits-local-');
      const repo = cloneSeedLocal(root);

      const wt = path.join(root, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/work', wt);
      const lostSha = commitFile(wt, 'b.txt', '2\n', 'fix: handle a | b | c safely');

      const res = await commitsLostWith(makeAgent({ branch: 'agent/work', worktreePath: wt }), wt, true, []);
      expect(res).not.toBeNull();
      expect(res!.hasRemote).toBe(false);
      expect(res!.commits).toHaveLength(1);
      expect(res!.commits[0]).toMatchObject({
        hash: lostSha,
        subject: 'fix: handle a | b | c safely',
        author: 'Test User',
      });
      expect(res!.commits[0].shortHash.length).toBeGreaterThanOrEqual(4);
      expect(res!.commits[0].date).toMatch(/^\d{4}-\d{2}-\d{2}/);

      // Another local branch holding the commit makes it safe unless alsoDeleted includes it
      git(repo, 'branch', 'sibling', 'agent/work');
      expect((await commitsLostWith(makeAgent({ branch: 'agent/work', worktreePath: wt }), wt, true, []))!.commits).toEqual([]);
      expect((await commitsLostWith(makeAgent({ branch: 'agent/work', worktreePath: wt }), wt, true, ['sibling']))!.commits).toHaveLength(1);

      // When wtExists=false, gitRoot's checked-out branch (main) is NOT treated as doomed
      git(repo, 'merge', '-q', 'agent/work');
      expect((await commitsLostWith(makeAgent({ branch: 'agent/work' }), repo, false, ['sibling']))!.commits).toEqual([]);
    });

    it('reports hasRemote=true with a fetched remote and fails closed when remote was never fetched', async () => {
      const root = mkTempDir('alc-commits-remote-');
      const { repo } = cloneSeedWithOrigin(root);
      const wt = path.join(root, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/work', wt);
      commitFile(wt, 'b.txt', '2\n', 'unpushed');

      const res = await commitsLostWith(makeAgent({ branch: 'agent/work', worktreePath: wt }), wt, true, []);
      expect(res?.hasRemote).toBe(true);
      expect(res?.commits).toHaveLength(1);

      git(wt, 'push', '-q', 'origin', 'agent/work');
      const afterPush = await commitsLostWith(makeAgent({ branch: 'agent/work', worktreePath: wt }), wt, true, []);
      expect(afterPush).toEqual({ commits: [], hasRemote: true });

      // Never-fetched remote fails closed
      const unfetched = cloneSeedLocal(path.join(root, 'unfetched'));
      git(unfetched, 'remote', 'add', 'origin', path.join(root, 'origin.git'));
      await expect(commitsLostWith(makeAgent({ branch: 'main' }), unfetched, true, [])).rejects.toThrow('its remote has never been fetched');
    });
  });

  describe('workLostWith — own worktree, branches, start commit, and landed proof', () => {
    it('handles controller helpers without git, controller helpers with targetProjectPath, non-git folders, and corrupt worktrees', async () => {
      const root = mkTempDir('alc-root-');
      const plain = path.join(root, 'plain');
      fs.mkdirSync(plain);

      // Controller helper without targetProjectPath or branch returns nothing lost even when projectPath is a dirty git repo
      const targetRepo = cloneSeedLocal(path.join(root, 'target'));
      git(targetRepo, 'checkout', '-q', '-b', 'helper/ch');
      commitFile(targetRepo, 'b.txt', '2\n', 'helper commit');
      git(targetRepo, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(targetRepo, 'root-dirty.txt'), 'dirty\n');

      const gitSpy = vi.spyOn(agentGit, 'execGitFileAsync');
      expect(await workLostWith(targetRepo, makeAgent({ controllerHelper: true }), undefined, [])).toEqual({ dirty: 0, unpushed: 0, unmerged: 0 });
      expect(gitSpy).not.toHaveBeenCalled();
      gitSpy.mockRestore();
      // Non-git project with no worktree returns nothing lost even when a branch name is recorded
      expect(await workLostWith(plain, makeAgent({ branch: 'some-branch' }), undefined, [])).toEqual({ dirty: 0, unpushed: 0, unmerged: 0 });

      // Corrupt worktree (folder exists without .git) fails closed
      const corruptWt = path.join(root, 'corrupt-wt');
      fs.mkdirSync(corruptWt);
      await expect(workLostWith(plain, makeAgent({ worktreePath: corruptWt }), undefined, [])).rejects.toThrow('outside its expected storage');

      // A checkout belonging to another repository cannot be reviewed under a plain project
      const validWt = path.join(root, 'valid-wt');
      git(targetRepo, 'worktree', 'add', '-q', '-b', 'wt/non-git-root', validWt);
      fs.writeFileSync(path.join(validWt, 'wip.txt'), 'wip\n');
      await expect(workLostWith(plain, makeAgent({ branch: 'wt/non-git-root', worktreePath: validWt }), undefined, [])).rejects.toThrow('does not match');

      // Controller helper with targetProjectPath checks targetRepo; missing worktreePath ignores root-dirty.txt and main's HEAD
      const checks = await workLostWith(plain, makeAgent({
        controllerHelper: true,
        targetProjectPath: targetRepo,
        branch: 'helper/ch',
      }), undefined, []);
      expect(checks.dirty).toBe(0);
      expect(checks.unpushed).toBe(1);
      expect(checks.unmerged).toBe(1);
      expect(checks.unmergedBase).toBe('main');

      // Controller helper with branch (and no targetProjectPath) still checks projectPath
      expect((await workLostWith(targetRepo, makeAgent({ controllerHelper: true, branch: 'helper/ch' }), undefined, [])).unpushed).toBe(1);

      // Non-controller agent ignores targetProjectPath and checks projectPath instead
      const cleanRepo = cloneSeedLocal(path.join(root, 'clean'));
      expect((await workLostWith(cleanRepo, makeAgent({ targetProjectPath: targetRepo, branch: 'helper/ch' }), undefined, [])).unpushed).toBe(0);

      // Missing worktree and missing branch in a valid git repo -> nothing lost
      expect(await workLostWith(targetRepo, makeAgent({ branch: 'gone' }), undefined, [])).toEqual({ dirty: 0, unpushed: 0, unmerged: 0 });
    });

    it('detects dirty files, resolves local master and parentBranch merge bases, and handles missing merge base', async () => {
      const root = mkTempDir('alc-local-base-');
      const repo = cloneSeedLocal(root);
      git(repo, 'branch', '-m', 'main', 'master');

      const wt = path.join(root, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/m', wt);
      fs.writeFileSync(path.join(wt, 'untracked.txt'), 'wip\n');

      const checks = await workLostWith(repo, makeAgent({ branch: 'agent/m', worktreePath: wt }), undefined, []);
      expect(checks.dirty).toBe(1);
      expect(checks.unpushed).toBe(0);
      expect(checks.unmerged).toBe(0);
      expect(checks.unmergedBase).toBe('master');
      expect(hasWorkAtRisk(checks)).toBe(true);

      // Repo with custom branch (no main/master): falls back to parentBranch, or null if parentBranch missing
      git(repo, 'branch', '-m', 'master', 'develop');
      commitFile(wt, 'b.txt', '2\n', 'work');

      const withParent = await workLostWith(repo, makeAgent({ branch: 'agent/m', worktreePath: wt }), 'develop', []);
      expect(withParent.unmerged).toBe(1);
      expect(withParent.unmergedBase).toBe('develop');

      const noBase = await workLostWith(repo, makeAgent({ branch: 'agent/m', worktreePath: wt }), 'missing-parent', []);
      expect(noBase.unmerged).toBeNull();
      expect(noBase).not.toHaveProperty('unmergedBase');
    });

    it('excludes shared history before createdFromCommit when base survives and counts it when base is alsoDisposed', async () => {
      const root = mkTempDir('alc-start-');
      const { repo } = cloneSeedWithOrigin(root);

      // Unpushed local feature-base with 2 commits
      git(repo, 'checkout', '-q', '-b', 'feature-base');
      commitFile(repo, 'f1.txt', '1\n', 'shared 1');
      const sharedTip = commitFile(repo, 'f2.txt', '2\n', 'shared 2');
      git(repo, 'checkout', '-q', 'main');

      const wt = path.join(root, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/sub', wt, 'feature-base');

      // Zero commits past createdFromCommit while feature-base survives -> 0 unpushed and no landedProof
      const zeroOwn = await workLostWith(repo, makeAgent({
        branch: 'agent/sub',
        worktreePath: wt,
        createdFromCommit: sharedTip,
      }), undefined, []);
      expect(zeroOwn.unpushed).toBe(0);
      expect(zeroOwn.landedProof).toBeUndefined();
      expect(zeroOwn.unmerged).toBe(2);
      expect(zeroOwn.unmergedBase).toBe('origin/main');

      // Zero commits past createdFromCommit when feature-base is ALSO disposed (a===0, b===2) -> 2 unpushed
      const zeroOwnDisposedBase = await workLostWith(repo, makeAgent({
        branch: 'agent/sub',
        worktreePath: wt,
        createdFromCommit: sharedTip,
      }), undefined, ['feature-base']);
      expect(zeroOwnDisposedBase.unpushed).toBe(2);

      // 1 commit past createdFromCommit while feature-base survives -> only 1 unpushed (exact inclusion-exclusion)
      commitFile(wt, 'own.txt', 'own\n', 'own work');
      const oneOwn = await workLostWith(repo, makeAgent({
        branch: 'agent/sub',
        worktreePath: wt,
        createdFromCommit: sharedTip,
      }), undefined, []);
      expect(oneOwn.unpushed).toBe(1);
      expect(oneOwn.unpushedCommits).toHaveLength(1);
      expect(oneOwn.unpushedCommits![0].subject).toBe('own work');
      expect(oneOwn.unpushedCommits![0].ref).toBe('agent/sub');

      // If feature-base is ALSO disposed, shared commits lose their only surviving ref -> all 3 are unpushed!
      const allLost = await workLostWith(repo, makeAgent({
        branch: 'agent/sub',
        worktreePath: wt,
        createdFromCommit: sharedTip,
      }), undefined, ['feature-base']);
      expect(allLost.unpushed).toBe(3);
    });

    it('supports branchStartSha fallback, rejects non-SHA start refs, and omits landedProof when total is 0', async () => {
      const root = mkTempDir('alc-start-edge-');
      const { repo } = cloneSeedWithOrigin(root);

      // Clean branch identical to origin/main returns unpushed=0 with NO bogus landedProof
      const pushedWt = path.join(root, 'pushed-wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/pushed', pushedWt, 'main');
      const pushedChecks = await workLostWith(repo, makeAgent({ branch: 'agent/pushed', worktreePath: pushedWt }), undefined, []);
      expect(pushedChecks.unpushed).toBe(0);
      expect(pushedChecks.landedProof).toBeUndefined();

      // Zero commits past createdFromCommit whose content also matches origin/main still returns no landedProof
      git(repo, 'checkout', '-q', '-b', 'same-content-base', 'main');
      git(repo, 'commit', '--allow-empty', '-q', '-m', 'empty shared base');
      const emptyBaseTip = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'branch', 'agent/same-content', emptyBaseTip);
      git(repo, 'checkout', '-q', 'main');
      const zeroMatching = await workLostWith(repo, makeAgent({
        branch: 'agent/same-content',
        createdFromCommit: emptyBaseTip,
      }), undefined, []);
      expect(zeroMatching.unpushed).toBe(0);
      expect(zeroMatching.landedProof).toBeUndefined();

      // Unpushed local feature-base with 2 commits + 1 own commit
      git(repo, 'checkout', '-q', '-b', 'feature-base');
      commitFile(repo, 'f1.txt', '1\n', 'shared 1');
      const sharedTip = commitFile(repo, 'f2.txt', '2\n', 'shared 2');
      git(repo, 'checkout', '-q', 'main');
      const wt = path.join(root, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/sub', wt, 'feature-base');
      commitFile(wt, 'own.txt', 'own\n', 'own work');

      // Non-SHA createdFromCommit ref is rejected by SHA_PATTERN -> counts all 3 commits
      const nonShaStart = await workLostWith(repo, makeAgent({
        branch: 'agent/sub',
        worktreePath: wt,
        createdFromCommit: 'feature-base',
      }), undefined, []);
      expect(nonShaStart.unpushed).toBe(3);

      // branchStartSha fallback works identically when createdFromCommit is absent
      const viaBranchStart = await workLostWith(repo, makeAgent({
        branch: 'agent/sub',
        worktreePath: wt,
        branchStartSha: sharedTip,
      }), undefined, []);
      expect(viaBranchStart.unpushed).toBe(1);
    });

    it('caps unpushedCommits at 10 and labels distinct detached HEAD and branch targets', async () => {
      const root = mkTempDir('alc-cap-');
      const { repo } = cloneSeedWithOrigin(root);
      const baseSha = git(repo, 'rev-parse', 'HEAD');

      const wt = path.join(root, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/cap', wt);

      // Build 6 commits on agent/cap and 6 on detached HEAD so the 10-commit cap triggers mid-loop on target #2
      const buildBatch = (ref: string, prefix: string, count: number) => {
        const stream = Array.from({ length: count }, (_, i) => {
          const mark = i + 1;
          const from = i === 0 ? `from ${baseSha}` : `from :${mark - 1}`;
          const content = `${prefix}-${mark}\n`;
          return `commit ${ref}\nmark :${mark}\ncommitter Test User <test@example.invalid> ${1700000000 + i} +0000\ndata ${prefix.length + 3}\n${prefix} ${String(mark).padStart(2, '0')}\n${from}\nM 100644 inline ${prefix}${mark}.txt\ndata ${content.length}\n${content}`;
        }).join('');
        execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: stream, windowsHide: true });
      };
      buildBatch('refs/heads/agent/cap', 'branch', 6);
      buildBatch('refs/heads/tmp-batch', 'detached', 6);
      const detachedTip = git(repo, 'rev-parse', 'refs/heads/tmp-batch');
      git(repo, 'branch', '-D', 'tmp-batch');
      git(wt, 'checkout', '-q', '--detach', detachedTip);

      const multi = await workLostWith(repo, makeAgent({ branch: 'agent/cap', worktreePath: wt }), undefined, []);
      expect(multi.unpushed).toBe(12); // 6 on detached HEAD + 6 on agent/cap
      expect(multi.unpushedCommits).toHaveLength(10); // capped at MAX_LISTED_UNPUSHED_COMMITS
      expect(multi.unpushedCommits![0].ref).toBe('HEAD');
      expect(multi.unpushedCommits![9].ref).toBe('agent/cap');
    });

    it('proves squash-landed commits via merge-tree and honors valid handoff.landingCommit after origin moves on', async () => {
      const root = mkTempDir('alc-landed-');
      const { repo } = cloneSeedWithOrigin(root);

      const wt = path.join(root, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/feat', wt);
      commitFile(wt, 'feat.txt', 'line1\n', 'feat part 1');
      commitFile(wt, 'feat.txt', 'line1\nline2\n', 'feat part 2');

      // Before landing: 2 unpushed commits, no landedProof
      const before = await workLostWith(repo, makeAgent({ branch: 'agent/feat', worktreePath: wt }), undefined, []);
      expect(before.unpushed).toBe(2);
      expect(before.landedProof).toBeUndefined();

      // Squash-land onto origin/main
      const landedSha = commitFile(repo, 'feat.txt', 'line1\nline2\n', 'feat squash (#1)');
      git(repo, 'push', '-q', 'origin', 'main');

      const afterLand = await workLostWith(repo, makeAgent({ branch: 'agent/feat', worktreePath: wt }), undefined, []);
      expect(afterLand.unpushed).toBe(0);
      expect(afterLand.landedProof).toMatchObject({
        commitCount: 2,
        commit: landedSha.toLowerCase(),
        remoteDefaultBranch: 'origin/main',
      });
      expect(afterLand.landedProof!.shortCommit.length).toBeGreaterThanOrEqual(4);

      // Origin moves ahead and edits the same line (conflicting with agent/feat at tip)
      commitFile(repo, 'feat.txt', 'line1\nline2-edited-later\n', 'later edit on main');
      git(repo, 'push', '-q', 'origin', 'main');

      // Without handoff.landingCommit, tip conflicts (exit code 1) -> treated as unpushed without logging an error
      vi.mocked(appLog).mockClear();
      const withoutHint = await workLostWith(repo, makeAgent({ branch: 'agent/feat', worktreePath: wt }), undefined, []);
      expect(withoutHint.unpushed).toBe(2);
      expect(withoutHint.landedProof).toBeUndefined();
      expect(appLog).not.toHaveBeenCalled();

      // With valid handoff.landingCommit (ancestor of origin/main) -> still proven landed!
      const withHint = await workLostWith(repo, makeAgent({
        branch: 'agent/feat',
        worktreePath: wt,
        handoff: { landingCommit: landedSha.slice(0, 10) } as DurableAgentConfig['handoff'],
      }), undefined, []);
      expect(withHint.unpushed).toBe(0);
      expect(withHint.landedProof?.commit).toBe(landedSha.toLowerCase());
    });

    it('rejects non-SHA and forged landingCommit hints and ignores gitRoot HEAD when wtExists is false', async () => {
      const root = mkTempDir('alc-landed-hints-');
      const { repo } = cloneSeedWithOrigin(root);

      const wt = path.join(root, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/feat', wt);
      commitFile(wt, 'feat.txt', 'line1\nline2\n', 'feat work');
      const landedSha = commitFile(repo, 'feat.txt', 'line1\nline2\n', 'feat squash (#1)');
      git(repo, 'push', '-q', 'origin', 'main');
      commitFile(repo, 'feat.txt', 'line1\nline2-edited-later\n', 'later edit on main');
      git(repo, 'push', '-q', 'origin', 'main');

      // Non-SHA landingCommit ref (e.g. origin/main~1) is rejected by LANDING_COMMIT_PATTERN
      const withRefHint = await workLostWith(repo, makeAgent({
        branch: 'agent/feat',
        worktreePath: wt,
        handoff: { landingCommit: 'origin/main~1' } as DurableAgentConfig['handoff'],
      }), undefined, []);
      expect(withRefHint.unpushed).toBe(1);
      expect(withRefHint.landedProof).toBeUndefined();

      // Missing worktree (wtExists=false) with landed branch ignores an unpushed commit on gitRoot's HEAD
      commitFile(repo, 'root-unpushed.txt', 'only on local main\n', 'unpushed on local main');
      const landedWithoutWt = await workLostWith(repo, makeAgent({
        branch: 'agent/feat',
        worktreePath: path.join(root, 'gone-wt'),
        handoff: { landingCommit: landedSha } as DurableAgentConfig['handoff'],
      }), undefined, []);
      expect(landedWithoutWt.unpushed).toBe(0);
      expect(landedWithoutWt.landedProof?.commit).toBe(landedSha.toLowerCase());
      git(repo, 'reset', '--hard', '-q', 'origin/main');

      // Forged landingCommit (not an ancestor of origin/main) is ignored -> falls back to tip -> unpushed
      const forgedSha = git(wt, 'rev-parse', 'HEAD');
      const withForged = await workLostWith(repo, makeAgent({
        branch: 'agent/feat',
        worktreePath: wt,
        handoff: { landingCommit: forgedSha } as DurableAgentConfig['handoff'],
      }), undefined, []);
      expect(withForged.unpushed).toBe(1);
      expect(withForged.landedProof).toBeUndefined();
    });

    it('skips pushed target in multi-target landedProof and counts only unlanded target when mixed', async () => {
      const root = mkTempDir('alc-landed-multi-');
      const { repo } = cloneSeedWithOrigin(root);

      const wt = path.join(root, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/feat', wt);
      commitFile(wt, 'feat.txt', 'line1\nline2\n', 'feat work');
      const landedSha = commitFile(repo, 'feat.txt', 'line1\nline2\n', 'feat squash (#1)');
      git(repo, 'push', '-q', 'origin', 'main');

      // Two targets: detached HEAD pushed to another remote branch (0 unsaved, NOT landed on origin/main) + landed branch -> still proves landed!
      git(wt, 'checkout', '-q', '--detach', landedSha);
      commitFile(wt, 'pushed-elsewhere.txt', 'on side branch\n', 'pushed to side');
      git(wt, 'push', '-q', 'origin', 'HEAD:refs/heads/side-branch');
      const pushedHeadLandedBranch = await workLostWith(repo, makeAgent({
        branch: 'agent/feat',
        worktreePath: wt,
        handoff: { landingCommit: landedSha } as DurableAgentConfig['handoff'],
      }), undefined, []);
      expect(pushedHeadLandedBranch.unpushed).toBe(0);
      expect(pushedHeadLandedBranch.landedProof?.commit).toBe(landedSha.toLowerCase());

      // Two targets where branch is landed but detached HEAD has new unlanded work -> only unlanded target counts
      commitFile(wt, 'extra.txt', 'not landed\n', 'extra detached commit');
      const partial = await workLostWith(repo, makeAgent({
        branch: 'agent/feat',
        worktreePath: wt,
        handoff: { landingCommit: landedSha } as DurableAgentConfig['handoff'],
      }), undefined, []);
      expect(partial.unpushed).toBe(1);
      expect(partial.landedProof).toBeUndefined();
      expect(partial.unpushedCommits?.map((c) => c.subject)).toEqual(['extra detached commit']);
    });

    it('resolves sole non-origin remote default branch and returns null when multiple non-origin remotes are ambiguous', async () => {
      const root = mkTempDir('alc-multi-remote-');
      const bare = path.join(root, 'up.git');
      fs.mkdirSync(bare, { recursive: true });
      git(bare, 'init', '--bare', '-b', 'master');

      const repo = cloneSeedLocal(root);
      git(repo, 'branch', '-m', 'main', 'master');
      git(repo, 'remote', 'add', 'upstream', bare);
      git(repo, 'push', '-q', 'upstream', 'master');

      const wt = path.join(root, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/u', wt);
      commitFile(wt, 'f.txt', 'x\n', 'squash me');
      commitFile(repo, 'f.txt', 'x\n', 'squash landed');
      git(repo, 'push', '-q', 'upstream', 'master');

      // Sole non-origin remote falls back to refs/remotes/upstream/master
      const sole = await workLostWith(repo, makeAgent({ branch: 'agent/u', worktreePath: wt }), undefined, []);
      expect(sole.unpushed).toBe(0);
      expect(sole.landedProof?.remoteDefaultBranch).toBe('upstream/master');

      // Adding a second non-origin remote makes remote default ambiguous -> no landedProof
      const bare2 = path.join(root, 'alt.git');
      fs.cpSync(bare, bare2, { recursive: true });
      git(repo, 'remote', 'add', 'alt', bare2);
      const ambiguous = await workLostWith(repo, makeAgent({ branch: 'agent/u', worktreePath: wt }), undefined, []);
      expect(ambiguous.unpushed).toBe(1);
      expect(ambiguous.landedProof).toBeUndefined();

      // When origin is present alongside another remote AND origin/HEAD points to a custom default branch (trunk), origin/trunk wins
      const trunkBare = path.join(root, 'trunk.git');
      fs.mkdirSync(trunkBare, { recursive: true });
      git(trunkBare, 'init', '--bare', '-b', 'trunk');
      git(repo, 'remote', 'add', 'origin', trunkBare);
      git(repo, 'push', '-q', 'origin', 'master:trunk');
      git(repo, 'remote', 'set-head', 'origin', 'trunk');
      const originPreferred = await workLostWith(repo, makeAgent({ branch: 'agent/u', worktreePath: wt }), undefined, []);
      expect(originPreferred.unpushed).toBe(0);
      expect(originPreferred.landedProof?.remoteDefaultBranch).toBe('origin/trunk');
    });
  });

  describe('scratch worktrees in workLostWith and removeScratchWorktrees', () => {
    it('reports dirty and unpushed scratch worktrees, excludes external worktrees, and respects doomed base branch', async () => {
      const root = mkTempDir('alc-scratch-risk-');
      const { repo } = cloneSeedWithOrigin(root);
      const agent = makeAgent({ id: 'helper_s1', branch: 'agent/s1' });
      const wt = path.join(root, 'agent-wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/s1', wt);
      agent.worktreePath = wt;

      const scratchRoot = agentScratchDir(agent.id)!;
      fs.mkdirSync(scratchRoot, { recursive: true });

      // 1. Clean scratch worktree merged into local main (not pushed) -> safe while main survives
      const cleanScratch = path.join(scratchRoot, 'clean');
      git(repo, 'worktree', 'add', '-q', '-b', 'tmp/clean', cleanScratch);
      commitFile(repo, 'local-main.txt', 'on main\n', 'local main commit');
      git(cleanScratch, 'merge', '-q', 'main');

      // 2. External linked worktree outside scratchRoot with dirty/unpushed work -> must NEVER be included
      const outsideWt = path.join(root, 'outside-wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'tmp/outside', outsideWt);
      commitFile(outsideWt, 'out.txt', 'outside\n', 'outside commit');
      fs.writeFileSync(path.join(outsideWt, 'dirty.txt'), 'dirty\n');

      const safeChecks = await workLostWith(repo, agent, undefined, []);
      expect(safeChecks.scratch).toBeUndefined();
      expect(safeChecks.dirty).toBe(0);
      expect(safeChecks.unpushed).toBe(0);

      // If local `main` itself is in alsoDisposed, the local-main commit on cleanScratch IS at risk!
      const doomedMainChecks = await workLostWith(repo, agent, undefined, ['main']);
      expect(doomedMainChecks.unpushed).toBe(1);
      expect(doomedMainChecks.scratch).toHaveLength(1);
      expect(doomedMainChecks.scratch![0].unpushed).toBe(1);

      // 3. Dirty-only scratch worktree (dirty=1, unpushed=0) is still reported in scratch
      const dirtyOnlyScratch = path.join(scratchRoot, 'dirty-only');
      git(repo, 'worktree', 'add', '-q', '-b', 'tmp/dirty-only', dirtyOnlyScratch);
      fs.writeFileSync(path.join(dirtyOnlyScratch, 'only-dirty.txt'), 'wip\n');
      const dirtyOnlyChecks = await workLostWith(repo, agent, undefined, []);
      expect(dirtyOnlyChecks.dirty).toBe(1);
      expect(dirtyOnlyChecks.unpushed).toBe(0);
      expect(dirtyOnlyChecks.scratch).toEqual([{ path: dirtyOnlyScratch, dirty: 1, unpushed: 0 }]);
    });

    it('counts a scratch worktree with an unfinished Git operation as work, and keeps it', async () => {
      const root = mkTempDir('alc-scratch-unfinished-');
      const { repo } = cloneSeedWithOrigin(root);
      const wt = path.join(root, 'agent-wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/s3', wt);
      const agent = makeAgent({ id: 'helper_s3', branch: 'agent/s3', worktreePath: wt });
      const scratch = path.join(agentScratchDir(agent.id)!, 'bisecting');
      fs.mkdirSync(path.dirname(scratch), { recursive: true });
      git(repo, 'worktree', 'add', '-q', '-b', 'tmp/bisecting', scratch);
      git(scratch, 'bisect', 'start');

      expect(await workLostWith(repo, agent, undefined, [])).toMatchObject({
        dirty: 0, unpushed: 0, unfinished: 'bisect', scratch: [{ path: scratch, dirty: 0, unpushed: 0, unfinished: 'bisect' }],
      });
      await removeScratchWorktrees(repo, agent);
      expect(fs.existsSync(scratch)).toBe(true);
    });

    it('checks deleted, corrupt, no-remote, and unsafe-id scratch worktrees safely', async () => {
      const root = mkTempDir('alc-scratch-edge-');
      const { repo } = cloneSeedWithOrigin(root);
      const agent = makeAgent({ id: 'helper_s2', branch: 'agent/s2' });
      const wt = path.join(root, 'agent-wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/s2', wt);
      agent.worktreePath = wt;

      const scratchRoot = agentScratchDir(agent.id)!;
      fs.mkdirSync(scratchRoot, { recursive: true });

      const riskyScratch = path.join(scratchRoot, 'risky');
      git(repo, 'worktree', 'add', '-q', '-b', 'tmp/risky', riskyScratch);
      commitFile(riskyScratch, 's.txt', 'scratch\n', 'scratch commit');
      fs.writeFileSync(path.join(riskyScratch, 'wip.txt'), 'wip\n');

      const riskyChecks = await workLostWith(repo, agent, undefined, []);
      expect(riskyChecks.dirty).toBe(1);
      expect(riskyChecks.unpushed).toBe(1);
      expect(riskyChecks.scratch).toEqual([{ path: riskyScratch, dirty: 1, unpushed: 1 }]);

      // Deleted-from-disk scratch worktree checks unpushed via recorded HEAD and ignores dirty files in gitRoot
      removeTestTempDirSync(riskyScratch);
      fs.writeFileSync(path.join(repo, 'root-untracked.txt'), 'not scratch\n');
      const missingFolderChecks = await workLostWith(repo, agent, undefined, []);
      expect(missingFolderChecks.dirty).toBe(0);
      expect(missingFolderChecks.unpushed).toBe(1);
      expect(missingFolderChecks.scratch).toEqual([{ path: riskyScratch, dirty: 0, unpushed: 1 }]);
      fs.unlinkSync(path.join(repo, 'root-untracked.txt'));

      // Corrupt scratch worktree (dir exists without .git) fails closed
      fs.mkdirSync(riskyScratch, { recursive: true });
      await expect(workLostWith(repo, agent, undefined, [])).rejects.toThrow('is not a git worktree');

      // No-remote repo counts commits only on a scratch worktree's own branch as unpushed
      const localOnlyRepo = cloneSeedLocal(path.join(root, 'local-scratch'));
      const localAgent = makeAgent({ id: 'helper_local_sc' });
      const localScratchRoot = agentScratchDir(localAgent.id)!;
      fs.mkdirSync(localScratchRoot, { recursive: true });
      const localScratchWt = path.join(localScratchRoot, 'branch-work');
      git(localOnlyRepo, 'worktree', 'add', '-q', '-b', 'tmp/local-only', localScratchWt);
      commitFile(localScratchWt, 'l.txt', 'local\n', 'local scratch commit');
      const localScratchChecks = await workLostWith(localOnlyRepo, localAgent, undefined, []);
      expect(localScratchChecks.unpushed).toBe(1);
      expect(localScratchChecks.scratch).toEqual([{ path: localScratchWt, dirty: 0, unpushed: 1 }]);

      // Unsafe agent id (agentScratchDir returns null) does not crash or touch anything
      expect(await workLostWith(repo, makeAgent({ id: '../escape', branch: 'agent/s2', worktreePath: wt }), undefined, [])).toMatchObject({
        dirty: 0,
        unpushed: 0,
      });
    });

    it('removes only clean unlocked scratch worktrees inside the scratch boundary, respecting guards and showUntrackedFiles=no', async () => {
      const root = mkTempDir('alc-remove-');
      const { repo } = cloneSeedWithOrigin(root);
      const agent = makeAgent({ id: 'helper_rm', branch: 'agent/rm' });
      const wt = path.join(root, 'agent-wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/rm', wt);
      agent.worktreePath = wt;

      // Configure status.showUntrackedFiles=no in repo to prove removeScratchWorktrees overrides it
      git(repo, 'config', 'status.showUntrackedFiles', 'no');

      const scratchRoot = agentScratchDir(agent.id)!;
      fs.mkdirSync(scratchRoot, { recursive: true });

      const cleanWt = path.join(scratchRoot, 'clean');
      const lockedWt = path.join(scratchRoot, 'locked');
      const dirtyWt = path.join(scratchRoot, 'dirty');
      const unpushedWt = path.join(scratchRoot, 'unpushed');
      const externalWt = path.join(root, 'external-clean');

      git(repo, 'worktree', 'add', '-q', '-b', 's/clean', cleanWt);
      git(repo, 'worktree', 'add', '-q', '-b', 's/locked', lockedWt);
      git(repo, 'worktree', 'lock', '--reason', 'in use', lockedWt);
      git(repo, 'worktree', 'add', '-q', '-b', 's/dirty', dirtyWt);
      fs.writeFileSync(path.join(dirtyWt, 'untracked.txt'), 'do not lose\n');
      git(repo, 'worktree', 'add', '-q', '-b', 's/unpushed', unpushedWt);
      commitFile(unpushedWt, 'u.txt', 'keep\n', 'unpushed scratch');
      git(repo, 'worktree', 'add', '-q', '-b', 's/external', externalWt);

      const onEffect = vi.fn();
      await withDeleteReview(async () => {}, () => removeScratchWorktrees(repo, agent), onEffect);

      expect(fs.existsSync(cleanWt)).toBe(false);
      expect(onEffect).toHaveBeenCalledTimes(1);
      // Locked, dirty, unpushed, and external worktrees MUST remain on disk!
      expect(fs.existsSync(lockedWt)).toBe(true);
      expect(fs.existsSync(dirtyWt)).toBe(true);
      expect(fs.existsSync(unpushedWt)).toBe(true);
      expect(fs.existsSync(externalWt)).toBe(true);
      expect(fs.existsSync(scratchRoot)).toBe(true);
      // Branches are never deleted by removeScratchWorktrees
      expect(git(repo, 'branch', '--list', 's/clean')).toContain('s/clean');

      // When scratchRoot has only a clean worktree, removeScratchWorktrees removes both worktree and empty scratch dir
      const agent2 = makeAgent({ id: 'helper_rm_empty', branch: 'agent/rm' });
      const scratchRoot2 = agentScratchDir(agent2.id)!;
      fs.mkdirSync(scratchRoot2, { recursive: true });
      const onlyClean = path.join(scratchRoot2, 'only-clean');
      git(repo, 'worktree', 'add', '-q', '-b', 's/only-clean', onlyClean);

      await removeScratchWorktrees(repo, agent2);
      expect(fs.existsSync(onlyClean)).toBe(false);
      expect(fs.existsSync(scratchRoot2)).toBe(false);

      // Empty scratch folder with 0 worktrees is left untouched (returns early before rmdir)
      const emptyAgent = makeAgent({ id: 'helper_empty_dir', branch: 'agent/rm' });
      const emptyScratchRoot = agentScratchDir(emptyAgent.id)!;
      fs.mkdirSync(emptyScratchRoot, { recursive: true });
      await removeScratchWorktrees(repo, emptyAgent);
      expect(fs.existsSync(emptyScratchRoot)).toBe(true);

      // Controller helper without git (no targetProjectPath/branch) must NOT run git or remove a scratch worktree in projectPath
      const chAgent = makeAgent({ id: 'helper_ch_noop', controllerHelper: true });
      const chScratchRoot = agentScratchDir(chAgent.id)!;
      fs.mkdirSync(chScratchRoot, { recursive: true });
      const chWt = path.join(chScratchRoot, 'untouched');
      git(repo, 'worktree', 'add', '-q', '-b', 's/ch-untouched', chWt);
      const rmGitSpy = vi.spyOn(agentGit, 'execGitFileAsync');
      await removeScratchWorktrees(repo, chAgent);
      await removeScratchWorktrees(repo, makeAgent({ id: '../bad' }));
      expect(rmGitSpy).not.toHaveBeenCalled();
      rmGitSpy.mockRestore();
      expect(fs.existsSync(chWt)).toBe(true);
    });

    it('keeps scratch registered when disposal re-reads an interrupted controller target', async () => {
      const root = mkTempDir('alc-interrupted-');
      const { repo } = cloneSeedWithOrigin(root);
      const agent = makeAgent({
        id: 'helper_held_target', controllerHelper: true, targetProjectPath: repo, branch: 'agent/held', branchOwned: true,
        creation: { state: 'failed', startedAt: '2026-01-01T00:00:00.000Z', cleanupPending: true },
      });
      const scratchRoot = agentScratchDir(agent.id)!;
      fs.mkdirSync(scratchRoot, { recursive: true });
      const clean = path.join(scratchRoot, 'clean');
      git(repo, 'worktree', 'add', '-q', '--detach', clean, 'HEAD');
      const before = git(repo, 'worktree', 'list', '--porcelain');
      const probe = vi.spyOn(agentGit, 'execGitFileAsync');
      try {
        await expect(removeScratchWorktrees(root, agent)).rejects.toThrow('original repository for this interrupted helper');
        expect(probe).not.toHaveBeenCalled();
      } finally {
        probe.mockRestore();
      }
      expect(fs.existsSync(clean)).toBe(true);
      expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(before);
    });

    it('refuses scratch removal when delete review or remote management authority rejects', async () => {
      const root = mkTempDir('alc-auth-');
      const { repo } = cloneSeedWithOrigin(root);
      const agent = makeAgent({ id: 'helper_auth', branch: 'agent/auth' });
      const scratchRoot = agentScratchDir(agent.id)!;
      fs.mkdirSync(scratchRoot, { recursive: true });
      const cleanWt = path.join(scratchRoot, 'clean');
      git(repo, 'worktree', 'add', '-q', '-b', 's/auth-clean', cleanWt);

      const refusal = new Error('review denied');
      await expect(withDeleteReview(async () => { throw refusal; }, () => removeScratchWorktrees(repo, agent)))
        .rejects.toBe(refusal);
      expect(fs.existsSync(cleanWt)).toBe(true);

      await withRemoteManagementAuthority(() => { throw new Error('authority revoked'); }, () => removeScratchWorktrees(repo, agent));
      expect(fs.existsSync(cleanWt)).toBe(true);
      expect(appLog).toHaveBeenCalled();
    });

    it('keeps a worktree claimed through an alias during the final path lookup and removes it after release', async ({ onTestFinished }) => {
      const root = mkTempDir('alc-late-run-');
      const repo = cloneSeedLocal(root);
      const agent = makeAgent({ id: 'helper_late' });
      const scratchRoot = agentScratchDir(agent.id)!;
      const checkout = path.join(scratchRoot, 'clean');
      const alias = path.join(root, 'checkout-alias');
      fs.mkdirSync(scratchRoot, { recursive: true });
      git(repo, 'worktree', 'add', '-q', '--detach', checkout, 'main');
      fs.symlinkSync(checkout, alias, 'junction');

      let reviewed = false;
      const runId = 'quick_9_late';
      onTestFinished(() => agentRegistry.untrack(runId));
      realpathHook = p => {
        if (reviewed && p === checkout) {
          agentRegistry.register(runId, { projectPath: repo, cwd: alias, orchestrator: 'claude-code', runtime: 'pty' });
        }
        return undefined;
      };
      const effect = vi.fn();
      await withDeleteReview(async () => { reviewed = true; }, () => removeScratchWorktrees(repo, agent), effect);

      expect(agentRegistry.get(runId)?.cwd).toBe(alias);
      expect(effect).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(checkout, '.git'))).toBe(true);
      expect(fs.readFileSync(path.join(checkout, 'README.md'), 'utf8')).toBe('base\n');

      realpathHook = null;
      agentRegistry.untrack(runId);
      await removeScratchWorktrees(repo, agent);
      expect(fs.existsSync(scratchRoot)).toBe(false);
    });

    it.skipIf(process.platform === 'win32')('refuses to follow a symlinked scratch folder or symlinked worktree escape (POSIX)', async () => {
      const root = mkTempDir('alc-symlink-');
      const { repo } = cloneSeedWithOrigin(root);
      const outside = path.join(root, 'outside-target');
      fs.mkdirSync(outside, { recursive: true });
      const outsideWt = path.join(outside, 'victim');
      git(repo, 'worktree', 'add', '-q', '-b', 's/victim', outsideWt);

      // 1. Symlinked scratch folder itself is completely ignored by both workLostWith and removeScratchWorktrees
      const agent = makeAgent({ id: 'helper_sym' });
      const scratchDir = agentScratchDir(agent.id)!;
      fs.mkdirSync(path.dirname(scratchDir), { recursive: true });
      fs.symlinkSync(outside, scratchDir);

      commitFile(outsideWt, 'x.txt', '1\n', 'commit');
      const checks = await workLostWith(repo, agent, undefined, []);
      expect(checks.scratch).toBeUndefined();
      expect(checks.unpushed).toBe(0);

      git(outsideWt, 'push', '-q', 'origin', 's/victim');
      await removeScratchWorktrees(repo, agent);
      expect(fs.existsSync(outsideWt)).toBe(true);

      // 2. Child symlink inside a real scratch folder pointing to an outside worktree is excluded via realpath + relative containment
      const childAgent = makeAgent({ id: 'helper_sym_child' });
      const realScratchDir = agentScratchDir(childAgent.id)!;
      fs.mkdirSync(realScratchDir, { recursive: true });
      const swappedSlot = path.join(realScratchDir, 'swapped-wt');
      git(repo, 'worktree', 'add', '-q', '-b', 's/swapped', swappedSlot);
      removeTestTempDirSync(swappedSlot);
      fs.symlinkSync(outsideWt, swappedSlot);

      commitFile(outsideWt, 'y.txt', '2\n', 'unpushed outside');
      const childChecks = await workLostWith(repo, childAgent, undefined, []);
      expect(childChecks.scratch).toBeUndefined();
      expect(childChecks.unpushed).toBe(0);

      git(outsideWt, 'push', '-q', 'origin', 's/victim');
      await removeScratchWorktrees(repo, childAgent);
      expect(fs.existsSync(outsideWt)).toBe(true);
    });
  });

  describe('fail-closed git error handling and fallbacks', () => {
    it('rethrows non-exit-1 git failures, rejects non-numeric rev-list counts, and tolerates courtesy log errors', async () => {
      const root = mkTempDir('alc-err-1-');
      const { repo } = cloneSeedWithOrigin(root);
      const wt = path.join(root, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/err1', wt);
      commitFile(wt, 'e.txt', '1\n', 'unpushed');
      const agent = makeAgent({ branch: 'agent/err1', worktreePath: wt });

      const realExec = agentGit.execGitFileAsync;

      // 1. gitOrNo rethrows exit code !== 1 (e.g., code 128)
      vi.spyOn(agentGit, 'execGitFileAsync').mockImplementation(async (args, cwd) => {
        if (args[0] === 'show-ref') throw Object.assign(new Error('fatal: bad ref'), { code: 128 });
        return realExec(args, cwd);
      });
      await expect(workLostWith(repo, agent, undefined, [])).rejects.toThrow('fatal: bad ref');
      vi.restoreAllMocks();

      // 2. countCommits rejects non-numeric rev-list output
      vi.spyOn(agentGit, 'execGitFileAsync').mockImplementation(async (args, cwd) => {
        if (args[0] === 'rev-list') return 'NaN-output\n';
        return realExec(args, cwd);
      });
      await expect(workLostWith(repo, agent, undefined, [])).rejects.toThrow(/rev-list/);
      vi.restoreAllMocks();

      // 3. listUnsaved failure is logged and does NOT weaken blocking unpushed count
      vi.mocked(appLog).mockClear();
      vi.spyOn(agentGit, 'execGitFileAsync').mockImplementation(async (args, cwd) => {
        if (args[0] === 'log') throw new Error('log failed');
        return realExec(args, cwd);
      });
      const withLogErr = await workLostWith(repo, agent, undefined, []);
      expect(withLogErr.unpushed).toBe(1);
      expect(withLogErr.unpushedCommits).toBeUndefined();
      expect(appLog).toHaveBeenCalled();
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toMatch(/log failed|corrupt tree|unknown option --write-tree/);
      vi.restoreAllMocks();

      // 3b. listUnsaved ignores malformed lines missing the \x1f separator
      vi.spyOn(agentGit, 'execGitFileAsync').mockImplementation(async (args, cwd) => {
        if (args[0] === 'log') return 'line-without-separator\n';
        return realExec(args, cwd);
      });
      const malformedList = await workLostWith(repo, agent, undefined, []);
      expect(malformedList.unpushed).toBe(1);
      expect(malformedList.unpushedCommits).toBeUndefined();
    });

    it('handles treeSha, merge-tree non-conflict errors, abbreviateSha fallbacks, and malformed commitsLostWith lines', async () => {
      const root = mkTempDir('alc-err-2-');
      const { repo } = cloneSeedWithOrigin(root);
      const wt = path.join(root, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/err2', wt);
      const unpushedSha = commitFile(wt, 'e.txt', '1\n', 'unpushed');
      commitFile(repo, 'e.txt', '1\n', 'squash landed');
      git(repo, 'push', '-q', 'origin', 'main');
      const agent = makeAgent({ branch: 'agent/err2', worktreePath: wt });

      const realExec = agentGit.execGitFileAsync;

      // Non-SHA commitSha rejected
      vi.spyOn(agentGit, 'execGitFileAsync').mockImplementation(async (args, cwd) => {
        if (args[0] === 'rev-parse' && args.some((a) => a.endsWith('^{commit}'))) return 'not-a-sha\n';
        return realExec(args, cwd);
      });
      const badSha = await workLostWith(repo, agent, undefined, []);
      expect(badSha.unpushed).toBe(1);
      expect(badSha.landedProof).toBeUndefined();
      vi.restoreAllMocks();

      // treeSha failure logs and refuses landedProof
      vi.mocked(appLog).mockClear();
      vi.spyOn(agentGit, 'execGitFileAsync').mockImplementation(async (args, cwd) => {
        if (args[0] === 'rev-parse' && args.some((a) => a.endsWith('^{tree}'))) throw new Error('corrupt tree');
        return realExec(args, cwd);
      });
      const treeErr = await workLostWith(repo, agent, undefined, []);
      expect(treeErr.unpushed).toBe(1);
      expect(treeErr.landedProof).toBeUndefined();
      expect(appLog).toHaveBeenCalled();
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toMatch(/log failed|corrupt tree|unknown option --write-tree/);
      vi.restoreAllMocks();

      // merge-tree exit 129 logs and refuses landedProof
      vi.mocked(appLog).mockClear();
      vi.spyOn(agentGit, 'execGitFileAsync').mockImplementation(async (args, cwd) => {
        if (args[0] === 'merge-tree') throw Object.assign(new Error('unknown option --write-tree'), { code: 129 });
        return realExec(args, cwd);
      });
      const mergeTreeErr = await workLostWith(repo, agent, undefined, []);
      expect(mergeTreeErr.unpushed).toBe(1);
      expect(mergeTreeErr.landedProof).toBeUndefined();
      expect(appLog).toHaveBeenCalled();
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toMatch(/log failed|corrupt tree|unknown option --write-tree/);
      vi.restoreAllMocks();

      // abbreviateSha uses rev-parse --short (lowercased) when valid and falls back to 7-char prefix on error
      vi.spyOn(agentGit, 'execGitFileAsync').mockImplementation(async (args, cwd) => {
        if (args[0] === 'rev-parse' && args[1] === '--short') return 'ABCDEF01\n';
        return realExec(args, cwd);
      });
      const shortCustom = await workLostWith(repo, agent, undefined, []);
      expect(shortCustom.landedProof?.shortCommit).toBe('abcdef01');
      vi.restoreAllMocks();

      vi.spyOn(agentGit, 'execGitFileAsync').mockImplementation(async (args, cwd) => {
        if (args[0] === 'rev-parse' && args[1] === '--short') throw new Error('short failed');
        return realExec(args, cwd);
      });
      const shortFallback = await workLostWith(repo, agent, undefined, []);
      expect(shortFallback.unpushed).toBe(0);
      expect(shortFallback.landedProof).toBeDefined();
      expect(shortFallback.landedProof!.shortCommit).toBe(shortFallback.landedProof!.commit.slice(0, 7));
      vi.restoreAllMocks();

      // commitsLostWith skips malformed log lines (< 5 fields, including exact 4 fields)
      vi.spyOn(agentGit, 'execGitFileAsync').mockImplementation(async (args, cwd) => {
        if (args[0] === 'log') return `malformed-line\na|b|c|d\n${unpushedSha}|abc1234|subj|author|2026-01-01\n`;
        return realExec(args, cwd);
      });
      const parsed = await commitsLostWith(agent, wt, true, []);
      expect(parsed?.commits).toHaveLength(1);
      expect(parsed?.commits[0]).toMatchObject({ subject: 'subj', date: '2026-01-01' });
    });

    it('handles worktree list errors, excludes exact parent dir, and rethrows non-ENOENT realpath errors on all platforms', async () => {
      const root = mkTempDir('alc-err-3-');
      const { repo } = cloneSeedWithOrigin(root);
      const wt = path.join(root, 'wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'agent/err3', wt);
      const unpushedSha = git(wt, 'rev-parse', 'HEAD');
      const agent = makeAgent({ id: 'helper_err3', branch: 'agent/err3', worktreePath: wt });
      const scratchRoot = agentScratchDir(agent.id)!;
      fs.mkdirSync(scratchRoot, { recursive: true });

      const realExec = agentGit.execGitFileAsync;

      // removeScratchWorktrees logs and exits safely if worktree list fails
      vi.mocked(appLog).mockClear();
      vi.spyOn(agentGit, 'execGitFileAsync').mockImplementation(async (args, cwd) => {
        if (args[0] === 'worktree' && args[1] === 'list') throw new Error('worktree list broken');
        return realExec(args, cwd);
      });
      await expect(removeScratchWorktrees(repo, agent)).resolves.toBeUndefined();
      expect(appLog).toHaveBeenCalled();
      vi.restoreAllMocks();

      // A worktree listed at exact parent of scratchRoot (relative path === '..') is excluded
      vi.spyOn(agentGit, 'execGitFileAsync').mockImplementation(async (args, cwd) => {
        if (args[0] === 'worktree' && args[1] === 'list') {
          return `worktree ${path.dirname(scratchRoot)}\nHEAD ${unpushedSha}\n\n`;
        }
        return realExec(args, cwd);
      });
      const parentExcluded = await workLostWith(repo, agent, undefined, []);
      expect(parentExcluded.scratch).toBeUndefined();
      vi.restoreAllMocks();

      // Cross-platform: realPathAllowingMissing rethrows non-ENOENT errors (e.g., EACCES) instead of recursing
      const blockedPath = path.join(scratchRoot, 'blocked-wt');
      vi.spyOn(agentGit, 'execGitFileAsync').mockImplementation(async (args, cwd) => {
        if (args[0] === 'worktree' && args[1] === 'list') {
          return `worktree ${blockedPath}\nHEAD ${unpushedSha}\n\n`;
        }
        return realExec(args, cwd);
      });
      realpathHook = (p) => (p === blockedPath ? Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })) : undefined);
      await expect(workLostWith(repo, agent, undefined, [])).rejects.toThrow('EACCES');
    });

    it.skipIf(process.platform === 'win32')('rethrows real filesystem ENOTDIR from realPathAllowingMissing (POSIX)', async () => {
      const root = mkTempDir('alc-enotdir-');
      const { repo } = cloneSeedWithOrigin(root);
      const headSha = git(repo, 'rev-parse', 'HEAD');
      const agent = makeAgent({ id: 'helper_enotdir' });
      const scratchRoot = agentScratchDir(agent.id)!;
      fs.mkdirSync(scratchRoot, { recursive: true });
      const regularFile = path.join(scratchRoot, 'not-a-dir');
      fs.writeFileSync(regularFile, 'x', 'utf-8');

      const realExec = agentGit.execGitFileAsync;
      vi.spyOn(agentGit, 'execGitFileAsync').mockImplementation(async (args, cwd) => {
        if (args[0] === 'worktree' && args[1] === 'list') {
          return `worktree ${path.join(regularFile, 'child')}\nHEAD ${headSha}\n\n`;
        }
        return realExec(args, cwd);
      });
      await expect(workLostWith(repo, agent, undefined, [])).rejects.toThrow();
    });
  });
});
