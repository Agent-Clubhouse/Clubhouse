/** Saving what is in an agent's worktree, by commit and push, before the agent is deleted. */
import { execFile } from 'child_process';
import { DurableAgentConfig } from '../../shared/types';
import { appLog } from './log-service';
import {
  MAX_SESSION_CONFIG_BYTES,
  SESSION_CONFIG_EXCLUDE_SPECS,
  SESSION_CONFIG_LIST_SPECS,
  SessionConfigRefusalError,
  filterSessionConfigSide,
  filterSessionConfigSideOrThrow,
  isEmptySessionConfigSkeleton,
  isSessionConfigPath,
  reconcileSessionConfigDiffOrThrow,
} from './clubhouse-session-config';
import {
  CONFLICT_CODES,
  assertRegularTreeEntry,
  indexMarkOptions,
  isGoneFromWorktree,
  parseStatusZ,
  parseTreeEntry,
  readSessionConfigDiskFile,
  readSessionConfigIndexEntries,
  readSessionConfigTreeBlob,
  type SessionConfigGit,
  type StatusZEntry,
} from './session-config-git';
import { assertAgentMutationAuthority, ownsAgentBranch, execGitFileAsync } from './agent-git';
import { withoutClubhouseOwnedChanges } from './clubhouse-owned-files';
import { findHiddenGitEdits, type HiddenGitEdit } from './git-hidden-edits';

/**
 * Takes credentials out of git or hook output before it reaches a dialog, a
 * phone or a log: userinfo in a URL, auth headers, token-shaped strings and
 * `password=`-style pairs.
 */
export function redactGitOutput(text: string): string {
  return text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/\b(authorization:\s*(?:basic|bearer|token)\s+)\S+/gi, '$1***')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,})/g, '***')
    .replace(/\b(password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key)(\s*[=:]\s*)\S+/gi, '$1$2***');
}

/** git's own explanation of a failed command (its stderr, else the error message), redacted. */
export function gitFailureText(err: unknown): string {
  const stderr = (err as { stderr?: unknown } | null)?.stderr;
  const text = (typeof stderr === 'string' && stderr.trim()) || (err instanceof Error ? err.message : String(err));
  const redacted = redactGitOutput(text.trim());
  return redacted.length > 600 ? `${redacted.slice(0, 600)}…` : redacted;
}

/** What saveWorktreeBeforeDelete did, so a caller can say what happened. */
export interface SavedBeforeDelete {
  committed: boolean;
  /** The branch was pushed; false only when there is no remote to push to. */
  pushed: boolean;
  /** Config files without entries of the user's on disk, so the user's version in git was kept. */
  kept?: string[];
}

/** Runs git, with `input` on its stdin if there is any. */
function runGit(args: string[], cwd: string, { env, input }: { env?: NodeJS.ProcessEnv; input?: string }): Promise<string> {
  assertAgentMutationAuthority();
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd, encoding: 'utf-8', maxBuffer: SAVE_MAX_BUFFER, env }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    if (input === undefined) return;
    child.stdin?.on('error', () => {
      // telemetry-exempt: git exit status is reported by execFile callback.
    });
    child.stdin?.end(input);
  });
}

const execGitLiteralAsync = (args: string[], cwd: string): Promise<string> =>
  runGit(args, cwd, { env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' } });

function readBlobAsync(oid: string, cwd: string): Promise<Buffer> {
  assertAgentMutationAuthority();
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['cat-file', 'blob', oid],
      { cwd, encoding: 'buffer' as const, maxBuffer: MAX_SESSION_CONFIG_BYTES + 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      },
    );
  });
}

/** Whether `ref` names a commit; an unborn HEAD doesn't. */
async function hasCommit(wt: string, ref: string): Promise<boolean> {
  try {
    return /^[0-9a-f]{40,64}$/i.test((await execGitFileAsync(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], wt)).trim());
  } catch {
    // telemetry-exempt: a missing revision is the answer.
    return false;
  }
}

const isConflicted = (entry: StatusZEntry): boolean => CONFLICT_CODES.has(`${entry.x}${entry.y}`);

const sessionGit = (wt: string): SessionConfigGit => ({
  text: (args) => execGitLiteralAsync(args, wt),
  blob: (oid) => readBlobAsync(oid, wt),
  hasCommit: (ref) => hasCommit(wt, ref),
});

async function readWorktreeStagedSessionFile(wt: string, entry: { mode: string; oid: string }, rel: string): Promise<{ mode: string; raw: Buffer }> {
  if (entry.mode !== '100644' && entry.mode !== '100755') {
    throw new SessionConfigRefusalError('session_config_unsupported_mode', rel);
  }
  const sizeText = (await execGitFileAsync(['cat-file', '-s', entry.oid], wt)).trim();
  if (!/^\d+$/.test(sizeText) || Number(sizeText) > MAX_SESSION_CONFIG_BYTES) {
    throw new SessionConfigRefusalError('session_config_too_large', rel);
  }
  return { mode: entry.mode, raw: await readBlobAsync(entry.oid, wt) };
}

/** Whether a config file has nothing of the user's: only generated entries, or none, as when Clubhouse took its own out. */
function hasNoOwnEntries(rel: string, raw: Buffer): boolean {
  const side = filterSessionConfigSideOrThrow(rel, raw);
  return side.kind === 'omit' || (side.kind === 'unchanged' && isEmptySessionConfigSkeleton(rel, side.content));
}

/**
 * Refuses when a marked file has content of the person's own on disk that the
 * index doesn't: git reports no change, so the delete would take it along.
 * Committing it isn't an option either, as the mark may be there to keep it local.
 */
async function assertNoUnreportedEdit(wt: string, entry: { mode: string; oid: string }, rel: string, mark: string): Promise<void> {
  const disk = await readSessionConfigDiskFile(wt, rel);
  if (!disk) return;
  const { original, modified, changed } = reconcileSessionConfigDiffOrThrow(rel, (await readWorktreeStagedSessionFile(wt, entry, rel)).raw, disk.raw);
  if (!changed || hasNoOwnEntries(rel, disk.raw)) return;
  // Git may keep other line endings on disk than in the index, so compare what it would store.
  const stored = (content: string) => runGit(['hash-object', '--stdin', '--path', rel], wt, { input: content });
  let same: boolean;
  try {
    same = await stored(original) === await stored(modified);
  } catch {
    throw new SessionConfigRefusalError('session_config_git_read_failed', rel);
  }
  if (!same) throw new SessionConfigRefusalError(mark === '--skip-worktree' ? 'session_config_skip_worktree_edit' : 'session_config_assume_unchanged_edit', rel);
}

/**
 * Refuses when a file git reports deleted still shows generated entries through
 * a linked folder in the worktree: `git add` would save them under the name they
 * have there. Behind a link that leads outside, git adds only the link.
 */
async function assertNoGeneratedCopyBehindLink(wt: string, rel: string): Promise<void> {
  let copy: { raw: Buffer } | null;
  try {
    copy = await readSessionConfigDiskFile(wt, rel);
  } catch (err) {
    if (err instanceof SessionConfigRefusalError && err.reason === 'session_config_outside_worktree') return;
    throw err;
  }
  const { kind } = filterSessionConfigSideOrThrow(rel, copy?.raw ?? null);
  if (kind === 'omit' || kind === 'replace') throw new SessionConfigRefusalError('session_config_renamed', rel);
}

type SaveSessionConfigOp =
  | { kind: 'remove'; path: string }
  | { kind: 'restore-head'; path: string; mode: string; oid: string }
  | { kind: 'stage-sanitized'; path: string; mode: string; content: string };

/**
 * Inspect and classify every changed or staged session config file in `wt` BEFORE
 * any git object is written, index is modified, branch is created, or push runs.
 * Fails closed (`SessionConfigRefusalError`) on any malformed, over-bound,
 * binary, symlinked, conflicted, or unclassifiable session config file.
 */
export async function planWorktreeSessionConfigSave(wt: string): Promise<{ ops: SaveSessionConfigOp[]; kept: string[] }> {
  const [statusRaw, stagedListRaw, markedListRaw] = await Promise.all([
    execGitFileAsync(['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none'], wt, SAVE_MAX_BUFFER),
    execGitFileAsync(['ls-files', '--stage', '-z', '--', ...SESSION_CONFIG_LIST_SPECS], wt, SAVE_MAX_BUFFER),
    execGitFileAsync(['ls-files', '-v', '-z', '--', ...SESSION_CONFIG_LIST_SPECS], wt, SAVE_MAX_BUFFER),
  ]);

  const git = sessionGit(wt);
  const statusEntries = parseStatusZ(statusRaw);
  const candidatePaths = new Set<string>();
  const statusByPath = new Map<string, StatusZEntry>();
  const renamedAway = new Set<string>();

  for (const entry of statusEntries) {
    statusByPath.set(entry.path, entry);
    if (isSessionConfigPath(entry.path)) candidatePaths.add(entry.path);
    if (entry.origPath && isSessionConfigPath(entry.origPath)) {
      candidatePaths.add(entry.origPath);
      if (entry.y === 'R') renamedAway.add(entry.origPath);
      if (!isSessionConfigPath(entry.path)) {
        // Guard against renaming a session config file to a non-session-config name.
        let destDisk = isGoneFromWorktree(entry.x, entry.y) ? null : await readSessionConfigDiskFile(wt, entry.path);
        if (destDisk === null && entry.y === ' ') {
          // Left out of the worktree, so what would be committed is what the index has.
          const [destStaged] = await readSessionConfigIndexEntries(git, entry.path);
          if (destStaged) destDisk = await readWorktreeStagedSessionFile(wt, destStaged, entry.path);
        }
        const destChecked = filterSessionConfigSideOrThrow(entry.origPath, destDisk?.raw ?? null, entry.path);
        if (destChecked.kind === 'omit' || destChecked.kind === 'replace') {
          throw new SessionConfigRefusalError('session_config_renamed', entry.path);
        }
      }
    }
  }

  for (const item of stagedListRaw.split('\0').filter(Boolean)) {
    const match = /^(\d+) ([0-9a-f]{40,64}) (\d+)\t([\s\S]+)$/.exec(item);
    if (match && isSessionConfigPath(match[4])) candidatePaths.add(match[4]);
  }

  const markByPath = new Map(markedListRaw.split('\0').filter(Boolean).map((row) => [row.slice(2), indexMarkOptions(row)[0]]));

  const ops: SaveSessionConfigOp[] = [];
  const kept: string[] = [];
  for (const rel of candidatePaths) {
    const statusRow = statusByPath.get(rel);
    if (statusRow && isConflicted(statusRow)) {
      throw new SessionConfigRefusalError('session_config_conflicted', rel);
    }

    const stagedEntries = await readSessionConfigIndexEntries(git, rel);
    if (stagedEntries.length > 1 || stagedEntries.some((e) => e.stage !== '0')) {
      throw new SessionConfigRefusalError('session_config_conflicted', rel);
    }

    const headEntry = await readSessionConfigTreeBlob(git, 'HEAD', rel);
    filterSessionConfigSideOrThrow(rel, headEntry?.raw ?? null);

    // `git add --intent-to-add` stages a name without content.
    const nameOnly = statusRow?.y === 'A';
    let staged: { mode: string; raw: Buffer } | null = null;
    if (stagedEntries.length === 1 && !nameOnly && stagedEntries[0].oid !== headEntry?.oid) {
      const stagedFile = await readWorktreeStagedSessionFile(wt, stagedEntries[0], rel);
      if (filterSessionConfigSideOrThrow(rel, stagedFile.raw).kind !== 'unchanged') staged = stagedFile;
    }

    // Git's status decides what the worktree changed, never the disk alone: a sparse checkout or
    // skip-worktree leaves files out, or their edits unreported. Then only generated entries
    // that are already staged need to come out.
    const worktreeStatus = statusRow?.y ?? (renamedAway.has(rel) ? 'D' : ' ');
    const mark = markByPath.get(rel);
    if (worktreeStatus === ' ' && mark && stagedEntries.length === 1) await assertNoUnreportedEdit(wt, stagedEntries[0], rel, mark);
    if (worktreeStatus === ' ' && !staged) continue;
    const gone = isGoneFromWorktree(statusRow?.x ?? ' ', worktreeStatus);
    if (gone) await assertNoGeneratedCopyBehindLink(wt, rel);
    let disk = gone || worktreeStatus === ' ' ? null : await readSessionConfigDiskFile(wt, rel);
    // Not on disk without a reported deletion: what would be committed is what the index has.
    if (disk === null && !gone) disk = staged;
    // Clubhouse can write its file over the user's, so one without entries of theirs doesn't say they were removed. Save what git has.
    if (disk && stagedEntries.length === 1 && !nameOnly && hasNoOwnEntries(rel, disk.raw)) {
      const indexFile = await readWorktreeStagedSessionFile(wt, stagedEntries[0], rel);
      const { kind } = filterSessionConfigSideOrThrow(rel, indexFile.raw);
      if (!hasNoOwnEntries(rel, indexFile.raw)) {
        kept.push(rel);
        if (kind === 'unchanged') continue;
        disk = indexFile;
      } else if (kind === 'unchanged') {
        // Staged without any entries: that is what the user chose.
        if (filterSessionConfigSideOrThrow(rel, disk.raw).kind === 'omit') continue;
      } else if (headEntry && !hasNoOwnEntries(rel, headEntry.raw)) {
        disk = indexFile;
      }
    }
    const reconciled = reconcileSessionConfigDiffOrThrow(rel, headEntry?.raw ?? null, disk?.raw ?? null);

    if (disk === null || (!reconciled.changed && headEntry === null)) {
      // Still null without a reported deletion: the file went after git looked, and what is staged is all the user's own.
      if (stagedEntries.length > 0 && (disk !== null || gone)) ops.push({ kind: 'remove', path: rel });
      continue;
    }

    if (!reconciled.changed && headEntry !== null) {
      if (stagedEntries.length !== 1 || stagedEntries[0].oid !== headEntry.oid || stagedEntries[0].mode !== headEntry.mode) {
        ops.push({ kind: 'restore-head', path: rel, mode: headEntry.mode, oid: headEntry.oid });
      }
      continue;
    }

    if (!reconciled.afterPresent) {
      if (stagedEntries.length === 0 || nameOnly) {
        ops.push({ kind: 'remove', path: rel });
      } else {
        ops.push({ kind: 'restore-head', path: rel, mode: headEntry.mode, oid: headEntry.oid });
        kept.push(rel);
      }
      continue;
    }

    const mode = process.platform === 'win32' ? (headEntry?.mode ?? '100644') : disk.mode;
    ops.push({ kind: 'stage-sanitized', path: rel, mode, content: reconciled.modified });
  }

  return { ops, kept };
}

/**
 * Verify every session config file in `ref`'s tree can be classified safely
 * (regular blob, within size limit, valid UTF-8, sanitizer does not refuse).
 */
export async function assertTreeSessionConfigClassifiable(wt: string, ref: string): Promise<void> {
  let treeRaw = '';
  try {
    treeRaw = await execGitFileAsync(['ls-tree', '-r', '-z', '-l', '--full-tree', ref], wt, SAVE_MAX_BUFFER);
  } catch {
    // telemetry-exempt: missing/unborn ref has no tree entries to check.
    return;
  }
  for (const item of treeRaw.split('\0').filter(Boolean)) {
    const entry = parseTreeEntry(item);
    if (!entry || !isSessionConfigPath(entry.path)) continue;
    assertRegularTreeEntry(entry);
    filterSessionConfigSideOrThrow(entry.path, await readBlobAsync(entry.oid, wt));
  }
}

/**
 * Before pushing to a remote, verify no unpushed commit reachable from `targetRef`
 * (every commit not already on `origin`, or all of `targetRef`'s history when
 * `origin` has no refs) contains Clubhouse-generated or unclassifiable session
 * config. Never rewrites history; fails closed so the push and delete stop cleanly.
 */
export async function assertNoUnpushedSessionConfigCommits(
  wt: string,
  targetRef = 'HEAD',
): Promise<void> {
  if (!targetRef || targetRef.startsWith('-') || targetRef.includes(':')) {
    throw new SessionConfigRefusalError('session_config_git_read_failed');
  }
  let logRaw = '';
  try {
    logRaw = await execGitFileAsync(
      ['log', '-m', '--format=%x1e%H', '--name-only', '-z', targetRef, '--not', '--remotes=origin', '--', ...SESSION_CONFIG_LIST_SPECS],
      wt,
      SAVE_MAX_BUFFER,
    );
  } catch {
    // Missing ref (e.g. unborn HEAD) has no commits to push; any other git failure fails closed.
    if (!(await hasCommit(wt, targetRef))) return;
    throw new SessionConfigRefusalError('session_config_git_read_failed');
  }
  if (!logRaw) return;
  const checkedPairs = new Set<string>();
  for (const record of logRaw.split('\x1e').filter(Boolean)) {
    const fields = record.split('\0').filter(Boolean);
    const commitSha = fields[0]?.trim();
    if (!commitSha || !/^[0-9a-f]{40,64}$/i.test(commitSha)) continue;
    for (const rel of fields.slice(1)) {
      const cleanRel = rel.replace(/^\n+/, '');
      if (!cleanRel || !isSessionConfigPath(cleanRel)) continue;
      const pairKey = `${commitSha}\0${cleanRel}`;
      if (checkedPairs.has(pairKey)) continue;
      checkedPairs.add(pairKey);
      const entry = await readSessionConfigTreeBlob(sessionGit(wt), commitSha, cleanRel);
      if (!entry) continue;
      const checked = filterSessionConfigSide(cleanRel, entry.raw);
      if (checked.kind !== 'unchanged') {
        throw new SessionConfigRefusalError(
          checked.kind === 'refuse' ? checked.reason : 'session_config_in_unpushed_commit',
          cleanRel,
        );
      }
    }
  }
}

/** Whether git reads `branch` as one source to push: not an option, a src:dst refspec or a pattern. */
function isPushableBranchName(branch: string | undefined): branch is string {
  return Boolean(branch) && !branch.startsWith('-') && !/[:*]/.test(branch);
}

/** The commit `git push origin <branch>` would send, or null when git has nothing by that name and the push itself will say so. */
async function commitToPush(wt: string, branch: string): Promise<string | null> {
  // A leading + asks for a forced push of the name after it.
  const name = branch.replace(/^\+/, '');
  if (!name || name.startsWith('-')) return null;
  for (const ref of [`refs/heads/${name}`, name]) {
    try {
      const oid = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], wt)).trim();
      if (/^[0-9a-f]{40,64}$/i.test(oid)) return oid;
    } catch (err) {
      // telemetry-exempt: git exits with a status when the name is missing; without one it never answered.
      if (typeof (err as { code?: unknown } | null)?.code !== 'number') throw new SessionConfigRefusalError('session_config_git_read_failed');
    }
  }
  return null;
}

/** Checks the commits the push would send when the worktree is on another branch, or on none. HEAD's own are checked separately. */
async function assertPushedBranchSessionConfig(wt: string, branch: string): Promise<void> {
  const tip = await commitToPush(wt, branch);
  if (!tip || tip === await commitToPush(wt, 'HEAD')) return;
  try {
    await assertNoUnpushedSessionConfigCommits(wt, tip);
  } catch (err) {
    // The file may not be in the worktree at all, so say where it is.
    if (err instanceof SessionConfigRefusalError) err.message = `On the branch ${branch}: ${err.message}`;
    throw err;
  }
}

function quoteCommandPath(relPath: string): string {
  if (/^[\w./-]+$/.test(relPath)) return relPath;
  return /["$`\\!]/.test(relPath) ? `'${relPath.replace(/'/g, "'\\''")}'` : `"${relPath}"`;
}

/**
 * Refuses when tracked files marked `--skip-worktree` or `--assume-unchanged`
 * have local edits on disk that Git skips during `git add -A`, so committing
 * and deleting the worktree would silently destroy them.
 * Session config files are skipped here because `planWorktreeSessionConfigSave`
 * inspects them first with its own Clubhouse-entry rules.
 */
export async function assertNoHiddenGitEdits(wt: string): Promise<void> {
  const raw = (await findHiddenGitEdits(wt)).filter((edit) => !isSessionConfigPath(edit.path));
  if (raw.length === 0) return;
  const kept = (await withoutClubhouseOwnedChanges(wt, raw))
    .filter((entry): entry is HiddenGitEdit => entry.hiddenByGit !== undefined);
  if (kept.length === 0) return;
  if (kept.length === 1) {
    const [edit] = kept;
    const quoted = quoteCommandPath(edit.path);
    const flags = edit.marks.join(', ');
    const cmds = edit.marks.map((mark) => `\`git update-index --no-${mark} -- ${quoted}\``).join(' and ');
    throw new Error(
      `Cannot save because "${edit.path}" has changes that Git is set to hide (${flags}), so committing would leave them out and deleting the agent would lose them. Clear the ${edit.marks.length === 1 ? 'flag' : 'flags'} with ${cmds} in the worktree's top folder (or copy your edits elsewhere and revert them), then retry`,
    );
  }
  const shown = kept.slice(0, 5).map((edit) => `"${edit.path}" (${edit.marks.join(', ')})`).join(', ');
  const extra = kept.length > 5 ? `, and ${kept.length - 5} more` : '';
  const uniqueMarks = [...new Set(kept.flatMap((edit) => edit.marks))];
  const flagHint = uniqueMarks.map((mark) => `\`--no-${mark}\``).join(' / ');
  throw new Error(
    `Cannot save because ${kept.length} files have changes that Git is set to hide (${shown}${extra}), so committing would leave them out and deleting the agent would lose them. Clear those flags with \`git update-index\` (${flagHint}) in the worktree's top folder (or copy your edits elsewhere and revert them), then retry`,
  );
}

/**
 * Commits everything in the worktree and pushes it, before a delete that
 * removes the worktree (#4348). Throws, leaving the worktree alone, unless the
 * work is safe: Clubhouse-generated session config is filtered out before any
 * git object is created or staged, unclassifiable session config fails closed,
 * "nothing to commit" is read from the index, never from a failed commit, and
 * any post-commit residual must be strictly Clubhouse-owned session config.
 * A failed push throws too, so the caller keeps the agent.
 */
export async function saveWorktreeBeforeDelete(
  wt: string,
  agent: DurableAgentConfig,
  options: { commitMessage: string; branch?: string },
): Promise<SavedBeforeDelete> {
  const explained = async (failure: string, run: () => Promise<string>): Promise<string> => {
    try {
      return await run();
    } catch (err) {
      throw new Error(`${failure}: ${gitFailureText(err)}`);
    }
  };
  const stage = (args: string[], failure: string) => explained(failure, () => execGitFileAsync(args, wt, SAVE_MAX_BUFFER));
  const stageFailure = "Couldn't stage the agent's changes";

  const branch = options.branch ?? agent.branch;
  const remoteOut = await stage(['remote'], "Couldn't list the worktree's remotes");
  const hasRemote = Boolean(remoteOut.trim());

  // Fail closed BEFORE creating any git object, modifying the index, or pushing.
  const plan = await planWorktreeSessionConfigSave(wt);
  await assertNoHiddenGitEdits(wt);
  if (hasRemote) {
    await assertNoUnpushedSessionConfigCommits(wt, 'HEAD');
    if (isPushableBranchName(branch)) await assertPushedBranchSessionConfig(wt, branch);
  }

  await stage(['add', '-A', '--', '.', ...SESSION_CONFIG_EXCLUDE_SPECS], stageFailure);
  const stageLiteral = (args: string[]) => explained(stageFailure, () => execGitLiteralAsync(args, wt));
  for (const op of plan.ops) {
    if (op.kind === 'remove') {
      await stageLiteral(['update-index', '--force-remove', '--', op.path]);
    } else {
      const oid = op.kind === 'restore-head'
        ? op.oid
        : (await explained(stageFailure, () => runGit(['hash-object', '-w', '--stdin'], wt, { input: op.content }))).trim();
      // A new entry loses its marks, and a file left out of the worktree would then look deleted.
      const marks = indexMarkOptions(await stageLiteral(['ls-files', '-v', '-z', '--', op.path]));
      await stageLiteral(['update-index', '--add', '--cacheinfo', `${op.mode},${oid},${op.path}`]);
      for (const mark of marks) await stageLiteral(['update-index', mark, '--', op.path]);
    }
  }

  // --ignore-submodules=none: a diff/status.ignoreSubmodules setting must not hide a gitlink or a dirty submodule.
  const staged = await stage(['diff', '--cached', '--name-only', '-z', '--ignore-submodules=none'], "Couldn't read the agent's staged changes");
  const committed = staged.length > 0;

  // On a detached HEAD a commit would be on no branch and go with the worktree,
  // and so would earlier detached commits (a retry after one, say). Checked on
  // every save, before committing, whether or not this call commits.
  let onBranch = true;
  try {
    await execGitFileAsync(['symbolic-ref', '--quiet', 'HEAD'], wt);
  } catch {
    // telemetry-exempt: symbolic-ref fails on a detached HEAD, which is the answer; that case is handled below.
    onBranch = false;
  }
  if (!onBranch) {
    if (committed) throw new Error('The worktree is not on a branch, so a commit of its changes would be lost with it. Check out a branch in it first');
    // The agent's own branch can be deleted with it, so it doesn't count.
    const doomed = ownsAgentBranch(agent) && agent.branch ? `refs/heads/${agent.branch}` : undefined;
    const holders = await stage(['for-each-ref', '--contains', 'HEAD', '--format=%(refname)', 'refs/heads', 'refs/remotes'],
      "Couldn't check which branches hold the worktree's commit");
    if (!holders.split('\n').map((ref) => ref.trim()).some((ref) => ref && ref !== doomed)) {
      throw new Error('The worktree is not on a branch and its current commit is on no other branch, so it would be lost with it. Check out a branch in it first');
    }
  }
  if (committed) await stage(['commit', '-m', options.commitMessage], "Couldn't commit the agent's changes");

  const left = await stage(['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none'], "Couldn't check the worktree after committing");
  if (left.length > 0) {
    const remaining = parseStatusZ(left);
    let uncommittedCount = 0;
    for (const entry of remaining) {
      if (!isSessionConfigPath(entry.path) || (entry.origPath && !isSessionConfigPath(entry.origPath))
        || isConflicted(entry) || (entry.x !== ' ' && entry.x !== '?')) {
        uncommittedCount++;
        continue;
      }
      const newHead = await readSessionConfigTreeBlob(sessionGit(wt), 'HEAD', entry.path);
      const newDisk = isGoneFromWorktree(entry.x, entry.y) ? null : await readSessionConfigDiskFile(wt, entry.path);
      // Nothing of the user's is on disk, and their version was kept.
      if (newDisk && plan.kept.includes(entry.path) && hasNoOwnEntries(entry.path, newDisk.raw)) continue;
      if (reconcileSessionConfigDiffOrThrow(entry.path, newHead?.raw ?? null, newDisk?.raw ?? null).changed) {
        uncommittedCount++;
      }
    }
    if (uncommittedCount > 0) {
      throw new Error(`${uncommittedCount === 1 ? '1 change was' : `${uncommittedCount} changes were`} still uncommitted after the commit`);
    }
  }
  await assertNoHiddenGitEdits(wt);

  const kept = plan.kept.length > 0 ? { kept: plan.kept } : {};
  if (!hasRemote) return { committed, pushed: false, ...kept };
  // A branch read back from agents.json predates strict names; never let
  // one be read as an option, a src:dst refspec or a pattern.
  if (!isPushableBranchName(branch)) {
    throw new Error(`The work is committed locally, but ${branch ? `the branch name "${branch}"` : 'the agent has no branch name that'} can't be pushed`);
  }
  try {
    await execGitFileAsync(['push', '-u', '--', 'origin', branch], wt);
  } catch (pushErr) {
    const isCleanupBranch = options.branch !== undefined;
    appLog('core:agent-config', 'warn', `Push failed during ${isCleanupBranch ? 'cleanup-branch deletion' : 'delete-commit-push'}; delete stopped`, {
      meta: {
        agentId: agent.id,
        ...(isCleanupBranch ? { cleanupBranch: branch } : { branch }),
        error: redactGitOutput(pushErr instanceof Error ? pushErr.message : String(pushErr)),
      },
    });
    throw new Error(`${committed ? `Committed to ${branch} locally, but the push failed` : `Pushing ${branch} failed`}: ${gitFailureText(pushErr)}`);
  }
  return { committed, pushed: true, ...kept };
}

/** "Committed, pushed, and deleted" and its variants for what actually happened. */
export function savedDeleteMessage(saved: SavedBeforeDelete, cleanupBranch?: string): string {
  const kept = saved.kept?.length ? `. Kept your version of ${saved.kept.join(', ')} from git` : '';
  return `${savedOutcome(saved, cleanupBranch)}${kept}`;
}

function savedOutcome(saved: SavedBeforeDelete, cleanupBranch?: string): string {
  if (cleanupBranch) {
    if (!saved.committed) return `Nothing new to commit; ${cleanupBranch} kept${saved.pushed ? ' and pushed' : ''}, agent deleted`;
    return `Saved to ${cleanupBranch}${saved.pushed ? '' : ' locally (no remote to push to)'} and deleted`;
  }
  if (!saved.committed) return saved.pushed ? 'Nothing to commit; pushed and deleted' : 'Nothing to commit; deleted';
  return saved.pushed ? 'Committed, pushed, and deleted' : 'Committed locally (no remote to push to) and deleted';
}

/** Room for a long file list from `git add`/`status`; execFile's default is 1 MB. */
export const SAVE_MAX_BUFFER = 64 * 1024 * 1024;

/** A save failure as the delete result's message: git's reason, then what was kept. */
export function saveRefusedMessage(reason: string, extra = ''): string {
  return `${reason.replace(/[.\s]+$/, '')}. Nothing was deleted; the agent and its worktree files are kept.${extra}`;
}
