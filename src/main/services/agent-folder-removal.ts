/**
 * Removing an agent folder by moving it whole to the Trash, so nothing needs to be listed or measured first and
 * late edits can be restored. A delete a person confirmed always moves the folder. Any other removal moves it
 * when Git would otherwise be forced to erase uncommitted files.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { lstatSync, realpathSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { shell } from 'electron';
import type { DeleteResult } from '../../shared/types';
import { FolderInspectionRefusal } from './agent-errors';
import { execGitFileAsync } from './agent-git';
import { agentsDir } from './agent-worktree-plan';
import { uncommittedChanges } from './clubhouse-owned-files';
import { findGitCommonDir } from './git-repo';
import { appLog } from './log-service';

export interface FolderRemoval {
  /** A person saw the unsaved work, or was told it couldn't be listed, and confirmed deleting it all. */
  person?: {
    /** The one agent they confirmed. Others removed along with it are handled as with no person. */
    agentId: string;
    /** Erase the folder, after the Trash would not take it. */
    erase?: true;
  };
  /** What happened to the folder, for the result's message. */
  note?: string;
  /** The folder is still on disk after its agent is gone. */
  kept?: true;
}

export const folderRemoval = new AsyncLocalStorage<FolderRemoval>();

export const TRASHED_UNSAVED = 'Its folder had uncommitted files, so it was moved to the Trash.';
export const LEFT_IN_PLACE = "Its folder couldn't be moved to the Trash, so it was kept. Delete it in Clubhouse under Project Settings > Agent folders.";
export const LINK_ONLY = 'Its folder was a link, so only the link was removed. What it pointed to was not touched, and the branch was kept.';

export function noteFolder(note: string, kept?: true): void {
  const removal = folderRemoval.getStore();
  if (removal) Object.assign(removal, { note }, kept && { kept });
}

/** Run a delete and report what it noted about the folder. */
export async function withFolderNote<T>(run: () => Promise<T>): Promise<{ result: T; note?: string; kept?: true }> {
  const removal = folderRemoval.getStore() ?? {};
  const result = await folderRemoval.run(removal, run);
  return { result, note: removal.note, kept: removal.kept };
}

export const TRASH_FAILED = "Clubhouse couldn't move this folder to the Trash, so it was not deleted.";
const ERASE_FAILED = "Clubhouse couldn't delete all of this folder. Some files may already be gone.";
const OUTSIDE = "This folder is not directly inside the project's agent folders, so Clubhouse won't delete it. Choose Leave files to keep it.";

/** The folder was left in place because the Trash, or the permanent delete, failed. */
export class TrashFailedError extends FolderInspectionRefusal {}

export function isFolderLink(folder: string): boolean {
  try {
    return lstatSync(folder).isSymbolicLink();
  } catch {
    // telemetry-exempt: a folder that can't be read is not reported as a link.
    return false;
  }
}

/** Where an agent's folder must sit: directly inside `within`, which is under `root`, with no link below `root`. */
export interface FolderHome { root: string; within: string }

export const projectFolderHome = (projectPath: string): FolderHome => ({ root: projectPath, within: agentsDir(path.resolve(projectPath)) });

function ownAgentFolder({ root, within }: FolderHome, folder: string): string {
  try {
    const parent = path.join(realpathSync.native(root), path.relative(path.resolve(root), within));
    if (folder === path.resolve(folder) && realpathSync.native(path.dirname(folder)) === parent) {
      return path.join(parent, path.basename(folder));
    }
  } catch {
    // telemetry-exempt: filesystem errors name paths; the fixed refusal is thrown below.
  }
  throw new FolderInspectionRefusal(OUTSIDE);
}

/**
 * Whether a forced Git removal would erase something for good: uncommitted files, or submodule repositories in
 * Git's record. When Git can't say, it counts as yes.
 */
export async function holdsUnsaved(worktreePath: string): Promise<boolean> {
  try {
    if ((await uncommittedChanges(worktreePath)).length) return true;
    const record = (await execGitFileAsync(['rev-parse', '--absolute-git-dir'], worktreePath)).trim();
    return await hasEntries(path.join(record, 'modules'));
  } catch {
    // telemetry-exempt: the folder is moved to the Trash instead, which loses nothing.
    return true;
  }
}

async function hasEntries(dir: string): Promise<boolean> {
  try {
    return !!(await fsp.readdir(dir))?.length;
  } catch (error) {
    // telemetry-exempt: no such folder is the usual answer.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

const KEEP_FAILED = "Clubhouse couldn't keep this folder's checked-out commit, which is on no branch, so it was not deleted.";
const NO_RECORD = "Clubhouse couldn't find Git's record of this folder, so it couldn't make sure its commits are kept. It was not deleted.";

export const keptCommitsNote = (branch: string | undefined) =>
  branch ? ` The checked-out commit was on no branch. It and its history are kept on the branch ${branch}.` : '';

const KEPT_REF = /^refs\/heads\/clubhouse-kept[/-]/;

/**
 * Removing a worktree drops the only hold on a commit checked out with no branch. Put a branch on it first, and
 * return the branch's name, also when an earlier try made it. Earlier commits that only the reflog remembers are
 * not covered. Throws, so nothing is removed, when the commit can't be kept.
 */
async function keepLooseCommits(gitRoot: string, recordDir: string): Promise<string | undefined> {
  const read = (...args: string[]) => execGitFileAsync(['--git-dir', recordDir, ...args], gitRoot)
    .then(out => out.trim(), (): undefined => undefined);
  if (await read('symbolic-ref', '--quiet', 'HEAD')) return;
  const head = await read('rev-parse', '--quiet', '--verify', 'HEAD^{commit}');
  if (!head) return;
  const holders = await read('for-each-ref', `--contains=${head}`, '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags');
  if (holders) {
    const refs = holders.split('\n');
    return refs.every(ref => KEPT_REF.test(ref)) ? refs[0].slice('refs/heads/'.length) : undefined;
  }
  const id = head.slice(0, 12);
  // The second pair is for a repository with a branch named just `clubhouse-kept`.
  for (const branch of [`clubhouse-kept/${id}`, `clubhouse-kept/${id}-2`, `clubhouse-kept-${id}`, `clubhouse-kept-${id}-2`]) {
    try {
      // The empty old value makes Git refuse a name that is taken.
      await execGitFileAsync(['update-ref', `refs/heads/${branch}`, head, ''], gitRoot);
      return branch;
    } catch {
      // telemetry-exempt: the next name is tried, and the refusal below says what happened.
    }
  }
  throw new FolderInspectionRefusal(KEEP_FAILED);
}

interface GitRecord { dir: string; checkout: string }

/** Git's record of the worktree at one of `folders`, matched by where it points, not by the folder's `.git` file. */
async function gitRecordOf(gitRoot: string, folders: string[]): Promise<GitRecord | undefined> {
  // From the folder itself: a GIT_DIR Clubhouse was started with must not pick the repository.
  const common = await findGitCommonDir(gitRoot, true);
  if (!common) return;
  const records = path.join(common, 'worktrees');
  // Git records real paths, and a project can be opened through a link.
  const wanted = new Set(folders.flatMap(folder => [folder, realPath(folder)]));
  for (const name of await fsp.readdir(records).catch(() => [] as string[])) {
    const dir = path.join(records, name);
    const back = (await fsp.readFile(path.join(dir, 'gitdir'), 'utf8').catch(() => '')).replace(/\r?\n$/, '');
    if (!back) continue;
    const checkout = path.dirname(path.resolve(dir, back));
    if (wanted.has(checkout) || wanted.has(realPath(checkout))) return { dir, checkout };
  }
}

function realPath(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    // telemetry-exempt: a path that isn't there is compared as written.
    return file;
  }
}

/** The record a folder's `.git` file names, for one Git no longer ties to the folder. Only ever read. */
async function namedRecord(folder: string): Promise<string | undefined> {
  const pointer = /^gitdir: (.+?)\r?\n?$/.exec(await fsp.readFile(path.join(folder, '.git'), 'utf8').catch(() => ''))?.[1];
  const dir = pointer && path.resolve(folder, pointer);
  return dir && path.basename(path.dirname(dir)) === 'worktrees' && lstatSync(path.join(dir, 'HEAD'), { throwIfNoEntry: false })
    ? dir : undefined;
}

/** Drop Git's record of a folder that is gone. A failure leaves it for `git worktree prune`, and the branch stays. */
async function clearGitRecord(gitRoot: string, record: GitRecord, permanent: boolean): Promise<boolean> {
  try {
    // A submodule's repository lives in the record, with any commits only it has.
    if (!permanent && lstatSync(path.join(record.dir, 'modules'), { throwIfNoEntry: false })) {
      await shell.trashItem(record.dir);
      return true;
    }
    if (lstatSync(path.join(record.dir, 'locked'), { throwIfNoEntry: false })) {
      await execGitFileAsync(['worktree', 'unlock', '--', record.checkout], gitRoot);
    }
    // No --force: should the folder be back, Git still refuses to remove one with changes.
    await execGitFileAsync(['worktree', 'remove', '--', record.checkout], gitRoot);
    return true;
  } catch {
    // telemetry-exempt: Git's text names paths; logged in fixed words.
    appLog('core:agent-config', 'warn', 'Could not clear the Git record of a deleted agent folder');
    return false;
  }
}

/** `keepLooseCommits` for a worktree Git is about to remove itself. */
export async function keepCommitsIn(gitRoot: string, folder: string): Promise<string | undefined> {
  const record = await gitRecordOf(gitRoot, [folder]);
  if (!record) throw new FolderInspectionRefusal(NO_RECORD);
  return keepLooseCommits(gitRoot, record.dir);
}

/**
 * Move an agent folder to the Trash, or erase it with `permanent`, then clear Git's record of it. A link in the
 * folder's place is removed by itself: what it points to, and the record, are left alone.
 * `authorize` runs with no wait before the removal.
 */
export async function removeAgentFolder(
  gitRoot: string, folder: string, { home, permanent, authorize }: { home: FolderHome; permanent: boolean; authorize: () => void },
): Promise<{ link: boolean; worktree: boolean; keptBranch?: string }> {
  const target = ownAgentFolder(home, folder);
  if (isFolderLink(target)) {
    authorize();
    await fsp.unlink(target);
    return { link: true, worktree: false };
  }
  const record = await gitRecordOf(gitRoot, [folder, target]);
  const holder = record?.dir ?? await namedRecord(target);
  const keptBranch = holder && await keepLooseCommits(gitRoot, holder);
  authorize();
  const failed = () => new TrashFailedError(permanent ? ERASE_FAILED : TRASH_FAILED);
  try {
    // Neither call follows a link inside the folder.
    if (permanent) await fsp.rm(target, { recursive: true, force: true });
    else await shell.trashItem(target);
  } catch {
    // telemetry-exempt: the error names the folder; the refusal says what happened.
    throw failed();
  }
  if (lstatSync(target, { throwIfNoEntry: false })) throw failed();
  if (record) await clearGitRecord(gitRoot, record, permanent);
  return { link: false, worktree: !!record, ...(keptBranch && { keptBranch }) };
}

/** The newest change anywhere in a folder, without following links. `more` when not all of it was looked at. */
export async function lastChanged(folder: string, limit = 20_000, until = Date.now() + 2000): Promise<{ changed?: number; more?: true }> {
  let changed: number | undefined;
  let seen = 0;
  const waiting = [folder];
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    if (++seen > limit || Date.now() > until) return { changed, more: true };
    try {
      const stat = await fsp.lstat(next);
      changed = Math.max(changed ?? 0, stat.mtimeMs);
      if (stat.isDirectory()) waiting.push(...(await fsp.readdir(next)).map(name => path.join(next, name)));
    } catch {
      // telemetry-exempt: an unreadable item only leaves the date incomplete.
      return { changed, more: true };
    }
  }
  return { changed };
}

const UNCHECKED = "Clubhouse couldn't check which folders belong to agents, so nothing was deleted. Try again.";
const IN_USE = 'This folder belongs to an agent, so it was not deleted. Delete the agent instead.';

const fileIdentity = async (file: string) => {
  const stat = await fsp.stat(file, { bigint: true }).catch((): null => null);
  return stat && `${stat.dev}:${stat.ino}`;
};

/** Delete, for a person, a folder in the project's agent storage that no agent uses. Its branch is kept. */
export async function deleteLeftoverFolder(
  projectPath: string, name: string, permanent: boolean, trackedPaths: () => Promise<ReadonlySet<string> | null>,
): Promise<DeleteResult> {
  if (!name || name === '.' || name === '..' || name !== path.basename(name)) return { ok: false, message: OUTSIDE };
  const home = projectFolderHome(projectPath);
  const folder = path.join(home.within, name);
  const found = lstatSync(folder, { throwIfNoEntry: false });
  if (!found) return { ok: true, message: 'That folder is already gone.' };
  if (!found.isDirectory() && !found.isSymbolicLink()) return { ok: false, message: OUTSIDE };
  const tracked = await trackedPaths();
  if (!tracked) return { ok: false, message: UNCHECKED };
  // Compared by identity too: another spelling of the same folder must not pass.
  const identity = found.isSymbolicLink() ? null : await fileIdentity(folder);
  for (const other of tracked) {
    if (other === folder || other.startsWith(folder + path.sep) || (identity && await fileIdentity(other) === identity)) {
      return { ok: false, message: IN_USE };
    }
  }
  try {
    const { link, keptBranch } = await removeAgentFolder(projectPath, folder, { home, permanent, authorize: () => {} });
    if (link) return { ok: true, message: 'That was a link, so only the link was removed. What it pointed to was not touched.' };
    const done = permanent ? 'The folder was permanently deleted.' : 'The folder is in the Trash.';
    return { ok: true, message: `${done}${keptCommitsNote(keptBranch)}` };
  } catch (error) {
    if (!(error instanceof FolderInspectionRefusal)) throw error;
    return { ok: false, message: error.message, ...(error instanceof TrashFailedError && { trashFailed: true as const }) };
  }
}
