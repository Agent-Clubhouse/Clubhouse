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
  applyAgentDefaults: vi.fn(async () => undefined),
  readProjectAgentDefaults: vi.fn(async () => ({})),
}));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn() }));
vi.mock('./chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));

import { clearAgentConfigCache, deleteCommitAndPush, deleteWithCleanupBranch, flushAllAgentConfigs } from './agent-config';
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
  fs.rmSync(base, { recursive: true, force: true });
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

  it('commits, pushes and deletes dirty work, keeping the commit on the branch', async () => {
    const remote = bareRemote();
    addRemote(remote);
    writeWork();

    const result = await run(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(true);
    expect(result.message).not.toMatch(/no remote|failed/);
    expect(fs.existsSync(wt)).toBe(false);
    expect(agentRow()).toBeUndefined();
    // The commit moved the branch, so it is kept, and the remote has the same commit.
    const tip = revOrNull(branch);
    expect(tip).not.toBeNull();
    expect(git(['show', `${tip}:work.txt`]).trim()).toBe('unsaved work');
    expect(revOrNull(`refs/heads/${branch}`, remote)).toBe(tip);
  });
});
