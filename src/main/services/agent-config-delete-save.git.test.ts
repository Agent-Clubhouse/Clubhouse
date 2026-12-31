import { removeTestTempDirSync } from '../../../test/temp-dir';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Real git (#4348): "Commit & push" and "Cleanup branch" must delete only when
// the work is really committed (and pushed, with a remote). A fake execFile
// can't show a hook rejecting a commit or a held index.lock.

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-settings-service', () => ({
  readProjectAgentDefaults: vi.fn(async () => ({})),
}));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn() }));
vi.mock('./chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));

import { shell } from 'electron';
import { clearAgentConfigCache, deleteCommitAndPush, deleteWithCleanupBranch, flushAllAgentConfigs } from './agent-config';
import { LEFT_IN_PLACE, TRASHED } from './agent-folder-removal';
import type { DeleteResult, DurableAgentConfig } from '../../shared/types';

const AGENT_ID = 'durable_1_saver';
const NAME = 'saver';
const IDENTITY_ENV = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL'];
const ISOLATION_ENV = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', ...IDENTITY_ENV];

let base: string;
let seed: string;
let root: string;
let project: string;
let wt: string;
const savedEnv: Record<string, string | undefined> = {};

function git(args: string[], cwd = project): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function revOrNull(ref: string, cwd = project): string | null {
  try {
    return git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);
  } catch {
    return null;
  }
}

function agentRow(): DurableAgentConfig | undefined {
  const rows = JSON.parse(fs.readFileSync(path.join(project, '.clubhouse', 'agents.json'), 'utf-8')) as DurableAgentConfig[];
  return rows.find((row) => row.id === AGENT_ID);
}

function writeWork(): void {
  fs.writeFileSync(path.join(wt, 'work.txt'), 'unsaved work\n');
}

function addRemote(url: string): void {
  git(['remote', 'add', 'origin', url]);
}

function bareRemote(): string {
  const remote = path.join(root, 'remote.git');
  git(['init', '-q', '--bare', remote], root);
  return remote;
}

const MODES = [
  { mode: 'commit-push', run: deleteCommitAndPush, branch: `${NAME}/standby` },
  { mode: 'cleanup-branch', run: deleteWithCleanupBranch, branch: `${NAME}/cleanup` },
] as const;

async function expectKept(result: DeleteResult, reason: RegExp): Promise<void> {
  await flushAllAgentConfigs();
  expect(result.ok).toBe(false);
  expect(result.message).toMatch(reason);
  expect(result.message).toContain('Nothing was deleted');
  expect(fs.existsSync(wt)).toBe(true);
  expect(fs.readFileSync(path.join(wt, 'work.txt'), 'utf-8')).toBe('unsaved work\n');
  expect(agentRow()?.worktreePath).toBe(wt);
}

beforeAll(() => {
  for (const key of ISOLATION_ENV) savedEnv[key] = process.env[key];
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-delete-save-'));
  // Keep the developer's own git config (hooks path, signing, identity) out of these repos.
  const emptyConfig = path.join(base, 'empty.gitconfig');
  fs.writeFileSync(emptyConfig, '');
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  for (const key of IDENTITY_ENV) delete process.env[key];

  seed = path.join(base, 'seed');
  fs.mkdirSync(seed);
  git(['init', '-q'], seed);
  git(['checkout', '-q', '-b', 'main'], seed);
  git(['config', 'core.autocrlf', 'false'], seed);
  git(['config', 'commit.gpgsign', 'false'], seed);
  git(['config', 'user.name', 'Clubhouse Test'], seed);
  git(['config', 'user.email', 'test@example.com'], seed);
  fs.writeFileSync(path.join(seed, 'README.md'), 'readme\n');
  fs.writeFileSync(path.join(seed, '.gitignore'), '.clubhouse/\n');
  git(['add', '-A'], seed);
  git(['commit', '-q', '-m', 'init'], seed);
});

afterAll(() => {
  for (const key of ISOLATION_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  removeTestTempDirSync(base);
});

beforeEach(() => {
  clearAgentConfigCache();
  root = fs.mkdtempSync(path.join(base, 'case-'));
  project = path.join(root, 'project');
  fs.cpSync(seed, project, { recursive: true });
  wt = path.join(project, '.clubhouse', 'agents', NAME);
  git(['worktree', 'add', '-q', '-b', `${NAME}/standby`, wt, 'main']);
  // The shape a current agent is created with: Clubhouse made the branch, at main.
  const agent: DurableAgentConfig = {
    id: AGENT_ID, name: NAME, color: 'blue', createdAt: '2026-12-04T00:00:00.000Z',
    worktreePath: wt, branch: `${NAME}/standby`, branchOwned: true, branchStartSha: git(['rev-parse', 'main']),
  };
  fs.writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([agent], null, 2));
});

afterEach(async () => {
  await flushAllAgentConfigs();
  clearAgentConfigCache();
});

describe.each(MODES)('$mode against a real repository (#4348)', ({ run, branch }) => {
  it('keeps the agent and worktree when a pre-commit hook rejects the commit', async () => {
    // Git for Windows runs hooks through its bundled sh, so this works there too.
    const hook = path.join(project, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(hook, '#!/bin/sh\necho "lint failed" >&2\nexit 1\n');
    fs.chmodSync(hook, 0o755);
    writeWork();
    const main = revOrNull('main');

    const result = await run(project, AGENT_ID);

    await expectKept(result, /Couldn't commit the agent's changes: [\s\S]*lint failed/);
    // No commit was made: the branch (the cleanup branch, once created) is still at main.
    expect(revOrNull(branch)).toBe(main);
  });

  it('keeps credentials a hook prints out of the refusal message', async () => {
    const hook = path.join(project, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(hook, '#!/bin/sh\necho "fetch https://user:FAKE@example.invalid/repo.git failed" >&2\nexit 1\n');
    fs.chmodSync(hook, 0o755);
    writeWork();

    const result = await run(project, AGENT_ID);

    await expectKept(result, /example\.invalid\/repo\.git/);
    expect(result.message).not.toContain('FAKE');
    expect(result.message).not.toContain('user:');
  });

  it('keeps the agent and worktree when no committer identity is configured', async () => {
    git(['config', '--unset', 'user.email']);
    git(['config', 'user.useConfigOnly', 'true']);
    writeWork();

    const result = await run(project, AGENT_ID);

    await expectKept(result, /Couldn't commit the agent's changes/);
  });

  it('keeps the agent and worktree when the index is locked', async () => {
    const lock = path.resolve(wt, git(['rev-parse', '--git-path', 'index.lock'], wt));
    fs.writeFileSync(lock, '');
    writeWork();

    const result = await run(project, AGENT_ID);

    await expectKept(result, /index\.lock/);
    fs.rmSync(lock, { force: true });
  });

  it('keeps the agent and worktree, with the commit, when the push fails', async () => {
    addRemote(path.join(root, 'no-such-remote.git'));
    writeWork();

    const result = await run(project, AGENT_ID);

    await expectKept(result, /Committed to .* locally, but the push failed/);
    const tip = revOrNull(branch);
    expect(tip).not.toBeNull();
    expect(git(['show', `${tip}:work.txt`]).trim()).toBe('unsaved work');
  });

  it('still deletes a clean worktree, without an empty commit', async () => {
    const main = revOrNull('main');

    const result = await run(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/^Nothing (new )?to commit/);
    expect(fs.existsSync(wt)).toBe(false);
    expect(agentRow()).toBeUndefined();
    const tip = revOrNull(branch);
    if (tip) expect(tip).toBe(main);
  });

  it('has a notice for the person when the Trash refuses the folder, and none when it takes it', async () => {
    writeWork();
    const trash = vi.spyOn(shell, 'trashItem').mockRejectedValueOnce(new Error('no Trash'));
    try {
      expect(await run(project, AGENT_ID)).toMatchObject({
        ok: true, folderKept: true, folderNote: LEFT_IN_PLACE, notice: LEFT_IN_PLACE, message: expect.stringContaining(LEFT_IN_PLACE),
      });
    } finally {
      trash.mockRestore();
    }
    await flushAllAgentConfigs();
    expect(fs.readFileSync(path.join(wt, 'work.txt'), 'utf-8')).toBe('unsaved work\n');
    expect(agentRow()).toBeUndefined();
  });

  it('commits, pushes and deletes dirty work, keeping the commit on the branch', async () => {
    const remote = bareRemote();
    addRemote(remote);
    writeWork();

    const result = await run(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(true);
    expect(result.message).not.toMatch(/no remote|failed/);
    expect(result).toMatchObject({ folderNote: TRASHED });
    expect(result.notice).toBeUndefined();
    expect(fs.existsSync(wt)).toBe(false);
    expect(agentRow()).toBeUndefined();
    // The remote-tracking ref preserves the saved work. The owned standby
    // branch is removed; the intentionally retained cleanup branch survives.
    const tip = revOrNull(`refs/remotes/origin/${branch}`);
    expect(tip).not.toBeNull();
    expect(git(['show', `${tip}:work.txt`]).trim()).toBe('unsaved work');
    expect(revOrNull(`refs/heads/${branch}`, remote)).toBe(tip);
    expect(revOrNull(`${NAME}/standby`)).toBeNull();
    expect(revOrNull(branch)).toBe(branch.endsWith('/cleanup') ? tip : null);
  });
});

describe('an unfinished Git operation in the worktree', () => {
  /** Stops on a conflict in README.md. */
  function conflict(start: (theirs: string) => string[]): void {
    const change = (text: string) => { fs.writeFileSync(path.join(wt, 'README.md'), `${text}\n`); git(['commit', '-qam', text], wt); };
    git(['checkout', '-q', '-b', 'theirs'], wt);
    change('theirs');
    git(['checkout', '-q', `${NAME}/standby`], wt);
    change('mine');
    expect(() => git(start('theirs'), wt)).toThrow();
    expect(git(['status', '--porcelain', '--untracked-files=no'], wt)).toBe('UU README.md');
  }
  const patch = (from: string) => {
    fs.writeFileSync(path.join(root, 'theirs.patch'), `${git(['format-patch', '-1', '--stdout', from], wt)}\n`);
    return ['am', '-3', path.join(root, 'theirs.patch')];
  };

  const OPERATIONS = {
    merge: from => ['merge', from], 'cherry-pick': from => ['cherry-pick', from], 'git am': patch, rebase: from => ['rebase', from],
  } satisfies Record<string, (from: string) => string[]>;

  // The delete dialog says so.
  it.each([
    ['commit-push', 'merge'], ['commit-push', 'cherry-pick'], ['commit-push', 'git am'],
    ['cleanup-branch', 'merge'], ['cleanup-branch', 'cherry-pick'], ['cleanup-branch', 'git am'], ['cleanup-branch', 'rebase'],
  ] as const)('%s commits the files of a %s as they are, conflict markers included', async (mode, operation) => {
    conflict(OPERATIONS[operation]);
    const [run, branch] = mode === 'commit-push' ? [deleteCommitAndPush, 'standby'] : [deleteWithCleanupBranch, 'cleanup'];

    const result = await run(project, AGENT_ID);

    expect(result.ok).toBe(true);
    expect(git(['show', `${NAME}/${branch}:README.md`])).toMatch(/^<<<<<<< /);
    // Committing ends the others. The rest of these two stays in Git's record.
    if (operation === 'git am' || operation === 'rebase') expect(result.notice).toContain(`Git's record of it holds an unfinished ${operation}`);
    else expect(result.notice).toBeUndefined();
  });

  it.each([
    ['commit-push, with no branch checked out', deleteCommitAndPush, 'rebase'],
    ['cleanup-branch, when that branch is already there', deleteWithCleanupBranch, 'merge'],
  ] as const)('deletes nothing on %s', async (_when, run, operation) => {
    git(['branch', `${NAME}/cleanup`]);
    conflict(OPERATIONS[operation]);
    expect(await run(project, AGENT_ID)).toMatchObject({ ok: false, message: expect.stringContaining('Nothing was deleted') });
    expect(fs.readFileSync(path.join(wt, 'README.md'), 'utf-8')).toMatch(/^<<<<<<< /);
    expect(agentRow()).toBeDefined();
  });
});

describe('a detached HEAD in the worktree (#4348)', () => {
  function commitDetached(): string {
    git(['checkout', '-q', '--detach'], wt);
    writeWork();
    git(['add', '-A'], wt);
    git(['commit', '-q', '-m', 'detached work'], wt);
    return git(['rev-parse', 'HEAD'], wt);
  }

  it('commit-push refuses when an earlier detached commit is on no branch (a retry)', async () => {
    const head = commitDetached();

    const result = await deleteCommitAndPush(project, AGENT_ID);

    await expectKept(result, /not on a branch and its current commit is on no other branch/);
    expect(git(['rev-parse', 'HEAD'], wt)).toBe(head);
  });

  it('commit-push refuses uncommitted work on a detached HEAD without committing it', async () => {
    git(['checkout', '-q', '--detach'], wt);
    const head = git(['rev-parse', 'HEAD'], wt);
    writeWork();

    const result = await deleteCommitAndPush(project, AGENT_ID);

    await expectKept(result, /not on a branch, so a commit of its changes would be lost/);
    expect(git(['rev-parse', 'HEAD'], wt)).toBe(head);
  });

  it('commit-push still deletes a clean detached HEAD that another branch holds', async () => {
    git(['checkout', '-q', '--detach'], wt);

    const result = await deleteCommitAndPush(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(true);
    expect(fs.existsSync(wt)).toBe(false);
    expect(agentRow()).toBeUndefined();
  });

  it('cleanup-branch saves a detached commit onto the cleanup branch', async () => {
    const head = commitDetached();

    const result = await deleteWithCleanupBranch(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(true);
    expect(fs.existsSync(wt)).toBe(false);
    expect(revOrNull(`${NAME}/cleanup`)).toBe(head);
  });
});
