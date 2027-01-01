import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  branch,
  createWorktreeRemovalFixture,
  lineListing,
  linkType,
  nothingLost,
  nulListing,
  registrationPath,
  type WorktreeRemovalTrashSeam,
} from '../../../test/agent-worktree-removal-git-fixture';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';
import { assertAgentFolderRemovalReady, removeAgentWorktree } from './agent-worktree-removal';
import { withDeleteReview } from './delete-review-guard';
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

beforeEach(() => fixture.setup());
afterEach(() => fixture.teardown());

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
