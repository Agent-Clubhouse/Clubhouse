import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';
import { clearAgentConfigCache } from './agent-config-store';
import { agentScratchDir } from './agent-scratch';
import { removeScratchWorktrees } from './agent-loss-checks';
import { assertAgentFolderRemovalReady, getWorktreeStatus, removeAgentWorktree } from './agent-worktree-removal';
import { withDeleteReview } from './delete-review-guard';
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

let root = '';
let project: string;
let checkout: string;
let agent: DurableAgentConfig;
const branch = 'helper/standby';

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: project, env: projectGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function registrations(): string {
  return git('worktree', 'list', '--porcelain', '-z');
}

function registrationPath(dir: string): string {
  const gitPath = process.platform === 'win32' ? dir.split(path.sep).join('/') : dir;
  return `worktree ${gitPath}\0`;
}

function expectBranch() {
  expect(git('rev-parse', '--verify', `refs/heads/${branch}`).trim()).toBe(agent.branchStartSha);
}

function statusOf(record: DurableAgentConfig, selected = project) {
  fs.mkdirSync(path.join(project, '.clubhouse'), { recursive: true });
  fs.writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([record]));
  clearAgentConfigCache();
  return getWorktreeStatus(selected, record.id);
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

afterEach(() => {
  gitSeam.intercept = undefined;
  // Another test's project must not look like a second owner of this agent's scratch folder.
  clearAgentConfigCache();
  vi.unstubAllEnvs();
  if (root) removeTestTempDirSync(root);
  root = '';
});

describe('missing linked worktree registration', () => {
  it('unblocks branch name reuse and preserves a stale sibling registration', async () => {
    const sibling = path.join(path.dirname(checkout), 'sibling');
    git('worktree', 'add', '-b', 'sibling/standby', '--', sibling);
    removeTestTempDirSync(sibling);
    removeTestTempDirSync(checkout);
    const before = registrations();
    const siblingRecord = before.split('\0\0').find(record => record.startsWith(registrationPath(sibling)));
    expect(siblingRecord).toContain('prunable ');
    expect(before).toContain(registrationPath(checkout));
    expect(() => git('branch', '-D', '--', branch)).toThrow();

    await expect(removeAgentWorktree(project, agent, null)).resolves.toEqual({ status: 'removed' });

    expect(registrations()).not.toContain(registrationPath(checkout));
    expect(registrations()).toContain(siblingRecord!);
    expect(() => git('rev-parse', '--verify', `refs/heads/${branch}`)).toThrow();
    git('worktree', 'add', '-b', branch, '--', checkout);
    expect(fs.readFileSync(path.join(checkout, 'tracked.txt'), 'utf8')).toBe('original');
  });

  it('needs no Git mutation after the checkout, registration and owned branch are all gone', async () => {
    git('worktree', 'remove', '--', checkout);
    git('branch', '-D', '--', branch);
    const before = registrations();
    expect(before).not.toContain(registrationPath(checkout));

    await expect(removeAgentWorktree(project, agent, null)).resolves.toBeUndefined();

    expect(registrations()).toBe(before);
    expect(() => git('rev-parse', '--verify', `refs/heads/${branch}`)).toThrow();
    expect(fs.existsSync(checkout)).toBe(false);
  });

  it('removes only the owned branch when the worktree registration is already gone', async () => {
    git('worktree', 'remove', '--', checkout);
    const before = registrations();
    expect(before).not.toContain(registrationPath(checkout));
    expectBranch();

    await expect(removeAgentWorktree(project, agent, null)).resolves.toEqual({ status: 'removed' });

    expect(registrations()).toBe(before);
    expect(() => git('rev-parse', '--verify', `refs/heads/${branch}`)).toThrow();
  });

  it('matches an exact missing checkout recorded under the selected project alias', async () => {
    const alias = path.join(root, 'selected');
    fs.symlinkSync(project, alias, process.platform === 'win32' ? 'junction' : 'dir');
    removeTestTempDirSync(checkout);
    const selected = { ...agent, worktreePath: path.join(alias, path.relative(project, checkout)) };
    expect(registrations()).toContain(registrationPath(checkout));

    await expect(removeAgentWorktree(alias, selected, null)).resolves.toEqual({ status: 'removed' });

    expect(registrations()).not.toContain(registrationPath(checkout));
  });

  it('holds the registration and branch if the selected project alias is retargeted during review', async () => {
    const alias = path.join(root, 'selected');
    const differentRoot = path.join(root, 'different');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.mkdirSync(differentRoot);
    fs.symlinkSync(project, alias, linkType);
    removeTestTempDirSync(checkout);
    const selected = { ...agent, worktreePath: path.join(alias, path.relative(project, checkout)) };
    const before = registrations();
    const guard = vi.fn(async () => {})
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        fs.unlinkSync(alias);
        fs.symlinkSync(differentRoot, alias, linkType);
      });

    await expect(withDeleteReview(guard, () => removeAgentWorktree(alias, selected, null))).rejects.toThrow();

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

describe('a checkout removed after an interrupted creation', () => {
  it('holds the present checkout, then finishes once it is backed up and removed with Git', async () => {
    const record = interrupted(agent);
    fs.writeFileSync(path.join(checkout, 'draft.txt'), 'keep');
    expect(await statusOf(record)).toEqual({ ...nothingLost, isValid: true, checkError: 'Cleanup was incomplete.' });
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
    commitInCheckout('Shared work');
    git('branch', 'sibling/standby', branch);
    git('worktree', 'remove', '--', checkout);

    await expect(assertAgentFolderRemovalReady(project, agent)).resolves.toBeUndefined();
    await expect(assertAgentFolderRemovalReady(project, agent, ['sibling/standby'])).rejects.toThrow('branch needs review');
  });

  it('refuses in fixed words when the check itself fails', async () => {
    git('worktree', 'remove', '--', checkout);
    const outside = { ...agent, worktreePath: path.join(root, 'outside', 'helper') };

    const message = await assertAgentFolderRemovalReady(project, outside).then(() => '', (error: Error) => error.message);
    expect(message).toContain('missing worktree');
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
  const nulListing = 'worktree list --porcelain -z';
  const lineListing = 'worktree list --porcelain';
  const held = 'registration could not be safely removed. Review it';

  const admins = () => path.join(project, '.git', 'worktrees');
  const siblingAdmin = () => path.join(admins(), 'sibling');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  /** As Git before 2.36: `-z` is an unknown switch (exit 129). The line listing is the installed Git's own. */
  function useGitWithoutNulListing(rewrite: (output: string) => string = output => output) {
    const calls: string[] = [];
    gitSeam.intercept = async (command, run) => {
      calls.push(command);
      if (command === nulListing) throw Object.assign(new Error("error: unknown switch `z'"), { code: 129 });
      return command === lineListing ? rewrite(await run()) : run();
    };
    return calls;
  }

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

  it.each(['project', 'a project with spaces'])('removes a stale registration and its owned branch in %s', async name => {
    if (name !== 'project') createRepository(name);
    const stale = addSibling();
    removeTestTempDirSync(stale);
    const locked = addSibling(path.join(root, 'side tree'), 'side/standby');
    git('worktree', 'lock', '--reason', 'first line\nbranch refs/heads/main', '--', locked);
    removeTestTempDirSync(checkout);
    const before = registrations();
    const others = before.split('\0\0').filter(record => record && !record.startsWith(registrationPath(checkout)));
    const calls = useGitWithoutNulListing();

    expect(await statusOf(agent)).toEqual({ ...nothingLost, isValid: true, worktreeMissing: true });
    await expect(assertAgentFolderRemovalReady(project, agent)).resolves.toBeUndefined();
    expect(registrations()).toBe(before);
    await expect(removeAgentWorktree(project, agent, null)).resolves.toEqual({ status: 'removed' });

    expect(calls).toContain(lineListing);
    expect(registrations()).not.toContain(registrationPath(checkout));
    for (const record of others) expect(registrations()).toContain(record);
    expect(() => git('rev-parse', '--verify', `refs/heads/${branch}`)).toThrow();
  });

  it('removes the owned branch when no linked registration remains', async () => {
    git('worktree', 'remove', '--', checkout);
    expect(fs.existsSync(admins())).toBe(false);
    const calls = useGitWithoutNulListing();

    await expect(removeAgentWorktree(project, agent, null)).resolves.toEqual({ status: 'removed' });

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
      if (command === nulListing) throw Object.assign(new Error(name), failure);
      return run();
    };

    expect((await statusOf(agent)).checkError).toContain('could not be checked');
    await expect(removeAgentWorktree(project, agent, null)).rejects.toThrow(name);

    expect(calls).toContain(nulListing);
    expect(calls).not.toContain(lineListing);
    expect(registrations()).toBe(before);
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
