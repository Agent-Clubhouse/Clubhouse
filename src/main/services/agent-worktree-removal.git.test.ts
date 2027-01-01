import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  branch,
  createWorktreeRemovalFixture,
  gitPath,
  interrupted,
  linkType,
  nothingLost,
  registrationPath,
  type WorktreeRemovalTrashSeam,
} from '../../../test/agent-worktree-removal-git-fixture';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';
import { assertAgentFolderRemovalReady, removeAgentWorktree } from './agent-worktree-removal';
import { withDeleteReview } from './delete-review-guard';
import { getControllerHelperWorktreePath, getDispatcherHelpersPath } from './dispatcher/dispatcher-paths';
import { projectGitEnv } from './project-git-env';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => root }, shell: { trashItem: (file: string) => trashSeam.intercept ? trashSeam.intercept(() => moveToTrash(file)) : moveToTrash(file) } }));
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
  onChange: next => { ({ root, project, checkout, agent } = next); },
});
const {
  git,
  registrations,
  expectBranch,
  statusOf,
  legacyRecord,
  commitInCheckout,
  createRepository,
  openSubproject,
  useGitWithoutNulListing,
  moveToTrash,
} = fixture;

const unprovenRecords: [string, string, () => DurableAgentConfig][] = [
  ['a legacy default branch', 'it has no recorded start commit', legacyRecord],
  ['a reused branch', 'Clubhouse did not create it', () => ({ ...agent, branchOwned: false, branchStartSha: undefined })],
  ['an unowned branch', 'Clubhouse did not create it', () => ({ ...agent, branchOwned: false })],
  ['an interrupted creation on a reused branch', 'Clubhouse did not create it', () => interrupted({ ...agent, branchOwned: false, branchStartSha: undefined })],
];

beforeEach(() => fixture.setup());
afterEach(() => fixture.teardown());

describe('missing linked worktree registration', () => {
  it.each(['project root', 'nested project'])('unblocks branch name reuse in a %s and preserves a stale sibling registration', async where => {
    const selected = where === 'nested project' ? openSubproject() : project;
    const sibling = path.join(project, '.clubhouse', 'agents', 'sibling');
    git('worktree', 'add', '-b', 'sibling/standby', '--', sibling);
    removeTestTempDirSync(sibling);
    removeTestTempDirSync(checkout);
    const before = registrations();
    const siblingRecord = before.split('\0\0').find(record => record.startsWith(registrationPath(sibling)));
    expect(siblingRecord).toContain('prunable ');
    expect(before).toContain(registrationPath(checkout));
    expect(() => git('branch', '-D', '--', branch)).toThrow();

    expect(await statusOf(agent, selected)).toEqual({ ...nothingLost, isValid: true, worktreeMissing: true });
    await expect(assertAgentFolderRemovalReady(selected, agent)).resolves.toBeUndefined();
    expect(registrations()).toBe(before);
    expectBranch();
    await expect(removeAgentWorktree(selected, agent, null)).resolves.toEqual({ status: 'removed' });

    expect(registrations()).not.toContain(registrationPath(checkout));
    expect(registrations()).toContain(siblingRecord!);
    expect(() => git('rev-parse', '--verify', `refs/heads/${branch}`)).toThrow();
    git('worktree', 'add', '-b', branch, '--', checkout);
    expect(fs.readFileSync(path.join(checkout, 'tracked.txt'), 'utf8')).toBe('original');
  });

  it.each(['project root', 'nested project'])('needs no Git mutation in a %s after the checkout, registration and branch are all gone', async where => {
    const selected = where === 'nested project' ? openSubproject() : project;
    git('worktree', 'remove', '--', checkout);
    git('branch', '-D', '--', branch);
    const before = registrations();
    expect(before).not.toContain(registrationPath(checkout));

    expect(await statusOf(agent, selected)).toEqual({ ...nothingLost, isValid: false });
    await expect(assertAgentFolderRemovalReady(selected, agent)).resolves.toBeUndefined();
    await expect(removeAgentWorktree(selected, agent, null)).resolves.toBeUndefined();

    expect(registrations()).toBe(before);
    expect(() => git('rev-parse', '--verify', `refs/heads/${branch}`)).toThrow();
    expect(fs.existsSync(checkout)).toBe(false);
  });

  it.each(['project root', 'nested project'])('removes only the owned branch in a %s after Git removes the registration', async where => {
    const selected = where === 'nested project' ? openSubproject() : project;
    git('worktree', 'remove', '--', checkout);
    const before = registrations();
    expect(before).not.toContain(registrationPath(checkout));
    expectBranch();

    expect(await statusOf(agent, selected)).toEqual({ ...nothingLost, isValid: true, worktreeMissing: true });
    await expect(assertAgentFolderRemovalReady(selected, agent)).resolves.toBeUndefined();
    await expect(removeAgentWorktree(selected, agent, null)).resolves.toEqual({ status: 'removed' });

    expect(registrations()).toBe(before);
    expect(() => git('rev-parse', '--verify', `refs/heads/${branch}`)).toThrow();
  });

  it.each(['project root', 'nested project'])('matches an exact missing checkout recorded under an alias of a %s', async where => {
    const selected = where === 'nested project' ? openSubproject() : project;
    const alias = path.join(root, 'selected');
    fs.symlinkSync(selected, alias, linkType);
    removeTestTempDirSync(checkout);
    const record = { ...agent, worktreePath: path.join(alias, path.relative(selected, checkout)) };
    expect(registrations()).toContain(registrationPath(checkout));

    expect(await statusOf(record, alias)).toEqual({ ...nothingLost, isValid: true, worktreeMissing: true });
    await expect(assertAgentFolderRemovalReady(alias, record)).resolves.toBeUndefined();
    await expect(removeAgentWorktree(alias, record, null)).resolves.toEqual({ status: 'removed' });

    expect(registrations()).not.toContain(registrationPath(checkout));
  });

  it.each(['project root', 'nested project'])('holds a %s registration if its selected alias is retargeted during review', async where => {
    const selected = where === 'nested project' ? openSubproject() : project;
    const alias = path.join(root, 'selected');
    const differentRoot = path.join(root, 'different');
    fs.mkdirSync(differentRoot);
    fs.symlinkSync(selected, alias, linkType);
    removeTestTempDirSync(checkout);
    const record = { ...agent, worktreePath: path.join(alias, path.relative(selected, checkout)) };
    const before = registrations();
    const guard = vi.fn(async () => {})
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        fs.unlinkSync(alias);
        fs.symlinkSync(differentRoot, alias, linkType);
      });

    await expect(withDeleteReview(guard, () => removeAgentWorktree(alias, record, null))).rejects.toThrow();

    expect(guard).toHaveBeenCalledTimes(2);
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('preserves a locked missing registration', async () => {
    git('worktree', 'lock', '--reason', 'Fixture lock', '--', checkout);
    removeTestTempDirSync(checkout);
    const before = registrations();
    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow('registration');
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('preserves a moved checkout and a branch that is occupied elsewhere', async () => {
    const moved = path.join(root, 'moved');
    git('worktree', 'move', checkout, moved);
    const before = registrations();
    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow('registration');
    expect(registrations()).toBe(before);
    expect(fs.readFileSync(path.join(moved, 'tracked.txt'), 'utf8')).toBe('original');
    expectBranch();
  });

  it('refuses a different registration at the exact recorded path', async () => {
    git('worktree', 'remove', '--', checkout);
    git('worktree', 'add', '--detach', '--', checkout);
    removeTestTempDirSync(checkout);
    const before = registrations();
    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow('registration');
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('preserves staged content even when the checkout was removed', async () => {
    fs.writeFileSync(path.join(checkout, 'tracked.txt'), 'staged changes');
    git('-C', checkout, 'add', 'tracked.txt');
    removeTestTempDirSync(checkout);
    const before = registrations();
    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow('index could not be verified as clean');
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('compares a missing checkout’s staged changes to the original commit even with a replacement', async () => {
    fs.writeFileSync(path.join(checkout, 'tracked.txt'), 'only staged here');
    git('-C', checkout, 'add', 'tracked.txt');
    const tree = git('-C', checkout, 'write-tree').trim();
    const replacement = git('commit-tree', tree, '-m', 'Different tree').trim();
    git('replace', 'HEAD', replacement);
    expect(git('-C', checkout, 'diff', '--cached', '--name-only', 'HEAD')).toBe('');
    expect(git('-C', checkout, '--no-replace-objects', 'diff', '--cached', '--name-only', 'HEAD').trim()).toBe('tracked.txt');
    removeTestTempDirSync(checkout);
    const before = registrations();
    expect((await statusOf(agent)).checkError).toContain('index could not be verified as clean');
    await expect(assertAgentFolderRemovalReady(project, agent)).rejects.toThrow('index could not be verified as clean');
    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow('index could not be verified as clean');
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('keeps the reason a missing checkout cannot be checked when its remote was never fetched', async () => {
    git('remote', 'add', 'origin', path.join(root, 'not-fetched'));
    removeTestTempDirSync(checkout);
    const before = registrations();
    expect((await statusOf(agent)).checkError).toContain('never been fetched');
    await expect(assertAgentFolderRemovalReady(project, agent)).rejects.toThrow('never been fetched');
    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow('never been fetched');
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('keeps an intent-to-add placeholder for an empty tracked file in a missing checkout', async () => {
    fs.writeFileSync(path.join(checkout, 'empty.txt'), '');
    git('-C', checkout, 'add', 'empty.txt');
    git('-C', checkout, 'commit', '-qm', 'Empty file');
    git('merge', '-q', '--ff-only', branch);
    git('-C', checkout, 'rm', '--cached', 'empty.txt');
    git('-C', checkout, 'add', '-N', 'empty.txt');
    const tip = git('rev-parse', branch).trim();
    const record = { ...agent, branchStartSha: tip, createdFromCommit: tip };
    removeTestTempDirSync(checkout);
    const before = registrations();
    expect((await statusOf(record)).checkError).toContain('index could not be verified as clean');
    await expect(removeAgentWorktree(project, record, null)).rejects.toThrow('index could not be verified as clean');
    expect(registrations()).toBe(before);
    expect(git('rev-parse', branch).trim()).toBe(tip);
  });

  it('holds an interrupted checkout whose Git registration remains', async () => {
    const interrupted: DurableAgentConfig = {
      ...agent, creation: { state: 'failed', stage: 'worktree_added', startedAt: '', cleanupPending: true },
    };
    const before = registrations();
    await expect(removeAgentWorktree(project, interrupted)).rejects.toThrow('interrupted checkout was preserved');
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it.each<Partial<DurableAgentConfig>>([
    { branchOwned: false },
    { branchStartSha: 'invalid' },
  ])('refuses missing registration with unowned or malformed branch evidence (%j)', async overrides => {
    removeTestTempDirSync(checkout);
    const before = registrations();
    await expect(removeAgentWorktree(project, { ...agent, ...overrides }, null)).rejects.toThrow('registration');
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('preserves a folder that reappears just before Git submission', async () => {
    removeTestTempDirSync(checkout);
    const userFile = path.join(checkout, 'user.txt');
    const reappear = () => {
      fs.mkdirSync(checkout);
      fs.writeFileSync(userFile, 'keep');
    };
    await expect(withDeleteReview(async () => {}, () => removeAgentWorktree(project, agent, null), reappear))
      .rejects.toThrow('folder appeared');
    expect(fs.readFileSync(userFile, 'utf8')).toBe('keep');
    expect(registrations()).toContain(registrationPath(checkout));
    expectBranch();
  });

  it('preserves registration and branch when admission expires before removal', async () => {
    removeTestTempDirSync(checkout);
    const before = registrations();
    const guard = vi.fn(async () => {})
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Review expired'));
    await expect(withDeleteReview(guard, () => removeAgentWorktree(project, agent, null))).rejects.toThrow('Review expired');
    expect(registrations()).toBe(before);
    expectBranch();
  });
});

describe('missing worktrees of projects below the Git top', () => {
  it('allows deletion of an orphaned legacy record with its branch kept', async () => {
    const selected = openSubproject();
    git('worktree', 'remove', '--', checkout);
    const before = registrations();
    const record = legacyRecord();

    expect(await statusOf(record, selected)).toEqual({ ...nothingLost, isValid: true, worktreeMissing: true });
    await expect(assertAgentFolderRemovalReady(selected, record)).resolves.toBeUndefined();
    await expect(removeAgentWorktree(selected, record, null)).resolves.toEqual({ status: 'kept', reason: 'it has no recorded start commit' });

    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('clears a missing worktree from a project inside a linked checkout with NUL framing', async () => {
    const parentCheckout = path.join(root, 'parent');
    git('worktree', 'add', '-b', 'parent/standby', '--', parentCheckout);
    const selected = openSubproject('app', parentCheckout);
    removeTestTempDirSync(checkout);

    expect(await statusOf(agent, selected)).toEqual({ ...nothingLost, isValid: true, worktreeMissing: true });
    await expect(assertAgentFolderRemovalReady(selected, agent)).resolves.toBeUndefined();
    await expect(removeAgentWorktree(selected, agent, null)).resolves.toEqual({ status: 'removed' });

    expect(registrations()).not.toContain(registrationPath(checkout));
    expect(registrations()).toContain(registrationPath(parentCheckout));
    expect(fs.readFileSync(path.join(parentCheckout, 'tracked.txt'), 'utf8')).toBe('original');
  });

  it('refuses staged work outside the selected project prefix', async () => {
    const selected = openSubproject();
    fs.writeFileSync(path.join(checkout, 'tracked.txt'), 'staged changes');
    git('-C', checkout, 'add', 'tracked.txt');
    removeTestTempDirSync(checkout);
    const before = registrations();

    expect((await statusOf(agent, selected)).checkError).toContain('index could not be verified as clean');
    await expect(assertAgentFolderRemovalReady(selected, agent)).rejects.toThrow('index could not be verified as clean');
    await expect(removeAgentWorktree(selected, agent, null)).rejects.toThrow('index could not be verified as clean');

    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('uses the nested target repository and separate storage of a controller helper', async () => {
    const target = path.join(project, 'packages', 'target');
    fs.mkdirSync(target, { recursive: true });
    git('worktree', 'remove', '--', checkout);
    const store = getDispatcherHelpersPath();
    const helperCheckout = getControllerHelperWorktreePath(agent.id);
    git('-C', target, 'worktree', 'add', '--', helperCheckout, branch);
    const keep = path.join(path.dirname(helperCheckout), 'keep.txt');
    fs.writeFileSync(keep, 'keep');
    removeTestTempDirSync(helperCheckout);
    const record: DurableAgentConfig = { ...agent, controllerHelper: true, targetProjectPath: target, worktreePath: helperCheckout };
    const before = registrations();

    expect(await statusOf(record, store)).toEqual({ ...nothingLost, isValid: true, worktreeMissing: true });
    await expect(assertAgentFolderRemovalReady(store, record)).resolves.toBeUndefined();
    expect(registrations()).toBe(before);
    await expect(removeAgentWorktree(store, record, null)).resolves.toEqual({ status: 'removed' });

    expect(registrations()).not.toContain(registrationPath(helperCheckout));
    expect(fs.readFileSync(keep, 'utf8')).toBe('keep');
    expect(() => git('rev-parse', '--verify', `refs/heads/${branch}`)).toThrow();
  });

  it('refuses a missing checkout in a sibling project with a shared path prefix', async () => {
    const sibling = openSubproject(path.join('packages', 'app-extra'));
    const selected = path.join(path.dirname(sibling), 'app');
    fs.mkdirSync(selected);
    removeTestTempDirSync(checkout);
    const before = registrations();

    expect((await statusOf(agent, selected)).checkError).toContain('missing worktree');
    await expect(assertAgentFolderRemovalReady(selected, agent)).rejects.toThrow('missing worktree');
    await expect(removeAgentWorktree(selected, agent, null)).rejects.toThrow();

    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('refuses a Git top that is a lookalike prefix of the physical project path', async () => {
    const unrelated = project;
    createRepository('project-extra');
    const selected = openSubproject();
    removeTestTempDirSync(checkout);
    const before = registrations();
    gitSeam.intercept = async (command, run) => command === 'rev-parse --show-toplevel' ? `${gitPath(unrelated)}\n` : run();

    expect((await statusOf(agent, selected)).checkError).toContain('registration');
    await expect(assertAgentFolderRemovalReady(selected, agent)).rejects.toThrow('registration');
    await expect(removeAgentWorktree(selected, agent, null)).rejects.toThrow('registration');

    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('refuses a replaced Git top even when the selected project and common directory retain their identities', async () => {
    const selected = openSubproject('app');
    removeTestTempDirSync(checkout);
    const before = registrations();
    const previousTop = path.join(root, 'previous');
    const guard = vi.fn(async () => {})
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        fs.renameSync(project, previousTop);
        fs.mkdirSync(project);
        fs.renameSync(path.join(previousTop, 'app'), selected);
        fs.renameSync(path.join(previousTop, '.git'), path.join(project, '.git'));
      });

    await expect(withDeleteReview(guard, () => removeAgentWorktree(selected, agent, null))).rejects.toThrow();

    expect(guard).toHaveBeenCalledTimes(2);
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it.each(['just before an effect', 'during branch verification'])('refuses a redirected Git common directory %s', async when => {
    const selected = openSubproject();
    git('worktree', 'remove', '--', checkout);
    const gitFile = path.join(project, '.git');
    const savedCommon = path.join(root, 'saved-common');
    const otherCommon = path.join(root, 'other-common');
    git('init', '--separate-git-dir', otherCommon, path.join(root, 'other-worktree'));
    fs.renameSync(gitFile, savedCommon);
    const originalLink = `gitdir: ${gitPath(savedCommon)}\n`;
    fs.writeFileSync(gitFile, originalLink);
    // Git can report the separate gitdir as the main row. Compare the
    // same layout on both sides of the refused operation.
    const before = registrations();

    await expect(assertAgentFolderRemovalReady(selected, agent)).resolves.toBeUndefined();
    const redirect = vi.fn(() => fs.writeFileSync(gitFile, `gitdir: ${gitPath(otherCommon)}\n`));
    if (when === 'during branch verification') {
      gitSeam.intercept = async (command, run) => {
        const out = await run();
        if (command === `rev-parse --verify --quiet refs/heads/${branch}`) redirect();
        return out;
      };
    }
    try {
      await expect(withDeleteReview(async () => {}, () => removeAgentWorktree(selected, agent, null), when === 'just before an effect' ? redirect : undefined))
        .rejects.toThrow('registration');
    } finally {
      fs.writeFileSync(gitFile, originalLink);
    }

    expect(redirect).toHaveBeenCalledTimes(1);
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it.each([
    ['an alias', false], ['a different case spelling', false],
    ['an alias', true], ['a different case spelling', true],
  ])('refuses to treat a legacy record under %s as an orphan (line listing: %s)', async (spelling, useLineListing) => {
    const selected = openSubproject();
    const alias = path.join(root, 'aliased-subproject');
    fs.symlinkSync(selected, alias, linkType);
    removeTestTempDirSync(checkout);
    const listed = spelling === 'an alias' ? path.join(alias, path.relative(selected, checkout)) : path.join(path.dirname(checkout), 'HELPER');
    const admins = path.join(project, '.git', 'worktrees');
    const alternateAdmin = path.join(admins, 'alternate-id');
    // A registration's id can differ from the missing path's basename.
    fs.renameSync(path.join(admins, path.basename(checkout)), alternateAdmin);
    fs.writeFileSync(path.join(alternateAdmin, 'gitdir'), `${gitPath(path.join(listed, '.git'))}\n`);
    const before = registrations();
    expect(before).toContain(registrationPath(listed));
    if (useLineListing) useGitWithoutNulListing();
    const record = legacyRecord();

    expect((await statusOf(record, selected)).checkError).toContain('remove the worktree with Git');
    await expect(assertAgentFolderRemovalReady(selected, record)).rejects.toThrow('remove the worktree with Git');
    await expect(removeAgentWorktree(selected, record, null)).rejects.toThrow('remove the worktree with Git');

    expect(registrations()).toBe(before);
    expectBranch();
  });
});

describe('a checkout removed after an interrupted creation', () => {
  it('holds the present checkout, then finishes once it is backed up and removed with Git', async () => {
    const record = interrupted(agent);
    fs.writeFileSync(path.join(checkout, 'draft.txt'), 'keep');
    expect(await statusOf(record)).toEqual({ ...nothingLost, isValid: true,
      checkError: 'The interrupted checkout was preserved. Back it up before removing it with Git, or choose Leave files.',
    });
    await expect(removeAgentWorktree(project, record)).rejects.toThrow('interrupted checkout was preserved');
    expect(fs.readFileSync(path.join(checkout, 'draft.txt'), 'utf8')).toBe('keep');

    const backup = path.join(root, 'backup.txt');
    fs.copyFileSync(path.join(checkout, 'draft.txt'), backup);
    git('worktree', 'remove', '--force', '--', checkout);

    expect(await statusOf(record)).toEqual({ ...nothingLost, isValid: true, worktreeMissing: true });
    await expect(removeAgentWorktree(project, record, null)).resolves.toEqual({ status: 'removed' });
    expect(() => git('rev-parse', '--verify', `refs/heads/${branch}`)).toThrow();
    expect(fs.readFileSync(backup, 'utf8')).toBe('keep');
  });

  it('clears a verified stale registration when the folder was removed by hand, without changing it during status', async () => {
    const record = interrupted(agent);
    removeTestTempDirSync(checkout);
    const before = registrations();

    expect(await statusOf(record)).toEqual({ ...nothingLost, isValid: true, worktreeMissing: true });
    expect(registrations()).toBe(before);
    expectBranch();
    await expect(removeAgentWorktree(project, record)).resolves.toEqual({ status: 'removed' });
    expect(registrations()).not.toContain(registrationPath(checkout));
  });
});

describe.each(unprovenRecords)('a missing checkout with %s', (_name, reason, record) => {
  it('keeps the branch and preserves another stale registration', async () => {
    const sibling = path.join(path.dirname(checkout), 'sibling');
    git('worktree', 'add', '-b', 'sibling/standby', '--', sibling);
    removeTestTempDirSync(sibling);
    git('worktree', 'remove', '--', checkout);
    const before = registrations();

    expect(await statusOf(record())).toEqual({ ...nothingLost, isValid: true, worktreeMissing: true });
    await expect(removeAgentWorktree(project, record(), null)).resolves.toEqual({ status: 'kept', reason });

    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('reports nothing once the branch is gone too', async () => {
    git('worktree', 'remove', '--', checkout);
    git('branch', '-D', '--', branch);

    expect(await statusOf(record())).toEqual({ ...nothingLost, isValid: false });
    await expect(removeAgentWorktree(project, record(), null)).resolves.toBeUndefined();
  });

  it('holds a remaining registration until it is removed with Git', async () => {
    removeTestTempDirSync(checkout);
    const before = registrations();

    expect((await statusOf(record())).checkError).toContain('remove the worktree with Git');
    await expect(removeAgentWorktree(project, record(), null)).rejects.toThrow('remove the worktree with Git');
    expect(registrations()).toBe(before);
    expectBranch();

    git('worktree', 'remove', '--', checkout);
    await expect(removeAgentWorktree(project, record(), null)).resolves.toEqual({ status: 'kept', reason });
    expectBranch();
  });
});

describe('a missing checkout with an unproven branch', () => {
  it('keeps unpushed commits on the branch it does not delete', async () => {
    const tip = commitInCheckout('Unsaved work');
    git('worktree', 'remove', '--', checkout);

    expect(await statusOf(legacyRecord())).toEqual({ ...nothingLost, isValid: true, worktreeMissing: true });
    await expect(removeAgentWorktree(project, legacyRecord(), null)).resolves.toMatchObject({ status: 'kept' });
    expect(git('rev-parse', `refs/heads/${branch}`).trim()).toBe(tip);
  });

  it.each(['the project checkout', 'another worktree'])('leaves %s holding the branch alone', async where => {
    git('worktree', 'remove', '--', checkout);
    const other = where === 'another worktree' ? path.join(root, 'elsewhere') : project;
    if (other === project) git('checkout', '-q', branch);
    else git('worktree', 'add', '--', other, branch);
    fs.writeFileSync(path.join(other, 'draft.txt'), 'keep');
    const before = registrations();

    expect(await statusOf(legacyRecord())).toEqual({ ...nothingLost, isValid: true, worktreeMissing: true });
    await expect(removeAgentWorktree(project, legacyRecord(), null)).resolves.toMatchObject({ status: 'kept' });

    expect(registrations()).toBe(before);
    expect(fs.readFileSync(path.join(other, 'draft.txt'), 'utf8')).toBe('keep');
    expectBranch();
  });

  it('holds a moved checkout', async () => {
    const moved = path.join(root, 'moved');
    git('worktree', 'move', checkout, moved);
    const before = registrations();

    expect((await statusOf(legacyRecord())).checkError).toContain('registration could not be safely removed');
    await expect(removeAgentWorktree(project, legacyRecord(), null)).rejects.toThrow('registration');
    expect(registrations()).toBe(before);
    expect(fs.readFileSync(path.join(moved, 'tracked.txt'), 'utf8')).toBe('original');
    expectBranch();
  });

  it('holds a registration recorded under the selected project alias', async () => {
    const alias = path.join(root, 'selected');
    fs.symlinkSync(project, alias, process.platform === 'win32' ? 'junction' : 'dir');
    removeTestTempDirSync(checkout);
    const selected = { ...legacyRecord(), worktreePath: path.join(alias, path.relative(project, checkout)) };
    const before = registrations();

    expect((await statusOf(selected, alias)).checkError).toContain('remove the worktree with Git');
    await expect(removeAgentWorktree(alias, selected, null)).rejects.toThrow('remove the worktree with Git');
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('keeps the record when admission expires', async () => {
    git('worktree', 'remove', '--', checkout);
    const guard = vi.fn(async () => {})
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Review expired'));

    await expect(withDeleteReview(guard, () => removeAgentWorktree(project, legacyRecord(), null))).rejects.toThrow('Review expired');
    expectBranch();
  });
});

describe('what a failed Git removal left behind', () => {
  function leaveResidue(): string {
    git('worktree', 'remove', '--', checkout);
    fs.mkdirSync(checkout);
    const residue = path.join(checkout, 'residue.txt');
    fs.writeFileSync(residue, 'keep');
    return residue;
  }

  it.each<[string, string, () => DurableAgentConfig]>([
    ['a finished agent', 'missing its Git link', () => agent],
    ['an interrupted creation', 'residue.txt', () => interrupted(agent)],
  ])('holds it for %s, then retries only the branch once it is gone', async (_name, message, record) => {
    const residue = leaveResidue();

    expect((await statusOf(record())).checkError).toContain(message);
    await expect(removeAgentWorktree(project, record())).rejects.toThrow(message);
    expect(fs.readFileSync(residue, 'utf8')).toBe('keep');
    expectBranch();

    removeTestTempDirSync(checkout);
    const before = registrations();
    await expect(removeAgentWorktree(project, record())).resolves.toEqual({ status: 'removed' });
    expect(registrations()).toBe(before);
    expect(() => git('rev-parse', '--verify', `refs/heads/${branch}`)).toThrow();
  });
});
