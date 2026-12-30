import { agentFolderIdentity, agentFolderKind, pinAgentStorage, reviewPlainAgentFolder, plainFolderDisplayName, plainFolderReviewMessage, removeReviewedPlainAgentFolder, WORKTREE_CHANGED, type LinkedWorktreeWitness } from './agent-folder-review';
/**
 * An agent's worktree and branch: what deleting them would lose, and removing them. Nothing is removed once
 * another folder has taken the worktree's place, and only a branch Clubhouse made and nobody moved is deleted.
 * Import these from `agent-config.ts`.
 */
import { shell } from 'electron';
import {
  folderRemoval, holdsUnsaved, isFolderLink, keepCommitsIn, keptCommitsNote, LEFT_IN_PLACE, LINK_ONLY, noteFolder, projectFolderHome, removeAgentFolder, TRASHED_UNSAVED,
  TrashFailedError, type FolderHome, type FolderRemoval,
} from './agent-folder-removal';
import { FolderInspectionRefusal, GIT_REMOVAL_RECOVERY, hasUnverifiedHelperTarget, INTERRUPTED_HELPER_TARGET, TRASH_RECOVERY } from './agent-errors';
import { assertHandoffControlAuthority } from './handoff-control-authority';
import { assertRemoteManagementAuthority } from './remote-management-authority';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { DurableAgentConfig, WorktreeStatus, DeleteResult, GitStatusFile, GitLogEntry } from '../../shared/types';
import { appLog } from './log-service';
import { pathExists } from './fs-utils';
import { isInsideGitRepo } from './git-service';
import { stepUnderFlow } from '../telemetry/workspace';
import { uncommittedChanges, type UncommittedChange } from './clubhouse-owned-files';
import { assertSameWorktree, forgetDeliveredFiles, witnessWorktree, type WorktreeWitness } from './clubhouse-delivered-files';
import { commitsLostWith, probeGitWorkTree, SHA_PATTERN, workLostWith } from './agent-loss-checks';
import { existingScratchDirectory } from './agent-scratch';
import { scratchInUse } from './agent-scratch-cleanup';
import { isWithin } from './managed-agents/worktree-paths';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  assertDeleteReview, assertDeleteReviewCurrent, deleteReviewForceAllowed, hasDeleteReview, noteDeleteReviewEffect,
  noteDeleteReviewProgress,
} from './delete-review-guard';
import { checkDeleteReviewCheckout } from './delete-review-state';
import { ownsAgentBranch, execGitFileAsync } from './agent-git';
import { agentsDir, isInsideDispatcherHelpersDir } from './agent-worktree-plan';
import { orIfMissing } from '../util/missing-file';
import { peekDurableConfigs } from './agent-config-queries';
import { readOnlyWorktreeFile } from './read-only-worktree-file';
import { getBaseDirPath } from './base-dir';
import { getControllerHelperWorktreePath } from './dispatcher/dispatcher-paths';

/**
 * Delete an agent's branch if Clubhouse owns it (see ownsAgentBranch), and
 * only while it still points at its start commit or its tip is preserved in
 * its remote-tracking upstream, so work on it is never lost. The delete is
 * `git branch -D`, which refuses a branch that is checked out anywhere (a user may have checked out an agent's branch);
 * then the branch is kept. Records from before #2226 have no start commit and
 * use `git branch -d`, which also refuses unmerged work. A recorded start
 * commit that is not a full SHA is not trusted. Returns true when the branch
 * was deleted. Without an opt-in current fence this never throws; a retired
 * opt-in fence propagates so later membership writes cannot proceed.
 * A missing checkout also requires an explicit outcome for each Git operation.
 * If Git itself fails, leave the record in place so the user can retry.
 */
export async function deleteAgentBranch(
  projectPath: string,
  agent: Pick<DurableAgentConfig, 'id' | 'branch' | 'branchOwned' | 'branchStartSha' | 'worktreePath'>,
  report?: (outcome: NonNullable<DeleteResult['branch']>) => void,
  stillCurrent?: () => void,
  removal?: { missing: boolean; beforeDelete(): void },
): Promise<boolean> {
  const branch = agent.branch;
  const keep = (why: string, error?: unknown) => {
    appLog('core:agent-config', error ? 'warn' : 'info', `Kept the agent branch: ${why}`, {
      meta: { agentId: agent.id },
    });
    report?.({ status: 'kept', reason: why });
    return false;
  };
  if (!branch) return false;
  if (!ownsAgentBranch(agent)) return keep('Clubhouse did not create it');
  if (agent.branchStartSha !== undefined && !SHA_PATTERN.test(agent.branchStartSha)) return keep('its recorded start commit is not a commit id');
  let guardFailure: unknown, guardFailed = false;
  const check = (guard = stillCurrent) => {
    try { guard?.(); }
    catch (error) {
      guardFailure = error;
      guardFailed = true;
      report?.({ status: 'kept', reason: 'original authority changed before branch deletion' });
      throw error;
    }
  };
  try {
    if (agent.branchStartSha) {
      let tip = '';
      try {
        tip = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], projectPath)).trim();
      } catch {
        check();
        if (removal?.missing) throw new MissingWorktreeRefusal(missingBranchReview);
        if (stillCurrent) return keep('its recorded start commit could not be verified');
        // telemetry-exempt: a branch that no longer exists has nothing to delete.
        report?.({ status: 'removed' });
        return false;
      }
      check();
      if (tip.toLowerCase() !== agent.branchStartSha.toLowerCase()) {
        const read = async (args: string[]): Promise<string> => {
          try {
            return (await execGitFileAsync(['--no-replace-objects', ...args], projectPath)).trim();
          } finally {
            check();
          }
        };
        try {
          if (!SHA_PATTERN.test(tip)) {
            if (removal?.missing) throw new MissingWorktreeRefusal(missingBranchReview);
            return keep('its branch tip is not a commit id');
          }
          // Unlike rev-parse @{upstream}, for-each-ref distinguishes a successful
          // lookup without an upstream from a command that failed.
          let upstream: string;
          if (removal?.missing) {
            const ref = `refs/heads/${branch}`;
            const line = await read(['for-each-ref', '--format=%(refname)%00%(upstream)', ref]);
            const [found, value, extra] = line.split('\0');
            if (found !== ref || value === undefined || extra !== undefined || /[\r\n]/.test(line)) {
              throw new MissingWorktreeRefusal(missingBranchReview);
            }
            upstream = value;
          } else {
            upstream = await read(['rev-parse', '--symbolic-full-name', '--verify', '--quiet', '--end-of-options', `${branch}@{upstream}`]);
          }
          // Local (including self) upstreams do not prove the work was pushed.
          if (!upstream.startsWith('refs/remotes/')) return keep('it has moved since the agent was created');
          const remoteTip = await read(['rev-parse', '--verify', '--quiet', `${upstream}^{commit}`]);
          if (!SHA_PATTERN.test(remoteTip)) {
            if (removal?.missing) throw new MissingWorktreeRefusal(missingBranchReview);
            return keep('its upstream commit could not be verified');
          }
          try {
            await read(['merge-base', '--is-ancestor', tip, remoteTip]);
          } catch (error) {
            // telemetry-exempt: exit 1 answers the ancestry question. Other failures are not evidence.
            if (!guardFailed && (error as { code?: unknown } | null)?.code === 1) return keep('it has moved since the agent was created');
            throw error;
          }
          // Do not delete a different tip from the one whose preservation we proved.
          if (await read(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) !== tip) {
            if (removal?.missing) throw new MissingWorktreeRefusal(missingBranchReview);
            return keep('its branch tip changed before deletion');
          }
        } catch (error) {
          if (guardFailed) throw guardFailure;
          if (removal?.missing) throw new MissingWorktreeRefusal(missingBranchReview);
          // telemetry-exempt: no verified remote copy means the branch is kept.
          return keep('it has moved since the agent was created', error);
        }
      }
    }
    check();
    if (removal) check(removal.beforeDelete);
    await execGitFileAsync(['branch', agent.branchStartSha ? '-D' : '-d', '--', branch], projectPath);
    if (removal) noteDeleteReviewProgress('branch');
    report?.({ status: 'removed' });
    return true;
  } catch (err) {
    if (guardFailed) throw guardFailure;
    // telemetry-exempt: Git errors can contain host paths or user text.
    if (removal?.missing) throw new MissingWorktreeRefusal(missingBranchReview);
    return keep('git refused (checked out, or unmerged)', err);
  }
}

/** Remove an agent's worktree, its branch and any leftover directory, and then what was recorded about its files. */
/**
 * `admitted` is the folder as the caller's checks saw it; without it, as it is
 * now. Nothing is removed once another folder has taken its place.
 */
export type AgentFolderWitness = WorktreeWitness | { plainIdentity: string };

const missingRegistrationReview = 'The missing worktree registration could not be safely removed. Review it in the project repository, or choose Leave files.';
const unprovenRegistrationReview = 'The missing worktree registration could not be safely removed, because nothing proves this agent owns its branch. Back up any staged work, remove the worktree with Git in the project repository and delete again, or choose Leave files.';
const invalidStartReview = 'The recorded start commit is not a commit id, so the missing worktree registration and branch cannot be verified. Choose Leave files to keep them.';
const unavailableRepositoryReview = 'The worktree repository is unavailable. Restore access and review again, or choose Leave files.';
const missingCommitsReview = 'The missing worktree branch needs review. Preserve its commits or choose Leave files.';
const missingBranchReview = 'Git could not verify or remove the branch. The agent record was kept. Review the branch and retry, or choose Leave files.';
const missingIndexReview = 'The missing worktree index could not be verified as clean. Review and back up its staged work, or choose Leave files.';
const reappearedReview = 'The agent folder appeared during removal. Review it again.';
const uncheckedMissingReview = 'The missing worktree could not be checked. Review it in the project repository, or choose Leave files.';
const interruptedCheckoutReview = 'The interrupted checkout was preserved. Back it up before removing it with Git, or choose Leave files.';
const missingHistoryReview = 'The missing worktree registration holds Git history or state that removing it could drop. Back it up, or remove the worktree with Git in the project repository and delete again, or choose Leave files.';
const gitRemovalRefused = 'Git did not remove the agent worktree completely. Some files may already be gone. The agent and its branch were kept. Check the folder and its Git registration before retrying, or choose Leave files.';

const gitRemovalUnverified = 'Clubhouse could not verify what remains after Git removal. Some files may already be gone. The agent and its branch were kept. Check the folder and its Git registration, or choose Leave files.';

/** Retain the authority error and any data the caller uses to classify it. */
function withRemovalProgress(error: unknown, progress: string): never {
  if (!progress) throw error;
  if (error instanceof Error && Object.getOwnPropertyDescriptor(error, 'message')?.writable) {
    if (!error.message.endsWith(progress)) error.message += progress;
    throw error;
  }
  throw new Error(`Removal stopped.${progress}`);
}

/** A missing-folder refusal in one of the fixed messages above, safe to show as it is. */
class MissingWorktreeRefusal extends FolderInspectionRefusal {}

/** Any other failure is logged and replaced, since its text can name paths or quote Git. */
function missingReviewMessage(agentId: string, error: unknown): string {
  if (error instanceof MissingWorktreeRefusal) return error.message;
  if (error instanceof FolderInspectionRefusal) {
    // A storage refusal on its own does not say which operation was blocked.
    const reason = error.message.replace(/\.$/, '');
    return `Clubhouse could not check the missing worktree (${reason}). Review it in the project repository, or choose Leave files.`;
  }
  appLog('core:agent-config', 'warn', 'Could not check a missing worktree before delete', { meta: { agentId } });
  return uncheckedMissingReview;
}

/** Git and filesystem failures can name the host's folders even after preflight passed. */
function missingRemovalFailure(agentId: string, error: unknown): never {
  assertHandoffControlAuthority();
  assertRemoteManagementAuthority();
  throw new MissingWorktreeRefusal(missingReviewMessage(agentId, error));
}

const recordsStartCommit = (agent: DurableAgentConfig) => agent.branchStartSha !== undefined || agent.createdFromCommit !== undefined;

/** Why this record gives no proof for deleting its missing worktree's branch; undefined when it does. */
function unprovenBranchReason(agent: DurableAgentConfig): string | undefined {
  if (!ownsAgentBranch(agent)) return 'Clubhouse did not create it';
  if (agent.branchStartSha === undefined) return 'it has no recorded start commit';
}

async function localBranchExists(branch: string, gitRoot: string): Promise<boolean> {
  try {
    await execGitFileAsync(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], gitRoot);
    return true;
  } catch (error) {
    // telemetry-exempt: exit 1 is the answer; a real git failure is rethrown.
    if ((error as { code?: unknown } | null)?.code === 1) return false;
    throw error;
  }
}

// On Windows Git commonly prints forward slashes. A POSIX backslash is part
// of a filename. Keep component spelling exact on both platforms.
function nativeGitPath(value: string): string | undefined {
  const native = process.platform === 'win32' ? value.split('/').join(path.sep) : value;
  if (!native.includes('\uFFFD') && path.isAbsolute(native) && path.resolve(native) === native) return native;
}

/** Resolve the existing part of a registration's path, even when the checkout is gone. */
function possibleCheckoutPath(dir: string): string {
  let ancestor = dir;
  for (;;) {
    try {
      return path.join(realpathSync.native(ancestor), path.relative(ancestor, dir));
    } catch (error) {
      const parent = path.dirname(ancestor);
      // A dangling link or an unreadable path cannot prove the registration is elsewhere.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === ancestor
        || lstatSync(ancestor, { throwIfNoEntry: false })) throw new MissingWorktreeRefusal(missingRegistrationReview);
      ancestor = parent;
    }
  }
}

// Used only to rule out an orphan, since missing path components have no physical spelling to inspect.
function checkoutPathKey(dir: string): string {
  const native = process.platform === 'win32' ? dir.split(path.sep).map(part => part.replace(/[. ]+$/, '')).join(path.sep) : dir;
  return native.normalize('NFC').toLowerCase().toUpperCase();
}

/** Snapshot Git's directory or pointer file for the synchronous check immediately before a mutation. */
function gitLocationStamp(file: string): string | undefined {
  if (!lstatSync(file, { throwIfNoEntry: false })) return;
  const physical = realpathSync.native(file);
  const stat = lstatSync(physical, { bigint: true });
  const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  if (stat.isDirectory()) return `directory:${identity}:${physical}`;
  if (stat.isFile()) return `file:${identity}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}:${physical}`;
  throw new MissingWorktreeRefusal(missingRegistrationReview);
}

type WorktreeRegistration = { dir: string; gitPath: string; attributes: string[] };

/**
 * What Git keeps for an ordinary linked checkout. Anything else in its registration may be its own work: a
 * merge or rebase under way, refs of its own, submodule repositories or settings.
 */
const ADMIN_FILES = new Set(['HEAD', 'ORIG_HEAD', 'FETCH_HEAD', 'COMMIT_EDITMSG', 'commondir', 'gitdir', 'index', 'logs/HEAD']);
const ADMIN_ENTRY_LIMIT = 64;

/** Stamps every entry of a registration without following links, and refuses any that is not ordinary. */
function adminInventory(adminDir: string): string {
  const refuse = () => new MissingWorktreeRefusal(missingHistoryReview);
  const stamps: string[] = [];
  const files = new Set<string>();
  let entries = 0;
  const visit = (relative: string) => {
    if (++entries > ADMIN_ENTRY_LIMIT) throw refuse();
    const full = path.join(adminDir, relative);
    const stat = lstatSync(full, { bigint: true });
    if (stat.isDirectory()) {
      // Git leaves empty folders for refs and their logs; any file in them must be listed above.
      if (relative && !['refs', 'logs'].includes(relative.split('/')[0])) throw refuse();
      stamps.push(`${relative}:${stat.dev}:${stat.ino}`);
      for (const name of readdirSync(full).sort()) visit(relative ? `${relative}/${name}` : name);
      return;
    }
    if (!stat.isFile() || stat.nlink !== 1n || !ADMIN_FILES.has(relative)) throw refuse();
    files.add(relative);
    stamps.push(`${relative}:${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`);
  };
  try {
    visit('');
  } catch {
    // telemetry-exempt: filesystem errors name paths, so only the fixed refusal leaves.
    throw refuse();
  }
  if (!['HEAD', 'gitdir', 'commondir', 'index'].every(file => files.has(file))) throw refuse();
  return stamps.join('\0');
}

const HISTORY_BYTES = 4 * 1024 * 1024;
const HISTORY_BATCH = 200;
const OBJECT_ID = '([0-9a-f]{64}|[0-9a-f]{40})';
/** The line format of each registration file that names commits. */
const historyFiles = {
  reflog: ['logs/HEAD', new RegExp(`^${OBJECT_ID} ${OBJECT_ID} `)],
  previous: ['ORIG_HEAD', new RegExp(`^${OBJECT_ID}$`)],
  fetched: ['FETCH_HEAD', new RegExp(`^${OBJECT_ID}\\t`)],
} as const;

/** The commits one of those files names. Throws unless every line of it was read and understood. */
async function registrationCommits(worktrees: string, id: string, [name, format]: readonly [string, RegExp]): Promise<string[]> {
  const file = await readOnlyWorktreeFile(worktrees, `${id}/${name}`, HISTORY_BYTES, { strictMissing: true });
  if (file.state === 'missing') return [];
  if (file.state !== 'ok') throw new MissingWorktreeRefusal(missingHistoryReview);
  // Names and messages may be in any encoding; only the leading object ids are read.
  const lines = file.bytes.toString('latin1').split('\n');
  if (lines.pop() !== '') throw new MissingWorktreeRefusal(missingHistoryReview);
  return lines.flatMap(line => {
    const match = format.exec(line);
    if (!match) throw new MissingWorktreeRefusal(missingHistoryReview);
    return match.slice(1).filter(oid => !/^0+$/.test(oid));
  });
}

/** Throws unless every one of these commits is still reachable from the refs that `kept` names. */
async function assertCommitsKept(gitRoot: string, commits: string[], kept: string[]): Promise<void> {
  const ids = [...new Set(commits)];
  for (let start = 0; start < ids.length; start += HISTORY_BATCH) {
    const lost = await execGitFileAsync(['--no-replace-objects', 'rev-list', '--max-count=1', ...ids.slice(start, start + HISTORY_BATCH),
      '--not', ...kept, '--'], gitRoot);
    if (lost.trim()) throw new MissingWorktreeRefusal(missingHistoryReview);
  }
}

/**
 * What a check made before a delete may also allow for. The delete itself passes nothing: it runs after
 * scratch cleanup and holds whatever is still registered.
 */
interface BeforeDelete {
  /** Branches of others deleted first; work saved only there does not count as saved. */
  alsoDeletedBranches?: string[];
  /** Whether scratch cleanup removes this registration, which only shares the branch, before the delete. */
  freedFirst?: (registration: WorktreeRegistration) => Promise<boolean>;
}

/**
 * The registrations removeScratchWorktrees frees: unlocked, in the agent's scratch folder and holding no
 * work it would keep. With `requireIdle`, that folder must also be free of running agents, as cleanup needs.
 */
function freedByScratchCleanup(
  projectPath: string, agent: DurableAgentConfig, requireIdle: boolean,
): NonNullable<BeforeDelete['freedFirst']> {
  return async ({ dir, attributes }) => {
    if (attributes.some(field => field.split(' ', 1)[0] === 'locked')) return false;
    const scratch = await existingScratchDirectory(agent.id);
    if (!scratch || (requireIdle && scratchInUse(scratch, projectPath))) return false;
    const folder = lstatSync(dir, { throwIfNoEntry: false }) ? await fsp.realpath(dir) : dir;
    const root = await fsp.realpath(scratch.dir);
    if (folder === root || !isWithin(root, folder)) return false;
    // The loss checks judge scratch worktrees exactly as cleanup does.
    const { scratch: kept = [] } = await workLostWith(projectPath, agent, undefined, []);
    return !kept.some(entry => isWithin(folder, entry.path));
  };
}

/** One record per worktree: its path line, then its attributes. Both listing formats are held to this. */
function parseRegistrations(records: string[][]): WorktreeRegistration[] {
  const seen = new Set<string>();
  return records.map(([first, ...attributes]) => {
    const gitPath = first.startsWith('worktree ') ? first.slice('worktree '.length) : '';
    const dir = nativeGitPath(gitPath);
    const names = attributes.map(field => field.split(' ', 1)[0]);
    if (!dir || seen.has(dir)
      || names.some(name => !['HEAD', 'branch', 'bare', 'detached', 'locked', 'prunable'].includes(name))
      || attributes.some(field => (field.startsWith('branch') && !field.startsWith('branch refs/heads/'))
        || (field.startsWith('HEAD') && !SHA_PATTERN.test(field.slice(5))))
      || new Set(names).size !== names.length) {
      throw new MissingWorktreeRefusal(missingRegistrationReview);
    }
    seen.add(dir);
    return { dir, gitPath, attributes };
  });
}

const LEGACY_LIST_BYTES = 1024 * 1024;
const LEGACY_LINKED_LIMIT = 1024;
/** Control characters or undecodable bytes could be mistaken for Git's line framing. */
const unframedText = /[\p{Cc}\uFFFD]/u;
/** A path for the line format must also not look quoted. */
const plainLinePath = (value: string) => !unframedText.test(value) && !value.includes('"');

/** The linked folders and locks the repository's own metadata names, read without asking Git. */
async function readLinkedBackReferences(common: string) {
  const refuse = () => new MissingWorktreeRefusal(missingRegistrationReview);
  const worktrees = path.join(common, 'worktrees');
  const container = lstatSync(worktrees, { throwIfNoEntry: false });
  if (!container) return [];
  if (!container.isDirectory()) throw refuse();
  const linked: { id: string; dir: string; locked: boolean; stamp: string }[] = [];
  for await (const entry of await fsp.opendir(worktrees)) {
    if (linked.length >= LEGACY_LINKED_LIMIT || !entry.isDirectory()) throw refuse();
    const back = await readOnlyWorktreeFile(worktrees, `${entry.name}/gitdir`, 4096, { strictMissing: true });
    if (back.state !== 'ok') throw refuse();
    const link = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(back.bytes).replace(/\r?\n$/, '');
    const gitFile = nativeGitPath(link);
    if (!gitFile || !plainLinePath(gitFile) || path.basename(gitFile) !== '.git') throw refuse();
    const admin = path.join(worktrees, entry.name);
    const stat = lstatSync(path.join(admin, 'gitdir'), { bigint: true });
    linked.push({
      id: entry.name,
      dir: path.dirname(gitFile),
      locked: !!lstatSync(path.join(admin, 'locked'), { throwIfNoEntry: false }),
      stamp: `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`,
    });
  }
  return linked.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Git before 2.36 has no `-z`, and its line format prints paths as they are. That output is believed only
 * for an ordinary repository whose own metadata, unchanged across the listing, names the same main and
 * linked folders and the same locks. Anything else refuses in the one fixed message.
 */
async function listLineFramedRegistrations(gitRoot: string, common: string): Promise<WorktreeRegistration[]> {
  const refuse = () => new MissingWorktreeRefusal(missingRegistrationReview);
  const locked = ({ attributes }: WorktreeRegistration) => attributes.some(field => field.split(' ', 1)[0] === 'locked');
  try {
    if (!plainLinePath(gitRoot) || common !== path.join(gitRoot, '.git') || !lstatSync(common).isDirectory()) throw refuse();
    const before = await readLinkedBackReferences(common);
    const output = await execGitFileAsync(['worktree', 'list', '--porcelain'], gitRoot, LEGACY_LIST_BYTES);
    const after = await readLinkedBackReferences(common);
    if (Buffer.byteLength(output) > LEGACY_LIST_BYTES || !output.endsWith('\n\n')
      || JSON.stringify(before) !== JSON.stringify(after)) throw refuse();
    const records = output.slice(0, -2).split('\n\n').map(record => record.split('\n'));
    if (records.some(lines => lines.some(line => unframedText.test(line)))) throw refuse();
    const registrations = parseRegistrations(records);
    const [main, ...linked] = registrations;
    // Listed folders are distinct, so equal counts and a match for each make the two sets one-to-one.
    if (main.dir !== gitRoot || locked(main)
      || main.attributes.some(field => ['bare', 'prunable'].includes(field.split(' ', 1)[0]))
      || linked.length !== before.length
      || !linked.every(record => before.some(entry => entry.dir === record.dir && entry.locked === locked(record)))) {
      throw refuse();
    }
    return registrations;
  } catch {
    // Errors here can name paths or quote Git, so only the fixed refusal leaves.
    throw refuse();
  }
}

/** Git's NUL format keeps even unusual path names separate from record fields. */
async function listWorktreeRegistrations(gitRoot: string, common: string): Promise<WorktreeRegistration[]> {
  let output: string;
  try {
    output = await execGitFileAsync(['worktree', 'list', '--porcelain', '-z'], gitRoot);
  } catch (error) {
    // telemetry-exempt: exit 129 is Git rejecting the option; every other failure is rethrown.
    if ((error as { code?: unknown } | null)?.code !== 129) throw error;
    return listLineFramedRegistrations(gitRoot, common);
  }
  if (!output.endsWith('\0\0')) throw new MissingWorktreeRefusal(missingRegistrationReview);
  return parseRegistrations(output.slice(0, -2).split('\0\0').map(record => record.split('\0')));
}

/** Pin the Git checkout containing the physical project and the directories Git uses for its metadata. */
async function pinMissingWorktreeRepository(project: string) {
  if (!await probeGitWorkTree(project)) throw new MissingWorktreeRefusal(unavailableRepositoryReview);
  const gitPath = async (cwd: string, args: string[]) => {
    const stdout = await execGitFileAsync(['rev-parse', ...args], cwd);
    const output = stdout.endsWith('\n') && nativeGitPath(stdout.replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, ''));
    if (!output) throw new MissingWorktreeRefusal(missingRegistrationReview);
    return output;
  };
  const topArgs = ['--show-toplevel'];
  const gitDirArgs = ['--absolute-git-dir'];
  const commonArgs = ['--path-format=absolute', '--git-common-dir'];
  const topPath = await gitPath(project, topArgs);
  const top = pinAgentStorage(topPath);
  const gitRoot = top.canonical;
  if (!isWithin(gitRoot, project) || !top.read(project)) throw new MissingWorktreeRefusal(missingRegistrationReview);
  const commonPath = await gitPath(project, commonArgs);
  const commonStorage = pinAgentStorage(commonPath);
  const gitDirPath = await gitPath(project, gitDirArgs);
  const gitDirStorage = pinAgentStorage(gitDirPath);
  const gitMarker = path.join(gitRoot, '.git');
  const commonLink = path.join(gitDirStorage.canonical, 'commondir');
  const markerStamp = gitLocationStamp(gitMarker);
  const linkStamp = gitLocationStamp(commonLink);
  const assertPaths = () => {
    if (!top.read(project) || !commonStorage.read(commonPath) || !gitDirStorage.read(gitDirPath)
      || gitLocationStamp(gitMarker) !== markerStamp || gitLocationStamp(commonLink) !== linkStamp) {
      throw new MissingWorktreeRefusal(missingRegistrationReview);
    }
  };
  const seesRepository = async (cwd: string) => await gitPath(cwd, topArgs) === topPath
    && await gitPath(cwd, commonArgs) === commonPath && await gitPath(cwd, gitDirArgs) === gitDirPath;
  const verifyDiscovery = async () => {
    if (!await seesRepository(project) || (gitRoot !== project && !await seesRepository(gitRoot))) {
      throw new MissingWorktreeRefusal(missingRegistrationReview);
    }
  };
  return { gitRoot, common: commonStorage.canonical, assertPaths, verifyDiscovery };
}

/**
 * Everything that must hold before an agent whose folder is gone may be deleted. Changes nothing, so the
 * delete status asks the same questions as the delete. `review` admits a delete; a status admits nothing.
 */
async function inspectMissingWorktree(
  selectedProject: string, agent: DurableAgentConfig, worktreePath: string, branch: string, review: () => Promise<void>,
  { alsoDeletedBranches = [], freedFirst }: BeforeDelete = {},
) {
  if (agent.creation?.state === 'creating' || (agent.controllerHelper && !agent.targetProjectPath)) {
    throw new MissingWorktreeRefusal(missingRegistrationReview);
  }
  if ([agent.branchStartSha, agent.createdFromCommit].some(sha => sha !== undefined && !SHA_PATTERN.test(sha))) {
    throw new MissingWorktreeRefusal(invalidStartReview);
  }
  // An unproven branch stays, so only the folder's own registration stands in the way.
  const unproven = unprovenBranchReason(agent);
  const selected = path.resolve(selectedProject);
  const project = pinAgentStorage(selected);
  const storage = agent.controllerHelper ? pinAgentStorage(getBaseDirPath()) : project;
  const checkout = storage.resolve(worktreePath);
  const insideStorage = agent.controllerHelper
    ? checkout === storage.resolve(path.resolve(getControllerHelperWorktreePath(agent.id)))
    : path.dirname(checkout) === agentsDir(project.canonical);
  if (!insideStorage) throw new MissingWorktreeRefusal(missingRegistrationReview);
  const assertMissing = () => {
    // Recheck the original spellings so a retargeted root cannot carry the
    // review over to another project or hide a newly occupied folder.
    if (!project.read(selected) || storage.resolve(worktreePath) !== checkout) throw new MissingWorktreeRefusal(missingRegistrationReview);
    if (storage.read(worktreePath) || lstatSync(worktreePath, { throwIfNoEntry: false })
      || lstatSync(checkout, { throwIfNoEntry: false })) {
      throw new MissingWorktreeRefusal(reappearedReview);
    }
  };
  assertMissing();
  // Agent storage belongs to the selected project. The worktree list and index checks use the Git top.
  const { gitRoot, common, assertPaths, verifyDiscovery } = await pinMissingWorktreeRepository(project.canonical);
  const assertCurrent = () => {
    assertHandoffControlAuthority();
    assertRemoteManagementAuthority();
    assertPaths();
    assertMissing();
  };
  const assertRepository = async () => {
    assertCurrent();
    await verifyDiscovery();
    assertCurrent();
  };
  const ref = `branch refs/heads/${branch}`;
  const checkoutKey = checkoutPathKey(checkout);
  const atCheckout = ({ dir }: WorktreeRegistration) => dir === checkout || dir === worktreePath
    || checkoutPathKey(possibleCheckoutPath(dir)) === checkoutKey;
  const onOwnedBranch = ({ attributes }: WorktreeRegistration) => !unproven && attributes.includes(ref);
  const readRegistration = async () => {
    const [main, ...linked] = await listWorktreeRegistrations(gitRoot, common);
    if (atCheckout(main) || onOwnedBranch(main)) throw new MissingWorktreeRefusal(missingRegistrationReview);
    const matches: WorktreeRegistration[] = [];
    for (const record of linked) {
      if (atCheckout(record) || (onOwnedBranch(record) && (!freedFirst || !await freedFirst(record)))) matches.push(record);
    }
    const candidate = matches[0];
    if (!candidate) return;
    if (unproven) throw new MissingWorktreeRefusal(unprovenRegistrationReview);
    if (matches.length !== 1 || candidate.dir !== checkout
      || candidate.attributes.length !== 3 || !candidate.attributes.includes(ref)
      || !candidate.attributes.some(field => field.startsWith('HEAD '))
      || !candidate.attributes.includes('prunable gitdir file points to non-existent location')) {
      throw new MissingWorktreeRefusal(missingRegistrationReview);
    }
    return candidate;
  };
  assertCurrent();
  await review();
  await assertRepository();
  await assertSameWorktree(null, worktreePath, { goneIsFine: true });
  assertCurrent();
  const registration = await readRegistration();
  const worktrees = path.join(common, 'worktrees');
  const id = path.basename(checkout);
  // Git normally uses the checkout basename as its registration id. An
  // alternate id or back-reference format needs its own proof.
  const adminDir = path.join(worktrees, id);
  const adminIdentity = registration && agentFolderIdentity(adminDir);
  const assertAdmin = () => {
    if (!adminIdentity || agentFolderIdentity(adminDir) !== adminIdentity) throw new MissingWorktreeRefusal(missingRegistrationReview);
  };
  const adminSnapshot = () => {
    assertAdmin();
    if (lstatSync(path.join(adminDir, 'locked'), { throwIfNoEntry: false })) throw new MissingWorktreeRefusal(missingRegistrationReview);
    return adminInventory(adminDir);
  };
  const checkIndex = async () => {
    const before = adminSnapshot();
    const back = await readOnlyWorktreeFile(worktrees, `${id}/gitdir`, 4096, { strictMissing: true });
    const shared = await readOnlyWorktreeFile(worktrees, `${id}/commondir`, 4096, { strictMissing: true });
    const commonLink = shared.state === 'ok' ? shared.bytes.toString('utf8').replace(/\r?\n$/, '') : '';
    if (back.state !== 'ok' || nativeGitPath(back.bytes.toString('utf8').replace(/\r?\n$/, '')) !== path.join(checkout, '.git')
      || (commonLink !== '../..' && commonLink !== path.join('..', '..'))) {
      throw new MissingWorktreeRefusal(missingRegistrationReview);
    }
    try {
      const gitDir = `--git-dir=${adminDir}`;
      if ((await execGitFileAsync([gitDir, 'symbolic-ref', 'HEAD'], gitRoot)).trim() !== `refs/heads/${branch}`) {
        throw new MissingWorktreeRefusal(missingRegistrationReview);
      }
      // Missing checkout files do not establish that its index is clean.
      // A placeholder for an empty tracked file can match the stored blob in one mode.
      for (const ita of ['--ita-visible-in-index', '--ita-invisible-in-index']) {
        // A replace ref can make the staged tree look like HEAD without preserving it in the actual commit.
        await execGitFileAsync(['--no-replace-objects', '-c', 'core.fsmonitor=false', gitDir, 'diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv',
          '--ignore-submodules=none', ita, 'HEAD', '--'], gitRoot);
      }
      if (before !== adminSnapshot()) throw new MissingWorktreeRefusal(missingRegistrationReview);
      return before;
    } catch {
      throw new MissingWorktreeRefusal(missingIndexReview);
    }
  };
  // Removing the registration also drops its reflog and the other records of where its HEAD has been.
  const checkHistory = async (expected: string | undefined) => {
    try {
      const remotes = (await execGitFileAsync(['remote'], gitRoot)).trim();
      const branches = [...[branch, ...alsoDeletedBranches].map(name => `--exclude=${name}`), '--branches'];
      // Commits held by this repository are judged as the branch's are: pushed, or without a remote on a branch that stays.
      await assertCommitsKept(gitRoot, [
        ...await registrationCommits(worktrees, id, historyFiles.reflog),
        ...await registrationCommits(worktrees, id, historyFiles.previous),
      ], remotes ? ['--remotes'] : branches);
      // A fetch record names what another repository held, so any ref that stays may be what keeps it.
      await assertCommitsKept(gitRoot, await registrationCommits(worktrees, id, historyFiles.fetched), ['--tags', '--remotes', ...branches]);
      if (expected !== adminSnapshot()) throw new MissingWorktreeRefusal(missingHistoryReview);
    } catch {
      // A retired authority is reported as itself. Other errors can name paths or quote Git.
      assertCurrent();
      throw new MissingWorktreeRefusal(missingHistoryReview);
    }
  };
  const assertNoAdmin = () => {
    if (lstatSync(adminDir, { throwIfNoEntry: false })) throw new MissingWorktreeRefusal(missingRegistrationReview);
  };
  const snapshot = registration ? await checkIndex() : undefined;
  if (!registration) assertNoAdmin();
  const loss = unproven ? null : await commitsLostWith(agent, gitRoot, false, alsoDeletedBranches);
  if ((registration && !loss) || loss?.commits.length) throw new MissingWorktreeRefusal(missingCommitsReview);
  if (registration) await checkHistory(snapshot);
  await review();
  await assertRepository();
  if (JSON.stringify(registration) !== JSON.stringify(await readRegistration())) {
    throw new MissingWorktreeRefusal(missingRegistrationReview);
  }
  assertCurrent();
  return {
    unproven, gitRoot, loss, registration, snapshot, checkIndex, checkHistory, adminSnapshot, readRegistration, assertNoAdmin,
    assertCurrent, assertRepository,
  };
}

/** Delete what a missing folder left in Git: its registration and, only with proof of ownership, its branch. */
async function removeMissingWorktree(
  projectPath: string, selectedProject: string, agent: DurableAgentConfig, worktreePath: string, branch: string,
): Promise<NonNullable<DeleteResult['branch']> | undefined> {
  // Preserve refusals from the active approval itself. Git, the repository
  // and the registration are re-read at several points after that approval.
  let checkingApproval = false;
  const review = async () => {
    checkingApproval = true;
    await assertDeleteReview(projectPath, agent.id);
    checkingApproval = false;
  };
  const effect = (verify: () => void) => {
    checkingApproval = true;
    noteDeleteReviewEffect();
    checkingApproval = false;
    // The observer itself can change the checkout. Recheck it synchronously,
    // then check expiry one last time without counting a second effect.
    verify();
    checkingApproval = true;
    assertDeleteReviewCurrent();
    checkingApproval = false;
  };
  try {
    const {
      unproven, gitRoot, loss, registration, snapshot, checkIndex, checkHistory, adminSnapshot, readRegistration, assertNoAdmin,
      assertCurrent, assertRepository,
    } = await inspectMissingWorktree(selectedProject, agent, worktreePath, branch, review);
    if (registration) {
      await assertRepository();
      await checkHistory(snapshot);
      if (snapshot !== await checkIndex() || snapshot !== adminSnapshot()) throw new MissingWorktreeRefusal(missingRegistrationReview);
      assertCurrent();
      // No wait between the final approval, the synchronous path checks and Git.
      effect(() => {
        assertCurrent();
        if (snapshot !== adminSnapshot()) throw new MissingWorktreeRefusal(missingRegistrationReview);
      });
      try {
        // Submit Git's exact spelling directly after the absence check. Git
        // has no atomic absent-only option for concurrent external changes.
        await execGitFileAsync(['worktree', 'remove', '--', registration.gitPath], gitRoot);
        noteDeleteReviewProgress('registration');
      } catch {
        throw new MissingWorktreeRefusal(missingRegistrationReview);
      }
      await review();
      await assertRepository();
      if (await readRegistration()) throw new MissingWorktreeRefusal(missingRegistrationReview);
    }
    const kept = unproven && await localBranchExists(branch, gitRoot) ? { status: 'kept' as const, reason: unproven } : undefined;
    await assertRepository();
    assertNoAdmin();
    if (!loss) return kept;
    const stillMissing = () => {
      assertNoAdmin();
      assertCurrent();
    };
    let outcome: DeleteResult['branch'];
    await deleteAgentBranch(gitRoot, agent, value => { outcome = value; }, stillMissing, {
      missing: true,
      beforeDelete: () => effect(stillMissing),
    });
    return outcome;
  } catch (error) {
    if (checkingApproval) throw error;
    missingRemovalFailure(agent.id, error);
  }
}

/**
 * Throws when deleting this agent's folder would be refused, so a caller can ask before its first effect:
 * an interrupted checkout, a plain folder with work, or a missing folder Git can't safely forget. Changes
 * nothing, and never replaces the checks removal runs itself. `alsoDeletedBranches`: deleted before this one.
 */
export async function assertAgentFolderRemovalReady(
  projectPath: string, agent: DurableAgentConfig, alsoDeletedBranches: string[] = [],
): Promise<void> {
  const worktreePath = agent.worktreePath;
  if (!worktreePath || isFolderLink(worktreePath) || personMovesFolder(agent)) return;
  const kind = await agentFolderKind(projectPath, agent);
  if (kind === 'git') {
    if (agent.creation?.cleanupPending) throw new FolderInspectionRefusal(interruptedCheckoutReview);
    return;
  }
  if (kind === 'plain') {
    const problem = plainFolderReviewMessage(await reviewPlainAgentFolder(worktreePath));
    if (problem) throw new Error(problem);
    return;
  }
  if (!agent.branch) return;
  const gitRoot = agent.controllerHelper && agent.targetProjectPath ? agent.targetProjectPath : projectPath;
  try {
    if (recordsStartCommit(agent) || await probeGitWorkTree(gitRoot)) {
      await inspectMissingWorktree(gitRoot, agent, worktreePath, agent.branch, async () => {},
        { alsoDeletedBranches, freedFirst: freedByScratchCleanup(projectPath, agent, true) });
    }
  } catch (error) {
    // telemetry-exempt: the refusal blocks the delete and reaches the user; other errors are logged.
    throw new FolderInspectionRefusal(missingReviewMessage(agent.id, error));
  }
}

export async function removeAgentWorktree(
  projectPath: string, agent: DurableAgentConfig, admitted?: AgentFolderWitness | null,
): Promise<DeleteResult['branch']> {
  // A link put in the folder's place is all that goes, whoever asked: nothing behind it is touched.
  if (!admitted && agent.worktreePath && isFolderLink(agent.worktreePath)) return removeLink(projectPath, agent);
  const removal = personMovesFolder(agent);
  if (removal) return removeForPerson(projectPath, agent, removal);
  const kind = await agentFolderKind(projectPath, agent).catch(async (error: unknown) => {
    // An invalid Git link may be the first symptom of a replaced folder.
    // Keep the earlier witness authoritative when reporting the refusal.
    if (admitted && 'identity' in admitted && agent.worktreePath) {
      await assertSameWorktree(admitted, agent.worktreePath, { goneIsFine: true });
    }
    throw error;
  });
  // For other interrupted creations the missing-folder checks still apply.
  if (kind === 'git' && agent.creation?.cleanupPending) {
    throw new FolderInspectionRefusal(interruptedCheckoutReview);
  }
  const plain = admitted && 'plainIdentity' in admitted ? admitted : undefined;
  if ((plain && kind !== 'plain') || (admitted === null && kind === 'plain')) {
    throw new FolderInspectionRefusal('The agent folder changed during review. Review it again or choose Leave files.');
  }
  const plainIdentity = plain?.plainIdentity ?? (kind === 'plain' ? agentFolderIdentity(agent.worktreePath!) : undefined);
  const witness = admitted && 'identity' in admitted ? admitted
    : admitted === undefined && kind === 'git' && agent.worktreePath ? await witnessWorktree(agent.worktreePath) : null;
  try {
    return await removeAgentWorktreeFiles(projectPath, agent, witness, kind, plainIdentity);
  } finally {
    // Only drops it when that worktree is really gone.
    await forgetDeliveredFiles(witness);
  }
}

const agentGit = (projectPath: string, agent: DurableAgentConfig) =>
  agent.controllerHelper && agent.targetProjectPath ? agent.targetProjectPath : projectPath;

const folderHome = (projectPath: string, agent: DurableAgentConfig): FolderHome => agent.controllerHelper
  ? { root: getBaseDirPath(), within: path.dirname(getControllerHelperWorktreePath(agent.id)) }
  : projectFolderHome(projectPath);

async function removeLink(projectPath: string, agent: DurableAgentConfig): Promise<DeleteResult['branch']> {
  await assertDeleteReview(projectPath, agent.id);
  await removeAgentFolder(agentGit(projectPath, agent), agent.worktreePath!, {
    home: folderHome(projectPath, agent), permanent: false, authorize: noteDeleteReviewEffect,
  });
  noteDeleteReviewProgress('checkout');
  noteFolder(LINK_ONLY);
  return agent.branch ? { status: 'kept', reason: 'only a link was removed' } : undefined;
}

/** The delete a person confirmed, when this agent's folder is there to remove. */
function personMovesFolder(agent: DurableAgentConfig): FolderRemoval | undefined {
  const removal = folderRemoval.getStore();
  if (removal?.person?.agentId !== agent.id || !agent.worktreePath || agent.controllerHelper) return;
  return lstatSync(agent.worktreePath, { throwIfNoEntry: false }) ? removal : undefined;
}

async function removeForPerson(projectPath: string, agent: DurableAgentConfig, removal: FolderRemoval): Promise<DeleteResult['branch']> {
  await assertDeleteReview(projectPath, agent.id);
  // Only to drop what was recorded about the files once the folder is gone.
  const witness = await witnessWorktree(agent.worktreePath!).catch((): null => null);
  const permanent = !!removal.person!.erase;
  const { worktree, keptNote, commitWarning } = await removeAgentFolder(projectPath, agent.worktreePath!, {
    home: projectFolderHome(projectPath),
    permanent,
    authorize: () => {
      assertHandoffControlAuthority();
      assertRemoteManagementAuthority();
      noteDeleteReviewEffect();
    },
  });
  noteDeleteReviewProgress('checkout');
  noteFolder(`${permanent ? 'Its folder was permanently deleted.' : 'Its folder is in the Trash.'}${keptNote}${commitWarning ? ` ${commitWarning}` : ''}`,
    commitWarning ? { commitWarning } : {});
  await forgetDeliveredFiles(witness);
  if (!agent.branch) return;
  if (!worktree) return { status: 'kept', reason: 'its folder was not a Git worktree' };
  let outcome: DeleteResult['branch'];
  await deleteAgentBranch(projectPath, agent, value => { outcome = value; }, undefined,
    { missing: false, beforeDelete: assertDeleteReviewCurrent });
  return outcome;
}

async function removeAgentWorktreeFiles(
  projectPath: string, agent: DurableAgentConfig, witness: WorktreeWitness | null, kind: 'plain' | 'git' | 'missing',
  plainIdentity: string | undefined,
): Promise<DeleteResult['branch']> {
  const worktreePath = agent.worktreePath;
  if (!worktreePath) return;
  const agentId = agent.id;
  const stillHere = () => orIfMissing(fsp.lstat(worktreePath), null).catch((error: unknown) => {
    if (kind === 'missing') missingRemovalFailure(agentId, error);
    throw new FolderInspectionRefusal(gitRemovalUnverified);
  });
  if (kind === 'missing' && !agent.branch) {
    if (await stillHere()) throw new FolderInspectionRefusal(reappearedReview);
    return;
  }
  if (kind === 'plain') {
    const assertPlainIdentity = () => {
      if (!plainIdentity || agentFolderIdentity(worktreePath) !== plainIdentity) {
        throw new FolderInspectionRefusal('The agent folder was replaced during review. Review it again or choose Leave files.');
      }
    };
    assertPlainIdentity();
    await assertDeleteReview(projectPath, agentId);
    if (witness) await assertSameWorktree(witness, worktreePath, { goneIsFine: true });
    const review = await reviewPlainAgentFolder(worktreePath);
    const problem = plainFolderReviewMessage(review);
    if (problem) throw new Error(problem);
    await assertDeleteReview(projectPath, agentId);
    let trashed = 0;
    // A partial removal is still a failure, in fixed words that say what already moved.
    const alreadyMoved = () => trashed ? TRASH_RECOVERY : '';
    try {
      await removeReviewedPlainAgentFolder(worktreePath, review, () => {
        assertPlainIdentity();
        assertHandoffControlAuthority();
        noteDeleteReviewEffect();
        assertRemoteManagementAuthority();
      }, async file => {
        try {
          await shell.trashItem(file);
        } catch {
          throw new FolderInspectionRefusal('A verified delivery could not be moved to Trash. Review the remaining files and try again, or choose Leave files.');
        }
        trashed += 1;
        noteDeleteReviewProgress('trash');
      });
      noteDeleteReviewProgress('plain');
    } catch (error) {
      const failure = error as NodeJS.ErrnoException | undefined;
      if (['ENOTEMPTY', 'EEXIST'].includes(failure?.code ?? '')) {
        throw new FolderInspectionRefusal(`The agent folder gained new items during removal. Review it again or choose Leave files.${alreadyMoved()}`);
      }
      // File-system errors include absolute paths. Preserve authority and review refusals.
      if (failure?.syscall || failure?.path || /^E[A-Z0-9]+$/.test(failure?.code ?? '')) {
        throw new FolderInspectionRefusal(`The agent folder could not be removed. Review the remaining files and try again, or choose Leave files.${alreadyMoved()}`);
      }
      withRemovalProgress(error, alreadyMoved());
    }
    if (agent.branch) return { status: 'kept', reason: 'the plain folder did not verify branch ownership' };
    return;
  }
  const gitRoot = agent.controllerHelper && agent.targetProjectPath ? agent.targetProjectPath : projectPath;
  const patch = savePatchScope.getStore();
  patch?.check(projectPath, agentId, agent);
  // Without a start commit or a repository there is nothing in Git to check or remove.
  const probeMissing = () => probeGitWorkTree(gitRoot).catch((error: unknown) => missingRemovalFailure(agentId, error));
  if (kind === 'missing' && agent.branch && (recordsStartCommit(agent) || await probeMissing())) {
    if (patch || witness) throw new MissingWorktreeRefusal(missingRegistrationReview);
    return removeMissingWorktree(projectPath, gitRoot, agent, worktreePath, agent.branch);
  }
  const hasGit = kind === 'git' ? await isInsideGitRepo(gitRoot, true) : await probeMissing();
  if (!hasGit && (kind === 'git' || agent.branchStartSha || agent.createdFromCommit)) {
    throw new MissingWorktreeRefusal(unavailableRepositoryReview);
  }
  await assertDeleteReview(projectPath, agentId);
  if (hasGit) await patch?.beforeRemoval();
  await assertSameWorktree(witness, worktreePath, { goneIsFine: true });
  if (kind === 'missing' && hasGit && agent.branch) {
    throw new MissingWorktreeRefusal(missingRegistrationReview);
  }
  let checkout: LinkedWorktreeWitness | undefined;
  if (hasGit && kind === 'git') {
    const reviewed = hasDeleteReview();
    const confirmed = await agentFolderKind(projectPath, agent, 'managed', value => { checkout = value; });
    if (confirmed !== 'git' || !checkout) throw new FolderInspectionRefusal(WORKTREE_CHANGED);
    const pinned = checkout;
    await assertSameWorktree(witness, worktreePath);
    let submitted = false;
    try {
      await stepUnderFlow('clubhouse.git.worktree_remove', async () => {
        if (reviewed) {
          await checkDeleteReviewCheckout(projectPath, agentId, pinned, () => assertDeleteReview(projectPath, agentId));
        }
        const force = deleteReviewForceAllowed();
        // Force never erases unsaved files: the folder goes to the Trash instead. A saved patch already holds them.
        const toTrash = force && !patch && await holdsUnsaved(worktreePath);
        // One --force still honors locks. Otherwise Git checks for changes, including untracked files.
        const args = force
          ? ['worktree', 'remove', '--force', '--', worktreePath]
          : ['-c', 'status.showUntrackedFiles=all', 'worktree', 'remove', '--', worktreePath];
        // Git drops a removed worktree's HEAD, and with it any commits only that reaches.
        const kept = await keepCommitsIn(gitRoot, worktreePath);
        pinned.assertCurrent();
        noteDeleteReviewEffect();
        // The synchronous observer can run code before Git sees the path.
        pinned.assertCurrent();
        if (patch) patch.removalAttempted = true;
        submitted = true;
        if (toTrash) {
          await removeAgentFolder(gitRoot, worktreePath,
            { home: folderHome(projectPath, agent), permanent: false, authorize: pinned.assertCurrent.bind(pinned) });
          noteFolder(`${TRASHED_UNSAVED}${keptCommitsNote(kept)}`);
        } else {
          await execGitFileAsync(args, gitRoot);
          if (kept) noteFolder(keptCommitsNote(kept).trim());
        }
        noteDeleteReviewProgress('checkout');
      });
    } catch (error) {
      if (!submitted) throw error;
      // The Trash would not take it. Nothing is erased: the folder stays, listed as a leftover once its agent is
      // gone. A controller helper's folder is in no list, so its record stays too.
      if (error instanceof TrashFailedError) {
        if (agent.controllerHelper) throw error;
        noteFolder(LEFT_IN_PLACE, { kept: true });
        return agent.branch ? { status: 'kept', reason: 'its folder was kept' } : undefined;
      }
      // Git may already have removed files by the time authority lapses.
      try {
        assertHandoffControlAuthority();
        assertRemoteManagementAuthority();
      } catch (refusal) {
        withRemovalProgress(refusal, GIT_REMOVAL_RECOVERY);
      }
      // Git's refusal is final for this attempt: the branch and record stay. Its text names paths.
      const code = (error as { code?: unknown } | null)?.code;
      appLog('core:agent-config', 'warn', 'Git did not remove an agent worktree', { meta: { agentId, code } });
      throw new FolderInspectionRefusal(gitRemovalRefused);
    }
  }

  // A linked checkout is never deleted by hand: what is still here, left behind or put there since, needs review.
  if (await stillHere()) {
    throw new FolderInspectionRefusal(kind === 'missing'
      ? reappearedReview
      : 'The worktree still exists after removal. Some files may already be gone. Review its contents before retrying, or choose Leave files.');
  }
  if (patch) patch.worktreeRemoved = true;

  // Remove the enclosing `<baseDir>/dispatcher-helpers/<helperId>` directory for project-targeted controller helpers.
  if (agent.controllerHelper) {
    const enclosing = path.dirname(worktreePath);
    if (isInsideDispatcherHelpersDir(enclosing) && await pathExists(enclosing)) {
      // Only an empty folder goes: anything in it now was not part of the worktree just removed.
      assertHandoffControlAuthority();
      assertDeleteReviewCurrent();
      await fsp.rmdir(enclosing).catch(() => { /* telemetry-exempt: it still holds something */ });
    }
  }

  // Delete the branch only if Clubhouse created it, it has not moved and it is
  // not checked out anywhere (#2226). A retired approval stops the deletion.
  if (hasGit && agent.branch) {
    let outcome: DeleteResult['branch'];
    // The checkout and its registration are gone. The project alias, Git discovery
    // path and repository must still be the ones that owned that checkout.
    checkout?.assertRepositoryCurrent();
    await deleteAgentBranch(gitRoot, agent, (value) => {
      outcome = value;
      if (patch) patch.branch = value;
    }, patch && (() => patch.check(projectPath, agentId, agent)), {
      missing: false,
      beforeDelete: () => {
        assertDeleteReviewCurrent();
        checkout?.assertRepositoryCurrent();
      },
    });
    return outcome;
  }
}

function toGitStatusFile(change: UncommittedChange): GitStatusFile {
  return {
    path: change.path,
    status: change.status,
    staged: change.staged,
    ...(change.hiddenByGit && { hiddenByGit: change.hiddenByGit }),
  };
}

/** The status of a worktree whose folder is gone, from the same checks its delete runs. */
async function missingWorktreeStatus(
  projectPath: string, gitProjectPath: string, agent: DurableAgentConfig, worktreePath: string, branch: string, alsoDeletedBranches: string[],
  couldNotCheck: (why: string, err: unknown) => WorktreeStatus,
): Promise<WorktreeStatus> {
  const nothing = { branch, uncommittedFiles: [] as GitStatusFile[], unpushedCommits: [] as GitLogEntry[], hasRemote: false };
  // Deleting an agent still being created cancels that creation, which cleans up after itself.
  const creating = agent.creation?.state === 'creating';
  let problem: string | undefined;
  let loss: Awaited<ReturnType<typeof commitsLostWith>> | undefined;
  if (!creating) {
    try {
      // The delete stops the agent before cleaning its scratch folder, so a running agent does not count here.
      const inspected = await inspectMissingWorktree(gitProjectPath, agent, worktreePath, branch, async () => {},
        { alsoDeletedBranches, freedFirst: freedByScratchCleanup(projectPath, agent, false) });
      // The branch stays, so deleting the agent loses no commits.
      if (inspected.unproven) {
        const exists = await localBranchExists(branch, inspected.gitRoot);
        inspected.assertCurrent();
        return exists
          ? { isValid: true, ...nothing, worktreeMissing: true }
          : { isValid: false, ...nothing };
      }
      loss = inspected.loss;
    } catch (error) {
      // telemetry-exempt: the refusal blocks the delete and reaches the user; other errors are logged.
      problem = missingReviewMessage(agent.id, error);
    }
  }
  try {
    if (loss === undefined) loss = await commitsLostWith(agent, gitProjectPath, false, alsoDeletedBranches);
  } catch (error) {
    return couldNotCheck("couldn't list the commits deleting it would lose", error);
  }
  // The worktree folder and the branch are both gone already.
  if (!loss && !problem) return { isValid: false, ...nothing };
  return {
    isValid: true,
    ...nothing,
    ...(loss && { unpushedCommits: loss.commits, hasRemote: loss.hasRemote }),
    worktreeMissing: true,
    ...(problem && { checkError: problem }),
  };
}

export async function getWorktreeStatus(projectPath: string, agentId: string, alsoDeletedBranches: string[] = []): Promise<WorktreeStatus> {
  const agentsById = new Map((await peekDurableConfigs(projectPath)).map((agent) => [agent.id, agent]));
  const agent = agentsById.get(agentId);
  if (agent && hasUnverifiedHelperTarget(agent)) {
    return { isValid: !!agent.worktreePath, branch: agent.branch || '', uncommittedFiles: [], unpushedCommits: [],
      hasRemote: false, checkError: INTERRUPTED_HELPER_TARGET, blocked: true };
  }
  // Non-worktree agents have no worktree to inspect
  if (!agent?.worktreePath) {
    return { isValid: false, branch: '', uncommittedFiles: [], unpushedCommits: [], hasRemote: false };
  }

  // Fails closed like the dispose checks (#2245): a check that can't run is
  // reported as such, never as a clean or already-removed worktree.
  const wt = agent.worktreePath;
  const branch = agent.branch || '';
  let wtExists = true;
  const nothing = { branch, uncommittedFiles: [] as GitStatusFile[], unpushedCommits: [] as GitLogEntry[], hasRemote: false };
  const couldNotCheck = (why: string, err: unknown): WorktreeStatus => {
    if (!wtExists) return { isValid: false, ...nothing, worktreeMissing: true, checkError: missingReviewMessage(agentId, err) };
    appLog('core:agent-config', 'warn', 'Could not check worktree before delete', { meta: { agentId } });
    const checkError = err instanceof MissingWorktreeRefusal ? err.message
      : err instanceof FolderInspectionRefusal ? `${why}: ${err.message}` : why;
    return { isValid: true, ...nothing, checkError };
  };
  const gitRoot = agent.controllerHelper && agent.targetProjectPath ? agent.targetProjectPath : projectPath;
  // Removing a link loses nothing behind it.
  if (isFolderLink(wt)) return { ...nothing, isValid: true, folderIsLink: true };
  try {
    const kind = await agentFolderKind(projectPath, agent);
    if (kind === 'plain') {
      const review = await reviewPlainAgentFolder(wt);
      const problem = plainFolderReviewMessage(review);
      return {
        ...nothing, branch: '', isValid: true, plainFolder: true,
        uncommittedFiles: review.entries.filter(({ kind }) => kind !== 'generated' && kind !== 'folder').map(({ name }) => ({
          path: plainFolderDisplayName(name), status: '??', staged: false,
        })),
        ...(problem && { checkError: problem }),
        ...(!review.complete && { unlisted: true as const }),
      };
    }
    if (kind === 'git' && agent.creation?.cleanupPending) {
      return { ...nothing, isValid: true, checkError: interruptedCheckoutReview };
    }
    wtExists = kind === 'git';
  } catch (error) {
    return couldNotCheck('could not inspect its folder', error);
  }
  if (!wtExists) {
    if (!branch) return { isValid: false, ...nothing };
    try {
      if (!(await probeGitWorkTree(gitRoot))) {
        // Without a start commit, no repository means nothing on disk to lose.
        return recordsStartCommit(agent)
          ? { isValid: false, ...nothing, worktreeMissing: true, checkError: unavailableRepositoryReview }
          : { isValid: false, ...nothing };
      }
    } catch (err) {
      return couldNotCheck("couldn't read the project's repository", err);
    }
    // With the folder gone, the branch is checked from the project.
    return missingWorktreeStatus(projectPath, gitRoot, agent, wt, branch, alsoDeletedBranches, couldNotCheck);
  }

  // Clubhouse's own config in the worktree is not the agent's work.
  const [statusResult, commitsResult] = await Promise.allSettled([
    uncommittedChanges(wt),
    commitsLostWith(agent, wt, true, alsoDeletedBranches),
  ]);
  if (statusResult.status === 'rejected') return couldNotCheck("couldn't read its uncommitted files", statusResult.reason);
  if (commitsResult.status === 'rejected') return couldNotCheck("couldn't list the commits deleting it would lose", commitsResult.reason);
  if (!commitsResult.value) return { isValid: false, ...nothing };

  return {
    isValid: true,
    branch,
    uncommittedFiles: statusResult.value.map(toGitStatusFile),
    unpushedCommits: commitsResult.value.commits,
    hasRemote: commitsResult.value.hasRemote,
  };
}

/** A "Save as patch, then delete" under way, once its patch is written and proven. */
export interface SavePatchScope {
  savePath: string;
  /** The worktree folder as it was when the person was asked. */
  witness: WorktreeWitness;
  removalAttempted: boolean;
  worktreeRemoved: boolean;
  recordRemoved: boolean;
  branch?: DeleteResult['branch'];
  /**
   * Throws unless this is the agent the patch was made for, unchanged and
   * stopped, and the patch is on disk as proven. `row` is its record as just
   * read, null when it's gone.
   */
  check(projectPath: string, agentId: string, row?: DurableAgentConfig | null): void;
  /** Whether the patch on disk is still the proven one. */
  patchIntact(): boolean;
  /** Runs right before each removal: also throws when anything in the worktree changed since the patch. */
  beforeRemoval(): Promise<void>;
}

export const savePatchScope = new AsyncLocalStorage<SavePatchScope>();
