import { agentFolderKind, reviewPlainAgentFolder, plainFolderReviewMessage } from './agent-folder-review';
/**
 * What deleting an agent would lose: uncommitted files and commits that are
 * saved nowhere else, in its worktree, on its branch and in the temporary
 * worktrees in its scratch folder. Every check fails closed: when git can't
 * answer, it throws, and the caller doesn't delete.
 */

import { innerWorktrees, isFolderLink } from './agent-folder-removal';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { errorText } from '../../shared/error-text';
import { wouldLoseWork } from '../../shared/helper-work-summary';
import type { DurableAgentConfig, GitLogEntry, HelperDisposeChecks, HelperDisposeCommit, ScratchWorktreeAtRisk } from '../../shared/types';
import { FolderInspectionRefusal, hasUnverifiedHelperTarget, INTERRUPTED_HELPER_TARGET } from './agent-errors';
import { execGitFileAsync } from './agent-git';
import { agentScratchDir, existingScratchDirectory, sameScratchDirectory, type ScratchDirectory } from './agent-scratch';
import { scratchInUse } from './agent-scratch-cleanup';
import { uncommittedPorcelain } from './clubhouse-owned-files';
import { assertDeleteReview, hasDeleteReview, noteDeleteReviewEffect, noteDeleteReviewProgress } from './delete-review-guard';
import { pathExists } from './fs-utils';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { insideWithoutLinks, isWithin } from './managed-agents/worktree-paths';
import { assertRemoteManagementAuthority } from './remote-management-authority';
import { unfinishedGitOperation, unfinishedInRecord } from './unfinished-git-operation';

/** A full commit SHA. */
export const SHA_PATTERN = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i;
/** Safe abbreviated or full commit SHA accepted for `hand_off`'s `landingCommit` (#5883). */
export const LANDING_COMMIT_PATTERN = /^[0-9a-f]{7,64}$/i;

const nothingLost = (): HelperDisposeChecks => ({ dirty: 0, unpushed: 0, unmerged: 0 });

/** Deleting loses nothing only when the worktree is clean, no Git operation is unfinished, all work is saved and every check ran. */
export function hasWorkAtRisk(checks: HelperDisposeChecks): boolean {
  return wouldLoseWork(checks) || !!checks.error;
}

// --- Asking git ---

/** git's trimmed answer, or null for the "no" it gives by exiting with 1. Any other failure throws. */
async function gitOrNo(args: string[], cwd: string): Promise<string | null> {
  try {
    return (await execGitFileAsync(args, cwd)).trim();
  } catch (err) {
    // telemetry-exempt: exit 1 is the answer; a real git failure is rethrown.
    if ((err as { code?: unknown } | null)?.code === 1) return null;
    throw err;
  }
}

/** A `git rev-list --count` result. Any failure throws, so a check never reads as zero. */
async function countCommits(args: string[], cwd: string): Promise<number> {
  const all = ['rev-list', '--count', ...args];
  const out = (await execGitFileAsync(all, cwd)).trim();
  const n = Number.parseInt(out, 10);
  if (!Number.isFinite(n)) throw new Error(`git ${all.join(' ')} returned "${out}"`);
  return n;
}

const localBranchExists = async (branch: string, cwd: string): Promise<boolean> =>
  await gitOrNo(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], cwd) !== null;

/** The local base branch (main, then master), or null when neither exists. */
async function localBaseBranch(cwd: string): Promise<string | null> {
  for (const candidate of ['main', 'master']) {
    if (await localBranchExists(candidate, cwd)) return candidate;
  }
  return null;
}

/** The branch checked out in `cwd`; undefined on a detached HEAD. */
async function checkedOutBranch(cwd: string): Promise<string | undefined> {
  const head = await gitOrNo(['symbolic-ref', '--quiet', 'HEAD'], cwd);
  return head?.startsWith('refs/heads/') ? head.slice('refs/heads/'.length) : undefined;
}

/** The full commit SHA of a ref or SHA, or null when it is missing. */
async function commitSha(rev: string, cwd: string): Promise<string | null> {
  const sha = await gitOrNo(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], cwd);
  return sha && SHA_PATTERN.test(sha) ? sha.toLowerCase() : null;
}

/**
 * Whether `dir` is inside a git work tree. Only git's own "not a git
 * repository" answer means no; any other failure throws, so a check that
 * can't run never reads as "no repository, nothing to lose".
 */
export async function probeGitWorkTree(dir: string): Promise<boolean> {
  try {
    const status = (await execGitFileAsync(['rev-parse', '--is-inside-work-tree'], dir)).trim();
    if (status === 'true') return true;
    throw new Error(status === 'false' ? 'Git found a repository outside its worktree.' : 'Git returned an unexpected worktree status.');
  } catch (err) {
    if (/not a git repository/i.test(errorText(err))) return false;
    throw err;
  }
}

/** The repository an agent's worktrees belong to; null for a controller helper in a scratch folder without git (#4749). */
function agentGitRoot(projectPath: string, agent: DurableAgentConfig): string | null {
  if (agent.controllerHelper && !agent.targetProjectPath && !agent.branch) return null;
  return agent.controllerHelper && agent.targetProjectPath ? agent.targetProjectPath : projectPath;
}

/**
 * The local branches deleting an agent deletes or leaves without a worktree:
 * its recorded branch and the branch its worktree has checked out.
 */
export async function branchesDisposedWith(agent: DurableAgentConfig, projectPath?: string): Promise<string[]> {
  const names = agent.branch ? [agent.branch] : [];
  const wt = agent.worktreePath;
  const kind = projectPath ? await agentFolderKind(projectPath, agent, 'inspect-linked') : undefined;
  if (kind === 'plain') return [];
  const checkout = kind === 'git' || kind === undefined && wt && await pathExists(path.join(wt, '.git'));
  const checkedOut = wt && checkout ? await checkedOutBranch(wt) : undefined;
  return checkedOut === undefined ? names : [...names, checkedOut];
}

// --- Commits saved nowhere else ---

/** What outlives the deletion in one repository. */
interface Survivors {
  /** The remotes' names. With one, only pushed work is safe; without, work on a local branch that stays is. */
  remotes: string[];
  /** Branches that go, or lose their worktree, with the deletion: work on one of these alone is not safe. */
  doomed: string[];
  /** Where the helper's own work starts, once verified. Shared history before it is safe while another ref still has it (#5883). */
  start?: string | null;
}

async function survivorsIn(cwd: string, doomed: string[]): Promise<Survivors> {
  const remotes = (await execGitFileAsync(['remote'], cwd)).split(/\r?\n/).map((r) => r.trim()).filter(Boolean);
  // A remote with no remote-tracking refs was never fetched; every commit
  // would read as unpushed, which says nothing useful.
  if (remotes.length > 0 && !(await execGitFileAsync(['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes'], cwd)).trim()) {
    throw new FolderInspectionRefusal('its remote has never been fetched');
  }
  return { remotes, doomed };
}

const stayingBranches = (s: Survivors): string[] => [...[...new Set(s.doomed)].map((r) => `--exclude=${r}`), '--branches'];

/** The `--not` arguments that leave the unsaved commits; with two sets, a commit either one leaves is unsaved. */
function savedRefs(s: Survivors): string[][] {
  if (!s.remotes.length) return [stayingBranches(s)];
  if (!s.start) return [['--remotes']];
  return [['--remotes', s.start], ['--remotes', ...stayingBranches(s)]];
}

/** How many commits on `refs` deleting them would lose. */
async function countUnsaved(refs: string[], s: Survivors, cwd: string): Promise<number> {
  const [first, second] = savedRefs(s);
  const a = await countCommits([...refs, '--not', ...first], cwd);
  if (!second) return a;
  const b = await countCommits([...refs, '--not', ...second], cwd);
  if (a === 0 || b === 0) return a + b;
  // Exact cardinality via inclusion-exclusion: |A ∪ B| = |A| + |B| - |A ∩ B|.
  return a + b - await countCommits([...refs, '--not', '--remotes', s.start!, ...stayingBranches(s)], cwd);
}

/** A ref that goes with the agent, and how a refusal names it. */
interface DoomedRef { ref: string; label: string }

/** Most unpushed commits listed in a helper dispose refusal (#5883). */
const MAX_LISTED_UNPUSHED_COMMITS = 10;

/**
 * The first unsaved commits, labeled with the ref each was found on (#5883).
 * Best-effort courtesy detail: a failure is logged and returns what was
 * collected, without weakening the blocking count.
 */
async function listUnsaved(targets: DoomedRef[], s: Survivors, cwd: string): Promise<HelperDisposeCommit[]> {
  const result = new Map<string, HelperDisposeCommit>();
  const limit = MAX_LISTED_UNPUSHED_COMMITS;
  try {
    for (const { ref, label } of targets) {
      for (const saved of savedRefs(s)) {
        if (result.size >= limit) break;
        const out = await execGitFileAsync(['log', `--max-count=${limit}`, '--format=%H%x1f%h%x1f%s', ref, '--not', ...saved, '--'], cwd);
        for (const line of out.split(/\r?\n/)) {
          const [full, sha, ...subject] = line.split('\x1f');
          if (full && sha && result.size < limit && !result.has(full)) result.set(full, { sha, subject: subject.join('\x1f'), ref: label });
        }
      }
    }
  } catch {
    // telemetry-exempt: keep the warning without Git output, which can include paths.
    appLog('core:agent-config', 'warn', 'Could not list unpushed commit details for dispose check');
  }
  return [...result.values()];
}

// --- Work that landed on the remote's default branch in another form (#5883) ---

interface RemoteDefaultBranch {
  /** Full remote-tracking ref, e.g. `refs/remotes/origin/main`. */
  ref: string;
  /** Short display name, e.g. `origin/main`. */
  name: string;
  /** Resolved full commit SHA of `ref`. */
  sha: string;
}

/**
 * The remote's default branch (e.g. `origin/main`) from local remote-tracking
 * refs, without touching the network. Prefers `origin`, or the sole remote
 * when there is only one. Null when it can't be told unambiguously.
 */
async function findRemoteDefaultBranch(cwd: string, remotes: string[]): Promise<RemoteDefaultBranch | null> {
  const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null;
  if (!remote) return null;
  const head = await gitOrNo(['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`], cwd);
  const candidates = [...(head?.startsWith('refs/remotes/') ? [head] : []), `refs/remotes/${remote}/main`, `refs/remotes/${remote}/master`];
  for (const ref of candidates) {
    const sha = await commitSha(ref, cwd);
    if (sha) return { ref, name: ref.slice('refs/remotes/'.length), sha };
  }
  return null;
}

/**
 * The commit to test landed content against: `recorded` when it is a commit on
 * the remote's default branch (so proof still works if that branch moved on and
 * edited the same lines), else that branch's tip.
 */
async function landingCommit(recorded: string | undefined, remoteDefault: RemoteDefaultBranch, cwd: string): Promise<string> {
  const sha = recorded && LANDING_COMMIT_PATTERN.test(recorded) ? await commitSha(recorded, cwd) : null;
  const landed = sha && await gitOrNo(['merge-base', '--is-ancestor', sha, remoteDefault.ref], cwd) !== null;
  return landed ? sha : remoteDefault.sha;
}

/** A commit's tree SHA; null, logged, on any git error, so nothing is proved with it. */
async function treeSha(commit: string, cwd: string): Promise<string | null> {
  try {
    const sha = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `${commit}^{tree}`], cwd)).trim();
    return SHA_PATTERN.test(sha) ? sha.toLowerCase() : null;
  } catch {
    // telemetry-exempt: only the verified commit id belongs in the warning.
    appLog('core:agent-config', 'warn', 'Could not resolve tree SHA for landing commit proof', { meta: { commitSha: commit } });
    return null;
  }
}

/**
 * Git-proven landed content: true ONLY when merging `refSha` into the landing
 * commit is clean AND changes nothing. False on conflicts, unrelated histories,
 * git versions lacking `merge-tree --write-tree`, or any other git error.
 */
async function isLandedIn(landing: { sha: string; tree: string }, refSha: string, cwd: string): Promise<boolean> {
  try {
    const out = await execGitFileAsync(['merge-tree', '--write-tree', landing.sha, refSha], cwd);
    return (out.trim().split(/\r?\n/)[0] ?? '').trim().toLowerCase() === landing.tree;
  } catch (err) {
    // telemetry-exempt: exit 1 is a merge conflict, so not proved; anything else is logged.
    if ((err as { code?: unknown } | null)?.code !== 1) {
      appLog('core:agent-config', 'warn', 'Could not verify landed content with Git. Treating commits as unpushed.', {
        meta: { landingSha: landing.sha, refSha },
      });
    }
    return false;
  }
}

/** A commit SHA abbreviated for display, falling back to its 7-char prefix. */
async function abbreviateSha(sha: string, cwd: string): Promise<string> {
  try {
    const short = (await execGitFileAsync(['rev-parse', '--short', sha], cwd)).trim();
    if (/^[0-9a-f]{4,64}$/i.test(short)) return short.toLowerCase();
  } catch {
    // telemetry-exempt: display only
  }
  return sha.slice(0, 7);
}

// --- The agent's own worktree and branch ---

/**
 * What deleting the agent destroys: the worktree's HEAD (while its folder is
 * there) and the agent's branch. `own` holds their short branch names;
 * `targets` lists `HEAD` and the branch once when they are the same.
 */
async function refsDeletedWith(agent: DurableAgentConfig, cwd: string, wtExists: boolean): Promise<{ refs: string[]; own: string[]; targets: DoomedRef[] }> {
  const branch = agent.branch && await localBranchExists(agent.branch, cwd) ? agent.branch : undefined;
  const head = wtExists ? await checkedOutBranch(cwd) : undefined;
  const branchRef = branch === undefined ? [] : [`refs/heads/${branch}`];
  return {
    refs: [...branchRef, ...(wtExists ? ['HEAD'] : [])],
    own: [branch, head].filter((name): name is string => name !== undefined),
    targets: [
      ...(wtExists ? [{ ref: 'HEAD', label: head ?? 'HEAD' }] : []),
      ...(branch !== head ? branchRef.map((ref) => ({ ref, label: branch! })) : []),
    ],
  };
}

function parseLogLine(line: string): GitLogEntry | null {
  // format: hash|shortHash|subject|author|date
  const parts = line.split('|');
  if (parts.length < 5) return null;
  return {
    hash: parts[0],
    shortHash: parts[1],
    subject: parts.slice(2, -2).join('|'), // subject may contain |
    author: parts[parts.length - 2],
    date: parts[parts.length - 1],
  };
}

/** The commits deleting the agent would lose, for the delete dialog; null when its worktree folder and its branch are both gone. */
export async function commitsLostWith(
  agent: DurableAgentConfig, cwd: string, wtExists: boolean, alsoDeleted: string[],
): Promise<{ commits: GitLogEntry[]; hasRemote: boolean } | null> {
  const { refs, own } = await refsDeletedWith(agent, cwd, wtExists);
  if (refs.length === 0) return null;
  const survivors = await survivorsIn(cwd, [...own, ...alsoDeleted]);
  const [saved] = savedRefs(survivors);
  const log = await execGitFileAsync(['log', '--format=%H|%h|%s|%an|%ai', ...refs, '--not', ...saved], cwd);
  const commits = log.trim().split('\n').filter(Boolean).map(parseLogLine).filter((e): e is GitLogEntry => e !== null);
  return { commits, hasRemote: survivors.remotes.length > 0 };
}

/** The unsaved commits on `targets`, unless they start at the helper's first commit or git proves that they landed. */
async function unpushedWork(
  agent: DurableAgentConfig, refs: string[], targets: DoomedRef[], survivors: Survivors, remoteDefault: RemoteDefaultBranch | null, cwd: string,
): Promise<Pick<HelperDisposeChecks, 'unpushed' | 'landedProof' | 'unpushedCommits'>> {
  let total = await countUnsaved(refs, survivors, cwd);
  if (total === 0) return { unpushed: 0 };
  // Older shared history is left out ONLY while a surviving local or remote ref still has it.
  const recordedStart = agent.createdFromCommit ?? agent.branchStartSha;
  const start = survivors.remotes.length && recordedStart && SHA_PATTERN.test(recordedStart) ? await commitSha(recordedStart, cwd) : null;
  const saved = { ...survivors, start };
  if (start) total = await countUnsaved(refs, saved, cwd);
  if (total === 0) return { unpushed: 0 };

  let unlanded = targets;
  const landingSha = remoteDefault && await landingCommit(agent.handoff?.landingCommit, remoteDefault, cwd);
  const landingTree = landingSha && await treeSha(landingSha, cwd);
  if (remoteDefault && landingSha && landingTree) {
    unlanded = [];
    // Every ref that goes and holds unsaved commits must pass.
    for (const target of targets) {
      if (targets.length > 1 && await countUnsaved([target.ref], saved, cwd) === 0) continue;
      const sha = await commitSha(target.ref, cwd);
      if (!sha || !await isLandedIn({ sha: landingSha, tree: landingTree }, sha, cwd)) unlanded.push(target);
    }
    if (unlanded.length === 0) {
      const shortCommit = await abbreviateSha(landingSha, cwd);
      return { unpushed: 0, landedProof: { commitCount: total, commit: landingSha, shortCommit, remoteDefaultBranch: remoteDefault.name } };
    }
  }
  const unpushed = unlanded.length === targets.length ? total : await countUnsaved(unlanded.map((t) => t.ref), saved, cwd);
  const unpushedCommits = unpushed > 0 ? await listUnsaved(unlanded, saved, cwd) : [];
  return { unpushed, ...(unpushedCommits.length > 0 && { unpushedCommits }) };
}

/** What merged work is compared with: the remote's default branch, else the local main or master, else the parent's branch. */
async function mergeBase(remoteDefault: RemoteDefaultBranch | null, parentBranch: string | undefined, cwd: string): Promise<{ ref: string; name: string } | null> {
  if (remoteDefault) return remoteDefault;
  const name = await localBaseBranch(cwd) ?? (parentBranch && await localBranchExists(parentBranch, cwd) ? parentBranch : null);
  return name === null ? null : { ref: `refs/heads/${name}`, name };
}

async function ownWork(gitRoot: string, agent: DurableAgentConfig, wtExists: boolean, parentBranch: string | undefined, alsoDisposed: string[]): Promise<HelperDisposeChecks> {
  const wt = agent.worktreePath;

  // With neither a worktree nor a recorded branch there is no own Git work
  // to check. The caller still checks for worktrees in the agent's scratch.
  if (!wtExists && !agent.branch) return nothingLost();
  // No worktree and no repository: nothing on disk to lose.
  if (!wtExists && !(await probeGitWorkTree(gitRoot))) return nothingLost();
  const cwd = wtExists ? wt : gitRoot;

  const { refs, own, targets } = await refsDeletedWith(agent, cwd, wtExists);
  // Without Clubhouse's own config (clubhouse-owned-files.ts); throws, and so blocks, if git fails.
  const dirty = wtExists ? (await uncommittedPorcelain(cwd)).length : 0;
  const unfinished = wtExists ? unfinishedGitOperation(cwd) : undefined;
  // The worktree folder and the branch are both gone already.
  if (refs.length === 0) return nothingLost();

  const survivors = await survivorsIn(cwd, [...own, ...alsoDisposed]);
  const remoteDefault = survivors.remotes.length ? await findRemoteDefaultBranch(cwd, survivors.remotes) : null;
  const unpushed = await unpushedWork(agent, refs, targets, survivors, remoteDefault, cwd);
  // Information only.
  const base = await mergeBase(remoteDefault, parentBranch, cwd);
  const unmerged = base ? await countCommits([...refs, '--not', base.ref], cwd) : null;
  return { dirty, ...unpushed, ...(unfinished && { unfinished }), unmerged, ...(base && { unmergedBase: base.name }) };
}

/**
 * The checks before an agent's worktree and branch are deleted: uncommitted
 * files, commits that would be destroyed, and commits not merged into the base
 * branch. `parentBranch`: its parent's, when that is in the same repository.
 * `alsoDisposed`: the branches of every other helper deleted in the same
 * cascade; work that survives only on one of those is not safe. Throws when a
 * check can't run.
 */
export async function workLostWith(
  projectPath: string, agent: DurableAgentConfig, parentBranch: string | undefined, alsoDisposed: string[],
): Promise<HelperDisposeChecks> {
  const gitRoot = agentGitRoot(projectPath, agent);
  // Only a link would be removed, so nothing behind it is at risk.
  const link = !!agent.worktreePath && isFolderLink(agent.worktreePath);
  const kind = link ? 'link' : await agentFolderKind(projectPath, agent, 'inspect-linked');
  if (kind === 'git' && agent.creation?.cleanupPending) {
    return { ...nothingLost(), error: agent.creation.reason ?? 'This interrupted checkout requires manual review.' };
  }
  const plain = kind === 'plain' && agent.worktreePath ? await reviewPlainAgentFolder(agent.worktreePath) : undefined;
  const blocked = plain && plainFolderReviewMessage(plain);
  if (blocked) return { dirty: plain!.entries.length, unpushed: 0, unmerged: null, error: blocked };
  if (!gitRoot) return nothingLost();
  let checks = kind === 'plain' || kind === 'link' ? nothingLost() : await ownWork(gitRoot, agent, kind === 'git', parentBranch, alsoDisposed);
  const nested = kind === 'git' ? await nestedWorkAtRisk(gitRoot, agent.worktreePath!) : [];
  if (nested.length) checks = { ...withWorkIn(checks, nested), nested };
  const worktrees = await listScratchWorktrees(gitRoot, agent.id);
  if (worktrees.length === 0) return checks;
  const doomed = [...await branchesDisposedWith(agent, projectPath), ...alsoDisposed];
  const scratch: ScratchWorktreeAtRisk[] = [];
  for (const worktree of worktrees) {
    const found = await scratchWorkAtRisk(worktree, gitRoot, doomed);
    if (wouldLoseWork(found)) scratch.push(found);
  }
  if (scratch.length === 0) return checks;
  return { ...withWorkIn(checks, scratch), scratch };
}

/** The checks with the work in these other worktrees counted too. */
function withWorkIn(checks: HelperDisposeChecks, others: ScratchWorktreeAtRisk[]): HelperDisposeChecks {
  const unfinished = checks.unfinished ?? others.find(entry => entry.unfinished)?.unfinished;
  return {
    ...checks,
    ...(unfinished && { unfinished }),
    dirty: others.reduce((sum, entry) => sum + entry.dirty, checks.dirty),
    unpushed: others.reduce((sum, entry) => sum + entry.unpushed, checks.unpushed),
  };
}

/**
 * Work in the project's other Git worktrees inside the agent's folder, which go with it. Commits count only when no
 * ref holds them: their branches stay. Throws when Git can't answer.
 */
export async function nestedWorkAtRisk(gitRoot: string, folder: string): Promise<ScratchWorktreeAtRisk[]> {
  const found: ScratchWorktreeAtRisk[] = [];
  for (const { id, dir, checkout, inside, linked, onBranch } of await innerWorktrees(gitRoot, folder)) {
    // With a `.git` file that names something else, what is there is not this worktree, and Git isn't run in it.
    const dirty = linked ? (await uncommittedPorcelain(checkout)).length : 0;
    const unpushed = onBranch ? 0 : await countCommits([`worktrees/${id}/HEAD`, '--not', '--branches', '--remotes', '--tags'], gitRoot);
    const unfinished = unfinishedInRecord(dir);
    const entry = { path: inside, dirty, unpushed, ...(unfinished && { unfinished }) };
    if (wouldLoseWork(entry)) found.push(entry);
  }
  return found;
}

// --- Temporary worktrees in the agent's scratch folder (#5269) ---

interface ScratchWorktree {
  path: string;
  /** The commit git records for it; used when its folder is gone. */
  head: string;
  branch?: string;
  locked: boolean;
}

/** realpath, also for a folder that is gone: its nearest existing parent is resolved. */
async function realPathAllowingMissing(target: string): Promise<string> {
  try {
    return await fsp.realpath(target);
  } catch (err) {
    const parent = path.dirname(target);
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || parent === target) throw err;
    return path.join(await realPathAllowingMissing(parent), path.basename(target));
  }
}

/**
 * The repository's linked worktrees whose real path is inside the agent's
 * scratch folder. Nothing outside it is ever returned. Throws when git can't
 * answer.
 */
async function listScratchWorktrees(gitRoot: string, agentId: string): Promise<ScratchWorktree[]> {
  const scratch = await existingScratchDirectory(agentId);
  if (!scratch || !(await probeGitWorkTree(gitRoot))) return [];
  const scratchRoot = await fsp.realpath(scratch.dir);
  const found: ScratchWorktree[] = [];
  const listed = await execGitFileAsync(['worktree', 'list', '--porcelain'], gitRoot);
  for (const block of listed.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const field = (name: string) => lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
    const listedPath = field('worktree');
    if (!listedPath) continue;
    const real = await realPathAllowingMissing(path.resolve(listedPath));
    const inside = path.relative(scratchRoot, real);
    if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) continue;
    found.push({
      path: real,
      head: field('HEAD') ?? '',
      branch: field('branch')?.replace(/^refs\/heads\//, ''),
      locked: lines.some((line) => line === 'locked' || line.startsWith('locked ')),
    });
  }
  return found;
}

/**
 * What removing a scratch worktree would lose: uncommitted files, and commits
 * on its HEAD that are neither pushed (when a remote exists) nor reachable
 * from a surviving local branch / local base branch (`main`/`master`).
 *
 * Deliberately does NOT apply the helper's `landedProof` or `createdFromCommit`
 * exemptions: temporary scratch worktrees may hold unrelated commits, so they
 * remain protected unless explicitly pushed or merged into a surviving base.
 * A local base branch is never treated as surviving if it is itself checked
 * out in this scratch worktree or in `doomed` (#5883).
 */
async function scratchWorkAtRisk(worktree: ScratchWorktree, gitRoot: string, doomed: string[]): Promise<ScratchWorktreeAtRisk> {
  const exists = await pathExists(worktree.path);
  if (exists && !(await pathExists(path.join(worktree.path, '.git')))) {
    throw new Error(`${worktree.path} is not a git worktree`);
  }
  const cwd = exists ? worktree.path : gitRoot;
  const dirty = exists ? (await uncommittedPorcelain(cwd)).length : 0;
  const unfinished = exists ? unfinishedGitOperation(cwd) : undefined;
  const ref = exists ? 'HEAD' : worktree.head;
  const survivors = await survivorsIn(cwd, [...(worktree.branch ? [worktree.branch] : []), ...doomed]);
  // With a remote, commits merged into local main/master are also kept unless
  // that base branch itself is being deleted or checked out only in this worktree.
  // Without a remote, every branch that stays counts already.
  const base = survivors.remotes.length ? await localBaseBranch(cwd) : null;
  const kept = base && !survivors.doomed.includes(base) ? [`refs/heads/${base}`] : [];
  const unpushed = await countCommits([ref, '--not', ...savedRefs(survivors)[0], ...kept], cwd);
  return { path: worktree.path, dirty, unpushed, ...(unfinished && { unfinished }) };
}

/**
 * Remove the agent's scratch worktrees that lose nothing, checked again just
 * before each removal. One with work, locked, or that can't be checked or
 * removed stays and is logged. Never `--force`, never `worktree prune` (it
 * would reach worktrees elsewhere), never a branch. Only return a directory
 * eligible for further cleanup when nothing was kept or failed. A reviewed
 * delete whose approval lapses before the empty folder is removed is thrown to.
 */
export async function removeScratchWorktrees(
  projectPath: string, agent: DurableAgentConfig,
): Promise<ScratchDirectory | undefined> {
  // Disposal can re-read a different row after its earlier folder checks.
  if (hasUnverifiedHelperTarget(agent)) throw new FolderInspectionRefusal(INTERRUPTED_HELPER_TARGET);
  const gitRoot = agentGitRoot(projectPath, agent);
  const dir = agentScratchDir(agent.id);
  if (!dir) return;
  let scratch: ScratchDirectory | undefined;
  const keptPaths: string[] = [];
  const kept = (worktreePath: string, reason: string) => {
    keptPaths.push(worktreePath);
    appLog('core:agent-config', 'warn', 'Kept a temporary worktree', { meta: { agentId: agent.id, reason } });
  };
  let worktrees: ScratchWorktree[];
  let doomed: string[];
  try {
    scratch = await existingScratchDirectory(agent.id);
    if (!scratch || scratchInUse(scratch, projectPath)) return;
    if (!gitRoot) return scratch;
    worktrees = await listScratchWorktrees(gitRoot, agent.id);
    if (worktrees.length === 0) return scratch;
    doomed = await branchesDisposedWith(agent, projectPath);
  } catch {
    // telemetry-exempt: logged in fixed words. Nothing is removed.
    kept(dir, 'could not verify temporary worktrees');
    return;
  }
  // An ignored nested worktree can be invisible to its parent's cleanliness check.
  // Check children first so removing the parent cannot erase one we kept.
  for (const worktree of worktrees.sort((a, b) => b.path.length - a.path.length)) {
    if (keptPaths.some(child => isWithin(worktree.path, child))) { kept(worktree.path, 'contains a kept worktree'); continue; }
    if (worktree.locked) { kept(worktree.path, 'locked'); continue; }
    // Only the filesystem and Git work is best effort. An approval refusal ends this item.
    let checkingReview = false;
    try {
      const found = await scratchWorkAtRisk(worktree, gitRoot, doomed);
      if (wouldLoseWork(found)) { kept(worktree.path, 'has uncommitted or unpushed work, or an unfinished Git operation'); continue; }
      checkingReview = hasDeleteReview();
      await assertDeleteReview(projectPath, agent.id);
      checkingReview = false;
      if (!await sameScratchDirectory(scratch)) return;
      if (!await insideWithoutLinks(await fsp.realpath(dir), worktree.path)) {
        kept(worktree.path, 'worktree path changed');
        continue;
      }
      if (scratchInUse(scratch, projectPath)) return;
      checkingReview = hasDeleteReview();
      noteDeleteReviewEffect();
      checkingReview = false;
      // git's own cleanliness check must see untracked files whatever the user's config says.
      await execGitFileAsync(['-c', 'status.showUntrackedFiles=normal', 'worktree', 'remove', '--', worktree.path], gitRoot);
      noteDeleteReviewProgress('scratch');
    } catch (err) {
      // telemetry-exempt: only verification and removal failures are kept in fixed words.
      if (checkingReview) throw err;
      kept(worktree.path, 'could not verify or remove a temporary worktree');
    }
  }
  // Leave non-worktree contents until the agent has actually been disposed.
  if (keptPaths.length) return;
  try {
    if (!await sameScratchDirectory(scratch)) return;
    const entries = await fsp.readdir(dir);
    if (scratchInUse(scratch, projectPath)) return;
    if (entries.length) return scratch;
  } catch {
    // telemetry-exempt: best effort only, nothing more will be removed.
    kept(dir, 'could not finish temporary folder cleanup');
    return;
  }
  // Outside the catches, so a refusal ends the delete. Nothing is awaited between this and the removal.
  if (hasDeleteReview()) noteDeleteReviewEffect();
  try {
    assertRemoteManagementAuthority();
    await fsp.rmdir(dir);
    noteDeleteReviewProgress('scratch');
  } catch (err) {
    // telemetry-exempt: best effort only, nothing more will be removed.
    logFailure('core:agent-config', 'Failed to remove empty agent scratch directory', err);
    kept(dir, 'could not finish temporary folder cleanup');
  }
}
