/**
 * What an agent's record and instructions claim about Git must match its folder (#6810).
 * Each test is one Given/When/Then scenario, run through the product code on disposable folders.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyGitFixture } from '../../../test/git-fixture';
import { removeTestTempDir } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';
import { startDurableCreation } from './agent-creation';
import { clearAgentConfigCache, createDurable, disposeHelper, flushAgentConfig, recoverInterruptedCreations } from './agent-config';
import { agentFolderIdentity } from './agent-folder-review';
import { gitCommonDirOrNone } from './agent-git';
import { buildWildcardContext } from './agent-wildcards';
import { appLog } from './log-service';
import { projectGitEnv } from './project-git-env';

vi.mock('./base-dir', () => ({ getBaseDirPath: () => path.join(root, 'home', '.clubhouse-test') }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));

// Real Git processes and folder walks on a loaded machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const NO_BRANCH = 'none (this folder has no Git branch)';
// Git versions word a broken `.git` file differently, so either probe reason is right. A missing folder is neither.
const PROBE_FAILED = /Git could not (find the expected checkout|check the project)/;
let root: string;
let project: string;
let folder: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: projectGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const records = () => JSON.parse(fs.readFileSync(path.join(project, '.clubhouse', 'agents.json'), 'utf8')) as DurableAgentConfig[];
const record = (id: string) => records().find(agent => agent.id === id);
const write = (file: string, content = 'unsaved work') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

/** A Git repository in `dir` with one commit, and no remote. */
const repository = (dir: string) => copyGitFixture(dir, { files: { 'tracked.txt': 'content\n' }, message: 'Initial commit' });

/** A `.git` file that names a folder that is not there: the project claims a repository Git cannot read. */
const breakRepository = (dir: string) => write(path.join(dir, '.git'), `gitdir: ${path.join(root, 'gone')}\n`);

async function createHelper(name = 'helper'): Promise<DurableAgentConfig> {
  const parent = await createDurable(project, 'parent', 'blue', undefined, false);
  const started = await startDurableCreation(project, { name, color: 'blue', parentAgentId: parent.id });
  expect(await started.done).toBe('ready');
  return record(started.agentId)!;
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-git-claims-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', home);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(home, 'gitconfig'));
  project = path.join(root, 'project');
  fs.mkdirSync(project);
  folder = path.join(project, '.clubhouse', 'agents', 'helper');
});

afterEach(async () => {
  clearAgentConfigCache();
  vi.mocked(appLog).mockClear();
  vi.unstubAllEnvs();
  await removeTestTempDir(root);
});

describe('creating a helper', () => {
  it('Given a Git project, When a helper is created, Then its branch is checked out in its folder and it is told that branch', async () => {
    fs.rmdirSync(project);
    await repository(project);

    const helper = await createHelper();

    expect(helper.branch).toBe('helper/standby');
    expect(git(folder, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('helper/standby');
    expect(buildWildcardContext(helper, project).standbyBranch).toBe('helper/standby');
  });

  it('Given a project outside Git, When a helper is created, Then it has no branch and is told so', async () => {
    const helper = await createHelper();

    expect(helper).not.toHaveProperty('branch');
    expect(fs.existsSync(path.join(folder, '.git'))).toBe(false);
    expect(buildWildcardContext(helper, project).standbyBranch).toBe(NO_BRANCH);
  });

  it('Given a Git probe that fails, When a helper is created, Then it is tried twice, refused with the reason, and nothing is claimed', async () => {
    breakRepository(project);

    await expect(createDurable(project, 'helper', 'blue')).rejects.toThrow(PROBE_FAILED);

    const attempts = vi.mocked(appLog).mock.calls.filter(([, , message]) => message === 'Git worktree probe failed during agent creation');
    expect(attempts.map(([, , , entry]) => entry?.meta?.attempt)).toEqual([1, 2]);
    expect(fs.existsSync(folder)).toBe(false);
    expect(records()).toEqual([]);
  });
});

describe('looking for the repository of another project (start_helper with project)', () => {
  it('Given a Git project, When its repository is looked up, Then its shared Git folder is returned', async () => {
    fs.rmdirSync(project);
    await repository(project);

    expect(await gitCommonDirOrNone(project)).toBe(fs.realpathSync.native(path.join(project, '.git')));
  });

  it('Given a project outside Git, When its repository is looked up, Then there is none', async () => {
    expect(await gitCommonDirOrNone(project)).toBeNull();
  });

  it('Given a Git probe that fails, When the repository is looked up, Then the failure is reported, not "no repository"', async () => {
    breakRepository(project);

    await expect(gitCommonDirOrNone(project)).rejects.toThrow(PROBE_FAILED);
    await expect(gitCommonDirOrNone(path.join(root, 'missing'))).rejects.toThrow('missing or unreadable');
  });
});

describe('a creation that fails or is interrupted', () => {
  const failAfterWriting = async () => {
    const started = await startDurableCreation(project, { name: 'helper', color: 'blue' }, {
      injectRequired: true,
      inject: async () => { write(path.join(folder, 'notes.txt')); throw new Error('fixture setup failed'); },
    });
    expect(await started.done).toBe('failed');
    return started.agentId;
  };

  it.each([['outside Git', false], ['in a Git project', true]])(
    'Given a folder with a new file %s, When setup fails, Then the record and the file are kept for review', async (_where, isGit) => {
      if (isGit) { fs.rmdirSync(project); await repository(project); }

      const id = await failAfterWriting();

      expect(record(id)).toMatchObject({ worktreePath: folder, creation: { state: 'failed', cleanupPending: true } });
      expect(fs.readFileSync(path.join(folder, 'notes.txt'), 'utf8')).toBe('unsaved work');
    });

  it('Given a creation cut off by a quit with a file in its folder, When the app restarts, Then the record and the file are kept', async () => {
    write(path.join(folder, 'notes.txt'));
    const startedAt = new Date().toISOString();
    const interrupted: DurableAgentConfig = {
      id: 'durable_1_interrupted', name: 'helper', color: 'blue', createdAt: startedAt, worktreePath: folder,
      creation: { state: 'creating', stage: 'config_created', startedAt, folderOwned: true, folderIdentity: agentFolderIdentity(folder) },
    };
    write(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([interrupted]));

    expect(await recoverInterruptedCreations(project)).toEqual([interrupted.id]);

    expect(record(interrupted.id)).toMatchObject({ worktreePath: folder, creation: { state: 'failed', cleanupPending: true } });
    expect(fs.readFileSync(path.join(folder, 'notes.txt'), 'utf8')).toBe('unsaved work');
  });
});

describe('disposing of a helper whose folder has no Git metadata', () => {
  /** The folder and record as they are, whether creation made them or an older version left a branch on them. */
  async function helperWith(recordedBranch: boolean): Promise<DurableAgentConfig> {
    const helper = await createHelper();
    if (!recordedBranch) return helper;
    // Older versions recorded a branch for a helper whose folder never got a worktree.
    const agents = records().map(agent => agent.id === helper.id ? { ...agent, branch: 'helper/standby' } : agent);
    write(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify(agents));
    clearAgentConfigCache();
    return record(helper.id)!;
  }

  const refusedAndKept = async (id: string, named: string, kept: string) => {
    for (const force of [false, true]) {
      const result = await disposeHelper(project, id, { force });
      expect(result.ok).toBe(false);
      expect(result.message).toContain(named);
    }
    await flushAgentConfig(project);
    expect(record(id)).not.toHaveProperty('disposedAt');
    expect(fs.existsSync(kept)).toBe(true);
  };

  describe.each([['with no branch recorded', false], ['with a branch an older version recorded', true]])('%s', (_name, recordedBranch) => {
    it('Given an empty folder, When the helper is disposed, Then the folder goes', async () => {
      const helper = await helperWith(recordedBranch);

      expect(await disposeHelper(project, helper.id)).toMatchObject({ ok: true });
      await flushAgentConfig(project);

      expect(fs.existsSync(folder)).toBe(false);
      expect(record(helper.id)?.disposedAt).toBeDefined();
    });

    it('Given a loose file, When the helper is disposed, even by force, Then the file is named and kept', async () => {
      const helper = await helperWith(recordedBranch);
      write(path.join(folder, 'notes.txt'));

      await refusedAndKept(helper.id, '"notes.txt"', path.join(folder, 'notes.txt'));
    });

    it('Given a second checkout inside the folder, When the helper is disposed, Then the checkout is named and kept', async () => {
      const helper = await helperWith(recordedBranch);
      await repository(path.join(folder, 'copy'));

      await refusedAndKept(helper.id, '"copy/.git" (Git checkout metadata)', path.join(folder, 'copy', 'tracked.txt'));
    });

    it('Given a folder too deep to inspect, When the helper is disposed, Then it is refused as incomplete and kept', async () => {
      const helper = await helperWith(recordedBranch);
      const deepest = path.join(folder, ...Array<string>(35).fill('d'));
      fs.mkdirSync(deepest, { recursive: true });

      await refusedAndKept(helper.id, 'The agent folder review is incomplete', deepest);
    });
  });
});
