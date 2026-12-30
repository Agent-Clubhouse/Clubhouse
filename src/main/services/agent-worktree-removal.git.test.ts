import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';
import { clearAgentConfigCache } from './agent-config-store';
import { FolderInspectionRefusal } from './agent-errors';
import { agentScratchDir } from './agent-scratch';
import { removeScratchWorktrees } from './agent-loss-checks';
import { beginClubhouseDelivery } from './clubhouse-owned-files';
import { assertAgentFolderRemovalReady, getWorktreeStatus, removeAgentWorktree } from './agent-worktree-removal';
import { withDeleteReview, type DeleteReviewProgress } from './delete-review-guard';
import { deleteReviewFingerprint } from './delete-review-state';
import { getControllerHelperWorktreePath, getDispatcherHelpersPath } from './dispatcher/dispatcher-paths';
import { projectGitEnv } from './project-git-env';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => root }, shell: { trashItem: vi.fn() } }));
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

/** Acts around the real forced-removal witness, so a test can change files while the checkout is being read. */
const witnessSeam = vi.hoisted(() => ({
  captures: 0,
  listed: undefined as undefined | (() => void),
  pinned: undefined as undefined | (() => void),
  sampled: undefined as undefined | ((name: string) => void),
}));
vi.mock('./forced-removal-files', async importOriginal => {
  const actual = await importOriginal<typeof import('./forced-removal-files')>();
  return {
    captureForcedRemovalFiles: async (...params: Parameters<typeof actual.captureForcedRemovalFiles>) => {
      witnessSeam.listed?.();
      const files = await actual.captureForcedRemovalFiles(...params);
      witnessSeam.captures += 1;
      witnessSeam.pinned?.();
      return {
        assertCurrent: () => files.assertCurrent(),
        sampled: (name: string, content: Buffer | string | null) => {
          files.sampled(name, content);
          witnessSeam.sampled?.(name);
        },
      };
    },
  };
});

let root = '';
let project: string;
let checkout: string;
let agent: DurableAgentConfig;
const branch = 'helper/standby';
const nulListing = 'worktree list --porcelain -z';
const lineListing = 'worktree list --porcelain';
const linkType = process.platform === 'win32' ? 'junction' : 'dir';

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: project, env: projectGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function registrations(): string {
  return git('worktree', 'list', '--porcelain', '-z');
}

function gitPath(dir: string): string {
  return process.platform === 'win32' ? dir.split(path.sep).join('/') : dir;
}

function registrationPath(dir: string): string {
  return `worktree ${gitPath(dir)}\0`;
}

function expectBranch() {
  expect(git('rev-parse', '--verify', `refs/heads/${branch}`).trim()).toBe(agent.branchStartSha);
}

function statusOf(record: DurableAgentConfig, selected = project, alsoDeletedBranches: string[] = []) {
  fs.mkdirSync(path.join(selected, '.clubhouse'), { recursive: true });
  fs.writeFileSync(path.join(selected, '.clubhouse', 'agents.json'), JSON.stringify([record]));
  clearAgentConfigCache();
  return getWorktreeStatus(selected, record.id, alsoDeletedBranches);
}

/** A record from before Clubhouse saved ownership or a start commit. */
function legacyRecord(): DurableAgentConfig {
  const { branchOwned: _owned, branchStartSha: _start, createdFromCommit: _created, ...legacy } = agent;
  return legacy;
}

/** Saved when creation failed and its cleanup could not finish. */
function interrupted(record: DurableAgentConfig): DurableAgentConfig {
  return { ...record, creation: { state: 'failed', stage: 'failed', startedAt: '', reason: 'Cleanup was incomplete.', cleanupPending: true } };
}

function commitInCheckout(subject: string): string {
  fs.writeFileSync(path.join(checkout, 'work.txt'), subject);
  git('-C', checkout, 'add', 'work.txt');
  git('-C', checkout, 'commit', '-qm', subject);
  return git('rev-parse', `refs/heads/${branch}`).trim();
}

const nothingLost = { branch, uncommittedFiles: [], unpushedCommits: [], hasRemote: false };

const unprovenRecords: [string, string, () => DurableAgentConfig][] = [
  ['a legacy default branch', 'it has no recorded start commit', legacyRecord],
  ['a reused branch', 'Clubhouse did not create it', () => ({ ...agent, branchOwned: false, branchStartSha: undefined })],
  ['an unowned branch', 'Clubhouse did not create it', () => ({ ...agent, branchOwned: false })],
  ['an interrupted creation on a reused branch', 'Clubhouse did not create it', () => interrupted({ ...agent, branchOwned: false, branchStartSha: undefined })],
];

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-missing-worktree-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', home);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(home, 'gitconfig'));
  createRepository('project');
});

/** A repository with one agent checkout on the agent's own branch. */
function createRepository(name: string): void {
  project = path.join(root, name);
  checkout = path.join(project, '.clubhouse', 'agents', 'helper');
  fs.mkdirSync(project);
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(project, 'tracked.txt'), 'original');
  git('add', 'tracked.txt');
  git('commit', '-qm', 'Initial commit');
  const head = git('rev-parse', 'HEAD').trim();
  git('worktree', 'add', '-b', branch, '--', checkout);
  agent = {
    id: 'helper', name: 'Helper', color: 'blue', createdAt: '', branch, branchOwned: true,
    branchStartSha: head, createdFromCommit: head, worktreePath: checkout,
  };
}

/** Use the same repository with a project and its agent storage below the Git top. */
function openSubproject(name = path.join('packages', 'app'), top = project): string {
  const selected = path.join(top, name);
  fs.mkdirSync(selected, { recursive: true });
  git('worktree', 'remove', '--', checkout);
  checkout = path.join(selected, '.clubhouse', 'agents', 'helper');
  git('-C', selected, 'worktree', 'add', '--', checkout, branch);
  agent = { ...agent, worktreePath: checkout };
  return selected;
}

/** Simulate Git 2.31–2.35 rejecting -z and use the installed Git's line listing. */
function useGitWithoutNulListing(rewrite: (output: string) => string = output => output) {
  const calls: string[] = [];
  gitSeam.intercept = async (command, run) => {
    calls.push(command);
    if (command === nulListing) throw Object.assign(new Error("error: unknown switch `z'"), { code: 129 });
    return command === lineListing ? rewrite(await run()) : run();
  };
  return calls;
}

afterEach(() => {
  gitSeam.intercept = undefined;
  Object.assign(witnessSeam, { captures: 0, listed: undefined, pinned: undefined, sampled: undefined });
  // Another test's project must not look like a second owner of this agent's scratch folder.
  clearAgentConfigCache();
  vi.unstubAllEnvs();
  if (root) removeTestTempDirSync(root);
  root = '';
});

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

describe('unsafe missing checkouts are refused by status before any effect', () => {
  const cases: [string, string, () => DurableAgentConfig][] = [
    ['staged content', 'index could not be verified as clean', () => {
      fs.writeFileSync(path.join(checkout, 'tracked.txt'), 'staged changes');
      git('-C', checkout, 'add', 'tracked.txt');
      removeTestTempDirSync(checkout);
      return agent;
    }],
    ['a different registration at the recorded path', 'registration', () => {
      git('worktree', 'remove', '--', checkout);
      git('worktree', 'add', '--detach', '--', checkout);
      removeTestTempDirSync(checkout);
      return agent;
    }],
    ['a locked registration', 'registration', () => {
      git('worktree', 'lock', '--reason', 'Fixture lock', '--', checkout);
      removeTestTempDirSync(checkout);
      return agent;
    }],
    ['an invalid start commit', 'not a commit id', () => {
      git('worktree', 'remove', '--', checkout);
      return { ...agent, branchStartSha: 'invalid' };
    }],
    ['an invalid recorded commit on a reused branch', 'not a commit id', () => {
      git('worktree', 'remove', '--', checkout);
      return { ...agent, branchOwned: false, branchStartSha: undefined, createdFromCommit: 'invalid' };
    }],
  ];

  it.each(cases)('holds %s', async (_name, message, arrange) => {
    const record = arrange();
    const before = registrations();

    expect((await statusOf(record)).checkError).toContain(message);
    await expect(removeAgentWorktree(project, record, null)).rejects.toThrow(message);

    expect(registrations()).toBe(before);
    expectBranch();
  });

  it.each(['with its registration', 'without a registration'])('holds a proven branch with unsaved commits %s', async when => {
    const tip = commitInCheckout('Unsaved work');
    if (when === 'without a registration') git('worktree', 'remove', '--', checkout);
    else removeTestTempDirSync(checkout);
    const before = registrations();

    const status = await statusOf(agent);
    expect(status.checkError).toContain('branch needs review');
    expect(status.unpushedCommits.map(commit => commit.subject)).toEqual(['Unsaved work']);
    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow('branch needs review');

    expect(registrations()).toBe(before);
    expect(git('rev-parse', `refs/heads/${branch}`).trim()).toBe(tip);
  });

  it('asks for an unavailable repository only when the record has a start commit', async () => {
    git('worktree', 'remove', '--', checkout);
    fs.renameSync(path.join(project, '.git'), path.join(root, 'moved-git'));

    expect((await statusOf(agent)).checkError).toContain('repository is unavailable');
    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow('repository is unavailable');
    expect(await statusOf(legacyRecord())).toEqual({ ...nothingLost, isValid: false });
    await expect(removeAgentWorktree(project, legacyRecord(), null)).resolves.toBeUndefined();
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

describe('with a Git that cannot list worktrees with NUL fields', () => {
  const held = 'registration could not be safely removed. Review it';

  const admins = () => path.join(project, '.git', 'worktrees');
  const siblingAdmin = () => path.join(admins(), 'sibling');

  function addSibling(dir = path.join(path.dirname(checkout), 'sibling'), name = 'sibling/standby'): string {
    git('worktree', 'add', '-b', name, '--', dir);
    return dir;
  }

  /** Status, the early check and the delete all refuse, and nothing changes. */
  async function expectHeld(message = held) {
    const before = registrations();
    expect((await statusOf(agent)).checkError).toContain(message);
    await expect(assertAgentFolderRemovalReady(project, agent)).rejects.toThrow(message);
    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow(message);
    expect(registrations()).toBe(before);
    expectBranch();
  }

  it.each(['a project root', 'a project with spaces', 'a nested project'])('removes a stale registration and its owned branch in %s', async name => {
    if (name === 'a project with spaces') createRepository(name);
    const selected = name === 'a nested project' ? openSubproject(path.join('packages', 'with spaces')) : project;
    const stale = addSibling();
    removeTestTempDirSync(stale);
    const locked = addSibling(path.join(root, 'side tree'), 'side/standby');
    git('worktree', 'lock', '--reason', 'first line\nbranch refs/heads/main', '--', locked);
    removeTestTempDirSync(checkout);
    const before = registrations();
    const others = before.split('\0\0').filter(record => record && !record.startsWith(registrationPath(checkout)));
    const calls = useGitWithoutNulListing();

    expect(await statusOf(agent, selected)).toEqual({ ...nothingLost, isValid: true, worktreeMissing: true });
    await expect(assertAgentFolderRemovalReady(selected, agent)).resolves.toBeUndefined();
    expect(registrations()).toBe(before);
    await expect(removeAgentWorktree(selected, agent, null)).resolves.toEqual({ status: 'removed' });

    expect(calls).toContain(lineListing);
    expect(registrations()).not.toContain(registrationPath(checkout));
    for (const record of others) expect(registrations()).toContain(record);
    expect(() => git('rev-parse', '--verify', `refs/heads/${branch}`)).toThrow();
  });

  it.each(['project root', 'nested project'])('removes the owned branch in a %s when no linked registration remains', async where => {
    const selected = where === 'nested project' ? openSubproject() : project;
    git('worktree', 'remove', '--', checkout);
    expect(fs.existsSync(admins())).toBe(false);
    const calls = useGitWithoutNulListing();

    await expect(removeAgentWorktree(selected, agent, null)).resolves.toEqual({ status: 'removed' });

    expect(calls).toContain(lineListing);
    expect(() => git('rev-parse', '--verify', `refs/heads/${branch}`)).toThrow();
  });

  it.each<[string, string, () => void]>([
    ['a locked registration', held, () => {
      git('worktree', 'lock', '--reason', 'Fixture lock', '--', checkout);
      removeTestTempDirSync(checkout);
    }],
    ['staged content', 'index could not be verified as clean', () => {
      fs.writeFileSync(path.join(checkout, 'tracked.txt'), 'staged changes');
      git('-C', checkout, 'add', 'tracked.txt');
      removeTestTempDirSync(checkout);
    }],
    ['a different registration at the recorded path', held, () => {
      git('worktree', 'remove', '--', checkout);
      git('worktree', 'add', '--detach', '--', checkout);
      removeTestTempDirSync(checkout);
    }],
    ['a moved checkout', held, () => {
      git('worktree', 'move', checkout, path.join(root, 'moved'));
    }],
  ])('keeps %s', async (_name, message, arrange) => {
    arrange();
    const calls = useGitWithoutNulListing();

    await expectHeld(message);

    expect(calls).toContain(lineListing);
  });

  // Windows cannot create these names.
  it.skipIf(process.platform === 'win32').each<[string, () => string]>([
    ['newlines forge another record', () => path.join(root, `odd\n\nworktree ${root}`, 'forged')],
    ['a newline forges an attribute', () => path.join(root, 'odd\nlocked')],
    ['a quote looks like quoting', () => path.join(root, 'say "hello"')],
  ])('keeps everything when another worktree path has %s', async (_name, dir) => {
    removeTestTempDirSync(checkout);
    const calls = useGitWithoutNulListing();
    await expect(assertAgentFolderRemovalReady(project, agent)).resolves.toBeUndefined();
    fs.mkdirSync(path.dirname(dir()), { recursive: true });
    addSibling(dir());
    calls.length = 0;

    await expectHeld();

    expect(calls).toContain(nulListing);
  });

  const backLink = () => path.join(siblingAdmin(), 'gitdir');
  const defects: [string, () => void][] = [
    ['a missing back-reference', () => fs.rmSync(backLink())],
    ['a relative back-reference', () => fs.writeFileSync(backLink(), '../sibling/.git\n')],
    ['a two-line back-reference', () => fs.appendFileSync(backLink(), 'extra\n')],
    ['a back-reference that names no Git link', () => fs.writeFileSync(backLink(), `${path.join(root, 'sibling')}\n`)],
    ['a back-reference that is not UTF-8', () => fs.writeFileSync(backLink(), Buffer.from([0x2f, 0xff, 0x2f, 0x2e, 0x67, 0x69, 0x74]))],
    ['an oversized back-reference', () => fs.writeFileSync(backLink(), `${path.join(root, 'x'.repeat(5000), '.git')}\n`)],
    ['a stray file among the registrations', () => fs.writeFileSync(path.join(admins(), 'stray'), '')],
    ['two registrations naming one folder', () => fs.cpSync(siblingAdmin(), path.join(admins(), 'copy'), { recursive: true })],
    ['a symlinked registration', () => {
      fs.renameSync(siblingAdmin(), path.join(root, 'elsewhere'));
      fs.symlinkSync(path.join(root, 'elsewhere'), siblingAdmin(), linkType);
    }],
    ['a symlinked registration folder', () => {
      fs.renameSync(admins(), path.join(root, 'elsewhere'));
      fs.symlinkSync(path.join(root, 'elsewhere'), admins(), linkType);
    }],
  ];

  it.each(defects)('keeps everything beside %s', async (_name, damage) => {
    addSibling();
    removeTestTempDirSync(checkout);
    const calls = useGitWithoutNulListing();
    await expect(assertAgentFolderRemovalReady(project, agent)).resolves.toBeUndefined();
    damage();
    calls.length = 0;

    await expectHeld();

    expect(calls).toContain(nulListing);
  });

  // File symlinks need extra privileges on Windows.
  it.skipIf(process.platform === 'win32')('keeps everything beside a symlinked back-reference', async () => {
    addSibling();
    removeTestTempDirSync(checkout);
    useGitWithoutNulListing();
    await expect(assertAgentFolderRemovalReady(project, agent)).resolves.toBeUndefined();
    fs.renameSync(backLink(), path.join(root, 'link'));
    fs.symlinkSync(path.join(root, 'link'), backLink());

    await expectHeld();
  });

  it('accepts the most registrations it will read and keeps everything beyond that', async () => {
    removeTestTempDirSync(checkout);
    const add = (index: number) => {
      const admin = path.join(admins(), `extra-${index}`);
      fs.mkdirSync(admin);
      fs.writeFileSync(path.join(admin, 'HEAD'), `${agent.branchStartSha}\n`);
      fs.writeFileSync(path.join(admin, 'commondir'), '../..\n');
      const link = path.join(root, 'extra', String(index), '.git');
      fs.writeFileSync(path.join(admin, 'gitdir'), `${process.platform === 'win32' ? link.split(path.sep).join('/') : link}\n`);
    };
    // With the agent's own registration this makes 1024.
    for (let index = 1; index < 1024; index++) add(index);
    const calls = useGitWithoutNulListing();
    await expect(assertAgentFolderRemovalReady(project, agent)).resolves.toBeUndefined();

    add(1024);
    calls.length = 0;
    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow(held);

    expect(calls).toContain(nulListing);
    expect(calls).not.toContain(lineListing);
    expectBranch();
  }, 60_000); // Reads a thousand registrations several times over, which is slow on a cold Windows disk.

  const firstLine = /^worktree .*$/m;
  const rewrites: [string, (output: string) => string][] = [
    ['is truncated', output => output.slice(0, -1)],
    ['omits a linked worktree', output => `${output.slice(0, -2).split('\n\n').slice(0, -1).join('\n\n')}\n\n`],
    ['adds a worktree the metadata does not name', output => `${output}worktree ${path.join(root, 'ghost')}\ndetached\n\n`],
    ['repeats a record', output => `${output}${output.slice(0, -2).split('\n\n').at(-1)}\n\n`],
    ['names another main folder', output => output.replace(firstLine, `worktree ${path.join(root, 'other')}`)],
    ['reports a bare main', output => output.replace('\n', '\nbare\n')],
    // Git before 2.31 lists no locks, so the metadata's lock has nothing to agree with.
    ['omits a lock', output => output.replace(/^locked.*\n/m, '')],
    ['adds a lock', output => output.replace(/^prunable .*$/m, '$&\nlocked')],
    ['has an unknown attribute', output => output.replace('\n\n', '\nsurprise\n\n')],
    ['has a control character', output => output.replace('\n', '\r\n')],
    ['has an undecodable character', output => output.replace(/^locked.*$/m, 'locked \uFFFD')],
    ['is larger than the limit', output => output.replace(/^locked.*$/m, `locked ${'x'.repeat(1024 * 1024)}`)],
  ];

  it.each(rewrites)('keeps everything when the line listing %s', async (_name, rewrite) => {
    const sibling = addSibling();
    git('worktree', 'lock', '--', sibling);
    removeTestTempDirSync(checkout);
    useGitWithoutNulListing();
    await expect(assertAgentFolderRemovalReady(project, agent)).resolves.toBeUndefined();
    let rewritten = false;
    useGitWithoutNulListing(output => {
      const next = rewrite(output);
      rewritten ||= next !== output;
      return next;
    });

    await expectHeld();

    expect(rewritten).toBe(true);
  });

  it.each<[string, () => void]>([
    ['a back-reference changes', () => fs.writeFileSync(path.join(siblingAdmin(), 'gitdir'), `${path.join(root, 'new', '.git')}\n`)],
    ['a lock appears', () => fs.writeFileSync(path.join(siblingAdmin(), 'locked'), '')],
  ])('keeps everything when %s while Git is listing', async (_name, change) => {
    addSibling();
    removeTestTempDirSync(checkout);
    const before = registrations();
    let changed = false;
    useGitWithoutNulListing(output => {
      change();
      changed = true;
      return output;
    });

    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow(held);

    expect(changed).toBe(true);
    expect(registrations()).toContain(before.split('\0\0').find(record => record.startsWith(registrationPath(checkout)))!);
    expectBranch();
  });

  it('proves the listing again after the review', async () => {
    removeTestTempDirSync(checkout);
    const before = registrations();
    useGitWithoutNulListing();
    const guard = vi.fn(async () => {})
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => fs.writeFileSync(path.join(admins(), 'stray'), ''));

    await expect(withDeleteReview(guard, () => removeAgentWorktree(project, agent, null))).rejects.toThrow(held);

    expect(guard).toHaveBeenCalledTimes(2);
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('keeps everything when the main folder is not an ordinary .git directory', async () => {
    removeTestTempDirSync(checkout);
    const calls = useGitWithoutNulListing();
    await expect(assertAgentFolderRemovalReady(project, agent)).resolves.toBeUndefined();
    const store = path.join(root, 'store');
    fs.renameSync(path.join(project, '.git'), store);
    fs.writeFileSync(path.join(project, '.git'), `gitdir: ${store}\n`);
    calls.length = 0;

    await expectHeld();

    expect(calls).toContain(nulListing);
    expect(calls).not.toContain(lineListing);
  });

  it('refuses in the fixed words when the line listing fails', async () => {
    removeTestTempDirSync(checkout);
    const before = registrations();
    gitSeam.intercept = async (command, run) => {
      if (command === nulListing) throw Object.assign(new Error('unknown switch'), { code: 129 });
      if (command === lineListing) throw Object.assign(new Error(`fatal: ${root}`), { code: 128 });
      return run();
    };

    const message = await removeAgentWorktree(project, agent, null).then(() => '', (error: Error) => error.message);

    expect(message).toContain(held);
    expect(message).not.toContain(root);
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it.each<[string, Record<string, unknown>]>([
    ['a fatal Git error', { code: 128 }],
    ['a timeout', { code: null, killed: true }],
    ['a Git that cannot start', { code: 'ENOENT' }],
  ])('does not fall back after %s', async (name, failure) => {
    removeTestTempDirSync(checkout);
    const before = registrations();
    const calls: string[] = [];
    gitSeam.intercept = async (command, run) => {
      calls.push(command);
      if (command === nulListing) throw Object.assign(new Error(`${name} in ${root}`), failure);
      return run();
    };

    expect((await statusOf(agent)).checkError).toContain('could not be checked');
    await expect(removeAgentWorktree(project, agent, null)).rejects.toHaveProperty('message',
      'The missing worktree could not be checked. Review it in the project repository, or choose Leave files.');

    expect(calls).toContain(nulListing);
    expect(calls).not.toContain(lineListing);
    expect(registrations()).toBe(before);
    expectBranch();
  });

  it('keeps the branch and reports a fixed refusal if the listing fails after Git removed the registration', async () => {
    removeTestTempDirSync(checkout);
    let removed = false;
    gitSeam.intercept = async (command, run) => {
      if (removed && command === nulListing) throw new Error(`fatal: cannot read ${root}`);
      const answer = await run();
      if (command.startsWith('worktree remove ')) removed = true;
      return answer;
    };

    await expect(removeAgentWorktree(project, agent, null)).rejects.toHaveProperty('message',
      'The missing worktree could not be checked. Review it in the project repository, or choose Leave files.');
    expect(removed).toBe(true);
    expect(registrations()).not.toContain(registrationPath(checkout));
    expectBranch();
  });

  it('does not fall back from malformed NUL output', async () => {
    removeTestTempDirSync(checkout);
    const before = registrations();
    const calls: string[] = [];
    gitSeam.intercept = async (command, run) => {
      calls.push(command);
      return command === nulListing ? (await run()).slice(0, -1) : run();
    };

    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow(held);

    expect(calls).toContain(nulListing);
    expect(calls).not.toContain(lineListing);
    expect(registrations()).toBe(before);
    expectBranch();
  });
});

describe('a present checkout that is not removed', () => {
  const refused = 'Git did not remove the agent worktree';
  const removal = () => `worktree remove --force -- ${checkout}`;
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

  it('keeps the branch when Git fails after the folder is gone, and finishes on the next attempt', async () => {
    gitSeam.intercept = async (command, run) => {
      if (command !== removal()) return run();
      removeTestTempDirSync(checkout);
      throw new Error(`fatal: ${root}`);
    };

    const message = await failure();

    expect(message).toContain(refused);
    expect(message).not.toContain(root);
    expect(registrations()).toContain(registrationPath(checkout));
    expectBranch();

    gitSeam.intercept = undefined;
    await expect(removeAgentWorktree(project, agent)).resolves.toEqual({ status: 'removed' });
    expect(registrations()).not.toContain(registrationPath(checkout));
  });

  it('keeps what stands at the path after a Git removal that succeeded', async () => {
    const replacement = path.join(checkout, 'replacement.txt');
    gitSeam.intercept = async (command, run) => {
      const out = await run();
      if (command === removal()) {
        fs.mkdirSync(checkout);
        fs.writeFileSync(replacement, 'keep');
      }
      return out;
    };

    expect(await failure()).toContain('still exists after removal');

    expect(fs.readFileSync(replacement, 'utf8')).toBe('keep');
    expectBranch();
  });
});

describe('reviewed removal of a present checkout', () => {
  const refused = 'Git did not remove the agent worktree completely.';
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
      if (command.includes('worktree remove') || command.startsWith('branch -')) commands.push(command);
      return run();
    };
    return commands;
  }

  it.each(['tracked.txt', 'draft.txt'])('preserves late edits to %s even when Git status hides untracked files', async name => {
    git('config', 'status.showUntrackedFiles', 'no');
    const before = registrations();
    const file = path.join(checkout, name);
    const effect = () => { fs.writeFileSync(file, 'Late work'); };

    await expect(withDeleteReview(async () => {}, () => removeAgentWorktree(project, agent), effect)).rejects.toThrow(refused);

    expect(fs.readFileSync(file, 'utf8')).toBe('Late work');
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
    gitSeam.intercept = async (command, run) => {
      commands.push(command);
      const answer = await run();
      const boundary = when === 'after checkout removal' ? command.includes('worktree remove')
        : command === `rev-parse --verify --quiet ${ref}`;
      if (boundary && !fs.existsSync(checkout) && !redirected) {
        fs.unlinkSync(alias);
        fs.symlinkSync(other, alias, linkType);
        redirected = true;
      }
      return answer;
    };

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
    const approved = await fingerprint();
    const guard = vi.fn(async () => { expect(await fingerprint()).toBe(approved); });
    const effect = vi.fn(() => { git('worktree', 'lock', '--reason', 'Fixture lock', '--', checkout); });
    const commands = watchRemoval();

    await expect(withDeleteReview(guard, () => removeAgentWorktree(project, agent), effect, undefined, { force: true }))
      .rejects.toThrow(changed);

    expect(guard).toHaveBeenCalledTimes(2);
    expect(effect).toHaveBeenCalledTimes(1);
    expect(commands).toEqual([]);
    expect(fs.readFileSync(tracked, 'utf8')).toBe('Approved work');
    expect(registrations()).toContain(registrationPath(checkout));
    expectBranch();
  });

  function writeInCheckout(name: string, content: string) {
    const file = path.join(checkout, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  const readInCheckout = (name: string) => fs.readFileSync(path.join(checkout, name), 'utf8');

  /** Sets up what gets approved, then returns the later change and the check that it was kept. */
  type LateChange = () => { change: () => void; expectKept: () => void };

  const editOf = (name: string, approvedContent?: string): LateChange => () => {
    if (approvedContent !== undefined) writeInCheckout(name, approvedContent);
    return {
      change: () => writeInCheckout(name, 'Late work'),
      expectKept: () => expect(readInCheckout(name)).toBe('Late work'),
    };
  };

  const hiddenEdit = (flag: '--skip-worktree' | '--assume-unchanged'): LateChange => () => {
    git('-C', checkout, 'update-index', flag, '--', 'tracked.txt');
    return {
      change: () => writeInCheckout('tracked.txt', 'Late work'),
      expectKept: () => {
        expect(readInCheckout('tracked.txt')).toBe('Late work');
        expect(git('-C', checkout, 'status', '--porcelain')).toBe('');
      },
    };
  };

  const lateChanges: [string, LateChange][] = [
    ['an equal-length edit to a dirty file with its time restored', () => {
      const file = path.join(checkout, 'tracked.txt');
      const time = new Date('2020-01-01T00:00:00Z');
      const write = (content: string) => {
        fs.writeFileSync(file, content);
        fs.utimesSync(file, time, time);
      };
      write('Approved');
      return {
        change: () => write('LateWork'),
        expectKept: () => {
          expect(fs.readFileSync(file, 'utf8')).toBe('LateWork');
          expect(fs.statSync(file).mtimeMs).toBe(time.getTime());
        },
      };
    }],
    ['an edit to a clean tracked file', editOf('tracked.txt')],
    ['an edit to an untracked file in a subfolder', editOf(path.join('notes', 'draft.txt'), 'Approved draft')],
    ['a file created late in a new subfolder', editOf(path.join('later', 'new.txt'))],
    ['a file added to a folder that was empty', () => {
      fs.mkdirSync(path.join(checkout, 'empty', 'nested'), { recursive: true });
      return editOf(path.join('empty', 'nested', 'late.txt'))();
    }],
    ['a file added to an empty folder beside tracked files', () => {
      writeInCheckout(path.join('src', 'kept.txt'), 'Approved');
      git('-C', checkout, 'add', '--', 'src/kept.txt');
      fs.mkdirSync(path.join(checkout, 'src', 'empty'));
      return editOf(path.join('src', 'empty', 'late.txt'))();
    }],
    ['an edit hidden by skip-worktree', hiddenEdit('--skip-worktree')],
    ['an edit hidden by assume-unchanged', hiddenEdit('--assume-unchanged')],
    ['a staged change whose working file was put back', () => ({
      change: () => {
        writeInCheckout('tracked.txt', 'Staged work');
        git('-C', checkout, 'add', '--', 'tracked.txt');
        writeInCheckout('tracked.txt', 'original');
      },
      expectKept: () => {
        expect(git('-C', checkout, 'show', ':tracked.txt')).toBe('Staged work');
        expect(readInCheckout('tracked.txt')).toBe('original');
      },
    })],
  ];

  describe.each(['as the final approval finishes', 'in the effect observer'])('with a change made %s', moment => {
    const inObserver = moment === 'in the effect observer';

    it.each(lateChanges)('keeps %s until it is approved again', async (_name, arrange) => {
      const { change, expectKept } = arrange();
      const approved = await fingerprint();
      const before = registrations();
      const guard = vi.fn(async () => {
        expect(await fingerprint()).toBe(approved);
        if (!inObserver && guard.mock.calls.length === 2) change();
      });
      const effect = vi.fn(() => { if (inObserver) change(); });
      const progress = new Set<DeleteReviewProgress>();
      const commands = watchRemoval();

      const result = withDeleteReview(guard, () => removeAgentWorktree(project, agent), effect, undefined, { force: true, progress });
      await expect(result).rejects.toBeInstanceOf(FolderInspectionRefusal);
      await expect(result).rejects.toHaveProperty('message', changed);

      expect(guard).toHaveBeenCalledTimes(2);
      expect(effect).toHaveBeenCalledTimes(inObserver ? 1 : 0);
      expect(commands).toEqual([]);
      expect([...progress]).toEqual([]);
      expect(registrations()).toBe(before);
      expectBranch();
      expectKept();

      const reapproved = await fingerprint();
      expect(reapproved).not.toBe(approved);
      const review = async () => { expect(await fingerprint()).toBe(reapproved); };
      await expect(withDeleteReview(review, () => removeAgentWorktree(project, agent), undefined, undefined, { force: true }))
        .resolves.toEqual({ status: 'removed' });
      expect(fs.existsSync(checkout)).toBe(false);
    });
  });

  const unverified = 'The agent worktree could not be verified. Check its folder and Git state, then review it again.';
  const forced = (guard: () => Promise<void>) =>
    withDeleteReview(guard, () => removeAgentWorktree(project, agent), undefined, undefined, { force: true });
  const adminFile = (name: string) => path.join(path.resolve(git('-C', checkout, 'rev-parse', '--absolute-git-dir').trim()), name);

  async function expectKeptWith(result: Promise<unknown>, message: string) {
    await expect(result).rejects.toBeInstanceOf(FolderInspectionRefusal);
    await expect(result).rejects.toHaveProperty('message', message);
    expect(registrations()).toContain(registrationPath(checkout));
    expectBranch();
  }

  it.each(['pinned', 'sampled'] as const)('keeps an edit made after the files were %s, while the approval was still reading', async moment => {
    writeInCheckout('tracked.txt', 'Approved');
    const change = () => writeInCheckout('tracked.txt', 'LateWork');
    const commands = watchRemoval();
    witnessSeam[moment] = change;

    // The guard compares nothing, so only the held files can refuse.
    await expectKeptWith(forced(async () => { await fingerprint(); }), changed);

    expect(commands).toEqual([]);
    expect(readInCheckout('tracked.txt')).toBe('LateWork');
  });

  it('keeps a folder made between the listing of the checkout and the pinning of its parent', async () => {
    witnessSeam.listed = () => {
      witnessSeam.listed = undefined;
      fs.mkdirSync(path.join(checkout, 'late-folder'));
    };
    const commands = watchRemoval();

    await expectKeptWith(forced(async () => { await fingerprint(); }), unverified);

    expect(commands).toEqual([]);
    expect(fs.existsSync(path.join(checkout, 'late-folder'))).toBe(true);
  });

  it.each(['a new index lock', 'a rewritten index'])('refuses %s, then accepts the same approval once the checkout is still', async change => {
    const approved = await fingerprint();
    const lock = adminFile('index.lock');
    const index = adminFile('index');
    let pending = true;
    const effect = () => {
      if (!pending) return;
      pending = false;
      if (change === 'a new index lock') return fs.writeFileSync(lock, '');
      fs.writeFileSync(`${index}.next`, fs.readFileSync(index));
      fs.renameSync(`${index}.next`, index);
    };
    const review = async () => { expect(await fingerprint()).toBe(approved); };
    const attempt = () => withDeleteReview(review, () => removeAgentWorktree(project, agent), effect, undefined, { force: true });
    const commands = watchRemoval();

    await expectKeptWith(attempt(), changed);
    expect(commands).toEqual([]);
    fs.rmSync(lock, { force: true });

    await expect(attempt()).resolves.toEqual({ status: 'removed' });
    expect(fs.existsSync(checkout)).toBe(false);
  });

  it('removes a checkout holding every kind of unchanged work on the first forced attempt', async () => {
    for (const name of ['clean.txt', 'removed.txt', 'unstaged-only.txt', 'dir/old.txt', 'whole/deep/file.txt']) {
      writeInCheckout(name, `${name} content`);
    }
    git('-C', checkout, 'add', '-A');
    git('-C', checkout, 'commit', '-qm', 'Fixture files');
    agent = { ...agent, branchStartSha: git('rev-parse', `refs/heads/${branch}`).trim() };
    fs.appendFileSync(path.join(project, '.git', 'info', 'exclude'), 'CLAUDE.md\n*.log\n');
    const delivery = await beginClubhouseDelivery(checkout, ['CLAUDE.md']);
    writeInCheckout('CLAUDE.md', 'Delivered');
    await delivery.record('CLAUDE.md', 'Delivered');
    writeInCheckout('CLAUDE.md', 'Edited by the agent');

    git('-C', checkout, 'rm', '-q', '--', 'removed.txt');
    git('-C', checkout, 'rm', '-q', '--cached', '--', 'unstaged-only.txt');
    git('-C', checkout, 'mv', '--', 'dir/old.txt', 'dir/new.txt');
    fs.rmSync(path.join(checkout, 'whole'), { recursive: true });
    writeInCheckout('tracked.txt', 'Staged work');
    git('-C', checkout, 'add', '--', 'tracked.txt');
    writeInCheckout('tracked.txt', 'original');
    writeInCheckout('untracked/deep/draft.txt', 'Draft');
    writeInCheckout('ignored-only/trace.log', 'Trace');
    fs.mkdirSync(path.join(checkout, 'empty', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(checkout, 'dir', 'empty'));
    if (process.platform !== 'win32') fs.symlinkSync('nowhere', path.join(checkout, 'dangling'));

    const approved = await fingerprint();
    // Same bytes, stale stat data: a diff that refreshed the index here would rewrite what is held.
    fs.utimesSync(path.join(checkout, 'clean.txt'), new Date(0), new Date(0));

    await expect(forced(async () => { expect(await fingerprint()).toBe(approved); })).resolves.toEqual({ status: 'removed' });

    expect(witnessSeam.captures).toBe(1);
    expect(fs.existsSync(checkout)).toBe(false);
  });

  it('keeps a checkout with more changed content than a forced removal can hold', async () => {
    const large = path.join(checkout, 'large.bin');
    fs.writeFileSync(large, '');
    fs.truncateSync(large, 65 * 1024 * 1024);
    const commands = watchRemoval();

    await expectKeptWith(forced(async () => { await fingerprint(); }), unverified);

    expect(commands).toEqual([]);
    expect(fs.statSync(large).size).toBe(65 * 1024 * 1024);
  });

  it('refuses a forced removal whose approval never read the checkout', async () => {
    const commands = watchRemoval();

    await expectKeptWith(forced(async () => {}), changed);

    expect(commands).toEqual([]);
  });

  it('holds no files for a reviewed removal without force', async () => {
    const approved = await fingerprint();
    const review = async () => { expect(await fingerprint()).toBe(approved); };

    await expect(withDeleteReview(review, () => removeAgentWorktree(project, agent), undefined, undefined, { force: false }))
      .resolves.toEqual({ status: 'removed' });

    expect(witnessSeam.captures).toBe(0);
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
