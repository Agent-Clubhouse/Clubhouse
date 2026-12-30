/**
 * Removing an agent folder by moving it whole to the Trash, so nothing needs to be listed or measured first and
 * late edits can be restored.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { lstatSync, realpathSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { shell } from 'electron';
import { FolderInspectionRefusal } from './agent-errors';
import { execGitFileAsync } from './agent-git';
import { agentsDir } from './agent-worktree-plan';
import { findGitCommonDir } from './git-repo';
import { appLog } from './log-service';

export interface FolderRemoval {
  /** A person saw the unsaved work, or was told it couldn't be listed, and confirmed deleting it all. */
  person?: { /** The agent whose folder is erased, after the Trash would not take it. */ eraseAgentId?: string };
  /** What happened to the folder, for the result's message. */
  note?: string;
}

export const folderRemoval = new AsyncLocalStorage<FolderRemoval>();

export const LINK_ONLY = 'Its folder was a link, so only the link was removed. What it pointed to was not touched, and the branch was kept.';

export function noteFolder(note: string): void {
  const removal = folderRemoval.getStore();
  if (removal) removal.note = note;
}

/** Run a delete and report what it noted about the folder. */
export async function withFolderNote<T>(run: () => Promise<T>): Promise<{ result: T; note?: string }> {
  const removal = folderRemoval.getStore() ?? {};
  const result = await folderRemoval.run(removal, run);
  return { result, note: removal.note };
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

interface GitRecord { dir: string; checkout: string }

/** Git's record of the worktree at one of `folders`, matched by where it points, not by the folder's `.git` file. */
async function gitRecordOf(gitRoot: string, folders: string[]): Promise<GitRecord | undefined> {
  const common = await findGitCommonDir(gitRoot);
  if (!common) return;
  const records = path.join(common, 'worktrees');
  const wanted = new Set(folders.map(folder => path.join(folder, '.git')));
  for (const name of await fsp.readdir(records).catch(() => [] as string[])) {
    const dir = path.join(records, name);
    const back = (await fsp.readFile(path.join(dir, 'gitdir'), 'utf8').catch(() => '')).replace(/\r?\n$/, '');
    if (back && wanted.has(path.resolve(dir, back))) return { dir, checkout: path.dirname(path.resolve(dir, back)) };
  }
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

/**
 * Move an agent folder to the Trash, or erase it with `permanent`, then clear Git's record of it. A link in the
 * folder's place is removed by itself: what it points to, and the record, are left alone.
 * `authorize` runs with no wait before the removal.
 */
export async function removeAgentFolder(
  gitRoot: string, folder: string, { home, permanent, authorize }: { home: FolderHome; permanent: boolean; authorize: () => void },
): Promise<{ link: boolean; worktree: boolean }> {
  const target = ownAgentFolder(home, folder);
  if (isFolderLink(target)) {
    authorize();
    await fsp.unlink(target);
    return { link: true, worktree: false };
  }
  const record = await gitRecordOf(gitRoot, [folder, target]);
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
  return { link: false, worktree: !!record };
}
