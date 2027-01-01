import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  branch,
  createWorktreeRemovalFixture,
  interrupted,
  linkType,
  nothingLost,
  registrationPath,
  type WorktreeRemovalTrashSeam,
} from '../../../test/agent-worktree-removal-git-fixture';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';
import { FolderInspectionRefusal } from './agent-errors';
import { removeScratchWorktrees } from './agent-loss-checks';
import { agentScratchDir } from './agent-scratch';
import { assertAgentFolderRemovalReady, removeAgentWorktree } from './agent-worktree-removal';
import { withDeleteReview, type DeleteReviewProgress } from './delete-review-guard';
import { deleteReviewFingerprint } from './delete-review-state';
import { projectGitEnv } from './project-git-env';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => root }, shell: { trashItem: (file: string) => trashSeam.intercept ? trashSeam.intercept(() => moveToTrash(file)) : moveToTrash(file) } }));
/** Where the last folder went. */
let trashed = '';
/** Lets a test stand in for the move to the Trash. */
const trashSeam: WorktreeRemovalTrashSeam = {};
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
/** Lets a test stand in for one Git answer; with no interception every call reaches the installed Git. */
const gitSeam = vi.hoisted(() => ({
  intercept: undefined as undefined | ((command: string, run: () => Promise<string>) => Promise<string>),
}));
vi.mock('./agent-git', async importOriginal => {
  const actual = await importOriginal<typeof import('./agent-git')>();
  return {
    ...actual,
    execGitFileAsync: (...params: Parameters<typeof actual.execGitFileAsync>) => {
      const run = () => actual.execGitFileAsync(...params);
      return gitSeam.intercept ? gitSeam.intercept(params[0].join(' '), run) : run();
    },
  };
});

let root = '';
let project: string;
let checkout: string;
let agent: DurableAgentConfig;

const fixture = createWorktreeRemovalFixture({
  execGit: (cwd, args) => execFileSync('git', args, { cwd, env: projectGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
  gitSeam,
  trashSeam,
  onChange: next => { ({ root, project, checkout, agent, trashed } = next); },
});
const {
  git,
  registrations,
  expectBranch,
  statusOf,
  legacyRecord,
  commitInCheckout,
  openSubproject,
  moveToTrash,
} = fixture;

beforeEach(() => fixture.setup());
afterEach(() => fixture.teardown());

describe('approval at the point of removal', () => {
  it('stops between plain folder removals when the same approval expires', async () => {
    git('worktree', 'remove', '--', checkout);
    const plain = { ...legacyRecord(), branch: undefined };
    const nested = path.join(checkout, 'empty');
    fs.mkdirSync(nested, { recursive: true });
    const effect = vi.fn();
    await expect(withDeleteReview(async () => {}, () => removeAgentWorktree(project, plain), effect, () => {
      if (!fs.existsSync(nested)) throw new Error('Approval expired');
    })).rejects.toThrow('Approval expired');
    expect(effect).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(nested)).toBe(false);
    expect(fs.existsSync(checkout)).toBe(true);
    expectBranch();
    await expect(removeAgentWorktree(project, plain)).resolves.toBeUndefined();
    expect(fs.existsSync(checkout)).toBe(false);
    expectBranch();
  });

  it('refuses after the last index read, without reporting an effect or submitting Git', async () => {
    removeTestTempDirSync(checkout);
    const before = registrations();
    const effect = vi.fn();
    let reviews = 0;
    let expired = false;
    const writes: string[] = [];
    gitSeam.intercept = async (command, run) => {
      if (/^(worktree remove|branch -)/.test(command)) writes.push(command);
      const value = await run();
      if (reviews >= 2 && command.includes('--ita-invisible-in-index')) expired = true;
      return value;
    };
    await expect(withDeleteReview(async () => { reviews++; }, () => removeAgentWorktree(project, agent, null), effect, () => {
      if (expired) throw new Error('Approval expired');
    })).rejects.toThrow('Approval expired');
    expect(expired).toBe(true);
    expect(effect).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    expect(registrations()).toBe(before);
    expectBranch();
    gitSeam.intercept = undefined;
    await expect(removeAgentWorktree(project, agent, null)).resolves.toEqual({ status: 'removed' });
  });

  it.each(['missing', 'removed by Git', 'present'])('refuses while checking the branch after the folder was %s', async layout => {
    if (layout === 'missing') removeTestTempDirSync(checkout);
    if (layout === 'removed by Git') git('worktree', 'remove', '--', checkout);
    const effect = vi.fn();
    let active = true;
    let branchMutation = false;
    gitSeam.intercept = async (command, run) => {
      if (command.startsWith('branch -')) branchMutation = true;
      const value = await run();
      if (command === `rev-parse --verify --quiet refs/heads/${branch}`) active = false;
      return value;
    };
    await expect(withDeleteReview(async () => {}, () => removeAgentWorktree(project, agent), effect, () => {
      if (!active) throw new Error('Authorization changed');
    })).rejects.toThrow('Authorization changed');
    expect(active).toBe(false);
    expect(effect).toHaveBeenCalledTimes(layout === 'removed by Git' ? 0 : 1);
    expect(branchMutation).toBe(false);
    expect(registrations()).not.toContain(registrationPath(checkout));
    expectBranch();
    gitSeam.intercept = undefined;
    await expect(removeAgentWorktree(project, agent, null)).resolves.toEqual({ status: 'removed' });
  });

  it.each(['tip', 'branch deletion'])('does not report success after an unexpected %s failure', async failure => {
    removeTestTempDirSync(checkout);
    const failedCommand = failure === 'tip' ? `rev-parse --verify --quiet refs/heads/${branch}` : `branch -D -- ${branch}`;
    const effect = vi.fn();
    gitSeam.intercept = async (command, run) => {
      if (command === failedCommand) throw Object.assign(new Error(`fatal: internal Git error in ${root}`), { code: 128 });
      return run();
    };

    await expect(withDeleteReview(async () => {}, () => removeAgentWorktree(project, agent, null), effect))
      .rejects.toHaveProperty('message', 'Git could not verify or remove the branch. The agent record was kept. Review the branch and retry, or choose Leave files.');
    expect(effect).toHaveBeenCalledTimes(failure === 'tip' ? 1 : 2);
    expect(registrations()).not.toContain(registrationPath(checkout));
    expectBranch();
    gitSeam.intercept = undefined;
    await expect(removeAgentWorktree(project, agent, null)).resolves.toEqual({ status: 'removed' });
  });

  it('distinguishes an upstream lookup failure from a branch with no upstream', async () => {
    const tip = commitInCheckout('Preserved on local main');
    git('merge', '-q', '--ff-only', branch);
    git('worktree', 'remove', '--', checkout);
    const effect = vi.fn();
    gitSeam.intercept = async (command, run) => {
      if (command.includes('%(upstream)')) throw new Error(`Git failed inside ${root}`);
      return run();
    };
    await expect(withDeleteReview(async () => {}, () => removeAgentWorktree(project, agent, null), effect))
      .rejects.toThrow('Git could not verify or remove the branch');
    expect(effect).not.toHaveBeenCalled();
    expect(git('rev-parse', branch).trim()).toBe(tip);
    gitSeam.intercept = undefined;
    await expect(removeAgentWorktree(project, agent, null)).resolves.toMatchObject({ status: 'kept' });
    expect(git('rev-parse', branch).trim()).toBe(tip);
  });
});

describe('asking before the first effect', () => {
  it('passes a present verified checkout, even with work removal is allowed to take', async () => {
    fs.writeFileSync(path.join(checkout, 'draft.txt'), 'work');
    await expect(assertAgentFolderRemovalReady(project, agent)).resolves.toBeUndefined();
    await expect(assertAgentFolderRemovalReady(project, { ...agent, worktreePath: undefined })).resolves.toBeUndefined();
  });

  it('holds a present interrupted checkout and a plain folder with work', async () => {
    await expect(assertAgentFolderRemovalReady(project, interrupted(agent))).rejects.toThrow('interrupted checkout was preserved');
    git('worktree', 'remove', '--', checkout);
    fs.mkdirSync(checkout);
    fs.writeFileSync(path.join(checkout, 'residue.txt'), 'keep');
    await expect(assertAgentFolderRemovalReady(project, interrupted(agent))).rejects.toThrow('residue.txt');
    expect(fs.readFileSync(path.join(checkout, 'residue.txt'), 'utf8')).toBe('keep');
  });

  it('passes a verified stale registration and an unproven branch without changing either', async () => {
    removeTestTempDirSync(checkout);
    const before = registrations();
    await expect(assertAgentFolderRemovalReady(project, agent)).resolves.toBeUndefined();
    expect(registrations()).toBe(before);
    expectBranch();

    git('worktree', 'remove', '--', checkout);
    await expect(assertAgentFolderRemovalReady(project, legacyRecord())).resolves.toBeUndefined();
    expectBranch();
  });

  it('refuses work saved only on a branch that is deleted first', async () => {
    const selected = openSubproject();
    commitInCheckout('Shared work');
    git('branch', 'sibling/standby', branch);
    git('worktree', 'remove', '--', checkout);

    expect((await statusOf(agent, selected)).checkError).toBeUndefined();
    expect((await statusOf(agent, selected, ['sibling/standby'])).checkError).toContain('branch needs review');
    await expect(assertAgentFolderRemovalReady(selected, agent)).resolves.toBeUndefined();
    await expect(assertAgentFolderRemovalReady(selected, agent, ['sibling/standby'])).rejects.toThrow('branch needs review');
  });

  it('refuses in fixed words when the check itself fails', async () => {
    git('worktree', 'remove', '--', checkout);
    const outside = { ...agent, worktreePath: path.join(root, 'outside', 'helper') };

    const message = await assertAgentFolderRemovalReady(project, outside).then(() => '', (error: Error) => error.message);
    expect(message).toContain('missing worktree');
    expect(message).toContain('Agent storage is not a trusted directory');
    expect(message).not.toContain(root);
  });
});

describe('a missing checkout whose branch a scratch worktree holds', () => {
  function holdInScratch(): string {
    git('worktree', 'remove', '--', checkout);
    const dir = path.join(agentScratchDir(agent.id)!, 'held');
    git('worktree', 'add', '--', dir, branch);
    return dir;
  }

  it('passes a clean one, which cleanup frees before the delete', async () => {
    const dir = holdInScratch();

    await expect(assertAgentFolderRemovalReady(project, agent)).resolves.toBeUndefined();
    expect((await statusOf(agent)).checkError).toBeUndefined();
    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow('registration');

    await removeScratchWorktrees(project, agent);
    expect(fs.existsSync(dir)).toBe(false);
    await expect(removeAgentWorktree(project, agent, null)).resolves.toEqual({ status: 'removed' });
  });

  it.each(['dirty', 'locked', 'unsaved'])('holds a %s one, which cleanup keeps', async state => {
    const dir = holdInScratch();
    if (state === 'locked') git('worktree', 'lock', '--', dir);
    else fs.writeFileSync(path.join(dir, 'draft.txt'), 'keep');
    if (state === 'unsaved') {
      git('-C', dir, 'add', 'draft.txt');
      git('-C', dir, 'commit', '-qm', 'Unsaved');
    }
    const tip = git('rev-parse', `refs/heads/${branch}`);
    const before = registrations();

    await expect(assertAgentFolderRemovalReady(project, agent)).rejects.toThrow('registration');
    expect((await statusOf(agent)).checkError).toContain('registration');
    expect(registrations()).toBe(before);
    expect(git('rev-parse', `refs/heads/${branch}`)).toBe(tip);
  });
});

describe('a present checkout that is not removed', () => {
  const failure = () => removeAgentWorktree(project, agent).then(() => '', (error: Error) => error.message);

  it('keeps a locked checkout, its registration and its work, then removes it once unlocked', async () => {
    const draft = path.join(checkout, 'draft.txt');
    fs.writeFileSync(draft, 'keep');
    git('worktree', 'lock', '--reason', 'Fixture lock', '--', checkout);
    const before = registrations();

    const message = await failure();

    expect(message).toMatch(/lock/i);
    expect(message).not.toContain(root);
    expect(fs.readFileSync(draft, 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(checkout, 'tracked.txt'), 'utf8')).toBe('original');
    expect(registrations()).toBe(before);
    expectBranch();

    git('worktree', 'unlock', '--', checkout);
    await expect(removeAgentWorktree(project, agent)).resolves.toEqual({ status: 'removed' });
    expect(fs.existsSync(checkout)).toBe(false);
    expect(registrations()).not.toContain(registrationPath(checkout));
  });

  it('keeps the folder, its registration and the branch when the Trash refuses it', async () => {
    trashSeam.intercept = async () => { throw new Error(`no Trash for ${root}`); };
    const before = registrations();

    await expect(removeAgentWorktree(project, agent)).resolves.toEqual({ status: 'kept', reason: 'its folder was kept' });

    expect(fs.readFileSync(path.join(checkout, 'tracked.txt'), 'utf8')).toBe('original');
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('keeps what stands at the path after the folder was moved', async () => {
    const replacement = path.join(checkout, 'replacement.txt');
    trashSeam.intercept = async move => {
      await move();
      fs.mkdirSync(checkout);
      fs.writeFileSync(replacement, 'keep');
    };

    expect(await failure()).toContain('something new is at its path');

    expect(fs.readFileSync(replacement, 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(trashed, 'tracked.txt'), 'utf8')).toBe('original');
    expectBranch();
  });
});

describe('reviewed removal of a present checkout', () => {
  const changed = 'The worktree changed during review.';
  const fingerprint = (selected = project) => deleteReviewFingerprint(agent, { ...nothingLost, isValid: true, hasRemote: false }, selected);

  function replaceWithCopy(source: string) {
    const original = path.join(root, 'original-location');
    fs.renameSync(source, original);
    fs.cpSync(original, source, { recursive: true });
  }

  function watchRemoval() {
    const commands: string[] = [];
    gitSeam.intercept = async (command, run) => {
      if (command.startsWith('branch -')) commands.push(command);
      return run();
    };
    trashSeam.intercept = move => { commands.push('move to the Trash'); return move(); };
    return commands;
  }

  it.each(['tracked.txt', 'draft.txt'])('moves a late edit to %s to the Trash with the folder', async name => {
    const effect = () => { fs.writeFileSync(path.join(checkout, name), 'Late work'); };

    await expect(withDeleteReview(async () => {}, () => removeAgentWorktree(project, agent), effect)).resolves.toEqual({ status: 'removed' });

    expect(fs.readFileSync(path.join(trashed, name), 'utf8')).toBe('Late work');
  });

  it.each([
    ['an edit', () => fs.writeFileSync(path.join(checkout, 'tracked.txt'), 'Unsaved')],
    ['an untracked file, even when Git status hides those', () => {
      git('config', 'status.showUntrackedFiles', 'no');
      fs.writeFileSync(path.join(checkout, 'draft.txt'), 'Unsaved');
    }],
    ['an unfinished merge', () => fs.writeFileSync(path.join(git('-C', checkout, 'rev-parse', '--absolute-git-dir').trim(), 'MERGE_HEAD'), `${agent.branchStartSha}\n`)],
  ])('refuses without force, before any effect, when there is %s', async (_what, change) => {
    change();
    const before = registrations();
    const effect = vi.fn();
    const commands = watchRemoval();

    await expect(withDeleteReview(async () => {}, () => removeAgentWorktree(project, agent), effect)).rejects.toThrow('so nothing was deleted');

    expect(effect).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('refuses new work in the final force review before submitting Git', async () => {
    const before = registrations();
    const tracked = path.join(checkout, 'tracked.txt');
    const refusal = new Error('Work changed after review');
    const guard = vi.fn(async () => {
      if (fs.readFileSync(tracked, 'utf8') !== 'original') throw refusal;
      fs.writeFileSync(tracked, 'Late work');
    });
    const effect = vi.fn();

    await expect(withDeleteReview(guard, () => removeAgentWorktree(project, agent), effect, undefined, { force: true }))
      .rejects.toBe(refusal);

    expect(guard.mock.calls).toEqual([[project, agent.id], [project, agent.id]]);
    expect(effect).not.toHaveBeenCalled();
    expect(fs.readFileSync(tracked, 'utf8')).toBe('Late work');
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it.each([false, true])('removes the unchanged reviewed checkout with force=%s', async force => {
    const linkedProject = path.join(root, 'linked project');
    git('worktree', 'add', '--detach', '--', linkedProject, 'main');
    const selected = openSubproject(path.join('packages', 'app'), linkedProject);
    if (force) fs.writeFileSync(path.join(checkout, 'tracked.txt'), 'Approved work');
    const approved = await fingerprint(selected);
    const guard = vi.fn(async () => { expect(await fingerprint(selected)).toBe(approved); });

    await expect(withDeleteReview(guard, () => removeAgentWorktree(selected, agent), undefined, undefined, { force }))
      .resolves.toEqual({ status: 'removed' });

    expect(guard).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(checkout)).toBe(false);
    expect(registrations()).not.toContain(registrationPath(checkout));
    expect(() => git('rev-parse', '--verify', `refs/heads/${branch}`)).toThrow();
  });

  it.each(['checkout', '.git marker', 'registration', 'backlink', 'commondir'] as const)('refuses a byte-identical %s replacement after the final approval', async location => {
    const approved = await fingerprint();
    const admin = path.resolve(git('-C', checkout, 'rev-parse', '--absolute-git-dir').trim());
    const source = {
      checkout, '.git marker': path.join(checkout, '.git'), registration: admin,
      backlink: path.join(admin, 'gitdir'), commondir: path.join(admin, 'commondir'),
    }[location];
    const guard = vi.fn(async () => {
      expect(await fingerprint()).toBe(approved);
      if (guard.mock.calls.length === 2) replaceWithCopy(source);
    });
    const effect = vi.fn();
    const commands = watchRemoval();

    const result = withDeleteReview(guard, () => removeAgentWorktree(project, agent), effect, undefined, { force: true });
    await expect(result).rejects.toBeInstanceOf(FolderInspectionRefusal);
    await expect(result).rejects.toHaveProperty('message', changed);

    expect(guard).toHaveBeenCalledTimes(2);
    expect(effect).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
    expect(fs.readFileSync(path.join(checkout, 'tracked.txt'), 'utf8')).toBe('original');
    expect(registrations()).toContain(registrationPath(checkout));
    expectBranch();
  });

  it('refuses when the last review sees the approved checkout but the submission path holds a different one', async () => {
    const approved = await fingerprint();
    const original = path.join(root, 'approved-checkout');
    const copy = path.join(root, 'different-checkout');
    fs.renameSync(checkout, original);
    fs.cpSync(original, checkout, { recursive: true });
    const guard = vi.fn(async () => {
      fs.renameSync(checkout, copy);
      fs.renameSync(original, checkout);
      try {
        expect(await fingerprint()).toBe(approved);
      } finally {
        fs.renameSync(checkout, original);
        fs.renameSync(copy, checkout);
      }
    });
    const effect = vi.fn();
    const commands = watchRemoval();

    await expect(withDeleteReview(guard, () => removeAgentWorktree(project, agent), effect, undefined, { force: true }))
      .rejects.toHaveProperty('message', changed);

    expect(guard).toHaveBeenCalledTimes(2);
    expect(effect).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
    expect(fs.readFileSync(path.join(checkout, 'tracked.txt'), 'utf8')).toBe('original');
    expectBranch();
  });

  it('refuses a change to the linked project’s own Git discovery after the final approval', async () => {
    const linkedProject = path.join(root, 'linked project');
    git('worktree', 'add', '--detach', '--', linkedProject, 'main');
    const selected = openSubproject(path.join('packages', 'app'), linkedProject);
    const projectAdmin = path.resolve(git('-C', linkedProject, 'rev-parse', '--absolute-git-dir').trim());
    const commondir = path.join(projectAdmin, 'commondir');
    const approved = await fingerprint(selected);
    const guard = vi.fn(async () => {
      expect(await fingerprint(selected)).toBe(approved);
      // This still resolves to the same common directory, with different pointer bytes.
      if (guard.mock.calls.length === 2) fs.writeFileSync(commondir, '../../.\n');
    });
    const effect = vi.fn();
    const commands = watchRemoval();

    await expect(withDeleteReview(guard, () => removeAgentWorktree(selected, agent), effect, undefined, { force: true }))
      .rejects.toHaveProperty('message', changed);

    expect(guard).toHaveBeenCalledTimes(2);
    expect(effect).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
    expect(registrations()).toContain(registrationPath(checkout));
    expectBranch();
  });

  it.each([
    { reviewed: true, when: 'after checkout removal' },
    { reviewed: true, when: 'after reading the branch tip' },
    { reviewed: false, when: 'after reading the branch tip' },
  ])('keeps both branches if the project is redirected $when (reviewed=$reviewed)', async ({ reviewed, when }) => {
    const alias = path.join(root, 'selected');
    const other = path.join(root, 'replacement');
    fs.symlinkSync(project, alias, linkType);
    git('clone', '-q', '--no-hardlinks', '--no-checkout', '--', project, other);
    git('-C', other, 'branch', '--create-reflog', branch, agent.branchStartSha!);
    const ref = `refs/heads/${branch}`;
    const log = () => git('-C', other, 'reflog', 'show', ref);
    const before = log();
    expect(before).not.toBe('');
    const approved = await fingerprint(alias);
    const guard = async () => { expect(await fingerprint(alias)).toBe(approved); };
    const progress = new Set<DeleteReviewProgress>();
    const commands: string[] = [];
    let redirected = false;
    const redirect = () => {
      if (redirected) return;
      fs.unlinkSync(alias);
      fs.symlinkSync(other, alias, linkType);
      redirected = true;
    };
    gitSeam.intercept = async (command, run) => {
      commands.push(command);
      const answer = await run();
      if (when !== 'after checkout removal' && command === `rev-parse --verify --quiet ${ref}` && !fs.existsSync(checkout)) redirect();
      return answer;
    };
    if (when === 'after checkout removal') trashSeam.intercept = async move => { await move(); redirect(); };

    const remove = () => removeAgentWorktree(alias, agent);
    await expect(reviewed ? withDeleteReview(guard, remove, undefined, undefined, { force: true, progress }) : remove())
      .rejects.toThrow('The project repository changed.');
    expect(redirected).toBe(true);
    expect(fs.existsSync(checkout)).toBe(false);
    if (reviewed) expect([...progress]).toEqual(['checkout']);
    expect(commands.some(command => command.startsWith('branch -'))).toBe(false);
    expectBranch();
    expect(git('-C', other, 'rev-parse', '--verify', ref).trim()).toBe(agent.branchStartSha);
    expect(log()).toBe(before);
  });

  it('keeps a checkout locked just before an approved force removal', async () => {
    const tracked = path.join(checkout, 'tracked.txt');
    fs.writeFileSync(tracked, 'Approved work');
    const effect = () => { git('worktree', 'lock', '--reason', 'Fixture lock', '--', checkout); };
    const commands = watchRemoval();

    await expect(withDeleteReview(async () => {}, () => removeAgentWorktree(project, agent), effect, undefined, { force: true }))
      .rejects.toThrow(changed);

    expect(commands).toEqual([]);
    expect(fs.readFileSync(tracked, 'utf8')).toBe('Approved work');
    expect(registrations()).toContain(registrationPath(checkout));
    expectBranch();
  });
});

describe('what only a missing checkout\'s registration holds', () => {
  const held = 'holds Git history or state';
  const admin = () => path.join(project, '.git', 'worktrees', 'helper');
  const start = () => agent.branchStartSha!;
  /** A commit that no ref holds. */
  const loneCommit = () => git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Only here').trim();
  const contents = () => (fs.readdirSync(admin(), { recursive: true }) as string[]).sort();

  async function expectHeld() {
    const before = registrations();
    const kept = contents();
    expect((await statusOf(agent)).checkError).toContain(held);
    await expect(assertAgentFolderRemovalReady(project, agent)).rejects.toThrow(held);
    const message = await removeAgentWorktree(project, agent, null).then(() => '', (error: Error) => error.message);
    expect(message).toContain(held);
    expect(message).not.toContain(root);
    expect(registrations()).toBe(before);
    expect(contents()).toEqual(kept);
    expectBranch();
  }

  async function expectRemoved() {
    expect((await statusOf(agent)).checkError).toBeUndefined();
    await expect(removeAgentWorktree(project, agent, null)).resolves.toEqual({ status: 'removed' });
    expect(registrations()).not.toContain(registrationPath(checkout));
    expect(fs.existsSync(admin())).toBe(false);
  }

  /** The branch is back at its start, so only the reflog and ORIG_HEAD still name the commit. */
  function resetAwayACommit(): string {
    const lost = commitInCheckout('Reset away');
    git('-C', checkout, 'reset', '-q', '--hard', start());
    removeTestTempDirSync(checkout);
    return lost;
  }

  it.each(['with ORIG_HEAD', 'in the reflog alone'])('holds a commit %s until a branch keeps it', async where => {
    const lost = resetAwayACommit();
    if (where === 'in the reflog alone') fs.rmSync(path.join(admin(), 'ORIG_HEAD'));

    await expectHeld();

    git('branch', 'saved', lost);
    await expectRemoved();
  });

  it('holds a commit that only ORIG_HEAD names', async () => {
    removeTestTempDirSync(checkout);
    const lost = loneCommit();
    fs.writeFileSync(path.join(admin(), 'ORIG_HEAD'), `${lost}\n`);

    await expectHeld();

    git('branch', 'saved', lost);
    await expectRemoved();
  });

  it('holds a fetched commit that no ref keeps, and accepts one a tag keeps', async () => {
    removeTestTempDirSync(checkout);
    const fetched = loneCommit();
    fs.writeFileSync(path.join(admin(), 'FETCH_HEAD'), `${fetched}\t\tbranch 'topic' of elsewhere\n`);

    await expectHeld();

    git('tag', 'kept', fetched);
    await expectRemoved();
  });

  /** Adds one entry to the registration and returns how to take it away again. */
  function added(name: string, write: (file: string) => void): () => void {
    const file = path.join(admin(), name);
    write(file);
    return () => fs.rmSync(file, { recursive: true });
  }

  it.each<[string, () => () => void]>([
    ['a ref of its own', () => {
      git('-C', checkout, 'update-ref', 'refs/worktree/keep', start());
      return () => fs.rmSync(path.join(admin(), 'refs', 'worktree', 'keep'));
    }],
    ['a merge under way', () => added('MERGE_HEAD', file => fs.writeFileSync(file, `${start()}\n`))],
    ['a rebase under way', () => added('rebase-merge', dir => fs.mkdirSync(dir))],
    ['a submodule repository', () => added('modules', dir => fs.mkdirSync(path.join(dir, 'library'), { recursive: true }))],
    ['an unknown file', () => added('notes', file => fs.writeFileSync(file, 'keep'))],
    ['a reflog with an unreadable line', () => {
      const file = path.join(admin(), 'logs', 'HEAD');
      const original = fs.readFileSync(file);
      fs.appendFileSync(file, 'not a reflog line\n');
      return () => fs.writeFileSync(file, original);
    }],
  ])('holds %s', async (_name, arrange) => {
    const undo = arrange();
    removeTestTempDirSync(checkout);

    await expectHeld();

    undo();
    await expectRemoved();
  });

  // File symlinks need extra privileges on Windows.
  it.skipIf(process.platform === 'win32')('does not follow a linked history file', async () => {
    removeTestTempDirSync(checkout);
    const file = path.join(admin(), 'ORIG_HEAD');
    fs.renameSync(file, path.join(root, 'elsewhere'));
    fs.symlinkSync(path.join(root, 'elsewhere'), file);

    await expectHeld();
  });

  it('holds state that appears after the checks, just before removal', async () => {
    removeTestTempDirSync(checkout);
    const before = registrations();
    const appear = () => fs.writeFileSync(path.join(admin(), 'MERGE_HEAD'), `${start()}\n`);

    await expect(withDeleteReview(async () => {}, () => removeAgentWorktree(project, agent, null), appear)).rejects.toThrow(held);

    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('removes a registration with ordinary history, fetch records and empty folders', async () => {
    const tip = commitInCheckout('Merged work');
    git('merge', '-q', '--ff-only', branch);
    git('-C', checkout, 'fetch', '-q', '.', 'main');
    fs.mkdirSync(path.join(admin(), 'refs', 'worktree'), { recursive: true });
    fs.mkdirSync(path.join(admin(), 'logs', 'refs'), { recursive: true });
    for (const name of ['COMMIT_EDITMSG', 'FETCH_HEAD', 'ORIG_HEAD', path.join('logs', 'HEAD')]) {
      expect(fs.existsSync(path.join(admin(), name))).toBe(true);
    }
    removeTestTempDirSync(checkout);

    expect((await statusOf(agent)).checkError).toBeUndefined();
    await expect(removeAgentWorktree(project, agent, null)).resolves.toMatchObject({ status: 'kept' });

    expect(registrations()).not.toContain(registrationPath(checkout));
    expect(git('rev-parse', `refs/heads/${branch}`).trim()).toBe(tip);
  });

  it('with a remote, removes pushed history and holds a commit amended away before the push', async () => {
    const remote = path.join(root, 'remote.git');
    git('init', '--bare', '-q', remote);
    git('remote', 'add', 'origin', remote);
    git('push', '-q', 'origin', 'main');
    const first = commitInCheckout('First try');
    git('-C', checkout, 'commit', '-q', '--amend', '-m', 'Second try');
    const tip = git('rev-parse', `refs/heads/${branch}`).trim();
    git('-C', checkout, 'push', '-q', '-u', 'origin', branch);
    removeTestTempDirSync(checkout);
    const before = registrations();

    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow(held);
    expect(registrations()).toBe(before);
    expect(git('rev-parse', `refs/heads/${branch}`).trim()).toBe(tip);

    git('push', '-q', 'origin', `${first}:refs/heads/first-try`);
    await expect(removeAgentWorktree(project, agent, null)).resolves.toEqual({ status: 'removed' });
    expect(registrations()).not.toContain(registrationPath(checkout));
  });
});
