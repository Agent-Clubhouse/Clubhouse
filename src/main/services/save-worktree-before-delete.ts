/** Saving what is in an agent's worktree, by commit and push, before the agent is deleted. */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { DurableAgentConfig } from '../../shared/types';
import { appLog } from './log-service';
import {
  MAX_SESSION_CONFIG_BYTES,
  SESSION_CONFIG_EXCLUDE_SPECS,
  SESSION_CONFIG_LIST_SPECS,
  SessionConfigRefusalError,
  filterSessionConfigSide,
  isSessionConfigPath,
  reconcileSessionConfigDiff,
} from './clubhouse-session-config';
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

const SAVE_CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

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

function execGitBufferAsync(args: string[], cwd: string, maxBuffer = MAX_SESSION_CONFIG_BYTES + 1024, literal = false): Promise<Buffer> {
  assertAgentMutationAuthority();
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        encoding: 'buffer' as const,
        maxBuffer,
        ...(literal ? { env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' } } : {}),
      },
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

interface PorcelainZEntry {
  x: string;
  y: string;
  statusCode: string;
  path: string;
  origPath?: string;
}

function parsePorcelainZEntries(raw: string): PorcelainZEntry[] {
  const parts = raw.split('\0');
  const out: PorcelainZEntry[] = [];
  for (let i = 0; i < parts.length; ) {
    const entry = parts[i++];
    if (!entry || entry.length < 4 || entry[2] !== ' ') continue;
    const x = entry[0];
    const y = entry[1];
    const statusCode = entry.slice(0, 2).trim();
    const filePath = entry.slice(3);
    const origPath = (x === 'R' || x === 'C' || y === 'R' || y === 'C') ? parts[i++] : undefined;
    out.push({ x, y, statusCode, path: filePath, ...(origPath ? { origPath } : {}) });
  }
  return out;
}

function withinWorktree(rootReal: string, targetReal: string): boolean {
  return targetReal === rootReal || targetReal.startsWith(rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep);
}

async function readWorktreeTreeBlob(wt: string, ref: string, rel: string): Promise<{ mode: string; oid: string; raw: Buffer } | null> {
  let raw: string;
  try {
    raw = await execGitLiteralAsync(['ls-tree', '-z', '-l', ref, '--', rel], wt, SAVE_MAX_BUFFER);
  } catch {
    // Missing ref (e.g. unborn HEAD) means absent; any other error fails closed.
    try {
      const verified = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], wt)).trim();
      if (!/^[0-9a-f]{40,64}$/i.test(verified)) return null;
    } catch {
      // telemetry-exempt: missing revision (e.g. unborn HEAD) means no committed file at ref.
      return null;
    }
    throw new SessionConfigRefusalError('session_config_git_read_failed', rel);
  }
  const items = raw.split('\0').filter(Boolean);
  if (items.length === 0) return null;
  const match = /^(\d+) (blob|tree|commit) ([0-9a-f]{40,64})\s+(\d+|-)\t([\s\S]+)$/.exec(items[0]);
  if (!match || match[5] !== rel || match[2] !== 'blob' || (match[1] !== '100644' && match[1] !== '100755')) {
    throw new SessionConfigRefusalError('session_config_unsupported_mode', rel);
  }
  const size = Number(match[4]);
  if (!Number.isSafeInteger(size) || size > MAX_SESSION_CONFIG_BYTES) {
    throw new SessionConfigRefusalError('session_config_too_large', rel);
  }
  try {
    const bytes = await execGitBufferAsync(['cat-file', 'blob', match[3]], wt, MAX_SESSION_CONFIG_BYTES + 1024);
    return { mode: match[1], oid: match[3], raw: bytes };
  } catch {
    throw new SessionConfigRefusalError('session_config_git_read_failed', rel);
  }
}

async function readWorktreeIndexEntries(wt: string, rel: string): Promise<Array<{ mode: string; oid: string; stage: string }>> {
  let raw: string;
  try {
    raw = await execGitLiteralAsync(['ls-files', '--stage', '-z', '--', rel], wt, SAVE_MAX_BUFFER);
  } catch {
    throw new SessionConfigRefusalError('session_config_git_read_failed', rel);
  }
  const entries: Array<{ mode: string; oid: string; stage: string }> = [];
  for (const item of raw.split('\0').filter(Boolean)) {
    const match = /^(\d+) ([0-9a-f]{40,64}) (\d+)\t([\s\S]+)$/.exec(item);
    if (match && match[4] === rel) entries.push({ mode: match[1], oid: match[2], stage: match[3] });
  }
  return entries;
}

async function readWorktreeDiskSessionFile(wt: string, rel: string): Promise<{ mode: string; raw: Buffer } | null> {
  const full = path.join(wt, ...rel.split('/'));
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(full);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new SessionConfigRefusalError('session_config_unreadable', rel);
  }
  if (stat.isSymbolicLink()) {
    throw new SessionConfigRefusalError('session_config_symlink', rel);
  }
  if (!stat.isFile()) {
    throw new SessionConfigRefusalError('session_config_unsupported_type', rel);
  }
  try {
    const [realRoot, realFull] = await Promise.all([fsp.realpath(wt), fsp.realpath(full)]);
    if (!withinWorktree(realRoot, realFull)) {
      throw new SessionConfigRefusalError('session_config_outside_worktree', rel);
    }
  } catch (err) {
    if (err instanceof SessionConfigRefusalError) throw err;
    throw new SessionConfigRefusalError('session_config_unreadable', rel);
  }
  if (stat.size > MAX_SESSION_CONFIG_BYTES) {
    throw new SessionConfigRefusalError('session_config_too_large', rel);
  }
  try {
    const raw = await fsp.readFile(full);
    const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
    const mode = stat.mode & 0o111 ? '100755' : '100644';
    return { mode, raw: bytes };
  } catch {
    throw new SessionConfigRefusalError('session_config_unreadable', rel);
  }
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
export async function planWorktreeSessionConfigSave(wt: string): Promise<{ ops: SaveSessionConfigOp[] }> {
  const [statusRaw, stagedListRaw] = await Promise.all([
    execGitFileAsync(['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none'], wt, SAVE_MAX_BUFFER),
    execGitFileAsync(['ls-files', '--stage', '-z', '--', ...SESSION_CONFIG_LIST_SPECS], wt, SAVE_MAX_BUFFER),
  ]);

  const statusEntries = parsePorcelainZEntries(statusRaw);
  const candidatePaths = new Set<string>();
  const statusByPath = new Map<string, PorcelainZEntry>();

  for (const entry of statusEntries) {
    statusByPath.set(entry.path, entry);
    if (isSessionConfigPath(entry.path)) candidatePaths.add(entry.path);
    if (entry.origPath && isSessionConfigPath(entry.origPath)) {
      candidatePaths.add(entry.origPath);
      if (!isSessionConfigPath(entry.path)) {
        // Guard against renaming a session config file to a non-session-config name.
        const destDisk = await readWorktreeDiskSessionFile(wt, entry.path);
        const destChecked = filterSessionConfigSide(entry.origPath, destDisk?.raw ?? null);
        if (destChecked.kind === 'refuse') {
          throw new SessionConfigRefusalError(destChecked.reason, entry.path);
        }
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
    if (statusRow && SAVE_CONFLICT_CODES.has(statusRow.statusCode)) {
      throw new SessionConfigRefusalError('session_config_conflicted', rel);
    }

    const stagedEntries = await readWorktreeIndexEntries(wt, rel);
    if (stagedEntries.length > 1 || stagedEntries.some((e) => e.stage !== '0')) {
      throw new SessionConfigRefusalError('session_config_conflicted', rel);
    }

    const headEntry = await readWorktreeTreeBlob(wt, 'HEAD', rel);
    const headChecked = filterSessionConfigSide(rel, headEntry?.raw ?? null);
    if (headChecked.kind === 'refuse') {
      throw new SessionConfigRefusalError(headChecked.reason, rel);
    }

    if (stagedEntries.length === 1 && stagedEntries[0].oid !== headEntry?.oid) {
      if (stagedEntries[0].mode !== '100644' && stagedEntries[0].mode !== '100755') {
        throw new SessionConfigRefusalError('session_config_unsupported_mode', rel);
      }
      const sizeText = (await execGitFileAsync(['cat-file', '-s', stagedEntries[0].oid], wt)).trim();
      if (!/^\d+$/.test(sizeText) || Number(sizeText) > MAX_SESSION_CONFIG_BYTES) {
        throw new SessionConfigRefusalError('session_config_too_large', rel);
      }
      const stagedRaw = await execGitBufferAsync(['cat-file', 'blob', stagedEntries[0].oid], wt, MAX_SESSION_CONFIG_BYTES + 1024);
      const stagedChecked = filterSessionConfigSide(rel, stagedRaw);
      if (stagedChecked.kind === 'refuse') {
        throw new SessionConfigRefusalError(stagedChecked.reason, rel);
      }
    }

    const disk = await readWorktreeDiskSessionFile(wt, rel);
    const reconciled = reconcileSessionConfigDiff(rel, headEntry?.raw ?? null, disk?.raw ?? null);
    if (reconciled.kind === 'refuse') {
      throw new SessionConfigRefusalError(reconciled.reason, rel);
    }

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
    const match = /^(\d+) (blob|tree|commit) ([0-9a-f]{40,64})\s+(\d+|-)\t([\s\S]+)$/.exec(item);
    if (!match || !isSessionConfigPath(match[5])) continue;
    const rel = match[5];
    if (match[2] !== 'blob' || (match[1] !== '100644' && match[1] !== '100755')) {
      throw new SessionConfigRefusalError('session_config_unsupported_mode', rel);
    }
    const size = Number(match[4]);
    if (!Number.isSafeInteger(size) || size > MAX_SESSION_CONFIG_BYTES) {
      throw new SessionConfigRefusalError('session_config_too_large', rel);
    }
    const bytes = await execGitBufferAsync(['cat-file', 'blob', match[3]], wt, MAX_SESSION_CONFIG_BYTES + 1024);
    const checked = filterSessionConfigSide(rel, bytes);
    if (checked.kind === 'refuse') {
      throw new SessionConfigRefusalError(checked.reason, rel);
    }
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
    try {
      const verified = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`], wt)).trim();
      if (!/^[0-9a-f]{40,64}$/i.test(verified)) return;
    } catch {
      // telemetry-exempt: unborn HEAD or nonexistent ref has no commits to push.
      return;
    }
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
      const entry = await readWorktreeTreeBlob(wt, commitSha, cleanRel);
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
    const remaining = parsePorcelainZEntries(left);
    let uncommittedCount = 0;
    for (const entry of remaining) {
      if (!isSessionConfigPath(entry.path) || (entry.origPath && !isSessionConfigPath(entry.origPath))) {
        uncommittedCount++;
        continue;
      }
      if (SAVE_CONFLICT_CODES.has(entry.statusCode) || (entry.x !== ' ' && entry.x !== '?')) {
        uncommittedCount++;
        continue;
      }
      const newHead = await readWorktreeTreeBlob(wt, 'HEAD', entry.path);
      const newDisk = await readWorktreeDiskSessionFile(wt, entry.path);
      const verified = reconcileSessionConfigDiff(entry.path, newHead?.raw ?? null, newDisk?.raw ?? null);
      if (verified.kind === 'refuse') {
        throw new SessionConfigRefusalError(verified.reason, entry.path);
      }
      if (verified.changed) {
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
