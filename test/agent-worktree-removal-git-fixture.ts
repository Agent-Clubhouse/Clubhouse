import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, vi } from 'vitest';
import { removeTestTempDirSync } from './temp-dir';
import type { DurableAgentConfig } from '../src/shared/types';
import { clearAgentConfigCache } from '../src/main/services/agent-config-store';
import { getWorktreeStatus } from '../src/main/services/agent-worktree-removal';

export const branch = 'helper/standby';
export const nulListing = 'worktree list --porcelain -z';
export const lineListing = 'worktree list --porcelain';
export const linkType = process.platform === 'win32' ? 'junction' : 'dir';
export const nothingLost = { branch, uncommittedFiles: [], unpushedCommits: [], hasRemote: false };

export interface WorktreeRemovalGitSeam {
  intercept?: (command: string, run: () => Promise<string>) => Promise<string>;
}

export interface WorktreeRemovalTrashSeam {
  intercept?: (move: () => Promise<void>) => Promise<void>;
}

export interface WorktreeRemovalFixtureState {
  root: string;
  project: string;
  checkout: string;
  agent: DurableAgentConfig;
  trashed: string;
}

export interface WorktreeRemovalFixtureOptions {
  execGit: (cwd: string, args: string[]) => string;
  gitSeam: WorktreeRemovalGitSeam;
  trashSeam: WorktreeRemovalTrashSeam;
  onChange: (state: WorktreeRemovalFixtureState) => void;
}

export function gitPath(dir: string): string {
  return process.platform === 'win32' ? dir.split(path.sep).join('/') : dir;
}

export function registrationPath(dir: string): string {
  return `worktree ${gitPath(dir)}\0`;
}

/** Saved when creation failed and its cleanup could not finish. */
export function interrupted(record: DurableAgentConfig): DurableAgentConfig {
  return { ...record, creation: { state: 'failed', stage: 'failed', startedAt: '', reason: 'Cleanup was incomplete.', cleanupPending: true } };
}

export function createWorktreeRemovalFixture(options: WorktreeRemovalFixtureOptions) {
  const { execGit, gitSeam, trashSeam, onChange } = options;

  let root = '';
  let project = '';
  let checkout = '';
  let agent = undefined as unknown as DurableAgentConfig;
  let trashed = '';

  const emit = () => {
    onChange({ root, project, checkout, agent, trashed });
  };

  const git = (...args: string[]): string => execGit(project, args);

  const registrations = (): string => git('worktree', 'list', '--porcelain', '-z');

  const expectBranch = () => {
    expect(git('rev-parse', '--verify', `refs/heads/${branch}`).trim()).toBe(agent.branchStartSha);
  };

  const statusOf = (record: DurableAgentConfig, selected = project, alsoDeletedBranches: string[] = []) => {
    fs.mkdirSync(path.join(selected, '.clubhouse'), { recursive: true });
    fs.writeFileSync(path.join(selected, '.clubhouse', 'agents.json'), JSON.stringify([record]));
    clearAgentConfigCache();
    return getWorktreeStatus(selected, record.id, alsoDeletedBranches);
  };

  /** A record from before Clubhouse saved ownership or a start commit. */
  const legacyRecord = (): DurableAgentConfig => {
    const { branchOwned: _owned, branchStartSha: _start, createdFromCommit: _created, ...legacy } = agent;
    return legacy;
  };

  const commitInCheckout = (subject: string): string => {
    fs.writeFileSync(path.join(checkout, 'work.txt'), subject);
    git('-C', checkout, 'add', 'work.txt');
    git('-C', checkout, 'commit', '-qm', subject);
    return git('rev-parse', `refs/heads/${branch}`).trim();
  };

  /** A repository with one agent checkout on the agent's own branch. */
  const createRepository = (name: string): void => {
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
    emit();
  };

  /** Use the same repository with a project and its agent storage below the Git top. */
  const openSubproject = (name = path.join('packages', 'app'), top = project): string => {
    const selected = path.join(top, name);
    fs.mkdirSync(selected, { recursive: true });
    git('worktree', 'remove', '--', checkout);
    checkout = path.join(selected, '.clubhouse', 'agents', 'helper');
    git('-C', selected, 'worktree', 'add', '--', checkout, branch);
    agent = { ...agent, worktreePath: checkout };
    emit();
    return selected;
  };

  /** Simulate Git 2.31–2.35 rejecting -z and use the installed Git's line listing. */
  const useGitWithoutNulListing = (rewrite: (output: string) => string = output => output) => {
    const calls: string[] = [];
    gitSeam.intercept = async (command, run) => {
      calls.push(command);
      if (command === nulListing) throw Object.assign(new Error("error: unknown switch `z'"), { code: 129 });
      return command === lineListing ? rewrite(await run()) : run();
    };
    return calls;
  };

  const moveToTrash = async (file: string) => {
    trashed = path.join(fs.mkdtempSync(`${root}-trash-`), 'item');
    fs.renameSync(file, trashed);
    emit();
  };

  const setup = () => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-missing-worktree-')));
    trashed = '';
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('XDG_CONFIG_HOME', home);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(home, 'gitconfig'));
    createRepository('project');
  };

  const teardown = () => {
    gitSeam.intercept = undefined;
    trashSeam.intercept = undefined;
    // Another test's project must not look like a second owner of this agent's scratch folder.
    clearAgentConfigCache();
    vi.unstubAllEnvs();
    if (root) removeTestTempDirSync(root);
    root = '';
    trashed = '';
    emit();
  };

  return {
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
    setup,
    teardown,
  };
}
