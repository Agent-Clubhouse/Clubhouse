import { copyGitFixture, GIT_FIXTURE_FORMAT } from '../../../test/git-fixture';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Real git repositories for Issue #5883:
// - Cause 1: git-proven landed content (squash merge, cherry-pick, landingCommit)
// - Cause 2: older shared history on starting/standby branch vs truly orphaned history
// - Cause 3: unmerged count compared against remote default branch (e.g. origin/main)
// - Scratch worktree protection, multi-ref checks, cascade dispose, and pre/post-stop re-checks

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const hoisted = vi.hoisted(() => ({
  baseDir: '',
  running: new Set<string>(),
  onKill: null as null | ((agentId: string) => void),
  /** Runs between a dispose's checks and its removal. */
  afterChecks: null as null | (() => void),
  /** Set to fail the next look at a worktree, and only that one. */
  witnessFails: false,
}));

vi.mock('./clubhouse-delivered-files', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./clubhouse-delivered-files')>();
  return {
    ...actual,
    witnessWorktree: async (worktree: string) => {
      if (!hoisted.witnessFails) return actual.witnessWorktree(worktree);
      hoisted.witnessFails = false;
      throw new Error('cannot read the folder');
    },
  };
});

// The removal asks this first, right after the checks.
vi.mock('./delete-review-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./delete-review-guard')>();
  return {
    ...actual,
    assertDeleteReview: async (...args: Parameters<typeof actual.assertDeleteReview>) => {
      hoisted.afterChecks?.();
      return actual.assertDeleteReview(...args);
    },
  };
});

vi.mock('./base-dir', () => ({ getBaseDirPath: () => hoisted.baseDir }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-settings-service', () => ({
  readProjectAgentDefaults: vi.fn(async () => ({})),
}));
vi.mock('./agent-system', () => ({
  resolveOrchestrator: vi.fn(),
  isAgentRunning: vi.fn((id: string) => hoisted.running.has(id)),
  killAgent: vi.fn(async (id: string) => {
    hoisted.onKill?.(id);
    hoisted.running.delete(id);
  }),
}));
vi.mock('./orchestration-policy', () => ({
  withAgentLock: vi.fn((_projectPath: string, _agentId: string, fn: () => Promise<unknown>) => fn()),
  getOrchestrationPolicy: vi.fn(),
}));
vi.mock('./chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));

import {
  clearAgentConfigCache,
  disposeHelper,
  flushAllAgentConfigs,
  getDisposeChecks,
  resolveHelpersForDelete,
  setHelperHandoff,
} from './agent-config';
import { agentScratchDir } from './agent-scratch';
import { beginClubhouseDelivery } from './clubhouse-owned-files';
import { rootFileExcludes } from './managed-agents/delivery';
import { ClaudeCodeProvider } from '../orchestrators/claude-code-provider';
import { disposeHelperForUser } from './helper-dispose-decisions';
import { formatLandedProofNote } from '../../shared/helper-work-summary';
import type { DurableAgentConfig } from '../../shared/types';

const ORCH = 'durable_1_orch';
const HELPER = 'durable_2_helper';
const SIBLING = 'durable_3_sibling';

let root: string;
let remote: string;
let project: string;
let otherClone: string;

function git(args: string[], cwd = project): string {
  return execFileSync('git', [
    '-c', 'user.name=Clubhouse Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false',
    ...args,
  ], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeAndCommit(cwd: string, file: string, content: string, message: string): string {
  const full = path.join(cwd, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  git(['add', file], cwd);
  git(['commit', '-q', '-m', message], cwd);
  return git(['rev-parse', 'HEAD'], cwd);
}

function worktreePathFor(name: string): string {
  return path.join(project, '.clubhouse', 'agents', name);
}

function writeAgents(agents: DurableAgentConfig[]): void {
  fs.mkdirSync(path.join(project, '.clubhouse'), { recursive: true });
  fs.writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify(agents, null, 2));
  clearAgentConfigCache();
}

function addAgentWorktree(
  id: string,
  name: string,
  startRef = 'origin/main',
  extra: Partial<DurableAgentConfig> = {},
): DurableAgentConfig {
  const wt = worktreePathFor(name);
  const startSha = git(['rev-parse', `${startRef}^{commit}`]);
  git(['worktree', 'add', '-q', '-b', `${name}/standby`, wt, startSha]);
  return {
    id,
    name,
    color: 'blue',
    createdAt: '2026-12-17T00:00:00.000Z',
    worktreePath: wt,
    branch: `${name}/standby`,
    branchOwned: true,
    branchStartSha: startSha,
    createdFromCommit: startSha,
    ...extra,
  };
}

function seedDefaultFamily(helperExtra: Partial<DurableAgentConfig> = {}, startRef = 'origin/main'): {
  orch: DurableAgentConfig;
  helper: DurableAgentConfig;
} {
  const orch = addAgentWorktree(ORCH, 'orch', 'origin/main');
  const helper = addAgentWorktree(HELPER, 'helper', startRef, { parentAgentId: ORCH, disposable: true, ...helperExtra });
  writeAgents([orch, helper]);
  return { orch, helper };
}

beforeEach(async () => {
  clearAgentConfigCache();
  hoisted.running.clear();
  hoisted.onKill = null;
  hoisted.afterChecks = null;
  hoisted.witnessFails = false;

  root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-dispose-landed-'));
  hoisted.baseDir = path.join(root, 'base');
  remote = path.join(root, 'remote.git');
  project = path.join(root, 'project');
  otherClone = path.join(root, 'other');

  git(['init', '-q', '--bare', GIT_FIXTURE_FORMAT, '-b', 'main', remote], root);
  await copyGitFixture(project, { files: { 'app.txt': 'line1\nline2\nline3\n' }, message: 'initial commit' });
  git(['remote', 'add', 'origin', remote], project);
  git(['push', '-q', '-u', 'origin', 'main'], project);
  git(['remote', 'set-head', 'origin', 'main'], project);

  // Separate clone simulating GitHub / another developer updating origin/main.
  git(['clone', '-q', remote, otherClone], root);
});

afterEach(async () => {
  await flushAllAgentConfigs();
  clearAgentConfigCache();
  removeTestTempDirSync(root);
});

describe('files Clubhouse delivered into the helper\'s worktree', () => {
  async function seedDelivered(): Promise<string> {
    writeAndCommit(project, 'CLAUDE.md', 'project notes\n', 'add CLAUDE.md');
    git(['push', '-q', 'origin', 'main']);
    seedDefaultFamily();
    const wt = worktreePathFor('helper');
    for (const [rel, content] of [
      ['CLAUDE.md', 'You are a helper.\n'],
      ['.mcp.json', JSON.stringify({ mcpServers: { workiq: { command: 'npx' } } })],
    ]) {
      fs.writeFileSync(path.join(wt, rel), content);
      await (await beginClubhouseDelivery(wt, [rel])).record(rel, content);
    }
    return wt;
  }

  it('disposes a helper that left them as delivered, without force', async () => {
    const wt = await seedDelivered();
    expect(await getDisposeChecks(project, HELPER)).toMatchObject({ dirty: 0, unpushed: 0 });
    expect((await disposeHelper(project, HELPER)).ok).toBe(true);
    expect(fs.existsSync(wt)).toBe(false);
  });

  /** As a managed start leaves a project that commits neither file: both hidden from git by info/exclude. */
  async function seedExcluded(): Promise<string> {
    seedDefaultFamily();
    const wt = worktreePathFor('helper');
    const exclude = path.join(project, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, `\n${(await rootFileExcludes(wt, new ClaudeCodeProvider())).join('\n')}\n`);
    for (const [rel, content] of [['CLAUDE.md', 'You are a helper.\n'], ['.mcp.json', JSON.stringify({ mcpServers: {} })]]) {
      fs.writeFileSync(path.join(wt, rel), content);
      await (await beginClubhouseDelivery(wt, [rel])).record(rel, content);
    }
    expect(git(['status', '--porcelain'], wt)).toBe('');
    return wt;
  }

  it('disposes a helper whose excluded delivered files are untouched', async () => {
    await seedExcluded();
    expect((await getDisposeChecks(project, HELPER)).dirty).toBe(0);
    expect((await disposeHelper(project, HELPER)).ok).toBe(true);
  });

  it('holds a helper that edited an excluded delivered file, which git status does not list', async () => {
    const wt = await seedExcluded();
    fs.appendFileSync(path.join(wt, 'CLAUDE.md'), 'a lesson learned\n');
    expect((await getDisposeChecks(project, HELPER)).dirty).toBe(1);
    expect((await disposeHelper(project, HELPER)).ok).toBe(false);
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('drops the receipt with the worktree, so one made again at that path starts without it', async () => {
    const wt = await seedExcluded();
    const receipts = () => fs.readdirSync(path.join(hoisted.baseDir, 'delivered-files'));
    expect(receipts()).toHaveLength(1);
    expect((await disposeHelper(project, HELPER)).ok).toBe(true);
    expect(receipts()).toEqual([]);
    expect(fs.existsSync(wt)).toBe(false);
  });

  it('fails the check, rather than looking again later, when the folder cannot be read before it', async () => {
    const wt = await seedDelivered();
    hoisted.witnessFails = true;
    const result = await disposeHelper(project, HELPER, { force: true });
    expect(result.ok).toBe(false);
    expect(result.checks?.error).toContain('cannot read the folder');
    expect(fs.existsSync(wt)).toBe(true);

    hoisted.witnessFails = true;
    const cascade = await resolveHelpersForDelete(project, ORCH, 'dispose', { force: true });
    expect(cascade.ok).toBe(false);
    expect(cascade.blocked?.[0].checks.error).toContain('cannot read the folder');
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('removes nothing when another folder took the worktree\'s place after the checks', async () => {
    const wt = await seedDelivered();
    hoisted.afterChecks = () => {
      hoisted.afterChecks = null;
      fs.renameSync(wt, `${wt}.old`);
      fs.mkdirSync(wt);
      fs.writeFileSync(path.join(wt, 'mine.txt'), 'mine\n');
    };
    const result = await disposeHelper(project, HELPER);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('was replaced');
    expect(fs.readFileSync(path.join(wt, 'mine.txt'), 'utf-8')).toBe('mine\n');
  });

  it('holds a helper that edited one of them', async () => {
    const wt = await seedDelivered();
    fs.appendFileSync(path.join(wt, 'CLAUDE.md'), 'a lesson learned\n');
    expect((await getDisposeChecks(project, HELPER)).dirty).toBe(1);
    expect((await disposeHelper(project, HELPER)).ok).toBe(false);
    expect(fs.existsSync(wt)).toBe(true);
  });
});

describe('Cause 1: git-proven landed content on remote default branch (#5883)', () => {
  it('allows disposal after squash-merge onto origin/main and remote branch deletion + prune', async () => {
    seedDefaultFamily();
    const wt = worktreePathFor('helper');
    git(['checkout', '-q', '-b', 'feat/squash', 'origin/main'], wt);
    writeAndCommit(wt, 'app.txt', 'line1\nline2-v1\nline3\n', 'first helper commit');
    writeAndCommit(wt, 'app.txt', 'line1\nline2-v2\nline3\n', 'second helper commit');
    writeAndCommit(wt, 'extra.txt', 'hello\n', 'third helper commit');
    git(['push', '-q', 'origin', 'feat/squash'], wt);

    // Squash-merge feat/squash onto main in otherClone, push, and delete the remote feature branch.
    git(['fetch', '-q', 'origin'], otherClone);
    git(['merge', '-q', '--squash', 'origin/feat/squash'], otherClone);
    git(['commit', '-q', '-m', 'feat: squash (#100)'], otherClone);
    const squashSha = git(['rev-parse', 'HEAD'], otherClone);
    git(['push', '-q', 'origin', 'main'], otherClone);
    git(['push', '-q', 'origin', '--delete', 'feat/squash'], otherClone);

    // Fetch + prune in project so origin/feat/squash is gone and origin/main has the squash commit.
    git(['fetch', '-q', '--prune', 'origin'], project);

    const checks = await getDisposeChecks(project, HELPER);
    expect(checks.dirty).toBe(0);
    expect(checks.unpushed).toBe(0);
    expect(checks.error).toBeUndefined();
    expect(checks.unmergedBase).toBe('origin/main');
    const expectedShort = git(['rev-parse', '--short', squashSha], project);
    expect(checks.landedProof).toMatchObject({
      commitCount: 3,
      commit: squashSha,
      shortCommit: expectedShort,
      remoteDefaultBranch: 'origin/main',
    });
    expect(formatLandedProofNote(checks.landedProof!)).toContain(
      `3 commits aren't on the remote, but their final content is in ${checks.landedProof!.shortCommit} on origin/main (intermediate commits whose changes were later undone on the same branch aren't checked separately).`,
    );

    const disposed = await disposeHelper(project, HELPER);
    expect(disposed.ok).toBe(true);
    expect(fs.existsSync(wt)).toBe(false);
  });

  it('allows disposal after cherry-pick onto origin/main', async () => {
    seedDefaultFamily();
    const wt = worktreePathFor('helper');
    const c1 = writeAndCommit(wt, 'picked.txt', 'picked content\n', 'cherry-pickable fix');

    // Advance main first so cherry-pick has a different parent and distinct commit SHA.
    writeAndCommit(otherClone, 'unrelated.txt', 'advance\n', 'advance main');
    // Fetch helper commit into remote via temporary push, cherry-pick onto main, then delete temp ref.
    git(['push', '-q', 'origin', `${c1}:refs/heads/tmp-pick`], wt);
    git(['fetch', '-q', 'origin'], otherClone);
    git(['cherry-pick', 'origin/tmp-pick'], otherClone);
    const pickedSha = git(['rev-parse', 'HEAD'], otherClone);
    expect(pickedSha).not.toBe(c1);
    git(['push', '-q', 'origin', 'main'], otherClone);
    git(['push', '-q', 'origin', '--delete', 'tmp-pick'], otherClone);
    git(['fetch', '-q', '--prune', 'origin'], project);

    const checks = await getDisposeChecks(project, HELPER);
    expect(checks.unpushed).toBe(0);
    expect(checks.landedProof?.commit).toBe(pickedSha);
    expect(checks.landedProof?.commitCount).toBe(1);
    expect((await disposeHelper(project, HELPER)).ok).toBe(true);
  });

  it('uses recorded landingCommit when origin/main later edits the same lines, and refuses without it', async () => {
    seedDefaultFamily();
    const wt = worktreePathFor('helper');
    writeAndCommit(wt, 'app.txt', 'line1\nhelper-change\nline3\n', 'helper edits line2');
    git(['push', '-q', 'origin', 'HEAD:refs/heads/feat/lines'], wt);

    // Squash-merge into main.
    git(['fetch', '-q', 'origin'], otherClone);
    git(['merge', '-q', '--squash', 'origin/feat/lines'], otherClone);
    git(['commit', '-q', '-m', 'squash helper change'], otherClone);
    const landingSha = git(['rev-parse', 'HEAD'], otherClone);

    // Later commit on main edits the exact same line!
    writeAndCommit(otherClone, 'app.txt', 'line1\nlater-main-edit\nline3\n', 'later edit on main');
    git(['push', '-q', 'origin', 'main'], otherClone);
    git(['push', '-q', 'origin', '--delete', 'feat/lines'], otherClone);
    git(['fetch', '-q', '--prune', 'origin'], project);

    // Without recorded landingCommit: comparing against origin/main tip conflicts -> refused!
    const withoutHint = await getDisposeChecks(project, HELPER);
    expect(withoutHint.unpushed).toBe(1);
    expect(withoutHint.landedProof).toBeUndefined();
    expect((await disposeHelper(project, HELPER)).ok).toBe(false);

    // With recorded landingCommit (an ancestor of origin/main): merge-tree proves landed -> allowed!
    const handoff = await setHelperHandoff(project, HELPER, ORCH, {
      how: 'merged',
      note: 'squash merged',
      landingCommit: landingSha,
    });
    expect(handoff.landingCommit).toBe(landingSha);
    expect(handoff.headSha).toBe(git(['rev-parse', 'HEAD'], wt));

    const withHint = await getDisposeChecks(project, HELPER);
    expect(withHint.unpushed).toBe(0);
    expect(withHint.landedProof?.commit).toBe(landingSha);
    expect((await disposeHelper(project, HELPER)).ok).toBe(true);
  });

  it('refuses partly landed work (2 commits, only 1 in origin/main) and lists offending commits', async () => {
    seedDefaultFamily();
    const wt = worktreePathFor('helper');
    const c1 = writeAndCommit(wt, 'one.txt', 'one\n', 'first landed commit');
    writeAndCommit(wt, 'two.txt', 'two\n', 'second unlanded commit');

    // Advance main first so cherry-pick produces a distinct commit SHA.
    writeAndCommit(otherClone, 'unrelated.txt', 'advance\n', 'advance main');
    git(['push', '-q', 'origin', `${c1}:refs/heads/tmp-one`], wt);
    git(['fetch', '-q', 'origin'], otherClone);
    git(['cherry-pick', 'origin/tmp-one'], otherClone);
    const pickedSha = git(['rev-parse', 'HEAD'], otherClone);
    expect(pickedSha).not.toBe(c1);
    git(['push', '-q', 'origin', 'main'], otherClone);
    git(['push', '-q', 'origin', '--delete', 'tmp-one'], otherClone);
    git(['fetch', '-q', '--prune', 'origin'], project);

    const checks = await getDisposeChecks(project, HELPER);
    expect(checks.unpushed).toBe(2);
    expect(checks.landedProof).toBeUndefined();
    expect(checks.unpushedCommits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ subject: 'second unlanded commit', ref: 'helper/standby' }),
      ]),
    );
    expect(checks.unpushedCommits?.[0].sha).toMatch(/^[0-9a-f]{7,}$/);
    expect((await disposeHelper(project, HELPER)).ok).toBe(false);
  });

  it('refuses when a commit is added after hand_off even if pre-handoff work landed', async () => {
    seedDefaultFamily();
    const wt = worktreePathFor('helper');
    writeAndCommit(wt, 'landed.txt', 'v1\n', 'landed work');
    git(['push', '-q', 'origin', 'HEAD:refs/heads/feat/post'], wt);

    git(['fetch', '-q', 'origin'], otherClone);
    git(['merge', '-q', '--squash', 'origin/feat/post'], otherClone);
    git(['commit', '-q', '-m', 'squash landed'], otherClone);
    const landingSha = git(['rev-parse', 'HEAD'], otherClone);
    git(['push', '-q', 'origin', 'main'], otherClone);
    git(['push', '-q', 'origin', '--delete', 'feat/post'], otherClone);
    git(['fetch', '-q', '--prune', 'origin'], project);

    const headBefore = git(['rev-parse', 'HEAD'], wt);
    const handoff = await setHelperHandoff(project, HELPER, ORCH, { how: 'merged', note: 'done', landingCommit: landingSha });
    expect(handoff.headSha).toBe(headBefore);

    // Helper commits more work AFTER hand_off.
    writeAndCommit(wt, 'after-handoff.txt', 'new\n', 'commit added after hand_off');

    const checks = await getDisposeChecks(project, HELPER);
    expect(checks.unpushed).toBe(2);
    expect(checks.landedProof).toBeUndefined();
    expect(checks.unpushedCommits?.map((c) => c.subject)).toContain('commit added after hand_off');
    expect((await disposeHelper(project, HELPER)).ok).toBe(false);
  });

  it('refuses when there is an uncommitted file even if all commits are landed', async () => {
    seedDefaultFamily();
    const wt = worktreePathFor('helper');
    writeAndCommit(wt, 'clean.txt', 'ok\n', 'landed commit');
    git(['push', '-q', 'origin', 'HEAD:refs/heads/feat/dirty'], wt);

    git(['fetch', '-q', 'origin'], otherClone);
    git(['merge', '-q', '--squash', 'origin/feat/dirty'], otherClone);
    git(['commit', '-q', '-m', 'squash clean'], otherClone);
    git(['push', '-q', 'origin', 'main'], otherClone);
    git(['push', '-q', 'origin', '--delete', 'feat/dirty'], otherClone);
    git(['fetch', '-q', '--prune', 'origin'], project);

    fs.writeFileSync(path.join(wt, 'untracked.txt'), 'unsaved\n');

    const checks = await getDisposeChecks(project, HELPER);
    expect(checks.dirty).toBe(1);
    expect(checks.unpushed).toBe(0);
    expect(checks.landedProof).toBeDefined();
    expect((await disposeHelper(project, HELPER)).ok).toBe(false);
    expect(fs.existsSync(path.join(wt, 'untracked.txt'))).toBe(true);
  });

  it('refuses when work landed and was later reverted on origin/main (without recorded landingCommit)', async () => {
    seedDefaultFamily();
    const wt = worktreePathFor('helper');
    writeAndCommit(wt, 'reverted.txt', 'feature\n', 'add reverted feature');
    git(['push', '-q', 'origin', 'HEAD:refs/heads/feat/rev'], wt);

    git(['fetch', '-q', 'origin'], otherClone);
    git(['merge', '-q', '--squash', 'origin/feat/rev'], otherClone);
    git(['commit', '-q', '-m', 'squash feature'], otherClone);
    git(['revert', '--no-edit', 'HEAD'], otherClone);
    git(['push', '-q', 'origin', 'main'], otherClone);
    git(['push', '-q', 'origin', '--delete', 'feat/rev'], otherClone);
    git(['fetch', '-q', '--prune', 'origin'], project);

    const checks = await getDisposeChecks(project, HELPER);
    expect(checks.unpushed).toBe(1);
    expect(checks.landedProof).toBeUndefined();
    expect((await disposeHelper(project, HELPER)).ok).toBe(false);
  });

  it('ignores a recorded landingCommit not reachable from origin/main and refuses', async () => {
    seedDefaultFamily();
    const wt = worktreePathFor('helper');
    writeAndCommit(wt, 'local-only.txt', 'not on origin\n', 'helper local commit');

    // Create a local-only commit on an unpushed branch containing the same content.
    git(['checkout', '-q', '-b', 'local-side', 'origin/main'], project);
    const localSideSha = writeAndCommit(project, 'local-only.txt', 'not on origin\n', 'local side copy');
    git(['checkout', '-q', 'main'], project);

    await setHelperHandoff(project, HELPER, ORCH, {
      how: 'merged',
      note: 'forged local commit',
      landingCommit: localSideSha,
    });

    const checks = await getDisposeChecks(project, HELPER);
    expect(checks.unpushed).toBe(1);
    expect(checks.landedProof).toBeUndefined();
    expect((await disposeHelper(project, HELPER)).ok).toBe(false);
  });

  it('refuses when a commit is added between pre-stop check and post-stop check', async () => {
    seedDefaultFamily();
    const wt = worktreePathFor('helper');
    writeAndCommit(wt, 'landed.txt', 'done\n', 'landed work');
    git(['push', '-q', 'origin', 'HEAD:refs/heads/feat/race'], wt);

    git(['fetch', '-q', 'origin'], otherClone);
    git(['merge', '-q', '--squash', 'origin/feat/race'], otherClone);
    git(['commit', '-q', '-m', 'squash race'], otherClone);
    git(['push', '-q', 'origin', 'main'], otherClone);
    git(['push', '-q', 'origin', '--delete', 'feat/race'], otherClone);
    git(['fetch', '-q', '--prune', 'origin'], project);

    // Pre-stop check sees clean landed state.
    const seen = await getDisposeChecks(project, HELPER);
    expect(seen.unpushed).toBe(0);
    expect(seen.landedProof).toBeDefined();

    // Helper is running and commits one more change while shutting down.
    hoisted.running.add(HELPER);
    hoisted.onKill = () => {
      writeAndCommit(wt, 'race-extra.txt', 'last second\n', 'late commit during shutdown');
    };

    const result = await disposeHelperForUser(project, HELPER, { force: false, seen });
    expect(result.ok).toBe(false);
    expect(result.changed).toBe(true);
    expect(result.stopped).toBe(true);
    expect(result.checks?.unpushed).toBe(2);
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('fails closed on unrelated histories (merge-tree error) and when no remote default branch exists', async () => {
    seedDefaultFamily();
    const wt = worktreePathFor('helper');

    // Replace helper HEAD with an orphan commit (unrelated history -> merge-tree exits 128).
    git(['checkout', '-q', '--orphan', 'orphan-work'], wt);
    git(['rm', '-rfq', '.'], wt);
    writeAndCommit(wt, 'orphan.txt', 'alone\n', 'orphan commit');
    const orphanChecks = await getDisposeChecks(project, HELPER);
    expect(orphanChecks.unpushed).toBeGreaterThan(0);
    expect(orphanChecks.landedProof).toBeUndefined();
    expect((await disposeHelper(project, HELPER)).ok).toBe(false);

    // Also verify missing remote default branch fails closed: keep only a non-default remote ref.
    git(['checkout', '-q', 'helper/standby'], wt);
    git(['branch', '-D', 'orphan-work'], wt);
    writeAndCommit(wt, 'nodefault.txt', 'x\n', 'commit without default remote');
    git(['push', '-q', 'origin', 'origin/main:refs/heads/custom-only'], project);
    git(['symbolic-ref', '-d', 'refs/remotes/origin/HEAD'], project);
    git(['update-ref', '-d', 'refs/remotes/origin/main'], project);

    const noDefaultChecks = await getDisposeChecks(project, HELPER);
    expect(noDefaultChecks.unpushed).toBe(1);
    expect(noDefaultChecks.landedProof).toBeUndefined();
    expect((await disposeHelper(project, HELPER)).ok).toBe(false);
  });

  it('checks every ref deleted with the helper: refuses if helper/standby holds unlanded work while HEAD is landed', async () => {
    seedDefaultFamily();
    const wt = worktreePathFor('helper');

    // Unlanded commit left on helper/standby.
    writeAndCommit(wt, 'standby-only.txt', 'forgotten\n', 'forgotten standby commit');

    // Switch HEAD to a new branch from origin/main and land that branch.
    git(['checkout', '-q', '-b', 'feat/clean', 'origin/main'], wt);
    writeAndCommit(wt, 'feature.txt', 'shipped\n', 'shipped feature');
    git(['push', '-q', 'origin', 'feat/clean'], wt);
    git(['fetch', '-q', 'origin'], otherClone);
    git(['merge', '-q', '--squash', 'origin/feat/clean'], otherClone);
    git(['commit', '-q', '-m', 'squash clean feature'], otherClone);
    git(['push', '-q', 'origin', 'main'], otherClone);
    git(['push', '-q', 'origin', '--delete', 'feat/clean'], otherClone);
    git(['fetch', '-q', '--prune', 'origin'], project);

    const checks = await getDisposeChecks(project, HELPER);
    expect(checks.unpushed).toBe(1);
    expect(checks.landedProof).toBeUndefined();
    expect(checks.unpushedCommits).toEqual([
      expect.objectContaining({ subject: 'forgotten standby commit', ref: 'helper/standby' }),
    ]);
    expect((await disposeHelper(project, HELPER)).ok).toBe(false);
  });
});

describe('Cause 2: older shared history on starting/standby branch (#5883)', () => {
  it('excludes starting-branch history when another surviving branch holds it, and refuses when none does', async () => {
    // Create an unpushed local branch that the helper starts from.
    git(['checkout', '-q', '-b', 'shared-base', 'origin/main'], project);
    writeAndCommit(project, 'shared.txt', 'shared\n', 'older shared commit');
    git(['checkout', '-q', 'main'], project);

    seedDefaultFamily({}, 'shared-base');

    // Another surviving local branch (`shared-base`) still holds the starting history -> allowed!
    const withSurvivor = await getDisposeChecks(project, HELPER);
    expect(withSurvivor.unpushed).toBe(0);
    expect(withSurvivor.unpushedCommits).toBeUndefined();

    // Helper adds its own unpushed commit on top of shared-base:
    // ONLY the helper's own commit is counted/listed, not the shared base commit.
    const wt = worktreePathFor('helper');
    writeAndCommit(wt, 'helper-own.txt', 'own\n', 'helper own work');
    const withOwnCommit = await getDisposeChecks(project, HELPER);
    expect(withOwnCommit.unpushed).toBe(1);
    expect(withOwnCommit.unpushedCommits).toEqual([
      expect.objectContaining({ subject: 'helper own work', ref: 'helper/standby' }),
    ]);

    // Reset helper back to shared-base, then delete `shared-base` so NO surviving branch holds it -> refused!
    git(['reset', '-q', '--hard', 'shared-base'], wt);
    git(['branch', '-D', 'shared-base'], project);
    const withoutSurvivor = await getDisposeChecks(project, HELPER);
    expect(withoutSurvivor.unpushed).toBe(1);
    expect(withoutSurvivor.unpushedCommits).toEqual([
      expect.objectContaining({ subject: 'older shared commit', ref: 'helper/standby' }),
    ]);
    expect((await disposeHelper(project, HELPER)).ok).toBe(false);
  });

  it('refuses cascade dispose when starting history survives only on a sibling being disposed together', async () => {
    git(['checkout', '-q', '-b', 'shared-base', 'origin/main'], project);
    writeAndCommit(project, 'shared.txt', 'shared\n', 'shared commit only on helpers');
    git(['checkout', '-q', 'main'], project);

    const orch = addAgentWorktree(ORCH, 'orch', 'origin/main');
    const helperA = addAgentWorktree(HELPER, 'helper', 'shared-base', { parentAgentId: ORCH, disposable: true });
    const helperB = addAgentWorktree(SIBLING, 'sibling', 'shared-base', { parentAgentId: ORCH, disposable: true });
    writeAgents([orch, helperA, helperB]);
    git(['branch', '-D', 'shared-base'], project);

    // Individually, helper's starting commit survives on sibling/standby.
    expect((await getDisposeChecks(project, HELPER)).unpushed).toBe(0);

    // Disposed together, NEITHER branch survives -> cascade refuses both!
    const cascade = await resolveHelpersForDelete(project, ORCH, 'dispose');
    expect(cascade.ok).toBe(false);
    expect(cascade.blocked?.map((b) => [b.agentId, b.checks.unpushed])).toEqual([
      [HELPER, 1],
      [SIBLING, 1],
    ]);
  });
});

describe('Cause 3, scratch worktrees, cascade & delete-dialog callers (#5883)', () => {
  it('compares unmerged against origin/main when local main is far behind and reports unmergedBase', async () => {
    // Advance origin/main by 5 commits while leaving local `main` at the initial commit.
    for (let i = 1; i <= 5; i += 1) {
      writeAndCommit(otherClone, `upstream-${i}.txt`, `${i}\n`, `upstream commit ${i}`);
    }
    git(['push', '-q', 'origin', 'main'], otherClone);
    git(['fetch', '-q', 'origin'], project);

    // Helper starts from origin/main (5 commits ahead of stale local `main`).
    seedDefaultFamily({}, 'origin/main');

    const checks = await getDisposeChecks(project, HELPER);
    expect(checks.unmerged).toBe(0);
    expect(checks.unmergedBase).toBe('origin/main');
    expect(checks.unpushed).toBe(0);
  });

  it('still refuses when a temporary scratch worktree has an unlanded commit even if helper work landed', async () => {
    seedDefaultFamily();
    const wt = worktreePathFor('helper');
    writeAndCommit(wt, 'landed.txt', 'ok\n', 'landed helper work');
    git(['push', '-q', 'origin', 'HEAD:refs/heads/feat/scratch-test'], wt);

    git(['fetch', '-q', 'origin'], otherClone);
    git(['merge', '-q', '--squash', 'origin/feat/scratch-test'], otherClone);
    git(['commit', '-q', '-m', 'squash helper'], otherClone);
    git(['push', '-q', 'origin', 'main'], otherClone);
    git(['push', '-q', 'origin', '--delete', 'feat/scratch-test'], otherClone);
    git(['fetch', '-q', '--prune', 'origin'], project);

    // Add an unlanded commit in a scratch worktree belonging to this helper.
    const scratchDir = path.join(agentScratchDir(HELPER)!, 'wip-review');
    git(['worktree', 'add', '-q', '--detach', scratchDir, 'origin/main'], project);
    writeAndCommit(scratchDir, 'scratch-only.txt', 'unsaved\n', 'scratch work');

    const checks = await getDisposeChecks(project, HELPER);
    expect(checks.landedProof).toBeDefined();
    expect(checks.unpushed).toBe(1);
    expect(checks.scratch).toEqual([{ path: fs.realpathSync.native(scratchDir), dirty: 0, unpushed: 1 }]);
    expect((await disposeHelper(project, HELPER)).ok).toBe(false);
    expect(fs.existsSync(scratchDir)).toBe(true);
  });

  it('supports cascade dispose and delete-dialog disposeHelperForUser on landed helpers', async () => {
    const orch = addAgentWorktree(ORCH, 'orch', 'origin/main');
    const helperA = addAgentWorktree(HELPER, 'helper', 'origin/main', { parentAgentId: ORCH, disposable: true });
    const helperB = addAgentWorktree(SIBLING, 'sibling', 'origin/main', { parentAgentId: ORCH, disposable: true });
    writeAgents([orch, helperA, helperB]);

    // Land helperA via squash merge.
    const wtA = worktreePathFor('helper');
    writeAndCommit(wtA, 'a.txt', 'a\n', 'helper A work');
    git(['push', '-q', 'origin', 'HEAD:refs/heads/feat/a'], wtA);
    git(['fetch', '-q', 'origin'], otherClone);
    git(['merge', '-q', '--squash', 'origin/feat/a'], otherClone);
    git(['commit', '-q', '-m', 'squash A'], otherClone);
    git(['push', '-q', 'origin', 'main'], otherClone);
    git(['push', '-q', 'origin', '--delete', 'feat/a'], otherClone);
    git(['fetch', '-q', '--prune', 'origin'], project);

    // Delete-dialog path disposes landed helperA cleanly without force.
    const seenA = await getDisposeChecks(project, HELPER);
    expect(seenA.unpushed).toBe(0);
    expect(seenA.landedProof).toBeDefined();
    const dialogResult = await disposeHelperForUser(project, HELPER, { force: false, seen: seenA });
    expect(dialogResult.ok).toBe(true);
    expect(fs.existsSync(wtA)).toBe(false);

    // Land helperB too, then cascade dispose succeeds without force.
    const wtB = worktreePathFor('sibling');
    writeAndCommit(wtB, 'b.txt', 'b\n', 'helper B work');
    git(['push', '-q', 'origin', 'HEAD:refs/heads/feat/b'], wtB);
    git(['fetch', '-q', 'origin'], otherClone);
    git(['merge', '-q', '--squash', 'origin/feat/b'], otherClone);
    git(['commit', '-q', '-m', 'squash B'], otherClone);
    git(['push', '-q', 'origin', 'main'], otherClone);
    git(['push', '-q', 'origin', '--delete', 'feat/b'], otherClone);
    git(['fetch', '-q', '--prune', 'origin'], project);

    const cascade = await resolveHelpersForDelete(project, ORCH, 'dispose');
    expect(cascade).toMatchObject({ ok: true, helperIds: [SIBLING] });
    expect(fs.existsSync(wtB)).toBe(false);
  });
});
