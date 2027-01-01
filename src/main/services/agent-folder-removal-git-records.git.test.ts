import { copyGitFixture } from '../../../test/git-fixture';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const trash = vi.hoisted(() => ({ dir: '', works: true, before: undefined as (() => void) | undefined, after: undefined as (() => void) | undefined }));
vi.mock('electron', async importOriginal => {
  const original = await importOriginal<typeof import('electron')>();
  const nodeFs = await import('node:fs');
  const nodePath = await import('node:path');
  return {
    ...original,
    shell: {
      ...original.shell,
      // Moves into a throwaway folder, as the real call moves to the Trash.
      trashItem: async (file: string) => {
        trash.before?.();
        if (!trash.works) throw new Error('no Trash here');
        nodeFs.renameSync(file, nodePath.join(nodeFs.mkdtempSync(`${trash.dir}/item-`), nodePath.basename(file)));
        trash.after?.();
      },
    },
  };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
/** Every Git command these services run, as asked. */
const asked = vi.hoisted(() => [] as { args: string[]; cwd: string; env?: NodeJS.ProcessEnv }[]);
/** Runs once a Git command has answered. */
const answered = vi.hoisted(() => ({ hook: undefined as ((args: string[]) => void) | undefined }));
vi.mock('./agent-git', async importOriginal => {
  const actual = await importOriginal<typeof import('./agent-git')>();
  return {
    ...actual,
    execGitFileAsync: async (...params: Parameters<typeof actual.execGitFileAsync>) => {
      asked.push({ args: params[0], cwd: params[1], env: params[4] });
      try {
        return await actual.execGitFileAsync(...params);
      } finally {
        answered.hook?.(params[0]);
      }
    },
  };
});
vi.mock('./agent-settings-service', () => ({ readProjectAgentDefaults: vi.fn(async () => ({})) }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn() }));
vi.mock('./chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));

import { clearAgentConfigCache, deleteForce, flushAllAgentConfigs, getWorktreeStatus } from './agent-config';
import { FolderInspectionRefusal } from './agent-errors';
import { withDeleteReview } from './delete-review-guard';
import {
  deleteLeftoverFolder, folderRemoval, lastChanged, LEFT_IN_PLACE, LINK_ONLY, projectFolderHome, REAPPEARED, removeAgentFolder, TRASH_FAILED,
  TRASHED,
} from './agent-folder-removal';
import { disposeHelper, getDisposeChecks, resolveHelpersForDelete } from './agent-helper-dispose';
import { beginDurableCreation } from './agent-durable-creation';
import type { DurableAgentConfig } from '../../shared/types';

const ID = 'durable_1_trashme';
const NAME = 'trashme';
const ENV = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'XDG_CONFIG_HOME'];

let base: string;
let root: string;
let project: string;
let wt: string;
const saved: Record<string, string | undefined> = {};

const git = (args: string[], cwd = project) => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
const write = (rel: string, content: string) => {
  const full = path.join(wt, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
};
async function agentRow() {
  await flushAllAgentConfigs();
  const rows = JSON.parse(fs.readFileSync(path.join(project, '.clubhouse', 'agents.json'), 'utf-8')) as DurableAgentConfig[];
  return rows.find(row => row.id === ID);
}
const registered = () => git(['worktree', 'list', '--porcelain']).includes(`.clubhouse/agents/${NAME}`);
/** The folder as it sits in the Trash. */
const trashed = () => fs.readdirSync(trash.dir).map(item => path.join(trash.dir, item, NAME)).find(fs.existsSync);

const person = (erase = false) => folderRemoval.run({ person: { agentId: ID, ...(erase && { erase: true as const }) } }, () => deleteForce(project, ID));

beforeAll(() => {
  for (const key of ENV) saved[key] = process.env[key];
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-folder-removal-')));
  fs.writeFileSync(path.join(base, 'empty.gitconfig'), '');
  process.env.GIT_CONFIG_GLOBAL = path.join(base, 'empty.gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.XDG_CONFIG_HOME = base;
});

afterAll(() => {
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  removeTestTempDirSync(base);
});

beforeEach(async () => {
  clearAgentConfigCache();
  asked.length = 0;
  root = fs.mkdtempSync(path.join(base, 'case-'));
  trash.dir = path.join(root, 'trash');
  trash.works = true;
  trash.before = undefined;
  trash.after = undefined;
  answered.hook = undefined;
  fs.mkdirSync(trash.dir);
  project = path.join(root, 'project');
  await copyGitFixture(project, { message: 'init', files: { 'README.md': 'readme\n', '.gitignore': '.clubhouse/\n' } });
  wt = path.join(project, '.clubhouse', 'agents', NAME);
  git(['worktree', 'add', '-q', '-b', `${NAME}/standby`, wt, 'main']);
  const agent: DurableAgentConfig = {
    id: ID, name: NAME, color: 'blue', createdAt: '2026-12-05T00:00:00.000Z', worktreePath: wt,
    branch: `${NAME}/standby`, branchOwned: true, branchStartSha: git(['rev-parse', 'main']),
    parentAgentId: 'durable_parent',
  };
  fs.writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([agent], null, 2));
});

afterEach(async () => {
  await flushAllAgentConfigs();
  clearAgentConfigCache();
});

const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];

/** Commit with no branch checked out, so only that worktree's HEAD holds it. */
function commitOnNoBranch(folder = wt, name = 'loose'): string {
  git(['checkout', '-q', '--detach'], folder);
  fs.writeFileSync(path.join(folder, `${name}.txt`), `${name}\n`);
  git(['add', `${name}.txt`], folder);
  git(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', name], folder);
  return git(['rev-parse', 'HEAD'], folder);
}
const leftover = () => deleteLeftoverFolder(project, NAME, false, async () => new Set(), () => {});
/** Git hides a worktree's `.git` file on Windows, which refuses to overwrite a hidden file. */
function replaceGitFile(content: string) {
  const file = path.join(wt, '.git');
  fs.rmSync(file);
  fs.writeFileSync(file, content);
}
const recordOf = (folder: string) => git(['rev-parse', '--absolute-git-dir'], folder);

const keptName = (head: string) => `clubhouse-kept/${head.slice(0, 12)}`;

/** Point the agent at its folder by way of a link to the project, as when the project was opened through one. */
function openThroughLink(): string {
  const linked = path.join(root, 'linked');
  fs.symlinkSync(project, linked, 'junction');
  const file = path.join(project, '.clubhouse', 'agents.json');
  const rows = JSON.parse(fs.readFileSync(file, 'utf-8')) as DurableAgentConfig[];
  rows[0].worktreePath = path.join(linked, '.clubhouse', 'agents', NAME);
  fs.writeFileSync(file, JSON.stringify(rows, null, 2));
  clearAgentConfigCache();
  return linked;
}

/** Leave Git's record in place but no longer pointing at the folder. */
function detachRecordFromFolder() {
  const record = git(['rev-parse', '--absolute-git-dir'], wt);
  fs.writeFileSync(path.join(record, 'gitdir'), `${path.join(root, 'moved-away', '.git')}\n`);
}

describe('reading the checked-out commit', () => {
  it('asks only the project\'s repository, with nothing fetched', async () => {
    commitOnNoBranch();
    await person();
    const options = ['-c', 'core.hooksPath=/dev/null', '--no-replace-objects'];
    const reads = asked.filter(({ args }) => args.some(arg => arg.startsWith('worktrees/') || arg.includes('clubhouse-kept') || arg.startsWith('--contains')));
    expect(reads.map(({ args }) => args.slice(0, 4))).toEqual(
      // Read again after the move, for a commit made since.
      ['symbolic-ref', 'rev-parse', 'for-each-ref', 'update-ref', 'symbolic-ref', 'rev-parse', 'for-each-ref'].map(command => [...options, command]));
    for (const { args, cwd, env } of reads) {
      expect(cwd).toBe(project);
      expect(args.some(arg => arg.startsWith('--git-dir'))).toBe(false);
      expect(env).toEqual({ GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' });
    }
  });

  it('finds the record a folder names by another path to the project', async () => {
    const head = commitOnNoBranch();
    const linked = openThroughLink();
    replaceGitFile(`gitdir: ${path.join(linked, '.git', 'worktrees', path.basename(recordOf(wt)))}\n`);
    detachRecordFromFolder();

    expect((await leftover()).message).toBe(`The folder is in the Trash. The checked-out commit was on no branch. It and its history are kept on the branch ${keptName(head)}.`);
  });
});

describe('a person deleting helpers', () => {
  it('never erases a helper they did not single out, even when they chose to erase and the Trash refuses', async () => {
    trash.works = false;

    const result = await folderRemoval.run({ person: { agentId: 'durable_parent', erase: true } }, () => disposeHelper(project, ID));

    expect(result).toMatchObject({ ok: true, folderNote: LEFT_IN_PLACE });
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('keeps what happened to a helper\'s folder out of its orchestrator\'s own result, but says it by name', async () => {
    trash.works = false;
    const parent = { id: 'durable_parent', name: 'parent', color: 'blue', createdAt: '2026-12-05T00:00:00.000Z' };
    fs.writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([parent, await agentRow()], null, 2));
    clearAgentConfigCache();
    const removal = { person: { agentId: 'durable_parent' } };

    expect(await folderRemoval.run(removal, () => resolveHelpersForDelete(project, 'durable_parent', 'dispose')))
      .toMatchObject({ ok: true, helperIds: [ID], folderNotes: `${NAME}: ${LEFT_IN_PLACE}` });

    expect(fs.existsSync(wt)).toBe(true);
    expect(removal).toEqual({ person: { agentId: 'durable_parent' } });
  });

  it('can delete a helper that cannot be checked, after confirming', async () => {
    replaceGitFile('not a git file\n');
    const checks = await getDisposeChecks(project, ID);
    expect(checks).toMatchObject({ error: expect.any(String), canDeleteAll: true });
    expect((await disposeHelper(project, ID, { force: true })).ok).toBe(false);

    const result = await folderRemoval.run({ person: { agentId: ID } }, () => disposeHelper(project, ID, { force: true }));

    expect(result).toMatchObject({ ok: true });
    expect(trashed()).toBeDefined();
  });

  it('offers a permanent delete when the Trash refuses their one helper', async () => {
    trash.works = false;
    const run = (erase?: true) => folderRemoval.run({ person: { agentId: ID, ...(erase && { erase }) } }, () => disposeHelper(project, ID));

    expect(await run()).toMatchObject({ ok: false, trashFailed: true });
    expect(fs.existsSync(wt)).toBe(true);
    expect(await run(true)).toMatchObject({ ok: true });
    expect(fs.existsSync(wt)).toBe(false);
  });
});

/**
 * Git tidies up as it does by itself, for a folder nobody touched in years, and another agent prunes. Weeks later,
 * Git drops whatever nothing holds, and the folder is put back from the Trash.
 */
function cleanUpAndRestore(record: string) {
  fs.utimesSync(path.join(record, 'index'), new Date('2020-01-01'), new Date('2020-01-01'));
  git(['gc', '-q']);
  git(['worktree', 'prune']);
  git(['reflog', 'expire', '--expire=now', '--all']);
  git(['gc', '-q', '--prune=now']);
  fs.renameSync(trashed()!, wt);
}

describe('work that only Git\'s record of the folder holds', () => {
  const RECORD_LEFT = 'that record was left in the project and locked';
  const unconfirmed = [
    ['an agent is deleted', () => deleteForce(project, ID)],
    ['a helper is disposed with force', () => disposeHelper(project, ID, { force: true })],
  ] as const;

  /** Staged, then gone from the folder, or staged with a later edit on top. */
  function stageOnly(kind: 'AD' | 'MM') {
    const file = kind === 'AD' ? 'only.txt' : 'README.md';
    write(file, 'staged only\n');
    git(['add', file], wt);
    if (kind === 'AD') fs.rmSync(path.join(wt, file));
    else write(file, 'later\n');
    expect(git(['status', '--porcelain'], wt)).toBe(`${kind} ${file}`);
    return file;
  }

  /** `git status` is clean here: the edit is in a commit that only the record names. */
  function pauseRebase() {
    write('work.txt', 'work\n');
    git(['add', 'work.txt'], wt);
    git([...identity, 'commit', '-qm', 'work'], wt);
    write('README.md', 'set aside\n');
    expect(() => git([...identity, '-c', 'sequence.editor=true', 'rebase', '--autostash', '-i', '--exec', 'false', 'HEAD~1'], wt)).toThrow();
    expect(git(['status', '--porcelain'], wt)).toBe('');
  }

  // A helper on such a branch is refused before this: its commits can't be checked.
  it('survives as content staged during the move on a branch with no commit yet', async () => {
    git(['checkout', '-q', '--orphan', 'fresh'], wt);
    const record = recordOf(wt);
    trash.before = () => {
      write('README.md', 'staged only');
      git(['add', 'README.md'], wt);
      write('README.md', 'edited again');
    };

    expect(await deleteForce(project, ID)).toMatchObject({ ok: true, folderNote: expect.stringContaining('so that record was left in the project and locked') });
    cleanUpAndRestore(record);
    expect(git(['show', ':README.md'], wt)).toBe('staged only');
  });

  describe.each(unconfirmed)('when %s with no person confirming', (_what, run) => {
    it.each(['AD', 'MM'] as const)('survives as staged content that is not in the files (%s)', async kind => {
      const file = stageOnly(kind);
      const record = recordOf(wt);

      const result = await run();

      expect(result).toMatchObject({ ok: true, folderNote: expect.stringContaining(RECORD_LEFT) });
      expect(result.folderNote).toContain('staged changes that are not in its files');
      cleanUpAndRestore(record);
      expect(git(['show', `:${file}`], wt)).toBe('staged only');
    });

    it('survives as changes a paused rebase set aside', async () => {
      pauseRebase();
      const record = recordOf(wt);

      const result = await run();

      expect(result).toMatchObject({ ok: true, folderNote: expect.stringContaining('an unfinished rebase') });
      const [, branch] = /such as changes it set aside, are kept on the branch (\S+)\./.exec(result.folderNote!)!;
      expect(git(['show', `${branch}:README.md`])).toBe('set aside');
      cleanUpAndRestore(record);
      git(['rebase', '--abort'], wt);
      expect(fs.readFileSync(path.join(wt, 'README.md'), 'utf-8')).toBe('set aside\n');
      expect(git(['log', '-1', '--format=%s'], wt)).toBe('work');
    });

    it('survives as the original commits of a paused rebase that started on no branch', async () => {
      git(['checkout', '-q', '--detach'], wt);
      pauseRebase();
      const record = recordOf(wt);
      const before = git(['rev-parse', 'HEAD'], wt);
      // Now HEAD no longer leads to the original commit.
      git([...identity, 'commit', '-q', '--amend', '-m', 'reworded'], wt);

      expect(await run()).toMatchObject({ ok: true, folderNote: expect.stringContaining('an unfinished rebase') });
      cleanUpAndRestore(record);
      git(['rebase', '--abort'], wt);
      expect(git(['rev-parse', 'HEAD'], wt)).toBe(before);
      expect(fs.readFileSync(path.join(wt, 'README.md'), 'utf-8')).toBe('set aside\n');
    });

    it('survives as content staged, then edited again, between the last check and the move', async () => {
      const record = recordOf(wt);
      trash.before = () => { stageOnly('MM'); };

      const result = await run();

      expect(result).toMatchObject({ ok: true, folderNote: expect.stringContaining('changes staged while it was being deleted') });
      expect(result.notice).toBe(result.folderNote);
      cleanUpAndRestore(record);
      expect(git(['show', ':README.md'], wt)).toBe('staged only');
    });

    it('survives as the commit a bisect started from, on no branch', async () => {
      const start = commitOnNoBranch();
      commitOnNoBranch(wt, 'later');
      git(['checkout', '-q', start], wt);
      git(['bisect', 'start', '-q', git(['rev-parse', 'main'])], wt);
      git(['checkout', '-q', 'main~0'], wt);
      expect(fs.readFileSync(path.join(recordOf(wt), 'BISECT_START'), 'utf-8').trim()).toBe(start);
      const record = recordOf(wt);

      expect(await run()).toMatchObject({ ok: true, folderNote: expect.stringContaining('an unfinished bisect') });
      cleanUpAndRestore(record);
      git(['bisect', 'reset'], wt);
      expect(git(['rev-parse', 'HEAD'], wt)).toBe(start);
    });

    it('survives as the side branch a paused rebase has already rewritten', async () => {
      const commit = (name: string) => { write(`${name}.txt`, name); git(['add', '.'], wt); git([...identity, 'commit', '-qm', name], wt); };
      commit('one');
      git(['checkout', '-q', '-b', 'side', 'main'], wt);
      commit('two');
      git(['checkout', '-q', `${NAME}/standby`], wt);
      git([...identity, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side'], wt);
      git([...identity, 'commit', '-q', '--allow-empty', '-m', 'upstream']);
      const pause = path.join(root, 'pause.cjs');
      fs.writeFileSync(pause, "const fs = require('fs'); const f = process.argv[2]; fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/^merge /m, 'break\\nmerge '));");
      git([...identity, '-c', `sequence.editor="${process.execPath}" "${pause}"`, 'rebase', '-q', '-i', '--rebase-merges', 'main'], wt);
      const record = recordOf(wt);
      expect(fs.readdirSync(path.join(record, 'refs', 'rewritten'))).toContain('side');

      expect(await run()).toMatchObject({ ok: true, folderNote: expect.stringContaining('an unfinished rebase') });
      cleanUpAndRestore(record);
      git([...identity, 'rebase', '--continue'], wt);
      expect(git(['log', '-1', '--format=%s'], wt)).toBe('merge side');
      expect(fs.readFileSync(path.join(wt, 'two.txt'), 'utf-8')).toBe('two');
    });

    it('leaves no record behind when the staged content is also in the files', async () => {
      write('draft.txt', 'draft\n');
      git(['add', 'draft.txt'], wt);

      expect(await run()).toMatchObject({ ok: true, folderNote: TRASHED });
      expect(registered()).toBe(false);
    });
  });

  it('is dropped, and the folder name free again, by the commands the message gives', async () => {
    stageOnly('AD');
    const { folderNote } = await deleteForce(project, ID);
    // Making an agent with that name says what is in the way.
    const { done } = await beginDurableCreation(project, { name: NAME, color: 'blue' });
    await expect(done).rejects.toThrow(/^Failed to create git worktree for "trashme": Git still has a record of a deleted folder with this name\. Choose another name, or put that folder back\. .* then run "git worktree prune"\.$/);
    expect(git(['worktree', 'list', '--porcelain'])).toContain('locked');
    fs.rmSync(wt, { recursive: true, force: true });

    const commands = [...folderNote!.matchAll(/"git ([^"]+)"/g)].map(([, command]) => command.split(' '));
    expect(commands).toEqual([['worktree', 'unlock', `.clubhouse/agents/${NAME}`], ['worktree', 'prune']]);
    for (const command of commands) git(command);

    expect(registered()).toBe(false);
    git(['worktree', 'add', '-q', '--detach', wt, 'main']);
  });

  it('can still be deleted by a person once the folder is put back', async () => {
    pauseRebase();
    await deleteForce(project, ID);
    fs.renameSync(trashed()!, wt);

    expect(await leftover()).toMatchObject({ ok: true });
    expect(fs.existsSync(wt)).toBe(false);
    expect(registered()).toBe(false);
  });

  it('is not left locked when the Trash refuses', async () => {
    stageOnly('AD');
    trash.works = false;

    expect(await deleteForce(project, ID)).toMatchObject({ ok: true, folderNote: LEFT_IN_PLACE });
    expect(fs.existsSync(path.join(recordOf(wt), 'locked'))).toBe(false);
    expect(git(['show', ':only.txt'], wt)).toBe('staged only');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('stops the delete when its record can\'t be locked', async () => {
    stageOnly('AD');
    const record = recordOf(wt);
    fs.chmodSync(record, 0o555);
    try {
      expect(await deleteForce(project, ID)).toMatchObject({ ok: false, message: expect.stringContaining("couldn't lock Git's record") });
    } finally {
      fs.chmodSync(record, 0o755);
    }
    expect(git(['show', ':only.txt'], wt)).toBe('staged only');
    expect(await agentRow()).toBeDefined();
  });

  it('is named with the helper when helpers are deleted with their orchestrator', async () => {
    stageOnly('AD');
    const parent = { id: 'durable_parent', name: 'parent', color: 'blue', createdAt: '2026-12-05T00:00:00.000Z' };
    fs.writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([parent, await agentRow()], null, 2));
    clearAgentConfigCache();

    const { ok, folderNotes } = await resolveHelpersForDelete(project, 'durable_parent', 'dispose', { force: true });

    expect({ ok, folderNotes }).toEqual({ ok: true, folderNotes: expect.stringContaining(`${NAME}: ${TRASHED} Git's record of it holds staged changes`) });
  });

  it('is reported, and stops a disposal without force', async () => {
    pauseRebase();

    expect(await getWorktreeStatus(project, ID)).toMatchObject({ uncommittedFiles: [], unfinished: 'rebase' });
    expect(await getDisposeChecks(project, ID)).toMatchObject({ dirty: 0, unfinished: 'rebase' });
    expect(await disposeHelper(project, ID)).toMatchObject({ ok: false, checks: { unfinished: 'rebase' } });
    expect(fs.existsSync(wt)).toBe(true);
    expect(await agentRow()).toBeDefined();
  });

  it('goes to the Trash with the folder when a person confirmed, so the name can be used again', async () => {
    pauseRebase();
    const record = recordOf(wt);

    expect(await person()).toMatchObject({ ok: true });

    // They chose to delete unsaved work, so no branch holds on to it.
    expect(git(['branch', '--list', 'clubhouse-kept*'])).toBe('');
    const moved = fs.readdirSync(trash.dir).map(item => path.join(trash.dir, item, path.basename(record), 'rebase-merge', 'autostash'));
    expect(moved.some(fs.existsSync)).toBe(true);
    expect(registered()).toBe(false);
    git(['worktree', 'add', '-q', '--detach', wt, 'main']);
  });
});

describe('a commit that only a ref of the worktree itself names', () => {
  it.each([['no person', () => disposeHelper(project, ID)], ['a person', () => person()]] as const)('gets a branch when %s confirmed', async (_who, run) => {
    const tree = git(['rev-parse', 'main^{tree}']);
    const kept = git([...identity, 'commit-tree', '-p', 'main', '-m', 'set apart', tree]);
    git(['update-ref', 'refs/worktree/apart', kept], wt);

    expect(await run()).toMatchObject({ ok: true, message: expect.stringContaining(`A commit that only its Git record named is kept on the branch ${keptName(kept)}.`) });
    expect(git(['rev-parse', keptName(kept)])).toBe(kept);
  });
});

describe('another Git worktree of the project inside the folder', () => {
  const INSIDE = '.clubhouse/tmp';
  let nested: string;
  let record: string;
  const deletes = [
    ['an agent is deleted', () => deleteForce(project, ID)],
    ['a helper is disposed with force', () => disposeHelper(project, ID, { force: true })],
    ['a person deletes', () => person()],
    ['a leftover folder is deleted', () => leftover()],
  ] as const;
  const left = (holds: string) => `Git's record of the worktree inside it, ${INSIDE}, holds ${holds}, so that record was left in the project and locked.`;
  const isLocked = () => fs.existsSync(path.join(record, 'locked'));

  function add(inside = INSIDE) {
    nested = path.join(wt, inside);
    git(['worktree', 'add', '-q', '--detach', inside, 'main'], wt);
    record = recordOf(nested);
    // It is in a place Git ignores, so nothing about it shows here.
    expect(git(['status', '--porcelain'], wt)).toBe('');
  }
  const put = (name: string, content: string) => fs.writeFileSync(path.join(nested, name), content);
  function stage() {
    put('only.txt', 'staged only\n');
    git(['add', 'only.txt'], nested);
    fs.rmSync(path.join(nested, 'only.txt'));
  }
  function pauseRebase() {
    commitOnNoBranch(nested, 'work');
    put('README.md', 'set aside\n');
    expect(() => git([...identity, '-c', 'sequence.editor=true', 'rebase', '--autostash', '-i', '--exec', 'false', 'HEAD~1'], nested)).toThrow();
    expect(git(['status', '--porcelain'], nested)).toBe('');
  }

  it.each([
    ['a commit on no branch', () => { commitOnNoBranch(nested); }, { dirty: 0, unpushed: 1 }],
    ['an uncommitted file', () => put('new.txt', 'new'), { dirty: 1, unpushed: 0 }],
    ['staged changes', stage, { dirty: 1, unpushed: 0 }],
    ['an unfinished rebase', pauseRebase, { dirty: 0, unpushed: 1, unfinished: 'rebase' }],
  ] as const)('stops a disposal without force, and is reported, when it has %s', async (_what, make, work) => {
    add();
    make();

    expect(await getDisposeChecks(project, ID)).toMatchObject({ ...work, nested: [{ path: INSIDE, ...work }] });
    expect(await getWorktreeStatus(project, ID)).toMatchObject({ uncommittedFiles: [], unpushedCommits: [], nested: [{ path: INSIDE, ...work }] });
    expect(await disposeHelper(project, ID)).toMatchObject({ ok: false, message: expect.stringContaining(`including in ${INSIDE}`) });
    expect(fs.existsSync(nested)).toBe(true);
    expect(await agentRow()).toBeDefined();
  });

  it.each([
    ['nothing in it', () => {}],
    ['only commits on a branch', () => { git(['checkout', '-q', '-b', 'feature'], nested); commitOnBranch(); }],
  ] as const)('does not stop a disposal with %s', async (_what, make) => {
    add();
    make();

    expect(await getWorktreeStatus(project, ID)).not.toHaveProperty('nested');
    expect(await disposeHelper(project, ID)).toMatchObject({ ok: true, folderNote: TRASHED });
    expect(isLocked()).toBe(false);
    expect(git(['branch', '--list', 'clubhouse-kept*'])).toBe('');
  });
  function commitOnBranch() {
    put('feature.txt', 'feature');
    git(['add', '.'], nested);
    git([...identity, 'commit', '-qm', 'feature'], nested);
  }

  describe.each(deletes)('when %s', (_when, run) => {
    it('keeps its commit on a branch, through Git\'s cleanup', async () => {
      add();
      const head = commitOnNoBranch(nested);

      const result = await run();

      expect(result.ok).toBe(true);
      expect(result.message).toContain(`A commit of the Git worktree inside it, ${INSIDE}, was on no branch. It and its history are kept on the branch ${keptName(head)}.`);
      cleanUpAndRestore(record);
      expect(git(['show', `${keptName(head)}:loose.txt`])).toBe('loose');
    });

    it('keeps its staged changes, through Git\'s cleanup', async () => {
      add();
      stage();

      const result = await run();

      expect(result.message).toContain(left('staged changes'));
      cleanUpAndRestore(record);
      expect(git(['show', ':only.txt'], nested)).toBe('staged only');
    });

    it('keeps its unfinished rebase, through Git\'s cleanup', async () => {
      add();
      pauseRebase();

      const result = await run();

      expect(result.message).toContain(left('an unfinished rebase'));
      cleanUpAndRestore(record);
      git(['rebase', '--abort'], nested);
      expect(fs.readFileSync(path.join(nested, 'README.md'), 'utf-8')).toBe('set aside\n');
      expect(git(['log', '-1', '--format=%s'], nested)).toBe('work');
    });

    it('keeps what it gains between the last check and the move', async () => {
      add();
      let head = '';
      trash.before = () => { head = commitOnNoBranch(nested); stage(); };

      const result = await run();

      expect(result.message).toContain(keptName(head));
      expect(result.message).toContain(left('staged changes'));
      cleanUpAndRestore(record);
      expect(git(['show', ':only.txt'], nested)).toBe('staged only');
    });

    it('keeps the commit of one made between the last check and the move', async () => {
      let head = '';
      trash.before = () => { add(); head = commitOnNoBranch(nested); };

      expect((await run()).message).toContain(keptName(head));
      expect(git(['rev-parse', keptName(head)])).toBe(head);
    });
  });

  it('is shown to a person after the dialog closes', async () => {
    add();
    stage();
    const result = await person();
    expect(result.notice).toContain(left('staged changes'));
  });

  it('gives commands that drop its record', async () => {
    add();
    stage();
    const { folderNote } = await deleteForce(project, ID);
    const commands = [...folderNote!.matchAll(/"git ([^"]+)"/g)].map(([, command]) => command.split(' '));
    expect(commands).toEqual([['worktree', 'unlock', `.clubhouse/agents/${NAME}/${INSIDE}`], ['worktree', 'prune']]);
    for (const command of commands) git(command);
    expect(fs.existsSync(record)).toBe(false);
  });

  it('never puts an unusual folder name in a command to run', async () => {
    add(".clubhouse/it's; here");
    stage();
    const { folderNote } = await deleteForce(project, ID);
    expect(folderNote).toContain('the worktree inside it, ".clubhouse/it\'s; here", holds staged changes');
    expect(folderNote).toContain('run "git worktree unlock" with its folder and then "git worktree prune"');
  });

  it('is left as it was when the Trash refuses, also when someone had locked it', async () => {
    add();
    stage();
    trash.works = false;
    expect(await deleteForce(project, ID)).toMatchObject({ ok: true, folderNote: LEFT_IN_PLACE });
    expect(isLocked()).toBe(false);

    git(['worktree', 'lock', '--reason', 'mine', nested]);
    expect(await leftover()).toMatchObject({ ok: false, trashFailed: true });
    expect(fs.readFileSync(path.join(record, 'locked'), 'utf-8').trim()).toBe('mine');
  });

  it('keeps only its commits when a person has the folder erased', async () => {
    add();
    const head = commitOnNoBranch(nested);
    stage();
    const result = await person(true);
    expect(result).toMatchObject({ ok: true, message: expect.stringContaining(keptName(head)) });
    expect(result.message).not.toContain('left in the project');
    expect(isLocked()).toBe(false);
    expect(fs.existsSync(wt)).toBe(false);
  });

  describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('with a record that can\'t be locked', () => {
    beforeEach(() => { add(); stage(); fs.chmodSync(record, 0o555); });
    afterEach(() => fs.chmodSync(record, 0o755));

    it('stops a delete no person confirmed', async () => {
      expect(await deleteForce(project, ID)).toMatchObject({ ok: false, message: expect.stringContaining("couldn't lock Git's record") });
      expect(fs.existsSync(nested)).toBe(true);
    });

    it('does not stop a person, and says that Git can drop the work', async () => {
      const result = await person();
      expect(result).toMatchObject({ ok: true, notice: expect.stringContaining("left in the project, but Clubhouse couldn't lock it, so Git can drop it later") });
      expect(fs.existsSync(wt)).toBe(false);
    });
  });

  it('counts only what its own record holds once another repository is in its place', async () => {
    add();
    const head = commitOnNoBranch(nested);
    fs.rmSync(nested, { recursive: true, force: true });
    git(['init', '-q', nested]);
    put('theirs.txt', 'theirs');

    expect(await getDisposeChecks(project, ID)).toMatchObject({ dirty: 0, unpushed: 1 });
    expect((await deleteForce(project, ID)).message).toContain(keptName(head));
  });

  it('is found when Git records its folder by another path', async () => {
    add();
    const head = commitOnNoBranch(nested);
    const linked = path.join(root, 'linked');
    fs.symlinkSync(project, linked, 'junction');
    fs.writeFileSync(path.join(record, 'gitdir'), `${path.join(linked, path.relative(project, nested), '.git')}\n`);

    expect((await deleteForce(project, ID)).message).toContain(keptName(head));
  });
});
