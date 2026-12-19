import { execFile as nodeExecFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { GitInfo, GitStatusFile, GitLogEntry, GitOpResult, GitWorktreeEntry, GitCommitDetail, GitCommitFileEntry, GitNumstatEntry } from '../../shared/types';
import type { ChangedFile } from '../../shared/chat-checkpoints';
import type { BranchChanges, BranchFilePatch, BranchFileStatus, PullRequestInfo } from '../../shared/git-branch';
import { getShellEnvironment } from '../util/shell';
import { appLog } from './log-service';
import { onAppEvent } from './app-event-bus';
import { onWatchedFileChange } from './file-watch-service';
import { isTelemetryActive, replaySpan, tel } from '../telemetry/facade';
import { classifyGitFailure, type GitFailure } from '../telemetry/workspace';
import { ATTR, countBucket, type GitOp, type SpanName } from '../../shared/telemetry/attributes';
import { readOnlyTextDiff } from '../../shared/read-only-diff';
import {
  MAX_SESSION_CONFIG_BYTES,
  SessionConfigRefusalError,
  filterSessionConfigSide,
  isSessionConfigPath,
  normalizeSessionConfigPath,
  reconcileSessionConfigDiff,
} from './clubhouse-session-config';

// Conflict status codes from git porcelain format
const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

/** Reject branch names that could be misinterpreted as git flags or contain dangerous chars. */
function validateBranchName(name: string): void {
  if (name.startsWith('-')) {
    throw new Error(`Invalid branch name: must not start with '-'`);
  }
  if (name.includes('\0')) {
    throw new Error('Invalid branch name: must not contain null bytes');
  }
}

/** Remote names come from the repo's own config; one starting with '-' would be read as an option. */
function validateRemoteName(name: string): void {
  if (!name || name.startsWith('-') || name.includes('\0') || /\s/.test(name)) {
    throw new Error('Invalid remote name');
  }
}

/** Separator-strict path containment check. */
function withinPath(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** Validate an optional POSIX subfolder prefix (e.g. 'sub' or 'a/b') before passing as a git pathspec. */
function validatePathPrefix(pathPrefix: string): void {
  if (!pathPrefix || pathPrefix.includes('\0') || pathPrefix.includes('\\') || pathPrefix.startsWith('/') || pathPrefix.endsWith('/')) {
    throw new Error('Invalid path prefix');
  }
  const segments = pathPrefix.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')) {
    throw new Error('Invalid path prefix');
  }
}

/** Whether a repo-relative git output path lies strictly inside `pathPrefix/`. */
function matchesPathPrefix(filePath: string, pathPrefix: string): boolean {
  const unquoted = filePath.startsWith('"') ? filePath.slice(1) : filePath;
  return unquoted.startsWith(`${pathPrefix}/`);
}

/** Reject file paths with traversal sequences or null bytes. */
function validateFilePath(filePath: string): void {
  if (path.isAbsolute(filePath) || /^[a-zA-Z]:/.test(filePath)) {
    throw new Error('Invalid file path: must be relative');
  }
  const normalized = path.normalize(filePath);
  const posixNormalized = path.posix.normalize(filePath.replace(/\\/g, '/'));
  if (normalized.startsWith('..') || posixNormalized === '..' || posixNormalized.startsWith('../')) {
    throw new Error('Invalid file path: must not traverse above repository root');
  }
  if (filePath.includes('\0')) {
    throw new Error('Invalid file path: must not contain null bytes');
  }
}

/** One `git status --porcelain=v1 -z` entry: its two status columns, its path and, for a rename or copy, the path it came from. */
export interface StatusZEntry {
  x: string;
  y: string;
  path: string;
  origPath?: string;
}

/**
 * Parse `git status --porcelain=v1 -z` (#4458). Each entry is `XY path`, ended
 * by NUL, with no quoting, so a name with spaces, quotes or non-ASCII is
 * given exactly. A rename or copy is followed by its original path in a field
 * of its own: the new path comes first.
 */
export function parseStatusZ(output: string): StatusZEntry[] {
  const fields = output.split('\0');
  const entries: StatusZEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.length < 4 || field[2] !== ' ') continue;
    const x = field[0];
    const y = field[1];
    const entry: StatusZEntry = { x, y, path: field.slice(3) };
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const orig = fields[++i];
      if (orig) entry.origPath = orig;
    }
    entries.push(entry);
  }
  return entries;
}

/** Normalize a repo-relative file path to POSIX separators without leading `./`. */
function normalizeGitRelPath(filePath: string): string {
  return normalizeSessionConfigPath(filePath);
}

/** Unquote a C-quoted path that git printed without `-z` (the commit file list). */
function unquotePorcelainPath(rawPath: string): string {
  if (!rawPath.startsWith('"') || !rawPath.endsWith('"') || rawPath.length < 2) return rawPath;
  const inner = rawPath.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (/[0-7]/.test(next) && i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
        i += 3;
        continue;
      }
      const escapes: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34 };
      if (next in escapes) {
        bytes.push(escapes[next]);
        i += 1;
        continue;
      }
    }
    for (const b of Buffer.from(inner[i], 'utf8')) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

// Local read handlers opt in to one running query plus one shared follow-up.
// A later caller never takes a snapshot started before it arrived. Settled
// output is never retained; parsing (including porcelain/CRLF) stays unchanged.
interface GitQueryEntry {
  promise: Promise<string>;
  queued?: Promise<string>;
}
const gitQueries = new Map<string, GitQueryEntry>();
const branchInFlight = new Map<string, Promise<BranchChanges>>();
let gitMutations = 0;

/** Fence running/queued lookups so later calls cannot join pre-change work. */
export function invalidateGitQueryCache(): void {
  gitQueries.clear();
  branchInFlight.clear();
}

onWatchedFileChange(invalidateGitQueryCache);
onAppEvent(event => {
  if (event.type === 'git.commit' || event.type === 'git.branch_switched' || event.type === 'git.remote_updated') {
    // Shared refs can affect other worktrees and cwd aliases as well.
    invalidateGitQueryCache();
  }
});

function isReadOnlyGitQuery(args: string[]): boolean {
  switch (args[0]) {
    case 'rev-parse': case 'status': case 'log': case 'show': case 'diff': case 'diff-tree':
    case 'rev-list': case 'merge-base': case 'ls-files': case 'ls-tree': case 'cat-file':
      return true;
    case 'branch': return args.length === 2 && args[1] === '--no-color';
    case 'remote': return args.length === 1 || args[1] === 'get-url';
    case 'config': return args[1] === '--get';
    case 'symbolic-ref': return args[1] === '--quiet' && args[2] === '--short' && args.length === 4;
    case 'stash': return args.length === 2 && args[1] === 'list';
    case 'worktree': return args[1] === 'list';
    default: return false;
  }
}

function coalesceGitRead(
  args: string[], cwd: string, options: unknown[], coalesceReads: boolean, execute: () => Promise<string>,
): Promise<string> {
  if (!isReadOnlyGitQuery(args)) {
    invalidateGitQueryCache();
    gitMutations++;
    return execute().finally(() => {
      gitMutations--;
      invalidateGitQueryCache();
    });
  }
  // Remote/fence and effect preparation reads remain independent. A global
  // write guard also covers shared refs and cwd aliases without extra probes.
  if (!coalesceReads || gitMutations) return execute();
  const key = JSON.stringify([cwd, args, options]);
  const start = (): Promise<string> => {
    const entry: GitQueryEntry = { promise: Promise.resolve('') };
    entry.promise = execute().finally(() => {
      if (gitQueries.get(key) === entry && !entry.queued) gitQueries.delete(key);
    });
    gitQueries.set(key, entry);
    return entry.promise;
  };
  const running = gitQueries.get(key);
  if (!running) return start();
  if (!running.queued) {
    const followUp = () => gitQueries.get(key) === running && !gitMutations ? start() : execute();
    // Retry after errors too: the queued callers requested a fresh observation.
    running.queued = running.promise.then(followUp, followUp);
  }
  return running.queued;
}

function gitExecBuffer(
  args: string[],
  cwd: string,
  timeout = 10000,
  op: GitOp = 'other',
  maxBuffer = MAX_SESSION_CONFIG_BYTES + 1024,
  literalPathspecs = false,
): Promise<Buffer> {
  const startMs = Date.now();
  return new Promise<Buffer>((resolve, reject) => {
    const opts = {
      cwd,
      encoding: 'buffer' as const,
      timeout,
      maxBuffer,
      ...(literalPathspecs ? { env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' } } : {}),
    };
    nodeExecFile('git', args, opts, (error, stdout, stderr) => {
      if (isTelemetryActive()) tel.count('clubhouse.git.subprocess.duration', (Date.now() - startMs) / 1000, [ATTR.gitOp(op)]);
      if (error) {
        (error as NodeJS.ErrnoException & { stderr?: Buffer | string }).stderr = stderr;
        reject(error);
      } else {
        resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      }
    });
  });
}

async function resolveRepoTopRoot(dirPath: string, op: GitOp): Promise<string> {
  const top = await tryGitExec(['rev-parse', '--show-toplevel'], dirPath, op);
  return top && path.isAbsolute(top) ? top : dirPath;
}

/**
 * Safely read a session config blob at `ref:repoRel` with pre-read size and mode
 * checks so malformed, oversized, symlink, or binary objects fail closed.
 * Returns `null` when `ref` or `repoRel` does not exist in that tree.
 */
async function readSessionConfigTreeBlob(gitCwd: string, ref: string, repoRel: string): Promise<Buffer | null> {
  let raw: string;
  try {
    raw = await gitExec(['ls-tree', '-z', '-l', ref, '--', repoRel], gitCwd, undefined, 'diff', undefined, true);
  } catch {
    // Missing revision (e.g. unborn HEAD or root commit's parent) means absent; anything else fails closed.
    const resolved = await resolveTreeCommit(gitCwd, ref);
    if (!resolved) return null;
    throw new SessionConfigRefusalError('session_config_git_read_failed', repoRel);
  }
  const items = raw.split('\0').filter(Boolean);
  if (items.length === 0) return null;
  const match = /^(\d+) (blob|tree|commit) ([0-9a-f]{40,64})\s+(\d+|-)\t([\s\S]+)$/.exec(items[0]);
  if (!match || match[5] !== repoRel) {
    throw new SessionConfigRefusalError('session_config_unsupported_mode', repoRel);
  }
  if (match[2] !== 'blob' || (match[1] !== '100644' && match[1] !== '100755')) {
    throw new SessionConfigRefusalError('session_config_unsupported_mode', repoRel);
  }
  const size = Number(match[4]);
  if (!Number.isSafeInteger(size) || size > MAX_SESSION_CONFIG_BYTES) {
    throw new SessionConfigRefusalError('session_config_too_large', repoRel);
  }
  try {
    return await gitExecBuffer(['cat-file', 'blob', match[3]], gitCwd, undefined, 'diff', MAX_SESSION_CONFIG_BYTES + 1024);
  } catch {
    throw new SessionConfigRefusalError('session_config_git_read_failed', repoRel);
  }
}

/**
 * Safely read a session config blob from the git index (`:<repoRel>`).
 * Refuses conflicted, symlink, non-regular, or oversized entries before reading.
 */
async function readSessionConfigIndexBlob(gitCwd: string, repoRel: string): Promise<Buffer | null> {
  let raw: string;
  try {
    raw = await gitExec(['ls-files', '--stage', '-z', '--', repoRel], gitCwd, undefined, 'diff', undefined, true);
  } catch {
    throw new SessionConfigRefusalError('session_config_git_read_failed', repoRel);
  }
  const entries: Array<{ mode: string; oid: string; stage: string }> = [];
  for (const item of raw.split('\0').filter(Boolean)) {
    const match = /^(\d+) ([0-9a-f]{40,64}) (\d+)\t([\s\S]+)$/.exec(item);
    if (match && match[4] === repoRel) entries.push({ mode: match[1], oid: match[2], stage: match[3] });
  }
  if (entries.length === 0) return null;
  if (entries.length > 1 || entries[0].stage !== '0') {
    throw new SessionConfigRefusalError('session_config_conflicted', repoRel);
  }
  if (entries[0].mode !== '100644' && entries[0].mode !== '100755') {
    throw new SessionConfigRefusalError('session_config_unsupported_mode', repoRel);
  }
  let sizeText: string;
  try {
    sizeText = (await gitExec(['cat-file', '-s', entries[0].oid], gitCwd, undefined, 'diff')).trim();
  } catch {
    throw new SessionConfigRefusalError('session_config_git_read_failed', repoRel);
  }
  if (!/^\d+$/.test(sizeText) || Number(sizeText) > MAX_SESSION_CONFIG_BYTES) {
    throw new SessionConfigRefusalError('session_config_too_large', repoRel);
  }
  try {
    return await gitExecBuffer(['cat-file', 'blob', entries[0].oid], gitCwd, undefined, 'diff', MAX_SESSION_CONFIG_BYTES + 1024);
  } catch {
    throw new SessionConfigRefusalError('session_config_git_read_failed', repoRel);
  }
}

/**
 * Safely read a session config file from the working tree on disk.
 * Refuses symlinks, non-regular files, escapes outside `workRoot`, or >2 MiB files.
 */
async function readSessionConfigWorkingBlob(workRoot: string, repoRel: string): Promise<Buffer | null> {
  const full = path.join(workRoot, ...repoRel.split('/'));
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(full);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new SessionConfigRefusalError('session_config_unreadable', repoRel);
  }
  if (stat.isSymbolicLink()) {
    throw new SessionConfigRefusalError('session_config_symlink', repoRel);
  }
  if (!stat.isFile()) {
    throw new SessionConfigRefusalError('session_config_unsupported_type', repoRel);
  }
  try {
    const [realRoot, realFull] = await Promise.all([fs.promises.realpath(workRoot), fs.promises.realpath(full)]);
    if (!withinPath(realRoot, realFull)) {
      throw new SessionConfigRefusalError('session_config_outside_worktree', repoRel);
    }
  } catch (err) {
    if (err instanceof SessionConfigRefusalError) throw err;
    throw new SessionConfigRefusalError('session_config_unreadable', repoRel);
  }
  if (stat.size > MAX_SESSION_CONFIG_BYTES) {
    throw new SessionConfigRefusalError('session_config_too_large', repoRel);
  }
  try {
    const raw = await fs.promises.readFile(full);
    return Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
  } catch {
    throw new SessionConfigRefusalError('session_config_unreadable', repoRel);
  }
}

/**
 * Classify whether a porcelain status row for a session config path represents a
 * real user change (`true`) or only Clubhouse-generated session config (`false`).
 * Throws `SessionConfigRefusalError` (fail closed) if it cannot be classified safely.
 */
async function classifyStatusSessionConfigRow(
  topRoot: string,
  x: string,
  y: string,
  statusCode: string,
  rel: string,
  origRel?: string,
): Promise<boolean> {
  if (CONFLICT_CODES.has(statusCode)) {
    throw new SessionConfigRefusalError('session_config_conflicted', rel);
  }
  if (origRel && isSessionConfigPath(origRel) && !isSessionConfigPath(rel)) {
    // Renamed out of a session config path: verify the destination carries no unclassifiable/session config.
    if (x !== ' ' && x !== '?') {
      const idx = await readSessionConfigIndexBlob(topRoot, rel);
      const checked = filterSessionConfigSide(origRel, idx);
      if (checked.kind === 'refuse') throw new SessionConfigRefusalError(checked.reason, rel);
    }
    if (y !== ' ') {
      const work = await readSessionConfigWorkingBlob(topRoot, rel);
      const checked = filterSessionConfigSide(origRel, work);
      if (checked.kind === 'refuse') throw new SessionConfigRefusalError(checked.reason, rel);
    }
    return true;
  }

  const headRaw = await readSessionConfigTreeBlob(topRoot, 'HEAD', origRel ?? rel);
  let hasRealChange = false;

  if (x !== ' ' && x !== '?') {
    const indexRaw = await readSessionConfigIndexBlob(topRoot, rel);
    const indexDiff = reconcileSessionConfigDiff(rel, headRaw, indexRaw);
    if (indexDiff.kind === 'refuse') throw new SessionConfigRefusalError(indexDiff.reason, rel);
    if (indexDiff.changed) hasRealChange = true;
  }
  if (y !== ' ') {
    const workingRaw = await readSessionConfigWorkingBlob(topRoot, rel);
    const workingDiff = reconcileSessionConfigDiff(rel, headRaw, workingRaw);
    if (workingDiff.kind === 'refuse') throw new SessionConfigRefusalError(workingDiff.reason, rel);
    if (workingDiff.changed) hasRealChange = true;
  }
  return hasRealChange;
}

function gitExec(
  args: string[],
  cwd: string,
  timeout = 10000,
  op: GitOp = 'other',
  maxBuffer?: number,
  literalPathspecs = false,
  coalesceReads = false,
): Promise<string> {
  const startMs = Date.now();
  return coalesceGitRead(args, cwd, [timeout, maxBuffer, literalPathspecs, 'utf-8'], coalesceReads, () => new Promise<string>((resolve, reject) => {
    const opts = {
      cwd,
      encoding: 'utf-8' as const,
      timeout,
      ...(maxBuffer ? { maxBuffer } : {}),
      ...(literalPathspecs ? { env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' } } : {}),
    };
    nodeExecFile('git', args, opts, (error, stdout, stderr) => {
      if (isTelemetryActive()) tel.count('clubhouse.git.subprocess.duration', (Date.now() - startMs) / 1000, [ATTR.gitOp(op)]);
      if (error) {
        (error as NodeJS.ErrnoException & { stderr?: Buffer | string }).stderr = stderr;
        reject(error);
      } else {
        resolve(stdout as string);
      }
    });
  }));
}

/** Extract a human-readable error message from a git command failure. */
function extractGitError(err: unknown): string {
  const e = err as any;
  return (e?.stderr?.toString?.() || e?.message || 'Unknown error').trim();
}

/** Format the command prefix used in log messages (e.g. "git rev-parse --abbrev-ref"). */
function formatCmd(args: string[]): string {
  return `git ${args.slice(0, 2).join(' ')}`;
}

/** A git result plus, on failure, its local classification for telemetry. */
interface Attempt<T> {
  value: T;
  failure?: GitFailure;
}

async function runResultDetailed(
  args: string[],
  cwd: string,
  timeout = 30000,
  op: GitOp = 'other',
  preserveWhitespace = false,
  maxBuffer?: number,
  literalPathspecs = false,
  coalesceReads = false,
): Promise<Attempt<GitOpResult>> {
  try {
    const output = await gitExec(args, cwd, timeout, op, maxBuffer, literalPathspecs, coalesceReads);
    return { value: { ok: true, message: preserveWhitespace ? output : output.trim() } };
  } catch (err: unknown) {
    const msg = extractGitError(err);
    appLog('core:git', 'warn', 'Git operation failed', {
      meta: { cmd: formatCmd(args), cwd, error: msg },
    });
    return { value: { ok: false, message: msg }, failure: classifyGitFailure(err) };
  }
}

async function run(args: string[], cwd: string, op: GitOp = 'other', literalPathspecs = false, coalesceReads = false): Promise<string> {
  const { value } = await runResultDetailed(args, cwd, undefined, op, false, undefined, literalPathspecs, coalesceReads);
  return value.ok ? value.message : '';
}

/**
 * A user-initiated git operation as a `clubhouse.git.<op>` span (spec §4.8).
 * Failures returned as values are classified from the attempt; thrown errors
 * (validation, spawn failures) are classified, recorded and rethrown
 * unchanged, so callers see exactly what they saw before.
 */
async function gitOp<T>(op: GitOp, fn: () => Promise<Attempt<T>>): Promise<T> {
  let failure: GitFailure | undefined;
  let threw = false;
  let thrown: unknown;
  const value = await tel.flow(`clubhouse.git.${op}` as SpanName, { attrs: [ATTR.gitOp(op)] }, async (span) => {
    try {
      const attempt = await fn();
      failure = attempt.failure;
      return attempt.value;
    } catch (err) {
      threw = true;
      thrown = err;
      failure = err instanceof Error && /^Invalid (branch name|file path|commit hash)/.test(err.message)
        ? { errorType: 'validation', timedOut: false }
        : classifyGitFailure(err);
      return undefined as T;
    } finally {
      if (failure) {
        span.set(ATTR.gitTimedOut(failure.timedOut));
        if (failure.exitCode !== undefined) span.set(ATTR.exitCode(failure.exitCode));
      }
    }
  }, { classify: () => (failure ? { error: failure.errorType } : 'ok') });
  if (threw) throw thrown;
  return value;
}

function opRun(op: GitOp, args: string[], cwd: string): Promise<GitOpResult> {
  return gitOp(op, () => runResultDetailed(args, cwd, undefined, op));
}

const noRemote = (): Attempt<GitOpResult> => ({
  value: { ok: false, message: 'No remote configured' },
  failure: { errorType: 'no_remote', timedOut: false },
});

const unknownBranch = (): Attempt<GitOpResult> => ({
  value: { ok: false, message: 'Could not determine the current branch. Refresh git status and try again.' },
  failure: { errorType: 'validation', timedOut: false },
});

/**
 * Check whether a directory is inside a git work tree.
 * Uses `git rev-parse --is-inside-work-tree` which naturally walks up parent
 * directories, so a project that is a subfolder of a repo is correctly detected.
 */
export async function isInsideGitRepo(dirPath: string): Promise<boolean> {
  try {
    const out = await gitExec(['rev-parse', '--is-inside-work-tree'], dirPath);
    return out.trim() === 'true';
  } catch {
    // telemetry-exempt: existing callers use this as a best-effort boolean check.
    return false;
  }
}

/** Status reads must distinguish a missing repository from an unavailable probe. */
async function probeGitRepo(dirPath: string, coalesceReads = false): Promise<{ inside: boolean } | { error: GitFailure }> {
  try {
    const out = await gitExec(['rev-parse', '--is-inside-work-tree'], dirPath, undefined, 'other', undefined, false, coalesceReads);
    return { inside: out.trim() === 'true' };
  } catch (error) {
    const failure = classifyGitFailure(error);
    return failure.errorType === 'not_a_repo' ? { inside: false } : { error: failure };
  }
}

/**
 * The repository work tree root (`git rev-parse --show-toplevel`) for `dirPath`.
 * Distinguishes a folder outside a repository from other git failures.
 */
export async function probeRepoTopLevel(dirPath: string): Promise<{ top: string } | { notRepo: true } | { error: GitFailure }> {
  try {
    const out = (await gitExec(['rev-parse', '--show-toplevel'], dirPath, undefined, 'status')).trim();
    return out ? { top: out } : { notRepo: true };
  } catch (error) {
    const failure = classifyGitFailure(error);
    return failure.errorType === 'not_a_repo' ? { notRepo: true } : { error: failure };
  }
}

/**
 * The repository's shared git directory (`git rev-parse --git-common-dir`),
 * absolute and with symlinks resolved, or null when `dirPath` is not in a git
 * work tree. Every worktree of one repository gives the same answer, so two
 * projects with the same common dir are the same repository (#2511).
 */
export async function findGitCommonDir(dirPath: string): Promise<string | null> {
  let out: string;
  try {
    out = (await gitExec(['rev-parse', '--git-common-dir'], dirPath)).trim();
  } catch {
    // telemetry-exempt: not a repository (or no git) means there is no common dir.
    return null;
  }
  if (!out) return null;
  const resolved = path.resolve(dirPath, out);
  try {
    return await fs.promises.realpath(resolved);
  } catch {
    // telemetry-exempt: git named it, so it exists; a failed realpath keeps the plain path.
    return resolved;
  }
}

/**
 * A repository's default branch: origin's (origin/HEAD) when known, else the
 * branch checked out in `dirPath`. Null when neither is there (not a
 * repository, or a detached HEAD with no origin/HEAD).
 */
export async function getDefaultBranch(dirPath: string): Promise<string | null> {
  const originHead = await tryGitExec(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], dirPath, 'other');
  if (originHead) return originHead.replace(/^origin\//, '');
  return (await tryGitExec(['symbolic-ref', '--quiet', '--short', 'HEAD'], dirPath, 'other')) || null;
}

/**
 * The repository's origin URL, with any user name or token taken out, or null
 * when there is no origin (or no repository).
 */
export async function getOriginUrl(dirPath: string): Promise<string | null> {
  const url = await tryGitExec(['config', '--get', 'remote.origin.url'], dirPath, 'other');
  return url ? stripUrlCredentials(url) : null;
}

/**
 * A remote URL without the secrets some carry: a URL's password, query and
 * fragment (where tokens go), and its user name except over ssh, where the
 * user (usually `git`) is no secret. An scp-style `user@host:path` or a local
 * path has none of these and is kept as it is.
 */
export function stripUrlCredentials(url: string): string {
  const trimmed = url.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed);
  if (!scheme) return trimmed;
  const keepsUser = /(^|\+)ssh(\+|$)/i.test(scheme[1]);
  // Everything before the last @ of the authority is user info, even with an unencoded @ in a token.
  const rest = trimmed.slice(scheme[0].length);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const pathPart = (authorityEnd === -1 ? '' : rest.slice(authorityEnd)).replace(/[?#].*$/s, '');
  const at = authority.lastIndexOf('@');
  const host = at === -1 ? authority : authority.slice(at + 1);
  const user = at === -1 ? '' : authority.slice(0, at).split(':')[0];
  return `${scheme[0]}${keepsUser && user ? `${user}@` : ''}${host}${pathPart}`;
}

/**
 * Polled every few seconds per git widget. Never a span (spec §4.8): a
 * duration histogram bucketed by changed-file count, a poll counter, and a
 * Detailed-level exemplar span only when one poll takes over 2 s.
 */
export async function getGitInfo(dirPath: string, pathPrefix?: string, coalesceReads = false): Promise<GitInfo> {
  if (!isTelemetryActive()) return readGitInfo(dirPath, pathPrefix, coalesceReads);
  const startMs = Date.now();
  const info = await readGitInfo(dirPath, pathPrefix, coalesceReads);
  const endMs = Date.now();
  const files = [ATTR.gitStatusFileCount(countBucket(info.status.length))];
  tel.count('clubhouse.git.status.polls');
  tel.count('clubhouse.git.status.duration', (endMs - startMs) / 1000, files);
  if (endMs - startMs > SLOW_STATUS_MS) {
    replaySpan({ name: 'clubhouse.git.status.slow', startMs, endMs, attrs: files, outcome: 'ok' });
  }
  return info;
}

const SLOW_STATUS_MS = 2000;

function statusReadError(failure?: GitFailure): NonNullable<GitInfo['statusError']> {
  return failure?.errorType === 'timeout' ? 'timeout' : failure?.errorType === 'max_buffer' ? 'too_large' : 'failed';
}

const emptyGitInfo = (hasGit: boolean): GitInfo => ({ branch: '', branches: [], status: [], log: [], hasGit, ahead: 0, behind: 0, remote: '', stashCount: 0, hasConflicts: false });

async function readGitInfo(dirPath: string, pathPrefix?: string, coalesceReads = false): Promise<GitInfo> {
  if (pathPrefix) validatePathPrefix(pathPrefix);
  const probe = await probeGitRepo(dirPath, coalesceReads);
  if ('error' in probe) {
    return { ...emptyGitInfo(true), statusError: statusReadError(probe.error) };
  }
  const hasGit = probe.inside;
  if (!hasGit) {
    return emptyGitInfo(false);
  }

  const scopeArgs = pathPrefix ? ['--', pathPrefix] : [];
  const literal = !!pathPrefix;

  // Run independent git commands in parallel
  const [branchRead, branchesRaw, statusRead, logRaw, remoteRaw, stashRaw] = await Promise.all([
    runResultDetailed(['rev-parse', '--abbrev-ref', 'HEAD'], dirPath, undefined, 'status', false, undefined, false, coalesceReads),
    run(['branch', '--no-color'], dirPath, 'status', false, coalesceReads),
    runResultDetailed(['status', '--porcelain=v1', '-z', '-uall', ...scopeArgs], dirPath, undefined, 'status', true, NUMSTAT_MAX_BUFFER, literal, coalesceReads),
    run(['log', '--oneline', '--format=%H|||%h|||%s|||%an|||%ar', '-20', ...scopeArgs], dirPath, 'status', literal, coalesceReads),
    run(['remote'], dirPath, 'status', false, coalesceReads),
    run(['stash', 'list'], dirPath, 'status', false, coalesceReads),
  ]);

  const branch = branchRead.value.ok ? branchRead.value.message : '';
  const statusError = !statusRead.value.ok ? statusReadError(statusRead.failure)
    : !branchRead.value.ok ? statusReadError(branchRead.failure) : undefined;
  const statusRaw = !statusError && statusRead.value.ok ? statusRead.value.message : '';

  const branches = branchesRaw
    .split('\n')
    .map((b) => b.replace(/^\*?\s+/, '').trim())
    .filter(Boolean);

  let hasConflicts = false;
  const rawStatus: Array<{ entry: GitStatusFile; x: string; y: string; rel: string; origRel?: string }> = [];
  for (const row of parseStatusZ(statusRaw)) {
    const { x, y, path: filePath } = row;
    let origPath = row.origPath;
    const staged = x !== ' ' && x !== '?';
    const statusCode = `${x}${y}`.trim();

    if (pathPrefix) {
      if (!matchesPathPrefix(filePath, pathPrefix)) continue;
      if (origPath && !matchesPathPrefix(origPath, pathPrefix)) origPath = undefined;
    }

    rawStatus.push({
      entry: { path: filePath, status: statusCode, staged, ...(origPath ? { origPath } : {}) },
      x,
      y,
      rel: filePath,
      origRel: origPath,
    });
  }

  const hasSessionConfigStatus = rawStatus.some(
    (row) => isSessionConfigPath(row.rel) || (row.origRel !== undefined && isSessionConfigPath(row.origRel)),
  );
  const status: GitStatusFile[] = [];
  if (hasSessionConfigStatus) {
    const topRoot = await resolveRepoTopRoot(dirPath, 'status');
    for (const row of rawStatus) {
      if (isSessionConfigPath(row.rel) || (row.origRel !== undefined && isSessionConfigPath(row.origRel))) {
        const keep = await classifyStatusSessionConfigRow(topRoot, row.x, row.y, row.entry.status, row.rel, row.origRel);
        if (!keep) continue;
      }
      if (CONFLICT_CODES.has(row.entry.status)) hasConflicts = true;
      status.push(row.entry);
    }
  } else {
    for (const row of rawStatus) {
      if (CONFLICT_CODES.has(row.entry.status)) hasConflicts = true;
      status.push(row.entry);
    }
  }

  const log: GitLogEntry[] = logRaw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [hash, shortHash, subject, author, date] = line.split('|||');
      return { hash, shortHash, subject, author, date };
    });

  // Remote tracking info: the remote Push and Pull use (#4459).
  const remote = branch ? await chooseRemote(dirPath, remoteRaw, branch, 'status', coalesceReads).catch((): null => null) ?? '' : '';
  let ahead = 0;
  let behind = 0;
  if (remote && branch) {
    const abRaw = await run(['rev-list', '--left-right', '--count', `${remote}/${branch}...HEAD`], dirPath, 'status', false, coalesceReads);
    if (abRaw) {
      const parts = abRaw.split(/\s+/);
      behind = parseInt(parts[0], 10) || 0;
      ahead = parseInt(parts[1], 10) || 0;
    }
  }

  // Stash count
  const stashCount = stashRaw ? stashRaw.split('\n').filter(Boolean).length : 0;

  return { branch, branches, status, log, hasGit, ahead, behind, remote, stashCount, hasConflicts, ...(statusError && { statusError }) };
}

export async function checkout(dirPath: string, branchName: string): Promise<GitOpResult> {
  return gitOp('checkout', async () => {
    validateBranchName(branchName);
    // The trailing `--` makes the name a branch only: a name that matches a file but
    // no branch is refused, never taken as a file to restore.
    const attempt = await runResultDetailed(['checkout', branchName, '--'], dirPath, undefined, 'checkout');
    if (!attempt.value.ok && /^fatal: invalid reference: /m.test(attempt.value.message)) {
      return { ...attempt, value: { ok: false, message: `There's no branch named ${branchName}.` } };
    }
    return attempt;
  });
}

// Stage, unstage and discard take a file's name as a literal pathspec: a name
// with `*`, `?`, `[` or a leading `:` means that one file, never a pattern or magic.
export async function stage(dirPath: string, filePath: string): Promise<GitOpResult> {
  return gitOp('stage', () => {
    validateFilePath(filePath);
    return runResultDetailed(['add', '--', filePath], dirPath, undefined, 'stage', false, undefined, true);
  });
}

export async function unstage(dirPath: string, filePath: string): Promise<GitOpResult> {
  return gitOp('unstage', () => {
    validateFilePath(filePath);
    return runResultDetailed(['reset', 'HEAD', '--', filePath], dirPath, undefined, 'unstage', false, undefined, true);
  });
}

export async function commit(dirPath: string, message: string): Promise<GitOpResult> {
  return opRun('commit', ['commit', '-m', message], dirPath);
}

/**
 * Push, pull and push-upstream run as long as a transfer needs, up to this
 * (#4459). A slow link or a large branch takes longer than a local command.
 */
const NETWORK_OP_TIMEOUT_MS = 10 * 60_000;

const detachedHead = (verb: string): Attempt<GitOpResult> => ({
  value: { ok: false, message: `HEAD is detached. Check out a branch to ${verb} it.` },
  failure: { errorType: 'validation', timedOut: false },
});

/** The branch and remote Push and Pull use: the branch's upstream remote, else origin, else the only remote (#4459). */
async function networkTarget(dirPath: string, op: 'push' | 'pull', verb: string): Promise<{ branch: string; remote: string } | Attempt<GitOpResult>> {
  const branch = (await tryGitExec(['rev-parse', '--abbrev-ref', 'HEAD'], dirPath, op)) ?? '';
  if (!branch) return unknownBranch();
  if (branch === 'HEAD') return detachedHead(verb);
  validateBranchName(branch);
  const remote = await resolvePushRemote(dirPath, branch, op);
  if (!remote) return noRemote();
  return { branch, remote };
}

export async function push(dirPath: string, beforeEffect?: () => Promise<void>): Promise<GitOpResult> {
  return gitOp('push', async () => {
    const target = await networkTarget(dirPath, 'push', 'push');
    if ('value' in target) return target;
    await beforeEffect?.();
    return runResultDetailed(['push', '--', target.remote, target.branch], dirPath, NETWORK_OP_TIMEOUT_MS, 'push');
  });
}

/**
 * Push HEAD and set its upstream, so a new agent branch can be pushed and a
 * pull request opened (#2032). It pushes to the same remote the review's
 * pull request status reads (resolvePushRemote).
 */
export async function pushUpstream(dirPath: string, beforeEffect?: () => Promise<void>): Promise<GitOpResult> {
  return gitOp('push', async () => {
    const branch = (await tryGitExec(['rev-parse', '--abbrev-ref', 'HEAD'], dirPath, 'push')) ?? '';
    if (!branch || branch === 'HEAD') return detachedHead('push');
    validateBranchName(branch);
    const remote = await resolvePushRemote(dirPath, branch);
    if (!remote) return noRemote();
    await beforeEffect?.();
    return runResultDetailed(['push', '--set-upstream', '--', remote, 'HEAD'], dirPath, NETWORK_OP_TIMEOUT_MS, 'push');
  });
}

/**
 * The remote a branch pushes to: its upstream's remote when set, else
 * origin, else the only remote. Null when there's none, or several and none
 * of them is origin.
 */
export async function resolvePushRemote(dirPath: string, branch?: string, op: GitOp = 'pr_info', coalesceReads = false): Promise<string | null> {
  return chooseRemote(dirPath, (await tryGitExec(['remote'], dirPath, op, false, coalesceReads)) ?? '', branch, op, coalesceReads);
}

/** resolvePushRemote's choice among `git remote`'s output, already read. */
async function chooseRemote(dirPath: string, remoteOutput: string, branch: string | undefined, op: GitOp, coalesceReads = false): Promise<string | null> {
  const remotes = remoteOutput.split('\n').map((r) => r.trim()).filter(Boolean);
  if (remotes.length === 0) return null;
  let pick: string | undefined;
  if (branch && branch !== 'HEAD' && !branch.startsWith('-')) {
    const upstream = await tryGitExec(['config', '--get', `branch.${branch}.remote`], dirPath, op, false, coalesceReads);
    if (upstream && remotes.includes(upstream)) pick = upstream;
  }
  pick ??= remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined;
  if (!pick) return null;
  validateRemoteName(pick);
  return pick;
}

export type GitDiffPathScope = 'repo' | 'cwd';

/**
 * A file's `original` (at `base`, default HEAD) and `modified` (index when
 * `staged`, else the working tree) contents. A run monitor passes the sha the
 * run started from, so commits the run made show in the diff.
 */
export async function getFileDiff(
  dirPath: string,
  filePath: string,
  staged: boolean,
  base?: string,
  /** Reads the working copy in place of a plain read, for callers that pin the path. Returns `null` when absent. Its errors propagate. */
  readWorking?: () => Promise<string | null>,
  /** Whether `filePath` is relative to the repository root (`'repo'`) or `dirPath` (`'cwd'`). */
  pathScope?: GitDiffPathScope,
): Promise<{ original: string; modified: string }> {
  return gitOp('diff', async () => ({ value: await readFileDiff(dirPath, filePath, staged, base, readWorking, pathScope) }));
}

async function resolveLocalDiffTarget(
  dirPath: string,
  filePath: string,
  pathScope: GitDiffPathScope,
): Promise<{ gitCwd: string; workRoot: string; repoRel: string }> {
  const clean = normalizeGitRelPath(filePath);
  const top = await tryGitExec(['rev-parse', '--show-toplevel'], dirPath, 'diff');
  if (top && path.isAbsolute(top)) {
    const [cwdReal, topReal] = await Promise.all([
      fs.promises.realpath(dirPath).catch((): null => null),
      fs.promises.realpath(top).catch((): null => null),
    ]);
    const resolvedCwd = cwdReal || path.resolve(dirPath);
    const resolvedTop = topReal || path.resolve(top);
    if (withinPath(resolvedTop, resolvedCwd)) {
      const prefix = resolvedTop === resolvedCwd ? '' : path.relative(resolvedTop, resolvedCwd).split(path.sep).join('/');
      const repoRel = pathScope === 'cwd' && prefix ? `${prefix}/${clean}` : clean;
      return { gitCwd: resolvedTop, workRoot: resolvedTop, repoRel };
    }
  }
  return { gitCwd: dirPath, workRoot: dirPath, repoRel: clean };
}

async function readFileDiff(
  dirPath: string,
  filePath: string,
  staged: boolean,
  base?: string,
  readWorking?: () => Promise<string | null>,
  pathScope?: GitDiffPathScope,
): Promise<{ original: string; modified: string }> {
  validateFilePath(filePath);
  const ref = base || 'HEAD';
  if (ref.startsWith('-') || ref.includes(':') || ref.includes('\0')) throw new Error(`Invalid base: ${ref}`);

  // Callers that supply `readWorking` already pass canonical `(repoTop, repoRel)`.
  // Local callers resolve `repoRel` and `workRoot` together so both sides read the same file (#4709).
  const target = readWorking
    ? { gitCwd: dirPath, workRoot: dirPath, repoRel: normalizeGitRelPath(filePath) }
    : await resolveLocalDiffTarget(dirPath, filePath, pathScope ?? (base ? 'cwd' : 'repo'));

  if (isSessionConfigPath(target.repoRel)) {
    const originalRaw = await readSessionConfigTreeBlob(target.gitCwd, ref, target.repoRel);
    let modifiedRaw: Buffer | string | null;
    if (staged) {
      modifiedRaw = await readSessionConfigIndexBlob(target.gitCwd, target.repoRel);
    } else if (readWorking) {
      modifiedRaw = await readWorking();
    } else {
      modifiedRaw = await readSessionConfigWorkingBlob(target.workRoot, target.repoRel);
    }
    const reconciled = reconcileSessionConfigDiff(target.repoRel, originalRaw, modifiedRaw);
    if (reconciled.kind === 'refuse') {
      throw new SessionConfigRefusalError(reconciled.reason, target.repoRel);
    }
    return { original: reconciled.original, modified: reconciled.modified };
  }

  let original = '';
  try {
    original = await gitExec(['show', `${ref}:${target.repoRel}`], target.gitCwd, undefined, 'diff');
  } catch {
    // File doesn't exist in HEAD (new/untracked) — leave empty
  }

  let modified = '';
  if (staged) {
    // Staged version from the index. The explicit stage keeps a name like `0:notes.txt`
    // from being read as stage 0 of `notes.txt`.
    try {
      modified = await gitExec(['show', `:0:${target.repoRel}`], target.gitCwd, undefined, 'diff');
    } catch {
      modified = '';
    }
  } else if (readWorking) {
    modified = (await readWorking()) ?? '';
  } else {
    // Working tree version from disk — resolve realpath whenever the target exists
    // so symlinked parents and leaf symlinks are confined to the worktree and
    // classified on their real relative path before any file read.
    const full = path.join(target.workRoot, ...target.repoRel.split('/'));
    let stat: fs.Stats | null = null;
    try {
      stat = await fs.promises.lstat(full);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { original, modified: '' };
      }
      throw new Error('Invalid file path: target cannot be inspected safely');
    }
    if (stat && typeof stat.isSymbolicLink === 'function') {
      const [realRoot, realFull] = await Promise.all([
        fs.promises.realpath(target.workRoot).catch((): null => null),
        fs.promises.realpath(full).catch((): null => null),
      ]);
      // Skip confinement only when mocked unit tests leave realpath unimplemented (undefined).
      if (realRoot !== undefined || realFull !== undefined) {
        if (!realRoot || !realFull || !withinPath(realRoot, realFull)) {
          throw new Error('Invalid file path: resolves outside repository root');
        }
        const realRel = path.relative(realRoot, realFull).replace(/\\/g, '/');
        if (isSessionConfigPath(realRel)) {
          const raw = await readSessionConfigWorkingBlob(realRoot, realRel);
          const filtered = filterSessionConfigSide(realRel, raw);
          if (filtered.kind === 'refuse') throw new SessionConfigRefusalError(filtered.reason, realRel);
          modified = filtered.kind === 'unchanged' || filtered.kind === 'replace' ? filtered.content : '';
          return { original, modified };
        }
      }
    }
    try {
      modified = await fs.promises.readFile(full, 'utf-8');
    } catch {
      modified = '';
    }
  }

  return { original, modified };
}

export async function pull(dirPath: string, beforeEffect?: () => Promise<void>): Promise<GitOpResult> {
  return gitOp('pull', async () => {
    const target = await networkTarget(dirPath, 'pull', 'pull into');
    if ('value' in target) return target;
    await beforeEffect?.();
    return runResultDetailed(['pull', '--', target.remote, target.branch], dirPath, NETWORK_OP_TIMEOUT_MS, 'pull');
  });
}

export async function stageAll(dirPath: string): Promise<GitOpResult> {
  return opRun('stage_all', ['add', '-A'], dirPath);
}

export async function unstageAll(dirPath: string): Promise<GitOpResult> {
  return opRun('unstage_all', ['reset', 'HEAD'], dirPath);
}

export async function discardFile(dirPath: string, filePath: string, isUntracked: boolean): Promise<GitOpResult> {
  return gitOp('discard', async () => {
    validateFilePath(filePath);
    if (isUntracked) {
      // Remove untracked file from disk
      invalidateGitQueryCache();
      try {
        await fs.promises.unlink(path.join(dirPath, filePath));
        return { value: { ok: true, message: 'Deleted untracked file' } };
      } catch (err: any) {
        // A filesystem error, not a git exit; the span still records the failure.
        return { value: { ok: false, message: err?.message || 'Failed to delete file' }, failure: { errorType: 'nonzero_exit', timedOut: false } };
      } finally {
        invalidateGitQueryCache();
      }
    }
    return runResultDetailed(['restore', '--', filePath], dirPath, undefined, 'discard', false, undefined, true);
  });
}

export async function stash(dirPath: string): Promise<GitOpResult> {
  return opRun('stash', ['stash'], dirPath);
}

export async function stashPop(dirPath: string): Promise<GitOpResult> {
  return opRun('stash_pop', ['stash', 'pop'], dirPath);
}

/** Validate that a string looks like a hex commit hash (short or full). */
function validateCommitHash(hash: string): void {
  if (!/^[0-9a-f]{4,64}$/i.test(hash)) {
    throw new Error(`Invalid commit hash: must be 4-64 hex characters`);
  }
}

/**
 * Get paginated git log with optional offset.
 * Returns an array of GitLogEntry objects.
 */
export async function getLog(
  dirPath: string,
  limit: number = 50,
  offset: number = 0,
  pathPrefix?: string,
): Promise<GitLogEntry[]> {
  if (pathPrefix) validatePathPrefix(pathPrefix);
  const safeLimit = Math.max(1, Math.min(limit, 500));
  const safeOffset = Math.max(0, offset);
  const scopeArgs = pathPrefix ? ['--', pathPrefix] : [];
  const raw = await run(
    ['log', '--format=%H|||%h|||%s|||%an|||%ar', `-${safeLimit}`, `--skip=${safeOffset}`, '-M', ...scopeArgs],
    dirPath,
    'other',
    !!pathPrefix,
  );
  if (!raw) return [];
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [hash, shortHash, subject, author, date] = line.split('|||');
      return { hash, shortHash, subject, author, date };
    });
}

/**
 * Show the files changed in a specific commit.
 * Returns a GitCommitDetail with the list of affected files.
 */
export async function showCommit(dirPath: string, hash: string, pathPrefix?: string): Promise<GitCommitDetail> {
  return gitOp('show_commit', async () => ({ value: await readCommit(dirPath, hash, pathPrefix) }));
}

async function readCommit(dirPath: string, hash: string, pathPrefix?: string): Promise<GitCommitDetail> {
  validateCommitHash(hash);
  if (pathPrefix) validatePathPrefix(pathPrefix);
  const scopeArgs = pathPrefix ? ['--', pathPrefix] : [];
  const { value } = await runResultDetailed(
    ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-M', '-z', hash, ...scopeArgs],
    dirPath,
    undefined,
    'show_commit',
    true,
    NUMSTAT_MAX_BUFFER,
    !!pathPrefix,
  );
  // git's own text stays in the log above; callers only learn the commit couldn't be read.
  if (!value.ok) return { hash, files: [], unreadable: true };
  const raw = value.message;
  const rawFiles: GitCommitFileEntry[] = [];
  if (raw.includes('\0')) {
    const parts = raw.split('\0');
    for (let i = 0; i < parts.length; ) {
      const status = parts[i++];
      if (!status) continue;
      if (status.startsWith('R') || status.startsWith('C')) {
        const origPath = parts[i++] ?? '';
        const filePath = parts[i++] || origPath;
        if (!filePath) continue;
        if (pathPrefix && !matchesPathPrefix(filePath, pathPrefix)) continue;
        if (pathPrefix && origPath && !matchesPathPrefix(origPath, pathPrefix)) {
          rawFiles.push({ status: 'A', path: filePath });
        } else {
          rawFiles.push({ status, origPath, path: filePath });
        }
        continue;
      }
      const filePath = parts[i++] ?? '';
      if (!filePath) continue;
      if (pathPrefix && !matchesPathPrefix(filePath, pathPrefix)) continue;
      rawFiles.push({ status, path: filePath });
    }
  } else {
    for (const line of raw.split('\n').filter(Boolean)) {
      const parts = line.split('\t');
      const status = parts[0];
      if (status.startsWith('R') || status.startsWith('C')) {
        const origPath = unquotePorcelainPath(parts[1] || '');
        const filePath = unquotePorcelainPath(parts[2] || parts[1] || '');
        if (pathPrefix && !matchesPathPrefix(filePath, pathPrefix)) continue;
        if (pathPrefix && origPath && !matchesPathPrefix(origPath, pathPrefix)) {
          rawFiles.push({ status: 'A', path: filePath });
        } else {
          rawFiles.push({ status, origPath, path: filePath });
        }
        continue;
      }
      const filePath = unquotePorcelainPath(parts[1] || '');
      if (pathPrefix && !matchesPathPrefix(filePath, pathPrefix)) continue;
      rawFiles.push({ status, path: filePath });
    }
  }

  const hasSessionConfig = rawFiles.some(
    (entry) => isSessionConfigPath(entry.path) || (entry.origPath !== undefined && isSessionConfigPath(entry.origPath)),
  );
  if (!hasSessionConfig) return { hash, files: rawFiles };

  const topRoot = await resolveRepoTopRoot(dirPath, 'show_commit');
  const files: GitCommitFileEntry[] = [];
  for (const entry of rawFiles) {
    const pathIsSession = isSessionConfigPath(entry.path);
    const origIsSession = entry.origPath !== undefined && isSessionConfigPath(entry.origPath);
    if (!pathIsSession && !origIsSession) {
      files.push(entry);
      continue;
    }
    const beforeTarget = entry.origPath ?? entry.path;
    const beforeRaw = await readSessionConfigTreeBlob(topRoot, `${hash}^`, beforeTarget);
    const afterRaw = await readSessionConfigTreeBlob(topRoot, hash, entry.path);
    if (pathIsSession && (!entry.origPath || origIsSession)) {
      const reconciled = reconcileSessionConfigDiff(entry.path, beforeRaw, afterRaw);
      if (reconciled.kind === 'refuse') {
        throw new SessionConfigRefusalError(reconciled.reason, entry.path);
      }
      if (!reconciled.changed) continue;
      files.push(entry);
    } else {
      // Renamed between a session config path and a non-session-config path.
      const checkBefore = filterSessionConfigSide(origIsSession ? entry.origPath! : entry.path, beforeRaw);
      if (checkBefore.kind === 'refuse') throw new SessionConfigRefusalError(checkBefore.reason, beforeTarget);
      const checkAfter = filterSessionConfigSide(origIsSession ? entry.origPath! : entry.path, afterRaw);
      if (checkAfter.kind === 'refuse') throw new SessionConfigRefusalError(checkAfter.reason, entry.path);
      files.push(entry);
    }
  }
  return { hash, files };
}

/**
 * Get the diff of a single file within a specific commit.
 * Returns the before/after content for use in a diff editor.
 */
export async function getCommitFileDiff(
  dirPath: string,
  hash: string,
  filePath: string,
): Promise<{ original: string; modified: string }> {
  return gitOp('diff', async () => ({ value: await readCommitFileDiff(dirPath, hash, filePath) }));
}

async function readCommitFileDiff(
  dirPath: string,
  hash: string,
  filePath: string,
): Promise<{ original: string; modified: string }> {
  validateCommitHash(hash);
  validateFilePath(filePath);
  const repoRel = normalizeGitRelPath(filePath);

  if (isSessionConfigPath(repoRel)) {
    const topRoot = await resolveRepoTopRoot(dirPath, 'diff');
    const originalRaw = await readSessionConfigTreeBlob(topRoot, `${hash}^`, repoRel);
    const modifiedRaw = await readSessionConfigTreeBlob(topRoot, hash, repoRel);
    const reconciled = reconcileSessionConfigDiff(repoRel, originalRaw, modifiedRaw);
    if (reconciled.kind === 'refuse') {
      throw new SessionConfigRefusalError(reconciled.reason, repoRel);
    }
    return { original: reconciled.original, modified: reconciled.modified };
  }

  let original = '';
  try {
    original = await gitExec(['show', `${hash}^:${repoRel}`], dirPath, undefined, 'diff');
  } catch {
    // File didn't exist before this commit
  }

  let modified = '';
  try {
    modified = await gitExec(['show', `${hash}:${repoRel}`], dirPath, undefined, 'diff');
  } catch {
    // File was deleted in this commit
  }

  return { original, modified };
}

/**
 * List git worktrees for a repository.
 * Returns the main worktree plus any linked worktrees.
 */
export async function listWorktrees(dirPath: string): Promise<GitWorktreeEntry[]> {
  return gitOp('worktree_list', async () => ({ value: await readWorktrees(dirPath) }));
}

async function readWorktrees(dirPath: string): Promise<GitWorktreeEntry[]> {
  const output = await gitExec(['worktree', 'list', '--porcelain'], dirPath, undefined, 'worktree_list');
  const entries: GitWorktreeEntry[] = [];
  let current: Partial<GitWorktreeEntry> = {};

  for (const line of output.split('\n')) {
    if (line.startsWith('worktree ')) {
      current.path = line.slice('worktree '.length);
    } else if (line === 'bare') {
      current.isBare = true;
    } else if (line.startsWith('branch ')) {
      // branch refs/heads/main → main
      const ref = line.slice('branch '.length);
      current.branch = ref.replace('refs/heads/', '');
    } else if (line === '') {
      // Empty line terminates a worktree block
      if (current.path) {
        const wtPath = current.path;
        const segments = wtPath.replace(/\/+$/, '').split('/');
        entries.push({
          path: wtPath,
          label: segments[segments.length - 1] || wtPath,
          branch: current.branch || '',
          isBare: current.isBare || false,
        });
      }
      current = {};
    }
  }

  return entries;
}

// ── Run diff stats (headless run monitor, #2033) ───────────────────────────

/**
 * HEAD commit sha of the repository containing `dirPath`, or null when it is
 * not a repository or has no commits yet.
 */
/** The checked-out branch, or null when there is none (not a repository, or a detached HEAD). */
export async function getCurrentBranch(dirPath: string): Promise<string | null> {
  const head = await tryGitExec(['rev-parse', '--abbrev-ref', 'HEAD'], dirPath, 'status');
  return head && head !== 'HEAD' ? head : null;
}

/**
 * The branch HEAD is on, by its full ref, so it names the branch as the git watcher reports it
 * (#5627): `rev-parse --abbrev-ref` answers `heads/x` when a tag `x` also exists. Linked worktrees
 * read their own HEAD. Null when detached, not a repository, or git can't say.
 */
export async function getCheckedOutBranch(dirPath: string): Promise<string | null> {
  const ref = await tryGitExec(['symbolic-ref', '-q', 'HEAD'], dirPath, 'status');
  if (!ref?.startsWith('refs/heads/')) return null;
  const branch = ref.slice('refs/heads/'.length);
  // Reftable's placeholder HEAD, as the watcher's parseHead.
  return branch && branch !== '.invalid' ? branch : null;
}

/**
 * A folder's branch as getGitInfo reports it, in one git process: 'HEAD' when
 * detached, null outside a work tree. Throws when git can't say, which includes
 * a repository with no commits.
 */
export async function readWorkTreeBranch(dirPath: string): Promise<string | null> {
  try {
    const out = await gitExec(['rev-parse', '--is-inside-work-tree', '--abbrev-ref', 'HEAD'], dirPath, undefined, 'status');
    const [inside, branch = ''] = out.split('\n').map((line) => line.trim());
    return inside === 'true' ? branch : null;
  } catch (error) {
    if (classifyGitFailure(error).errorType === 'not_a_repo') return null;
    throw error;
  }
}

export async function getHeadSha(dirPath: string): Promise<string | null> {
  try {
    const sha = (await gitExec(['rev-parse', '--verify', 'HEAD'], dirPath, undefined, 'head_sha')).trim();
    return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
  } catch {
    // telemetry-exempt: not a repo or no commits yet; null is the answer.
    return null;
  }
}

/** Resolve a ref expression (such as `HEAD` or `<sha>^`) to a commit sha, or null when absent. */
export async function resolveTreeCommit(dirPath: string, ref: string): Promise<string | null> {
  if (!ref || ref.startsWith('-') || ref.includes(':') || ref.includes('\0')) return null;
  const sha = await tryGitExec(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dirPath, 'diff');
  return sha && /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
}

/** Read one exact tree entry (`mode` and `oid`) at `commitSha` using a literal pathspec. */
export async function readTreeEntry(dirPath: string, commitSha: string, repoRel: string): Promise<{ mode: string; oid: string } | null> {
  if (!/^[0-9a-f]{40,64}$/i.test(commitSha)) throw new Error('Invalid commit sha');
  const raw = await gitExec(['ls-tree', '-z', commitSha, '--', repoRel], dirPath, undefined, 'diff', undefined, true);
  for (const item of raw.split('\0').filter(Boolean)) {
    const match = /^(\d+) (blob|tree|commit) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(item);
    if (match && match[4] === repoRel) return { mode: match[1], oid: match[3] };
  }
  return null;
}

/** Read index stage entries for `repoRel` using a literal pathspec. */
export async function readIndexEntries(dirPath: string, repoRel: string): Promise<Array<{ mode: string; oid: string; stage: string }>> {
  const raw = await gitExec(['ls-files', '--stage', '-z', '--', repoRel], dirPath, undefined, 'diff', undefined, true);
  const out: Array<{ mode: string; oid: string; stage: string }> = [];
  for (const item of raw.split('\0').filter(Boolean)) {
    const match = /^(\d+) ([0-9a-f]{40,64}) (\d+)\t([\s\S]+)$/.exec(item);
    if (match && match[4] === repoRel) out.push({ mode: match[1], oid: match[2], stage: match[3] });
  }
  return out;
}

/** Read the exact raw blob content for `oid` without trimming whitespace. */
export async function readBlobRaw(dirPath: string, oid: string): Promise<string> {
  if (!/^[0-9a-f]{40,64}$/i.test(oid)) throw new Error('Invalid blob oid');
  return gitExec(['cat-file', 'blob', oid], dirPath, undefined, 'diff');
}

/**
 * The full sha of the commit that `sha` (a full or short hex object name) names
 * in the repository at `dirPath`, or null. Revision expressions are refused, and
 * so is a ref spelled like a sha: the commit it names doesn't start with it.
 */
export async function resolveCommitSha(dirPath: string, sha: string): Promise<string | null> {
  if (!/^[0-9a-f]{4,64}$/i.test(sha)) return null;
  const full = await tryGitExec(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], dirPath, 'head_sha');
  return full && full.toLowerCase().startsWith(sha.toLowerCase()) ? full : null;
}

/**
 * Parse `git diff --numstat -z` output.
 *
 * Records are NUL-terminated. A plain record is `added\tremoved\tpath`; a
 * rename or copy is `added\tremoved\t` followed by the old and new paths as
 * two more NUL-terminated fields. Binary files report `-\t-`.
 */
export function parseNumstatZ(output: string): GitNumstatEntry[] {
  const fields = output.split('\0');
  const entries: GitNumstatEntry[] = [];
  let i = 0;
  while (i < fields.length) {
    const field = fields[i++];
    if (!field) continue;
    const match = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(field);
    if (!match) continue;
    const [, addedRaw, removedRaw, inlinePath] = match;
    let filePath = inlinePath;
    if (!filePath) {
      // Rename or copy: the old path, then the new path.
      i++;
      filePath = fields[i++] ?? '';
    }
    if (!filePath) continue;
    const binary = addedRaw === '-' || removedRaw === '-';
    entries.push({
      path: filePath,
      added: binary ? 0 : parseInt(addedRaw, 10),
      removed: binary ? 0 : parseInt(removedRaw, 10),
      binary,
    });
  }
  return entries;
}

/** Untracked files larger than this are reported as binary without reading them. */
const UNTRACKED_MAX_BYTES = 1024 * 1024;
/** Upper bound on untracked files listed per call, so a stray build dir can't stall it. */
const UNTRACKED_MAX_FILES = 1000;
/** Upper bound on untracked files actually read per call (the monitor polls every 2s); the rest list without counts. */
const UNTRACKED_MAX_READS = 200;
/** numstat and ls-files output in a big repo can pass execFile's 1 MB default. */
const NUMSTAT_MAX_BUFFER = 16 * 1024 * 1024;
/** Line counts of untracked files by path, reused while size and mtime are unchanged. */
const untrackedCache = new Map<string, { size: number; mtimeMs: number; added: number; binary: boolean }>();
const UNTRACKED_CACHE_MAX = 4000;

/**
 * Line count of an untracked file's contents, where every line is an
 * addition. Content containing a NUL byte is treated as binary.
 */
export function countUntrackedLines(content: Uint8Array): { added: number; binary: boolean } {
  if (content.includes(0)) return { added: 0, binary: true };
  if (content.length === 0) return { added: 0, binary: false };
  let lines = 0;
  for (const byte of content) if (byte === 0x0a) lines++;
  if (content[content.length - 1] !== 0x0a) lines++;
  return { added: lines, binary: false };
}

/**
 * Line counts for one untracked file. Never follows a link out of the
 * worktree: a symlink counts as 0 lines without being read, and a path whose
 * real location is outside `rootReal` (through a linked directory) is skipped.
 */
async function untrackedEntry(root: string, rootReal: string, relPath: string, budget: { reads: number }): Promise<GitNumstatEntry> {
  const none = { path: relPath, added: 0, removed: 0, binary: false };
  try {
    const full = path.join(root, relPath);
    const stat = await fs.promises.lstat(full);
    if (stat.isSymbolicLink()) return none;
    const real = await fs.promises.realpath(full);
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) return none;
    if (!stat.isFile() || stat.size > UNTRACKED_MAX_BYTES) {
      return { path: relPath, added: 0, removed: 0, binary: stat.isFile() };
    }
    const cached = untrackedCache.get(full);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      return { path: relPath, added: cached.added, removed: 0, binary: cached.binary };
    }
    if (budget.reads <= 0) return { path: relPath, added: 0, removed: 0, binary: false };
    budget.reads--;
    const { added, binary } = countUntrackedLines(await fs.promises.readFile(full));
    if (untrackedCache.size >= UNTRACKED_CACHE_MAX) untrackedCache.delete(untrackedCache.keys().next().value as string);
    untrackedCache.set(full, { size: stat.size, mtimeMs: stat.mtimeMs, added, binary });
    return { path: relPath, added, removed: 0, binary };
  } catch {
    // telemetry-exempt: the file vanished or is unreadable; list it without counts.
    return { path: relPath, added: 0, removed: 0, binary: false };
  }
}

/**
 * Per-file line counts for everything that differs from `base` (default
 * HEAD): `git diff --numstat` of the working tree against `base`, so commits
 * made since `base` and uncommitted edits both count, plus untracked files
 * with every line an addition. Paths are relative to the repository root.
 * Returns [] when `dirPath` is not a repository or git fails.
 */
export async function getDiffNumstat(dirPath: string, base?: string, pathPrefix?: string, coalesceReads = false): Promise<GitNumstatEntry[]> {
  const ref = base || 'HEAD';
  if (ref.startsWith('-') || ref.includes('\0')) return [];
  if (pathPrefix) validatePathPrefix(pathPrefix);
  try {
    // Run from the top level so ls-files and diff both report root-relative paths.
    const root = (await gitExec(['rev-parse', '--show-toplevel'], dirPath, undefined, 'diff_numstat', undefined, false, coalesceReads)).trim();
    if (!root) return [];
    const diffArgs = ['diff', '--numstat', '-z', '--no-renames', ref, '--', ...(pathPrefix ? [pathPrefix] : [])];
    const untrackedArgs = ['ls-files', '--others', '--exclude-standard', '-z', ...(pathPrefix ? ['--', pathPrefix] : [])];
    const literal = !!pathPrefix;
    const [diffRaw, untrackedRaw] = await Promise.all([
      gitExec(diffArgs, root, undefined, 'diff_numstat', NUMSTAT_MAX_BUFFER, literal, coalesceReads),
      gitExec(untrackedArgs, root, undefined, 'diff_numstat', NUMSTAT_MAX_BUFFER, literal, coalesceReads),
    ]);
    const parsed = parseNumstatZ(diffRaw);
    const rawEntries = pathPrefix ? parsed.filter((e) => matchesPathPrefix(e.path, pathPrefix)) : parsed;
    const seen = new Set(rawEntries.map((e) => e.path));
    const entries: GitNumstatEntry[] = [];
    for (const entry of rawEntries) {
      if (!isSessionConfigPath(entry.path)) {
        entries.push(entry);
        continue;
      }
      const beforeRaw = await readSessionConfigTreeBlob(root, ref, entry.path);
      const afterRaw = await readSessionConfigWorkingBlob(root, entry.path);
      const reconciled = reconcileSessionConfigDiff(entry.path, beforeRaw, afterRaw);
      if (reconciled.kind === 'refuse') {
        throw new SessionConfigRefusalError(reconciled.reason, entry.path);
      }
      if (!reconciled.changed) continue;
      const diff = readOnlyTextDiff(reconciled.original, reconciled.modified, entry.path);
      if (!diff) throw new SessionConfigRefusalError('session_config_diff_too_large', entry.path);
      entries.push({ path: entry.path, added: diff.additions, removed: diff.deletions, binary: false });
    }
    const untracked = untrackedRaw
      .split('\0')
      .filter((p) => p && !seen.has(p) && (!pathPrefix || matchesPathPrefix(p, pathPrefix)))
      .slice(0, UNTRACKED_MAX_FILES);
    const budget = { reads: UNTRACKED_MAX_READS };
    const rootReal = untracked.length ? await fs.promises.realpath(root) : root;
    const scopeReal = pathPrefix ? path.join(rootReal, ...pathPrefix.split('/')) : rootReal;
    // Sequential so the read budget is honoured; cached files cost one stat each.
    for (const p of untracked) {
      if (isSessionConfigPath(p)) {
        const afterRaw = await readSessionConfigWorkingBlob(root, p);
        const reconciled = reconcileSessionConfigDiff(p, null, afterRaw);
        if (reconciled.kind === 'refuse') {
          throw new SessionConfigRefusalError(reconciled.reason, p);
        }
        if (!reconciled.changed) continue;
        const { added } = countUntrackedLines(Buffer.from(reconciled.modified, 'utf8'));
        entries.push({ path: p, added, removed: 0, binary: false });
        continue;
      }
      entries.push(await untrackedEntry(root, scopeReal, p, budget));
    }
    return entries;
  } catch (err) {
    if (err instanceof SessionConfigRefusalError) throw err;
    // telemetry-exempt: polled diff stats; not a repo or a bad base means no stats.
    return [];
  }
}

// ── An agent's branch against main (Agent details, #2032) ──────────────────

/** A base the caller may pass: a ref name, never an option or a path spec. */
function validateBaseRef(ref: string): void {
  if (!ref || ref.startsWith('-') || ref.includes('\0') || ref.includes(':') || ref.includes('..')) {
    throw new Error(`Invalid base: ${ref}`);
  }
}

async function tryGitExec(args: string[], cwd: string, op: GitOp, literalPathspecs = false, coalesceReads = false): Promise<string | null> {
  try {
    return (await gitExec(args, cwd, undefined, op, undefined, literalPathspecs, coalesceReads)).trim();
  } catch {
    // telemetry-exempt: a probe (a ref, a merge base); failing just means it isn't there.
    return null;
  }
}

/**
 * The commit an agent's branch left the project's main line at, and that
 * line's short name. Agent worktrees branch from the root's HEAD, so a local
 * main is often behind origin's; the merge base is taken against both and
 * the newer one wins, so origin's later commits never count as the agent's
 * work. origin's default branch (origin/HEAD) names the line when known.
 */
export async function resolveMergeBase(root: string, base?: string, coalesceReads = false): Promise<{ name: string; sha: string } | null> {
  const op: GitOp = 'branch_changes';
  let names: string[];
  if (base) {
    validateBaseRef(base);
    names = [base.replace(/^origin\//, '')];
  } else {
    const originHead = await tryGitExec(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], root, op, false, coalesceReads);
    names = originHead ? [originHead.replace(/^origin\//, '')] : ['main', 'master'];
  }
  for (const name of names) {
    const refs = [`refs/remotes/origin/${name}`, `refs/heads/${name}`];
    const bases = (await Promise.all(refs.map((r) => tryGitExec(['merge-base', 'HEAD', r], root, op, false, coalesceReads)))).filter((s): s is string => !!s);
    if (bases.length === 0) continue;
    let sha = bases[0];
    if (bases.length === 2 && bases[0] !== bases[1]) {
      // The descendant of the two is the newer point on the main line.
      const firstIsOlder = (await tryGitExec(['merge-base', '--is-ancestor', bases[0], bases[1]], root, op, false, coalesceReads)) !== null;
      sha = firstIsOlder ? bases[1] : bases[0];
    }
    return { name, sha };
  }
  return null;
}

/** Statuses from `git diff --no-renames --name-status -z` (no rename detection, like the numstat it pairs with). */
function parseNameStatusZ(raw: string): Map<string, BranchFileStatus> {
  const map = new Map<string, BranchFileStatus>();
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++];
    if (!code) continue;
    if (code.startsWith('R') || code.startsWith('C')) {
      i++; // old path
      const newPath = parts[i++];
      if (newPath) map.set(newPath, 'modified');
      continue;
    }
    const filePath = parts[i++];
    if (filePath) {
      map.set(filePath, code.startsWith('A') ? 'added' : code.startsWith('D') ? 'deleted' : 'modified');
    }
  }
  return map;
}

/**
 * Files an agent's branch changed since it left main: committed,
 * uncommitted and untracked, with line counts from getDiffNumstat (which
 * caps and budgets untracked reads). Paths are relative to the repo root.
 */
export function getBranchChanges(dirPath: string, base?: string, counts = false, pathPrefix?: string, coalesceReads = false): Promise<BranchChanges> {
  // Each local graph must reach the raw-query follow-up queue; sharing an old
  // graph here would bypass the per-query freshness guarantee.
  if (coalesceReads) return readBranchChanges(dirPath, base, counts, pathPrefix, true);
  const key = `${dirPath}\0${base ?? ''}\0${counts ? 1 : 0}\0${pathPrefix ?? ''}\0${coalesceReads ? 1 : 0}`;
  const running = branchInFlight.get(key);
  if (running) return running;
  const run = readBranchChanges(dirPath, base, counts, pathPrefix, coalesceReads).finally(() => {
    if (branchInFlight.get(key) === run) branchInFlight.delete(key);
  });
  branchInFlight.set(key, run);
  return run;
}

/** `counts` also reads how many commits the branch has and how many files are uncommitted (the review and project page). */
async function readBranchChanges(dirPath: string, base: string | undefined, counts: boolean, pathPrefix: string | undefined, coalesceReads: boolean): Promise<BranchChanges> {
  if (pathPrefix) validatePathPrefix(pathPrefix);
  const op: GitOp = 'branch_changes';
  const root = await tryGitExec(['rev-parse', '--show-toplevel'], dirPath, op, false, coalesceReads);
  if (!root) return { available: false, files: [] };
  const head = await tryGitExec(['rev-parse', '--abbrev-ref', 'HEAD'], root, op, false, coalesceReads);
  // A detached HEAD shows as its short sha.
  const branch = head && head !== 'HEAD' ? head : (await tryGitExec(['rev-parse', '--short', 'HEAD'], root, op, false, coalesceReads)) ?? undefined;
  const resolved = await resolveMergeBase(root, base, coalesceReads);
  if (!resolved) return { available: true, branch, files: [], noBase: true };
  const scopeArgs = pathPrefix ? ['--', pathPrefix] : [];
  const literal = !!pathPrefix;
  const [numstat, nameStatus] = await Promise.all([
    getDiffNumstat(root, resolved.sha, pathPrefix, coalesceReads),
    gitExec(['diff', '--no-renames', '--no-ext-diff', '--no-color', '--name-status', '-z', resolved.sha, '--', ...(pathPrefix ? [pathPrefix] : [])], root, undefined, op, NUMSTAT_MAX_BUFFER, literal, coalesceReads).catch(() => ''),
  ]);
  const statuses = parseNameStatusZ(nameStatus);
  const files: ChangedFile[] = numstat
    .filter((e) => !pathPrefix || matchesPathPrefix(e.path, pathPrefix))
    .map((e) => ({ path: e.path, status: statuses.get(e.path) ?? 'added', additions: e.added, deletions: e.removed, binary: e.binary }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const out: BranchChanges = { available: true, branch, base: resolved.name, mergeBase: resolved.sha, files };
  if (counts) {
    const [ahead, dirty] = await Promise.all([
      tryGitExec(['rev-list', '--count', `${resolved.sha}..HEAD`, ...scopeArgs], root, op, literal, coalesceReads),
      gitExec(['status', '--porcelain', '-z', '--untracked-files=all', ...scopeArgs], root, undefined, op, NUMSTAT_MAX_BUFFER, literal, coalesceReads).catch(() => ''),
    ]);
    out.ahead = Number(ahead) || 0;
    const parts = dirty.split('\0');
    let uncommitted = 0;
    for (let i = 0; i < parts.length; ) {
      const entry = parts[i++];
      if (!entry || !/^[ MTADRCU?!]{2} /.test(entry)) continue;
      const x = entry[0];
      const y = entry[1];
      const statusCode = entry.slice(0, 2).trim();
      const rel = entry.slice(3);
      const origRel = (x === 'R' || x === 'C' || y === 'R' || y === 'C') ? parts[i++] : undefined;
      if (pathPrefix && !matchesPathPrefix(rel, pathPrefix)) continue;
      if (isSessionConfigPath(rel) || (origRel !== undefined && isSessionConfigPath(origRel))) {
        const keep = await classifyStatusSessionConfigRow(root, x, y, statusCode, rel, origRel);
        if (!keep) continue;
      }
      uncommitted++;
    }
    out.uncommitted = uncommitted;
  }
  return out;
}

/** The branch's own commits since it left the main line, newest first (the Changes review). */
export async function getBranchLog(dirPath: string, base?: string, limit = 100, pathPrefix?: string): Promise<GitLogEntry[]> {
  if (pathPrefix) validatePathPrefix(pathPrefix);
  const op: GitOp = 'branch_log';
  const root = await tryGitExec(['rev-parse', '--show-toplevel'], dirPath, op);
  if (!root) return [];
  const resolved = await resolveMergeBase(root, base);
  if (!resolved) return [];
  const n = Math.max(1, Math.min(500, Math.floor(limit)));
  const scopeArgs = pathPrefix ? ['--', pathPrefix] : [];
  const raw = await gitExec(['log', `-${n}`, '--format=%H%x1f%h%x1f%s%x1f%an%x1f%ar%x1e', `${resolved.sha}..HEAD`, ...scopeArgs], root, undefined, op, undefined, !!pathPrefix);
  return raw.split('\x1e').map((r) => r.trim()).filter(Boolean).map((r) => {
    const [hash, shortHash, subject, author, date] = r.split('\x1f');
    return { hash, shortHash, subject, author, date };
  });
}

/**
 * Turn a GitHub remote URL into "owner/repo": https://github.com/o/r(.git),
 * git@github.com:o/r(.git) or ssh://git@github.com/o/r(.git). Null for any
 * other host or shape; owner and repo are limited to [\w.-].
 */
export function githubRepoOf(remoteUrl: string): string | null {
  const m = remoteUrl.trim().match(/^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  if (!m || m[1] === '.' || m[1] === '..' || m[2] === '.' || m[2] === '..') return null;
  return `${m[1]}/${m[2]}`;
}

/**
 * The "owner/repo" of the GitHub remote of the repo at `dirPath` (origin, else
 * the only remote), or null when it has none on github.com (#2351).
 */
export async function getGithubRepo(dirPath: string, coalesceReads = false): Promise<string | null> {
  const remote = await resolvePushRemote(dirPath, undefined, 'pr_info', coalesceReads).catch((): null => null);
  const remoteUrl = remote ? await tryGitExec(['remote', 'get-url', '--', remote], dirPath, 'pr_info', false, coalesceReads) : null;
  return remoteUrl ? githubRepoOf(remoteUrl) : null;
}

/**
 * Whether `url` is a GitHub pull request or compare page of `repo`
 * ("owner/repo"), the only pages the review opens.
 */
export function isPullRequestUrlFor(url: string, repo: string): boolean {
  return pullRequestHref(url, repo) !== null;
}

/** The normalized href of a GitHub pull request or compare page of `repo`, or null for anything else. */
function pullRequestHref(url: string, repo: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    // telemetry-exempt: not a URL at all; the caller refuses it as a validation failure, which its span records.
    return null;
  }
  if (u.protocol !== 'https:' || u.hostname !== 'github.com' || u.username || u.password || u.port) return null;
  const [owner, name, kind, ...rest] = u.pathname.split('/').filter(Boolean);
  const [wantOwner, wantName] = repo.split('/');
  if (!owner || !name || owner.toLowerCase() !== wantOwner.toLowerCase() || name.toLowerCase() !== wantName.toLowerCase()) return null;
  const ok = kind === 'pull' ? rest.length >= 1 && /^\d+$/.test(rest[0]) : kind === 'compare' && rest.length >= 1;
  return ok ? u.href : null;
}

/**
 * Open the branch's pull request page (#2032) after checking it belongs to
 * this repo's GitHub remote, so a URL from gh or the renderer can't send the
 * browser elsewhere. `open` is shell.openExternal, passed in by the handler.
 */
export async function openPullRequest(dirPath: string, url: string, open: (url: string) => Promise<void>, beforeEffect?: () => Promise<void>): Promise<GitOpResult> {
  return gitOp<GitOpResult>('open_pr', async () => {
    // The same remote getPullRequestInfo built the URL from: the branch's upstream first.
    const branch = await tryGitExec(['rev-parse', '--abbrev-ref', 'HEAD'], dirPath, 'open_pr');
    const remote = await resolvePushRemote(dirPath, branch && branch !== 'HEAD' ? branch : undefined);
    const remoteUrl = remote ? await tryGitExec(['remote', 'get-url', '--', remote], dirPath, 'open_pr') : null;
    const repo = remoteUrl ? githubRepoOf(remoteUrl) : null;
    const href = repo ? pullRequestHref(url, repo) : null;
    if (!href) {
      return { value: { ok: false, message: 'That page isn\u2019t this repository\u2019s pull request on GitHub.' }, failure: { errorType: 'validation', timedOut: false } };
    }
    // The parsed, normalized URL, never the raw string that was checked.
    await beforeEffect?.();
    await open(href);
    return { value: { ok: true, message: '' } };
  });
}

/** Run `gh`; null when it's missing, signed out or fails. */
export function ghExec(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    nodeExecFile('gh', args, { cwd, encoding: 'utf-8', timeout: 10_000, env: getShellEnvironment() }, (err, stdout) => {
      // gh is optional; without it (or signed out) the review offers the compare page instead.
      if (err) resolve(null);
      else resolve((stdout as string).trim());
    });
  });
}

/**
 * Where the branch stands with its remote and pull request, for the review's
 * footer: whether it's pushed, an open PR if `gh` can find one, and the
 * GitHub page that opens a new one.
 */
export async function getPullRequestInfo(dirPath: string): Promise<PullRequestInfo> {
  const op: GitOp = 'pr_info';
  const root = await tryGitExec(['rev-parse', '--show-toplevel'], dirPath, op);
  if (!root) return { available: false };
  const branch = await tryGitExec(['rev-parse', '--abbrev-ref', 'HEAD'], root, op);
  if (!branch || branch === 'HEAD') return { available: true };
  if (branch.startsWith('-') || branch.includes('\0')) return { available: true };
  const remote = await resolvePushRemote(root, branch);
  const [resolved, remoteUrl, remoteRef] = await Promise.all([
    resolveMergeBase(root),
    remote ? tryGitExec(['remote', 'get-url', '--', remote], root, op) : Promise.resolve(null),
    remote ? tryGitExec(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`], root, op) : Promise.resolve(null),
  ]);
  const unpushed = remote && remoteRef ? Number(await tryGitExec(['rev-list', '--count', `refs/remotes/${remote}/${branch}..HEAD`], root, op)) || 0 : undefined;
  const repo = remoteUrl ? githubRepoOf(remoteUrl) : null;
  const info: PullRequestInfo = {
    available: true, branch, base: resolved?.name, remote: remote ?? undefined, hasRemote: !!remoteUrl, github: !!repo, pushed: !!remoteRef, unpushed,
  };
  if (repo && resolved) {
    const [owner, name] = repo.split('/').map(encodeURIComponent);
    info.compareUrl = `https://github.com/${owner}/${name}/compare/${encodeURIComponent(resolved.name)}...${encodeURIComponent(branch)}?expand=1`;
  }
  if (repo) {
    // --head=<branch> and --repo=<repo> keep both values out of option position; only open PRs count.
    const raw = await ghExec(root, ['pr', 'list', `--repo=${repo}`, `--head=${branch}`, '--state=open', '--limit=1', '--json=url,number,state']);
    if (raw) {
      try {
        const [pr] = JSON.parse(raw) as Array<{ url?: string; number?: number; state?: string }>;
        if (pr?.url && isPullRequestUrlFor(pr.url, repo)) info.pr = { url: pr.url, number: pr.number ?? 0, state: (pr.state ?? 'OPEN').toLowerCase() };
      } catch {
        // telemetry-exempt: unexpected gh output; the footer just offers to open a PR.
      }
    }
  }
  return info;
}

/** Patches and untracked files past this size aren't shown; the review says the file is too large. */
const BRANCH_PATCH_MAX_BYTES = 1024 * 1024;

/**
 * One file's change on the branch: a unified diff against the merge base, or
 * the text of an untracked file. Large files come back as `tooLarge` without
 * being read whole.
 */
export async function getBranchFilePatch(
  dirPath: string,
  filePath: string,
  base?: string,
  /** Reads an untracked file in place of a plain read, for callers that pin the path within a project folder. */
  readUntracked?: () => Promise<BranchFilePatch>,
  options?: { literalPathspecs?: boolean; resolvedFrom?: string },
): Promise<BranchFilePatch> {
  validateFilePath(filePath);
  const repoRel = normalizeGitRelPath(filePath);
  const op: GitOp = 'branch_patch';
  const root = await tryGitExec(['rev-parse', '--show-toplevel'], dirPath, op);
  if (!root) return {};
  const literal = options?.literalPathspecs ?? !!readUntracked;
  const untracked = (await gitExec(['ls-files', '--others', '--exclude-standard', '-z', '--', repoRel], root, undefined, op, undefined, literal)).split('\0');
  if (untracked.includes(repoRel)) {
    if (readUntracked) {
      const res = await readUntracked();
      if (isSessionConfigPath(repoRel) && res.newText !== undefined) {
        const filtered = filterSessionConfigSide(repoRel, res.newText);
        if (filtered.kind === 'refuse') throw new SessionConfigRefusalError(filtered.reason, repoRel);
        if (filtered.kind === 'omit' || filtered.kind === 'absent') return {};
        return { ...res, newText: filtered.content };
      }
      return res;
    }
    const full = path.join(root, ...repoRel.split('/'));
    // lstat: a symlink shows as a link and is never followed, so nothing outside the repo is read.
    const stat = await fs.promises.lstat(full).catch((): null => null);
    if (stat?.isSymbolicLink()) {
      const target = await fs.promises.readlink(full).catch((): string => '');
      return { link: target };
    }
    if (!stat?.isFile()) return {};
    // A folder on the way could itself be a link; refuse anything that resolves outside the repo.
    const [realFile, realRoot] = await Promise.all([fs.promises.realpath(full), fs.promises.realpath(root)]);
    if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) return {};
    const realRel = path.relative(realRoot, realFile).replace(/\\/g, '/');
    const sessionRel = isSessionConfigPath(realRel) ? realRel : isSessionConfigPath(repoRel) ? repoRel : null;
    if (sessionRel) {
      if (stat.size > MAX_SESSION_CONFIG_BYTES) {
        throw new SessionConfigRefusalError('session_config_too_large', sessionRel);
      }
      const buf = await fs.promises.readFile(full);
      const filtered = filterSessionConfigSide(sessionRel, buf);
      if (filtered.kind === 'refuse') {
        throw new SessionConfigRefusalError(filtered.reason, sessionRel);
      }
      if (filtered.kind === 'omit' || filtered.kind === 'absent') return {};
      if (Buffer.byteLength(filtered.content, 'utf8') > BRANCH_PATCH_MAX_BYTES) return { tooLarge: true };
      return { newText: filtered.content };
    }
    if (stat.size > BRANCH_PATCH_MAX_BYTES) return { tooLarge: true };
    const buf = await fs.promises.readFile(full);
    if (buf.includes(0)) return { binary: true };
    return { newText: buf.toString('utf-8') };
  }
  const from = options?.resolvedFrom ?? (await resolveMergeBase(root, base))?.sha ?? 'HEAD';
  if (isSessionConfigPath(repoRel)) {
    const fromRaw = await readSessionConfigTreeBlob(root, from, repoRel);
    const workingRaw = await readSessionConfigWorkingBlob(root, repoRel);
    const reconciled = reconcileSessionConfigDiff(repoRel, fromRaw, workingRaw);
    if (reconciled.kind === 'refuse') {
      throw new SessionConfigRefusalError(reconciled.reason, repoRel);
    }
    if (!reconciled.changed) return { patch: '' };
    const diff = readOnlyTextDiff(reconciled.original, reconciled.modified, repoRel, 2_000_000, BRANCH_PATCH_MAX_BYTES);
    if (!diff) return { tooLarge: true };
    return { patch: `diff --git a/${repoRel} b/${repoRel}\n${diff.patch}` };
  }
  try {
    const patch = await gitExec(
      ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', from, '--', repoRel],
      root, undefined, op, BRANCH_PATCH_MAX_BYTES, literal,
    );
    return { patch };
  } catch (err) {
    // A patch past the buffer cap is reported as too large instead of failing the card.
    if ((err as { code?: string }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { tooLarge: true };
    throw err;
  }
}
