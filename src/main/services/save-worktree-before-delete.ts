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
  isSessionConfigPath,
  reconcileSessionConfigDiffOrThrow,
} from './clubhouse-session-config';
import {
  CONFLICT_CODES,
  assertRegularTreeEntry,
  parseStatusZ,
  parseTreeEntry,
  readSessionConfigDiskFile,
  readSessionConfigIndexEntries,
  readSessionConfigTreeBlob,
  type SessionConfigGit,
  type StatusZEntry,
} from './session-config-git';
import { assertAgentMutationAuthority, ownsAgentBranch, execGitFileAsync } from './agent-git';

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
}

function execGitLiteralAsync(args: string[], cwd: string, maxBuffer?: number): Promise<string> {
  assertAgentMutationAuthority();
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf-8', maxBuffer, env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' } },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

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

function execGitStdinAsync(args: string[], cwd: string, input: string, maxBuffer = SAVE_MAX_BUFFER): Promise<string> {
  assertAgentMutationAuthority();
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd, encoding: 'utf-8', maxBuffer }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    child.stdin?.on('error', () => {
      // telemetry-exempt: git exit status is reported by execFile callback.
    });
    child.stdin?.end(input);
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
  text: (args) => execGitLiteralAsync(args, wt, SAVE_MAX_BUFFER),
  blob: (oid) => readBlobAsync(oid, wt),
  hasCommit: (ref) => hasCommit(wt, ref),
});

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
export async function planWorktreeSessionConfigSave(wt: string): Promise<{ ops: SaveSessionConfigOp[] }> {
  const [statusRaw, stagedListRaw] = await Promise.all([
    execGitFileAsync(['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none'], wt, SAVE_MAX_BUFFER),
    execGitFileAsync(['ls-files', '--stage', '-z', '--', ...SESSION_CONFIG_LIST_SPECS], wt, SAVE_MAX_BUFFER),
  ]);

  const git = sessionGit(wt);
  const statusEntries = parseStatusZ(statusRaw);
  const candidatePaths = new Set<string>();
  const statusByPath = new Map<string, StatusZEntry>();

  for (const entry of statusEntries) {
    statusByPath.set(entry.path, entry);
    if (isSessionConfigPath(entry.path)) candidatePaths.add(entry.path);
    if (entry.origPath && isSessionConfigPath(entry.origPath)) {
      candidatePaths.add(entry.origPath);
      if (!isSessionConfigPath(entry.path)) {
        // Guard against renaming a session config file to a non-session-config name.
        const destDisk = await readSessionConfigDiskFile(wt, entry.path);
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

  const ops: SaveSessionConfigOp[] = [];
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

    if (stagedEntries.length === 1 && stagedEntries[0].oid !== headEntry?.oid) {
      if (stagedEntries[0].mode !== '100644' && stagedEntries[0].mode !== '100755') {
        throw new SessionConfigRefusalError('session_config_unsupported_mode', rel);
      }
      const sizeText = (await execGitFileAsync(['cat-file', '-s', stagedEntries[0].oid], wt)).trim();
      if (!/^\d+$/.test(sizeText) || Number(sizeText) > MAX_SESSION_CONFIG_BYTES) {
        throw new SessionConfigRefusalError('session_config_too_large', rel);
      }
      filterSessionConfigSideOrThrow(rel, await git.blob(stagedEntries[0].oid));
    }

    const disk = await readSessionConfigDiskFile(wt, rel);
    const reconciled = reconcileSessionConfigDiffOrThrow(rel, headEntry?.raw ?? null, disk?.raw ?? null);

    if (disk === null) {
      if (headEntry !== null || stagedEntries.length > 0) {
        ops.push({ kind: 'remove', path: rel });
      }
      continue;
    }

    if (!reconciled.changed) {
      if (headEntry !== null) {
        if (stagedEntries.length !== 1 || stagedEntries[0].oid !== headEntry.oid || stagedEntries[0].mode !== headEntry.mode) {
          ops.push({ kind: 'restore-head', path: rel, mode: headEntry.mode, oid: headEntry.oid });
        }
      } else if (stagedEntries.length > 0) {
        ops.push({ kind: 'remove', path: rel });
      }
      continue;
    }

    if (!reconciled.afterPresent) {
      ops.push({ kind: 'remove', path: rel });
      continue;
    }

    const mode = process.platform === 'win32' ? (headEntry?.mode ?? '100644') : disk.mode;
    ops.push({ kind: 'stage-sanitized', path: rel, mode, content: reconciled.modified });
  }

  return { ops };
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
  const stage = async (args: string[], failure: string): Promise<string> => {
    try {
      return await execGitFileAsync(args, wt, SAVE_MAX_BUFFER);
    } catch (err) {
      throw new Error(`${failure}: ${gitFailureText(err)}`);
    }
  };
  const stageLiteral = async (args: string[], failure: string): Promise<string> => {
    try {
      return await execGitLiteralAsync(args, wt, SAVE_MAX_BUFFER);
    } catch (err) {
      throw new Error(`${failure}: ${gitFailureText(err)}`);
    }
  };

  const branch = options.branch ?? agent.branch;
  const remoteOut = await stage(['remote'], "Couldn't list the worktree's remotes");
  const hasRemote = Boolean(remoteOut.trim());

  // Fail closed BEFORE creating any git object, modifying the index, or pushing.
  const plan = await planWorktreeSessionConfigSave(wt);
  if (hasRemote) {
    await assertNoUnpushedSessionConfigCommits(wt, 'HEAD');
  }

  await stage(['add', '-A', '--', '.', ...SESSION_CONFIG_EXCLUDE_SPECS], "Couldn't stage the agent's changes");
  for (const op of plan.ops) {
    if (op.kind === 'remove') {
      await stageLiteral(['update-index', '--force-remove', '--', op.path], "Couldn't stage the agent's changes");
    } else if (op.kind === 'restore-head') {
      await stage(['update-index', '--add', '--cacheinfo', `${op.mode},${op.oid},${op.path}`], "Couldn't stage the agent's changes");
    } else {
      let oid: string;
      try {
        oid = (await execGitStdinAsync(['hash-object', '-w', '--stdin'], wt, op.content)).trim();
      } catch (err) {
        throw new Error(`Couldn't stage the agent's changes: ${gitFailureText(err)}`);
      }
      await stage(['update-index', '--add', '--cacheinfo', `${op.mode},${oid},${op.path}`], "Couldn't stage the agent's changes");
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
      if (!isSessionConfigPath(entry.path) || (entry.origPath && !isSessionConfigPath(entry.origPath))) {
        uncommittedCount++;
        continue;
      }
      if (isConflicted(entry) || (entry.x !== ' ' && entry.x !== '?')) {
        uncommittedCount++;
        continue;
      }
      const newHead = await readSessionConfigTreeBlob(sessionGit(wt), 'HEAD', entry.path);
      const newDisk = await readSessionConfigDiskFile(wt, entry.path);
      if (reconcileSessionConfigDiffOrThrow(entry.path, newHead?.raw ?? null, newDisk?.raw ?? null).changed) {
        uncommittedCount++;
      }
    }
    if (uncommittedCount > 0) {
      throw new Error(`${uncommittedCount === 1 ? '1 change was' : `${uncommittedCount} changes were`} still uncommitted after the commit`);
    }
  }

  if (!hasRemote) return { committed, pushed: false };
  // A branch read back from agents.json predates strict names; never let
  // one be read as an option or a src:dst refspec.
  if (!branch || branch.startsWith('-') || branch.includes(':')) {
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
  return { committed, pushed: true };
}

/** "Committed, pushed, and deleted" and its variants for what actually happened. */
export function savedDeleteMessage(saved: SavedBeforeDelete, cleanupBranch?: string): string {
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
