/**
 * Removing an agent folder by moving it whole to the Trash, so nothing needs to be listed or measured first and
 * a file saved at any moment before the move can be restored. Only a person can have a folder erased instead.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { lstatSync, realpathSync, unlinkSync, writeFileSync, type Dirent } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { shell } from 'electron';
import type { DeleteResult } from '../../shared/types';
import { sameExactFileIdentity } from '../util/exact-file-identity';
import { FolderInspectionRefusal } from './agent-errors';
import { claimedGitDir, isNetworkPath } from './agent-folder-review';
import { assertAgentMutationAuthority, execGitFileAsync } from './agent-git';
import { agentsDir } from './agent-worktree-plan';
import { uncommittedChanges } from './clubhouse-owned-files';
import { findGitCommonDir } from './git-repo';
import { appLog } from './log-service';
import { readOnlyWorktreeFile } from './read-only-worktree-file';
import { unfinishedGitOperation, unfinishedInRecord } from './unfinished-git-operation';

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
  /** The note, when it says something to act on: a folder or Git record left behind, or a commit that may be lost. */
  notice?: string;
}

export const folderRemoval = new AsyncLocalStorage<FolderRemoval>();

export const TRASHED = 'Its folder is in the Trash.';
export const LEFT_IN_PLACE = "Its folder couldn't be moved to the Trash, so it was kept. Delete it in Clubhouse under Project Settings > Agent folders.";
export const LINK_ONLY = 'Its folder was a link, so only the link was removed. What it pointed to was not touched, and the branch was kept.';

export function noteFolder(note: string, { kept, act }: { kept?: true; act?: boolean } = {}): void {
  const removal = folderRemoval.getStore();
  if (removal) Object.assign(removal, { note }, kept && { kept }, (kept || act) && { notice: note });
}

/** Run a delete and report what it noted about the folder. */
export async function withFolderNote<T>(run: () => Promise<T>): Promise<{ result: T } & Omit<FolderRemoval, 'person'>> {
  const removal = folderRemoval.getStore() ?? {};
  const result = await folderRemoval.run(removal, run);
  return { result, note: removal.note, kept: removal.kept, notice: removal.notice };
}

export const TRASH_FAILED = "Clubhouse couldn't move this folder to the Trash, so it was not deleted.";
const ERASE_FAILED = "Clubhouse couldn't delete all of this folder. Some files may already be gone.";
export const REAPPEARED = 'The agent folder is in the Trash, but something new is at its path. Review it before retrying, or choose Leave files.';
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
 * Whether the worktree has work no commit holds: uncommitted files, an unfinished Git operation, or submodule
 * repositories in Git's record. When Git can't say, it counts as yes.
 */
export async function holdsUnsaved(worktreePath: string): Promise<boolean> {
  try {
    if ((await uncommittedChanges(worktreePath)).length || unfinishedGitOperation(worktreePath)) return true;
    const record = (await execGitFileAsync(['rev-parse', '--absolute-git-dir'], worktreePath)).trim();
    return await hasEntries(path.join(record, 'modules'));
  } catch {
    // telemetry-exempt: the delete is refused, which loses nothing.
    return true;
  }
}

/** Whether staged content differs from the file on disk, so only Git's record has it. When Git can't say, yes. */
async function onlyStaged(worktreePath: string): Promise<boolean> {
  try {
    // Two status letters: one for what is staged, one for how the file differs from that.
    return (await uncommittedChanges(worktreePath)).some(({ staged, status, hiddenByGit }) => staged && (status.length > 1 || !!hiddenByGit));
  } catch {
    // telemetry-exempt: the record is left in place, which loses nothing.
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

const KEEP_FAILED = "Clubhouse couldn't make sure this folder's commits are kept on a branch, so it was not deleted.";
const LOCK_FAILED = "Clubhouse couldn't lock Git's record of this folder, which has work that isn't in its files, so it was not deleted.";
const NO_RECORD = "Clubhouse couldn't find Git's record of this folder, so it couldn't make sure its commits are kept. It was not deleted.";
const SEVERAL_RECORDS = "Git has more than one record of this folder, so Clubhouse couldn't tell which commits are its own. It was not deleted.";

const keptCommitsNote = (branch: string | undefined) =>
  branch ? ` The checked-out commit was on no branch. It and its history are kept on the branch ${branch}.` : '';

const keptOperationNote = (branch: string) => ` Commits its unfinished Git operation needs, such as changes it set aside, are kept on the branch ${branch}.`;

const UNREAD_COMMIT = "Clubhouse couldn't read which commit it had checked out. Git's record of the folder was left in the project, but if that commit is on no branch, Git can drop it later.";
const unkeptCommit = (id: string) => `Its checked-out commit ${id} is on no branch, and Clubhouse couldn't put one on it. Git still has the commit, but can drop it later. To keep it, run "git branch <name> ${id}" in the project folder.`;
const UNLINKED = "Its Git link doesn't lead to a record in this project, so Clubhouse couldn't check it for commits that are on no branch.";

/** A checked-out commit that could not be kept, or not read. Stops a delete no person confirmed. */
class UnkeptCommitError extends FolderInspectionRefusal {
  constructor(readonly warning: string) { super(KEEP_FAILED); }
}

const KEPT_REF = /^refs\/heads\/clubhouse-kept[/-]/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Everything asked here is on disk, so Git never has to fetch. */
const OFFLINE = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };
const PLAIN_GIT = ['-c', 'core.hooksPath=/dev/null', '--no-replace-objects'];

/**
 * Removing a worktree drops the only hold on a commit checked out with no branch. Put a branch on it first, and
 * return the branch's name, also when an earlier try made it. Earlier commits that only the reflog remembers are
 * not covered. Throws when the commit can't be kept. The project's own repository is asked, by the record's name,
 * so nothing in the folder or the record chooses what Git reads.
 */
async function keepLooseCommits(gitRoot: string, recordId: string): Promise<string | undefined> {
  const recordHead = `worktrees/${recordId}/HEAD`;
  if ((await readGit(gitRoot, 'symbolic-ref', '--quiet', recordHead))?.startsWith('refs/heads/')) return;
  const head = await readGit(gitRoot, 'rev-parse', '--quiet', '--verify', `${recordHead}^{commit}`);
  if (!head) throw new UnkeptCommitError(UNREAD_COMMIT);
  return keepCommit(gitRoot, head);
}

/** Where an unfinished operation names commits it still needs, first the changes it set aside. */
const OPERATION_COMMITS = [
  'rebase-merge/autostash', 'rebase-apply/autostash', 'MERGE_AUTOSTASH',
  'rebase-merge/orig-head', 'rebase-apply/orig-head', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
];

/**
 * The same for the commits an unfinished operation needs to go on. Git's cleanup drops those within weeks, changes set
 * aside among them, even while the record that names them is there.
 */
async function keepOperationCommits(gitRoot: string, record: GitRecord): Promise<string[]> {
  const branches: string[] = [];
  for (const file of OPERATION_COMMITS) {
    const named = await readOnlyWorktreeFile(path.dirname(record.dir), `${record.id}/${file}`, 4096);
    for (const id of named.state === 'ok' ? named.bytes.toString('utf8').split('\n') : []) {
      const commit = OBJECT_ID.test(id) && await readGit(gitRoot, 'rev-parse', '--quiet', '--verify', `${id}^{commit}`);
      // One that is already gone can't be kept, and is no reason to refuse.
      const branch = commit && await keepCommit(gitRoot, commit);
      if (branch) branches.push(branch);
    }
  }
  return branches;
}

const projectGit = (gitRoot: string, ...args: string[]) => execGitFileAsync([...PLAIN_GIT, ...args], gitRoot, undefined, undefined, OFFLINE);
const readGit = (gitRoot: string, ...args: string[]) => projectGit(gitRoot, ...args).then(out => out.trim(), (): undefined => undefined);

/** Put a branch on a commit that no ref holds. Returns that branch, also when an earlier try made it. */
async function keepCommit(gitRoot: string, head: string): Promise<string | undefined> {
  const holders = await readGit(gitRoot, 'for-each-ref', `--contains=${head}`, '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags');
  if (holders) {
    const refs = holders.split('\n');
    return refs.every(ref => KEPT_REF.test(ref)) ? refs[0].slice('refs/heads/'.length) : undefined;
  }
  const id = head.slice(0, 12);
  // The second pair is for a repository with a branch named just `clubhouse-kept`.
  for (const branch of [`clubhouse-kept/${id}`, `clubhouse-kept/${id}-2`, `clubhouse-kept-${id}`, `clubhouse-kept-${id}-2`]) {
    try {
      // The empty old value makes Git refuse a name that is taken.
      await projectGit(gitRoot, 'update-ref', `refs/heads/${branch}`, head, '');
      return branch;
    } catch {
      // telemetry-exempt: the next name is tried, and the error below says what happened.
    }
  }
  throw new UnkeptCommitError(unkeptCommit(id));
}

/** One of Git's records of this project's worktrees, by its folder name in `worktrees`. */
interface GitRecord { id: string; dir: string }

const resolved = (file: string) => fsp.realpath(file).catch(() => file);
const placeOf = (file: string) => fsp.lstat(file, { bigint: true }).catch((): undefined => undefined);

/** Where this project's Git keeps its worktree records. */
async function recordsFolder(gitRoot: string): Promise<string | undefined> {
  // From the folder itself: a GIT_DIR Clubhouse was started with must not pick the repository.
  const common = await findGitCommonDir(gitRoot, true);
  const records = common && path.join(common, 'worktrees');
  return records && await resolved(records) === records ? records : undefined;
}

/**
 * Git's records of the worktree at `folder`, matched by where they point: the ones that name exactly this path, or
 * else reach the same folder by another. Links are followed only above the folder. Another agent's folder may itself
 * be a link to this one, and its record is not this folder's.
 */
async function gitRecordsOf(records: string, folder: string): Promise<GitRecord[]> {
  const place = await placeOf(folder);
  const exact: GitRecord[] = [];
  const same: GitRecord[] = [];
  for (const entry of await fsp.readdir(records, { withFileTypes: true }).catch(() => [] as Dirent[])) {
    if (!entry.isDirectory()) continue;
    const record = { id: entry.name, dir: path.join(records, entry.name) };
    const back = await readOnlyWorktreeFile(records, `${entry.name}/gitdir`, 4096);
    const link = back.state === 'ok' && back.bytes.toString('utf8').trimEnd();
    if (!link) continue;
    // Git records an absolute path, or one relative to the record.
    const checkout = path.dirname(path.resolve(record.dir, link));
    if (checkout === folder) exact.push(record);
    else if (isNetworkPath(checkout)) continue;
    else if (sameExactFileIdentity(await placeOf(checkout), place)) same.push(record);
  }
  return exact.length ? exact : same;
}

/** The record a folder's `.git` file names, only when it really is one of this project's. */
async function namedRecord(records: string, folder: string): Promise<string | undefined> {
  const claimed = claimedGitDir(folder);
  if (!claimed || (isNetworkPath(claimed) && path.dirname(claimed) !== records)) return;
  const dir = await resolved(claimed);
  return path.dirname(dir) === records && (await placeOf(dir))?.isDirectory() ? path.basename(dir) : undefined;
}

/**
 * Drop exactly this record, once its folder is gone. Not with `git worktree remove`: it looks a path up through links,
 * so another agent's record can be the one that goes. A failure leaves it for `git worktree prune`.
 */
async function clearGitRecord(record: GitRecord, permanent: boolean): Promise<void> {
  try {
    assertAgentMutationAuthority();
    // A submodule's repository lives in the record, with any commits only it has. So does an unfinished operation.
    const holdsMore = lstatSync(path.join(record.dir, 'modules'), { throwIfNoEntry: false }) || unfinishedInRecord(record.dir);
    if (!permanent && holdsMore) await shell.trashItem(record.dir);
    else await fsp.rm(record.dir, { recursive: true, force: true });
  } catch {
    // telemetry-exempt: the error names paths; logged in fixed words.
    appLog('core:agent-config', 'warn', 'Could not clear the Git record of a deleted agent folder');
  }
}

/** Uncommitted work that only this record has, in words, or undefined. */
function workOnlyIn(record: GitRecord, staged: boolean): string | undefined {
  try {
    const operation = unfinishedInRecord(record.dir);
    if (operation) return `an unfinished ${operation}`;
  } catch {
    // telemetry-exempt: a record that can't be read is left in place.
    return 'state Clubhouse could not read';
  }
  return staged ? 'staged changes that are not in its files' : undefined;
}

const lockOf = (record: GitRecord) => path.join(record.dir, 'locked');

/**
 * Lock a record that has to outlive its folder. Without that, `git gc` drops it once its index is three months old,
 * which it can be already, and another agent's `git worktree prune` drops it at once.
 */
function lockRecord(record: GitRecord): boolean {
  try {
    writeFileSync(lockOf(record), 'Clubhouse moved this folder to the Trash. Unfinished work for it is kept here.\n', { flag: 'wx' });
    return true;
  } catch {
    // telemetry-exempt: the error names paths; logged in fixed words.
    appLog('core:agent-config', 'warn', 'Could not lock the Git record of an agent folder');
    return false;
  }
}

function unlockRecord(record: GitRecord): void {
  try {
    unlinkSync(lockOf(record));
  } catch {
    // telemetry-exempt: the error names paths; logged in fixed words.
    appLog('core:agent-config', 'warn', 'Could not unlock the Git record of an agent folder that was not deleted');
  }
}

/** `folder` is relative to the project. Git finds the record by it, also with the folder gone. */
const recordLeftNote = (work: string, folder: string) => ` Git's record of it holds ${work}, so that record was left in the project and locked. Put the folder back where it was to continue. `
  + `Until then, a new agent can't use the same folder name. To drop the record, and what only it holds, run "git worktree unlock ${folder}" and then "git worktree prune" in the project folder.`;

/**
 * Move an agent folder to the Trash, or erase it with `permanent`, then clear Git's record of it. A link in the
 * folder's place is removed by itself: what it points to, and the record, are left alone.
 * With `confirmed`, a commit that can't be kept is warned about and its record left in place, since a person's delete
 * must go through. Without it, that refuses the delete, and a record holding uncommitted work is left in place,
 * locked: Git drops staged content and changes a rebase set aside once no record names them.
 * `authorize` runs with no wait before the removal.
 */
export async function removeAgentFolder(
  gitRoot: string, folder: string,
  { home, permanent, confirmed, authorize }: { home: FolderHome; permanent: boolean; confirmed: boolean; authorize: () => void },
): Promise<{ link: boolean; worktree: boolean; keptNote: string; recordLeft?: true; commitWarning?: string }> {
  const target = ownAgentFolder(home, folder);
  if (isFolderLink(target)) {
    authorize();
    await fsp.unlink(target);
    return { link: true, worktree: false, keptNote: '' };
  }
  const records = await recordsFolder(gitRoot);
  const found = records ? await gitRecordsOf(records, target) : [];
  if (!confirmed && found.length !== 1) throw new FolderInspectionRefusal(found.length ? SEVERAL_RECORDS : NO_RECORD);
  const named = confirmed && records ? await namedRecord(records, target) : found[0]?.id;
  const only = confirmed ? undefined : found[0];
  const kept = new Set<string>();
  const keptForOperation = new Set<string>();
  const warnings = new Set<string>();
  const unkept = new Set<string>();
  const keepCommits = async (mustKeep: boolean) => {
    for (const id of new Set([...found.map(record => record.id), ...(named ? [named] : [])])) {
      try {
        const branch = await keepLooseCommits(gitRoot, id);
        if (branch) kept.add(branch);
        // Not after a person chose to delete unsaved work.
        for (const other of only ? await keepOperationCommits(gitRoot, only) : []) keptForOperation.add(other);
      } catch (error) {
        if (mustKeep || !(error instanceof UnkeptCommitError)) throw error;
        unkept.add(id);
        warnings.add(error.warning);
      }
    }
  };
  await keepCommits(!confirmed);
  const staged = !confirmed && await onlyStaged(target);
  const marker = await placeOf(path.join(target, '.git'));
  const moving = await placeOf(target);
  if (marker && !marker.isDirectory() && !named) warnings.add(UNLINKED);
  authorize();
  let work = only && workOnlyIn(only, staged);
  // Before the move: from the moment the folder is gone, Git may drop its record.
  if (only && work && !lockRecord(only)) throw new FolderInspectionRefusal(LOCK_FAILED);
  const failed = () => {
    if (only && work) unlockRecord(only);
    return new TrashFailedError(permanent ? ERASE_FAILED : TRASH_FAILED);
  };
  try {
    // Neither call follows a link inside the folder.
    if (permanent) await fsp.rm(target, { recursive: true, force: true });
    else await shell.trashItem(target);
  } catch {
    // telemetry-exempt: the error names the folder; the refusal says what happened.
    throw failed();
  }
  const left = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  // A program still at work can make the folder again at once. That is not a folder the Trash refused.
  if (left && sameExactFileIdentity(left, moving)) throw failed();
  // Again while the record still names it: a commit can have been made since.
  await keepCommits(false);
  if (only && !work) {
    work = unkept.size ? 'a commit that is on no branch' : workOnlyIn(only, false);
    if (work) lockRecord(only);
  }
  const recordNote = work ? recordLeftNote(work, path.relative(home.root, folder).split(path.sep).join('/')) : '';
  const keptNote = [...[...kept].map(keptCommitsNote), ...[...keptForOperation].filter(branch => !kept.has(branch)).map(keptOperationNote)].join('');
  if (left) throw new FolderInspectionRefusal(REAPPEARED + keptNote + recordNote);
  for (const record of work ? [] : found) {
    if (!unkept.has(record.id)) await clearGitRecord(record, permanent);
  }
  const commitWarning = [...warnings].join(' ');
  if (commitWarning) appLog('core:agent-config', 'warn', `Deleted an agent folder without making sure of its commits. ${commitWarning}`);
  return { link: false, worktree: found.length > 0, keptNote: keptNote + recordNote, ...(work && { recordLeft: true as const }), ...(commitWarning && { commitWarning }) };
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

/**
 * Delete, for a person, a folder in the project's agent storage that no agent uses. Its branch is kept.
 * `assertUnused` throws, to refuse, while something still runs in it.
 */
export async function deleteLeftoverFolder(
  projectPath: string, name: string, permanent: boolean, trackedPaths: () => Promise<ReadonlySet<string> | null>,
  assertUnused: (folder: string) => void,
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
  // What works behind a link is not affected by removing the link.
  const authorize = () => { if (!found.isSymbolicLink()) assertUnused(folder); };
  try {
    authorize();
    const { link, keptNote, commitWarning } = await removeAgentFolder(projectPath, folder, { home, permanent, confirmed: true, authorize });
    if (link) return { ok: true, message: 'That was a link, so only the link was removed. What it pointed to was not touched.' };
    const done = permanent ? 'The folder was permanently deleted.' : 'The folder is in the Trash.';
    return { ok: true, message: `${done}${keptNote}${commitWarning ? ` ${commitWarning}` : ''}` };
  } catch (error) {
    if (!(error instanceof FolderInspectionRefusal)) throw error;
    return { ok: false, message: error.message, ...(error instanceof TrashFailedError && { trashFailed: true as const }) };
  }
}
