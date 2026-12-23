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
  SESSION_CONFIG_EXCLUDE_SPECS,
  SessionConfigRefusalError,
  filterSessionConfigSide,
  filterSessionConfigSideOrThrow,
  isEmptySessionConfigSkeleton,
  isSessionConfigPath,
  normalizeSessionConfigPath,
  reconcileSessionConfigDiffOrThrow,
} from './clubhouse-session-config';
import {
  CONFLICT_CODES,
  indexMarkOptions,
  isGoneFromWorktree,
  parseStatusZ,
  parseTreeEntry,
  readIndexEntries as readGitIndexEntries,
  readSessionConfigDiskFile,
  readSessionConfigIndexEntries,
  readSessionConfigTreeBlob,
  withinPath,
  type IndexEntry,
  type SessionConfigGit,
  type StatusZEntry,
} from './session-config-git';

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

/** The pathspec arguments for an optional POSIX subfolder prefix (e.g. 'sub' or 'a/b'), refusing an unsafe one. */
function pathScopeArgs(pathPrefix: string | undefined): string[] {
  if (!pathPrefix) return [];
  if (pathPrefix.includes('\0') || pathPrefix.includes('\\') || pathPrefix.startsWith('/') || pathPrefix.endsWith('/')) {
    throw new Error('Invalid path prefix');
  }
  const segments = pathPrefix.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')) {
    throw new Error('Invalid path prefix');
  }
  return ['--', pathPrefix];
}

/** Whether a repo-relative git output path lies strictly inside `pathPrefix/`; every path does without one. */
function matchesPathPrefix(filePath: string, pathPrefix: string | undefined): boolean {
  if (!pathPrefix) return true;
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

/** Normalize a repo-relative file path to POSIX separators without leading `./`. */
function normalizeGitRelPath(filePath: string): string {
  return normalizeSessionConfigPath(filePath);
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

/** A blob's raw bytes, up to just over the session config size limit. */
function readBlobBytes(cwd: string, oid: string): Promise<Buffer> {
  const startMs = Date.now();
  return new Promise<Buffer>((resolve, reject) => {
    const opts = { cwd, encoding: 'buffer' as const, timeout: 10000, maxBuffer: MAX_SESSION_CONFIG_BYTES + 1024 };
    nodeExecFile('git', ['cat-file', 'blob', oid], opts, (error, stdout) => {
      if (isTelemetryActive()) tel.count('clubhouse.git.subprocess.duration', (Date.now() - startMs) / 1000, [ATTR.gitOp('diff')]);
      if (error) reject(error);
      else resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
    });
  });
}

const touchesSessionConfig = (filePath: string, origPath?: string): boolean =>
  isSessionConfigPath(filePath) || (origPath !== undefined && isSessionConfigPath(origPath));

const sessionGit = (cwd: string): SessionConfigGit => ({
  text: (args) => gitExec(args, cwd, undefined, 'diff', undefined, true),
  blob: (oid) => readBlobBytes(cwd, oid),
  hasCommit: async (ref) => (await resolveTreeCommit(cwd, ref)) !== null,
});

async function resolveRepoTopRoot(dirPath: string, op: GitOp): Promise<string> {
  const top = await tryGitExec(['rev-parse', '--show-toplevel'], dirPath, op);
  return top && path.isAbsolute(top) ? top : dirPath;
}

/**
 * A config file in a commit, the index or the worktree. A link there holds no
 * config of its own: `link` is the path it leads to, and `raw` is null.
 */
interface SessionConfigSide {
  link: string | null;
  raw: Buffer | string | null;
}

/**
 * What a link's text holds as the config file `configPath`. Where links are
 * checked out as text files, git stores a whole config file as a link. Text
 * that no path would have is read as that file, and refused like one; the
 * error names `rel`.
 */
function linkTextSide(configPath: string, text: string, rel: string): SessionConfigSide {
  const side = filterSessionConfigSide(configPath, text);
  const isFile = side.kind === 'omit' || side.kind === 'replace' || /^\s*\{|[\r\n]/.test(text);
  if (isFile && side.kind === 'refuse') throw new SessionConfigRefusalError(side.reason, rel);
  return isFile ? { link: null, raw: text } : { link: text, raw: null };
}

/** The text of the link whose target is the blob `oid`. */
async function readLinkBlob(gitCwd: string, oid: string, repoRel: string): Promise<string> {
  try {
    return (await readBlobBytes(gitCwd, oid)).toString('utf8');
  } catch {
    throw new SessionConfigRefusalError('session_config_git_read_failed', repoRel);
  }
}

/** The config file at `ref:repoRel`, or null when it isn't there. */
async function readSessionConfigTreeSide(gitCwd: string, ref: string, repoRel: string): Promise<(SessionConfigSide & { mode: string; oid: string }) | null> {
  const git = sessionGit(gitCwd);
  try {
    const entry = await readSessionConfigTreeBlob(git, ref, repoRel);
    return entry && { ...entry, link: null };
  } catch (err) {
    if (!(err instanceof SessionConfigRefusalError) || err.reason !== 'session_config_unsupported_mode') throw err;
    const entry = parseTreeEntry((await git.text(['ls-tree', '-z', '-l', ref, '--', repoRel])).split('\0')[0]);
    if (entry?.mode !== '120000') throw err;
    return { mode: entry.mode, oid: entry.oid, ...linkTextSide(repoRel, await readLinkBlob(gitCwd, entry.oid, repoRel), repoRel) };
  }
}

/** `reconcileSessionConfigDiffOrThrow` for sides that can be links, which compare by where they lead. */
function reconcileSessionConfigSides(
  repoRel: string,
  before: SessionConfigSide | null,
  after: SessionConfigSide | null,
): { original: string; modified: string; changed: boolean; afterPresent: boolean } {
  const diff = reconcileSessionConfigDiffOrThrow(repoRel, before?.raw ?? null, after?.raw ?? null);
  const from = before?.link ?? null;
  const to = after?.link ?? null;
  if (from === null && to === null) return diff;
  const original = from ?? diff.original;
  const modified = to ?? diff.modified;
  return { original, modified, changed: original !== modified, afterPresent: to !== null || diff.afterPresent };
}

/**
 * Safely read a session config blob from the git index (`:<repoRel>`).
 * Refuses conflicted, symlink, non-regular, or oversized entries before reading.
 */
async function readSessionConfigIndexBlob(gitCwd: string, repoRel: string): Promise<Buffer | null> {
  const entries = await readSessionConfigIndexEntries(sessionGit(gitCwd), repoRel);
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
    return await readBlobBytes(gitCwd, entries[0].oid);
  } catch {
    throw new SessionConfigRefusalError('session_config_git_read_failed', repoRel);
  }
}

async function readSessionConfigWorkingBlob(workRoot: string, repoRel: string): Promise<Buffer | null> {
  return (await readSessionConfigDiskFile(workRoot, repoRel))?.raw ?? null;
}

/** The config file at `rel` in the index or the worktree. `configPath` is the name it had before a rename. */
async function readSessionConfigSide(topRoot: string, rel: string, from: 'index' | 'worktree', configPath = rel): Promise<SessionConfigSide> {
  if (from === 'index') {
    const [entry] = await readSessionConfigIndexEntries(sessionGit(topRoot), rel);
    if (entry?.stage === '0' && entry.mode === '120000') return linkTextSide(configPath, await readLinkBlob(topRoot, entry.oid, rel), rel);
    return { link: null, raw: await readSessionConfigIndexBlob(topRoot, rel) };
  }
  try {
    return { link: null, raw: await readSessionConfigWorkingBlob(topRoot, rel) };
  } catch (err) {
    if (!(err instanceof SessionConfigRefusalError) || err.reason !== 'session_config_symlink') throw err;
    try {
      return { link: await fs.promises.readlink(path.join(topRoot, ...rel.split('/'))), raw: null };
    } catch {
      throw new SessionConfigRefusalError('session_config_unreadable', rel);
    }
  }
}

/** Whether a link has taken the place of one of the file's folders. Git then counts the file as gone. */
async function isBehindFolderLink(topRoot: string, rel: string): Promise<boolean> {
  const folders = rel.split('/').slice(0, -1);
  for (let i = 1; i <= folders.length; i++) {
    const stat = await fs.promises.lstat(path.join(topRoot, ...folders.slice(0, i))).catch((): null => null);
    if (stat?.isSymbolicLink()) return true;
  }
  return false;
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
      filterSessionConfigSideOrThrow(origRel, (await readSessionConfigSide(topRoot, rel, 'index', origRel)).raw, rel);
    }
    if (y !== ' ') {
      const work = isGoneFromWorktree(x, y) ? null : await readSessionConfigSide(topRoot, rel, 'worktree');
      filterSessionConfigSideOrThrow(origRel, work?.raw ?? null, rel);
    }
    return true;
  }

  // What HEAD has and the index doesn't gets a deleted row of its own, so an untracked file counts by itself.
  const head = x === '?' ? null : await readSessionConfigTreeSide(topRoot, 'HEAD', origRel ?? rel);
  // A link that moved leads to the same path, so only its name tells.
  let hasRealChange = origRel !== undefined && typeof head?.link === 'string';

  if (x !== ' ' && x !== '?') {
    if (reconcileSessionConfigSides(rel, head, await readSessionConfigSide(topRoot, rel, 'index')).changed) hasRealChange = true;
  }
  if (y !== ' ') {
    const work = isGoneFromWorktree(x, y) ? null : await readSessionConfigSide(topRoot, rel, 'worktree');
    if (reconcileSessionConfigSides(rel, head, work).changed) hasRealChange = true;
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
  return (await tryGitExec(['rev-parse', '--is-inside-work-tree'], dirPath, 'other')) === 'true';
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
  const out = await tryGitExec(['rev-parse', '--git-common-dir'], dirPath, 'other');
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

/** Entries of a `git log` printed as `%H|||%h|||%s|||%an|||%ar`. */
function parseLogLines(raw: string): GitLogEntry[] {
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [hash, shortHash, subject, author, date] = line.split('|||');
      return { hash, shortHash, subject, author, date };
    });
}

async function readGitInfo(dirPath: string, pathPrefix?: string, coalesceReads = false): Promise<GitInfo> {
  const scopeArgs = pathScopeArgs(pathPrefix);
  const probe = await probeGitRepo(dirPath, coalesceReads);
  if ('error' in probe) {
    return { ...emptyGitInfo(true), statusError: statusReadError(probe.error) };
  }
  const hasGit = probe.inside;
  if (!hasGit) {
    return emptyGitInfo(false);
  }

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
  const status: GitStatusFile[] = [];
  let topRoot: string | undefined;
  for (const { x, y, path: filePath, origPath: from } of parseStatusZ(statusRaw)) {
    if (!matchesPathPrefix(filePath, pathPrefix)) continue;
    const origPath = from && !matchesPathPrefix(from, pathPrefix) ? undefined : from;
    const statusCode = `${x}${y}`.trim();
    if (touchesSessionConfig(filePath, origPath)) {
      topRoot ??= await resolveRepoTopRoot(dirPath, 'status');
      const keep = await classifyStatusSessionConfigRow(topRoot, x, y, statusCode, filePath, origPath);
      if (!keep) continue;
    }
    if (CONFLICT_CODES.has(statusCode)) hasConflicts = true;
    status.push({ path: filePath, status: statusCode, staged: x !== ' ' && x !== '?', ...(origPath ? { origPath } : {}) });
  }

  const log = parseLogLines(logRaw);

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

/** One index change that stages a session config file's own content without what Clubhouse generated in it. */
type SessionConfigStageStep =
  | { kind: 'add' | 'remove'; path: string }
  | { kind: 'head'; path: string; mode: string; oid: string }
  | { kind: 'content'; path: string; mode: string; content: string };

/** Whether `git add` passes over `rel` because it is outside the sparse checkout. A dry run is the only answer every git version gives. */
async function isOutsideSparseCheckout(topRoot: string, rel: string, op: GitOp): Promise<boolean> {
  try {
    await gitExec(['add', '--dry-run', '--', rel], topRoot, undefined, op, undefined, true);
    return false;
  } catch (err) {
    // telemetry-exempt: exit 1 is the answer; any other failure comes back when the file is staged.
    return (err as { code?: unknown } | null)?.code === 1;
  }
}

/** What `planSessionConfigStaging` found: index changes to make, and files only git can answer for, by refusing them. */
interface SessionConfigStagePlan {
  steps: SessionConfigStageStep[];
  refused: string[];
}

/**
 * What to stage for the session config files among `rows`, read before anything
 * changes. Throws `SessionConfigRefusalError` for one that has something left to
 * stage and can't be classified.
 *
 * Git's status decides what is left to stage, never the disk alone: a file can be
 * missing because a sparse checkout or skip-worktree left it out. Where git has
 * nothing to stage from the worktree, only what the index already holds is
 * checked, so generated entries staged earlier still come out.
 */
async function planSessionConfigStaging(topRoot: string, rows: StatusZEntry[], sparse: boolean, named: boolean, op: GitOp): Promise<SessionConfigStagePlan> {
  const steps: SessionConfigStageStep[] = [];
  const refused: string[] = [];
  const outside = async (rel: string) => sparse && await isOutsideSparseCheckout(topRoot, rel, op);
  for (const { x, y, path: rel, origPath } of rows) {
    const passedOver = y !== ' ' && await outside(rel);
    const fromIndex = y === ' ' || passedOver;
    if (origPath && isSessionConfigPath(origPath)) {
      if (!isSessionConfigPath(rel) && (fromIndex || !isGoneFromWorktree(x, y))) {
        // Under another name the status shows the file as it is, so its generated entries must go first.
        const moved = await readOwnSessionConfig(topRoot, origPath, rel, fromIndex);
        if (moved?.kind === 'omit' || moved?.kind === 'replace') throw new SessionConfigRefusalError('session_config_renamed', rel);
      }
      if (y === 'R' && !await outside(origPath)) steps.push({ kind: 'remove', path: origPath });
    }
    if (!isSessionConfigPath(rel)) continue;
    if (x === '?') {
      if (passedOver) {
        // Git names an untracked file it won't stage. One the status hides is not worth naming.
        const side = await readSessionConfigSide(topRoot, rel, 'worktree');
        const own = filterSessionConfigSide(rel, side.raw);
        if (side.link !== null || (own.kind !== 'omit' && own.kind !== 'absent')) refused.push(rel);
        continue;
      }
    } else if (passedOver && named) {
      refused.push(rel);
      continue;
    }
    // Already out of the index. A file still there is either ignored, or has an untracked row of its own.
    if (x === 'D' && y === ' ') continue;
    if (!fromIndex && isGoneFromWorktree(x, y)) {
      steps.push({ kind: 'remove', path: rel });
      continue;
    }

    const own = await readOwnSessionConfig(topRoot, rel, rel, fromIndex);
    if (!own) continue;
    if (own.kind === 'absent') {
      // Missing during a merge conflict resolves it as a deletion. Any other status means the file went after git looked.
      if (CONFLICT_CODES.has(`${x}${y}`)) steps.push({ kind: 'remove', path: rel });
      continue;
    }
    // The file Clubhouse leaves when it takes its entries out of one it wrote over has no entries at all.
    const emptied = !fromIndex && isEmptiedSessionConfig(rel, own);
    if (own.kind === 'unchanged' && !emptied) {
      if (!fromIndex) steps.push({ kind: 'add', path: rel });
      continue;
    }
    const head = await readSessionConfigTreeSide(topRoot, 'HEAD', rel);
    let diff = reconcileSessionConfigSides(rel, head, { link: null, raw: own.raw });
    // Naming a file whose entries in HEAD are gone from it asks for that change, unless something else is staged for it.
    const asked = named && x === ' ' && head?.link === null && diff.changed && (emptied || !diff.afterPresent);
    if (!fromIndex && (emptied || own.kind === 'omit')) {
      // Clubhouse can write its file over the user's, so one without entries of theirs doesn't say they were removed. What they staged does.
      if (CONFLICT_CODES.has(`${x}${y}`)) {
        // Naming a file without entries resolves its conflict that way. One with only generated entries has no answer of the user's in it.
        if (!named || !emptied) throw new SessionConfigRefusalError('session_config_conflicted', rel);
        steps.push({ kind: 'add', path: rel });
        continue;
      }
      // `git add --intent-to-add` stages a name without content.
      const nameOnly = y === 'A' && head === null;
      let keep = !asked && !nameOnly;
      if (keep) {
        const kept = await readOwnSessionConfig(topRoot, rel, rel, true);
        if (!kept) continue;
        const staged = reconcileSessionConfigSides(rel, head, { link: null, raw: kept.raw });
        // An empty file is only passed over for entries or a link of the user's.
        if (emptied) keep = kept.kind === 'omit' ? staged.changed : kept.kind !== 'absent' && !isEmptiedSessionConfig(rel, kept);
        if (keep && (kept.kind === 'absent' || kept.kind === 'unchanged')) continue;
        if (keep) diff = staged;
      }
      if (emptied && !keep) {
        steps.push({ kind: 'add', path: rel });
        continue;
      }
    }
    if (diff.changed && diff.afterPresent) steps.push({ kind: 'content', path: rel, mode: head?.mode === '100755' ? head.mode : '100644', content: diff.modified });
    else if (head && !asked) {
      if (x !== ' ') steps.push({ kind: 'head', path: rel, mode: head.mode, oid: head.oid });
    } else if (x !== '?') steps.push({ kind: 'remove', path: rel });
  }
  return { steps, refused };
}

/** Whether a file that `readOwnSessionConfig` read is a config file without any entries. */
function isEmptiedSessionConfig(rel: string, own: { kind: string; raw: SessionConfigSide['raw'] }): boolean {
  return own.kind === 'unchanged' && own.raw !== null && isEmptySessionConfigSkeleton(rel, String(own.raw));
}

/**
 * Reads `rel` from the index or the worktree and classifies it as `configPath`.
 * One that can't be classified throws from the worktree, and is null from the
 * index, where there is nothing left to stage.
 */
async function readOwnSessionConfig(
  topRoot: string,
  configPath: string,
  rel: string,
  fromIndex: boolean,
): Promise<{ kind: 'absent' | 'unchanged' | 'omit' | 'replace'; raw: SessionConfigSide['raw'] } | null> {
  try {
    const { link, raw } = await readSessionConfigSide(topRoot, rel, fromIndex ? 'index' : 'worktree', configPath);
    // A link is staged as it is, like a file of the user's own.
    if (link !== null) return { kind: 'unchanged', raw };
    return { kind: filterSessionConfigSideOrThrow(configPath, raw, rel).kind, raw };
  } catch (err) {
    if (fromIndex && err instanceof SessionConfigRefusalError && err.reason !== 'session_config_git_read_failed') return null;
    throw err;
  }
}

/** Writes `content` as the blob `git add` would make for `rel`, with its line-ending and other filters applied. */
function writeBlobFor(topRoot: string, rel: string, content: string, op: GitOp): Promise<string> {
  const startMs = Date.now();
  return new Promise((resolve, reject) => {
    const child = nodeExecFile('git', ['hash-object', '-w', '--stdin', '--path', rel], { cwd: topRoot, encoding: 'utf-8', timeout: 30000 }, (error, stdout, stderr) => {
      if (isTelemetryActive()) tel.count('clubhouse.git.subprocess.duration', (Date.now() - startMs) / 1000, [ATTR.gitOp(op)]);
      if (error) reject(Object.assign(error, { stderr }));
      else resolve(stdout.trim());
    });
    child.stdin?.on('error', () => {
      // telemetry-exempt: git's exit status is reported by the callback above.
    });
    child.stdin?.end(content);
  });
}

/**
 * Stages everything, or only `filePath`, without the session config Clubhouse
 * generated, which the status leaves out too. A file that also has the user's
 * own entries is staged with just those. All of them are read, and any blob
 * written, before the index changes, so a refusal leaves it as it was.
 */
async function stageOwnChanges(op: GitOp, dirPath: string, filePath?: string): Promise<Attempt<GitOpResult>> {
  const top = await runResultDetailed(['rev-parse', '--show-toplevel'], dirPath, undefined, op);
  if (!top.value.ok) return top;
  const topRoot = path.isAbsolute(top.value.message) ? top.value.message : dirPath;
  const oneConfig = filePath !== undefined && isSessionConfigPath(filePath);
  const cwd = filePath === undefined ? topRoot : dirPath;
  const scope = filePath === undefined ? '.' : `:(literal)${filePath}`;

  const status = await runResultDetailed(['status', '--porcelain=v1', '-z', '-uall', '--', scope], cwd, undefined, op, true, NUMSTAT_MAX_BUFFER);
  if (!status.value.ok) return status;
  const rows = parseStatusZ(status.value.message)
    .filter((row) => touchesSessionConfig(row.path, row.origPath));
  // Unchanged, ignored or missing: git's own answer is the right one.
  if (oneConfig && rows.length === 0) return runResultDetailed(['add', '--', filePath], dirPath, undefined, op, false, undefined, true);

  const sparse = rows.length > 0 && await tryGitExec(['config', '--type=bool', '--get', 'core.sparseCheckout'], topRoot, op) === 'true';
  const commands: string[][] = [];
  try {
    const { steps, refused } = await planSessionConfigStaging(topRoot, rows, sparse, oneConfig, op);
    // Git won't stage a file outside the sparse checkout, and its error says how to.
    if (oneConfig && refused.length > 0) return runResultDetailed(['add', '--', ...refused], topRoot, undefined, op, false, undefined, true);
    if (oneConfig && steps.length === 0) {
      if (rows.every((row) => row.y === ' ')) return { value: { ok: true, message: '' } };
      return {
        value: { ok: false, message: `Nothing left to stage in "${filePath}": what isn't staged is session config that Clubhouse generated.` },
        failure: { errorType: 'validation', timedOut: false },
      };
    }
    for (const step of steps) {
      if (step.kind === 'add') commands.push(['add', '--', step.path]);
      else if (step.kind === 'remove') commands.push(['update-index', '--force-remove', '--', step.path]);
      else {
        const oid = step.kind === 'content' ? await writeBlobFor(topRoot, step.path, step.content, op) : step.oid;
        // A new entry loses its marks, and a file left out of the worktree would then look deleted.
        const marks = indexMarkOptions(await gitExec(['ls-files', '-v', '-z', '--', step.path], topRoot, undefined, op, undefined, true));
        commands.push(['update-index', '--add', '--cacheinfo', `${step.mode},${oid},${step.path}`], ...marks.map((mark) => ['update-index', mark, '--', step.path]));
      }
    }
    if (refused.length > 0) commands.push(['add', '--', ...refused]);
  } catch (err) {
    const refused = err instanceof SessionConfigRefusalError;
    return {
      value: { ok: false, message: `${extractGitError(err)} Nothing was staged.` },
      failure: refused ? { errorType: 'validation', timedOut: false } : classifyGitFailure(err),
    };
  }

  let result: Attempt<GitOpResult> = { value: { ok: true, message: '' } };
  let passedOver: Attempt<GitOpResult> | undefined;
  if (!oneConfig) result = await runResultDetailed(['add', '-A', '--', scope, ...SESSION_CONFIG_EXCLUDE_SPECS], cwd, undefined, op);
  if (sparse && result.failure?.exitCode === 1) {
    // Git staged the rest and named the untracked files outside the sparse checkout, so carry on and report them last.
    passedOver = result;
    result = { value: { ok: true, message: '' } };
  }
  for (const args of commands) {
    if (!result.value.ok) break;
    result = await runResultDetailed(args, topRoot, undefined, op, false, undefined, true);
  }
  if (!passedOver) return result;
  return result.value.ok ? passedOver : { ...result, value: { ok: false, message: `${passedOver.value.message}\n${result.value.message}` } };
}

async function isDirectory(dirPath: string, filePath: string): Promise<boolean> {
  try {
    return (await fs.promises.lstat(path.join(dirPath, filePath)))?.isDirectory() ?? false;
  } catch {
    // telemetry-exempt: a missing file can still be staged, as a deletion.
    return false;
  }
}

// Stage, unstage and discard take a file's name as a literal pathspec: a name
// with `*`, `?`, `[` or a leading `:` means that one file, never a pattern or magic.
export async function stage(dirPath: string, filePath: string): Promise<GitOpResult> {
  return gitOp('stage', async () => {
    validateFilePath(filePath);
    if (isSessionConfigPath(filePath) || await isDirectory(dirPath, filePath)) return stageOwnChanges('stage', dirPath, filePath);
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

/** Push or pull the branch with its upstream remote, else origin, else the only remote (#4459). */
function transfer(dirPath: string, op: 'push' | 'pull', verb: string, beforeEffect?: () => Promise<void>): Promise<GitOpResult> {
  return gitOp(op, async () => {
    const branch = (await tryGitExec(['rev-parse', '--abbrev-ref', 'HEAD'], dirPath, op)) ?? '';
    if (!branch) return unknownBranch();
    if (branch === 'HEAD') return detachedHead(verb);
    validateBranchName(branch);
    const remote = await resolvePushRemote(dirPath, branch, op);
    if (!remote) return noRemote();
    await beforeEffect?.();
    return runResultDetailed([op, '--', remote, branch], dirPath, NETWORK_OP_TIMEOUT_MS, op);
  });
}

export async function push(dirPath: string, beforeEffect?: () => Promise<void>): Promise<GitOpResult> {
  return transfer(dirPath, 'push', 'push', beforeEffect);
}

export async function pull(dirPath: string, beforeEffect?: () => Promise<void>): Promise<GitOpResult> {
  return transfer(dirPath, 'pull', 'pull into', beforeEffect);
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
export async function getFileDiff(...args: Parameters<typeof readFileDiff>): Promise<{ original: string; modified: string }> {
  return gitOp('diff', async () => ({ value: await readFileDiff(...args) }));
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

/** What `git show <spec>` prints, or '' for a file that isn't there (new, untracked or deleted). */
const showText = (spec: string, cwd: string): Promise<string> => gitExec(['show', spec], cwd, undefined, 'diff').catch(() => '');

async function readFileDiff(
  dirPath: string,
  filePath: string,
  staged: boolean,
  base?: string,
  /** Reads the working copy in place of a plain read, for callers that pin the path. Returns `null` when absent. Its errors propagate. */
  readWorking?: () => Promise<string | null>,
  /** Whether `filePath` is relative to the repository root (`'repo'`) or `dirPath` (`'cwd'`). */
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
    const before = await readSessionConfigTreeSide(target.gitCwd, ref, target.repoRel);
    const after = staged ? await readSessionConfigSide(target.gitCwd, target.repoRel, 'index')
      : await isBehindFolderLink(target.workRoot, target.repoRel) ? null
        : { link: null, raw: readWorking ? await readWorking() : await readSessionConfigWorkingBlob(target.workRoot, target.repoRel) };
    const { original, modified } = reconcileSessionConfigSides(target.repoRel, before, after);
    return { original, modified };
  }

  const original = await showText(`${ref}:${target.repoRel}`, target.gitCwd);
  let modified = '';
  if (staged) {
    // Staged version from the index. The explicit stage keeps a name like `0:notes.txt`
    // from being read as stage 0 of `notes.txt`.
    modified = await showText(`:0:${target.repoRel}`, target.gitCwd);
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
          const filtered = filterSessionConfigSideOrThrow(realRel, raw);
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

export async function stageAll(dirPath: string): Promise<GitOpResult> {
  return gitOp('stage_all', () => stageOwnChanges('stage_all', dirPath));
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
  const scopeArgs = pathScopeArgs(pathPrefix);
  const safeLimit = Math.max(1, Math.min(limit, 500));
  const safeOffset = Math.max(0, offset);
  const raw = await run(
    ['log', '--format=%H|||%h|||%s|||%an|||%ar', `-${safeLimit}`, `--skip=${safeOffset}`, '-M', ...scopeArgs],
    dirPath,
    'other',
    !!pathPrefix,
  );
  return parseLogLines(raw);
}

/**
 * Show the files changed in a specific commit.
 * Returns a GitCommitDetail with the list of affected files.
 */
export async function showCommit(dirPath: string, hash: string, pathPrefix?: string): Promise<GitCommitDetail> {
  return gitOp('show_commit', async () => ({ value: await readCommit(dirPath, hash, pathPrefix) }));
}

/** Records of `--name-status -z` output; a rename or copy has its old path too. */
function* nameStatusRecords(raw: string): Generator<{ status: string; path: string; origPath?: string }> {
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (!status) continue;
    const origPath = /^[RC]/.test(status) ? parts[i++] ?? '' : undefined;
    const filePath = parts[i++] || origPath;
    if (filePath) yield { status, path: filePath, origPath };
  }
}

async function readCommit(dirPath: string, hash: string, pathPrefix?: string): Promise<GitCommitDetail> {
  validateCommitHash(hash);
  const scopeArgs = pathScopeArgs(pathPrefix);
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
  const rawFiles: GitCommitFileEntry[] = [];
  for (const { status, origPath, path: filePath } of nameStatusRecords(value.message)) {
    if (!matchesPathPrefix(filePath, pathPrefix)) continue;
    if (origPath === undefined) {
      rawFiles.push({ status, path: filePath });
    } else if (origPath && !matchesPathPrefix(origPath, pathPrefix)) {
      rawFiles.push({ status: 'A', path: filePath });
    } else {
      rawFiles.push({ status, origPath, path: filePath });
    }
  }

  if (!rawFiles.some((entry) => touchesSessionConfig(entry.path, entry.origPath))) return { hash, files: rawFiles };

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
    const before = await readSessionConfigTreeSide(topRoot, `${hash}^`, beforeTarget);
    const after = await readSessionConfigTreeSide(topRoot, hash, entry.path);
    if (pathIsSession && (!entry.origPath || origIsSession)) {
      // A link that moved leads to the same path, so only its name tells.
      const movedLink = entry.origPath !== undefined && typeof before?.link === 'string';
      if (!reconcileSessionConfigSides(entry.path, before, after).changed && !movedLink) continue;
    } else {
      // Renamed between a session config path and a non-session-config path.
      const sessionPath = origIsSession ? entry.origPath! : entry.path;
      filterSessionConfigSideOrThrow(sessionPath, before?.raw ?? null, beforeTarget);
      filterSessionConfigSideOrThrow(sessionPath, after?.raw ?? null, entry.path);
    }
    files.push(entry);
  }
  return { hash, files };
}

/**
 * Get the diff of a single file within a specific commit.
 * Returns the before/after content for use in a diff editor.
 */
export async function getCommitFileDiff(...args: Parameters<typeof readCommitFileDiff>): Promise<{ original: string; modified: string }> {
  return gitOp('diff', async () => ({ value: await readCommitFileDiff(...args) }));
}

async function readCommitFileDiff(dirPath: string, hash: string, filePath: string): Promise<{ original: string; modified: string }> {
  validateCommitHash(hash);
  validateFilePath(filePath);
  const repoRel = normalizeGitRelPath(filePath);

  if (isSessionConfigPath(repoRel)) {
    const topRoot = await resolveRepoTopRoot(dirPath, 'diff');
    const before = await readSessionConfigTreeSide(topRoot, `${hash}^`, repoRel);
    const after = await readSessionConfigTreeSide(topRoot, hash, repoRel);
    const { original, modified } = reconcileSessionConfigSides(repoRel, before, after);
    return { original, modified };
  }

  const original = await showText(`${hash}^:${repoRel}`, dirPath);
  const modified = await showText(`${hash}:${repoRel}`, dirPath);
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

/**
 * HEAD commit sha of the repository containing `dirPath`, or null when it is
 * not a repository or has no commits yet.
 */
export async function getHeadSha(dirPath: string): Promise<string | null> {
  const sha = await tryGitExec(['rev-parse', '--verify', 'HEAD'], dirPath, 'head_sha');
  return sha && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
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
export function readIndexEntries(dirPath: string, repoRel: string): Promise<IndexEntry[]> {
  return readGitIndexEntries(sessionGit(dirPath), repoRel);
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
    if (!stat.isFile() || stat.size > UNTRACKED_MAX_BYTES) return { ...none, binary: stat.isFile() };
    const cached = untrackedCache.get(full);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      return { ...none, added: cached.added, binary: cached.binary };
    }
    if (budget.reads <= 0) return none;
    budget.reads--;
    const { added, binary } = countUntrackedLines(await fs.promises.readFile(full));
    if (untrackedCache.size >= UNTRACKED_CACHE_MAX) untrackedCache.delete(untrackedCache.keys().next().value as string);
    untrackedCache.set(full, { size: stat.size, mtimeMs: stat.mtimeMs, added, binary });
    return { ...none, added, binary };
  } catch {
    // telemetry-exempt: the file vanished or is unreadable; list it without counts.
    return none;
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
  const scopeArgs = pathScopeArgs(pathPrefix);
  try {
    // Run from the top level so ls-files and diff both report root-relative paths.
    const root = (await gitExec(['rev-parse', '--show-toplevel'], dirPath, undefined, 'diff_numstat', undefined, false, coalesceReads)).trim();
    if (!root) return [];
    const diffArgs = ['diff', '--numstat', '-z', '--no-renames', ref, '--', ...(pathPrefix ? [pathPrefix] : [])];
    const untrackedArgs = ['ls-files', '--others', '--exclude-standard', '-z', ...scopeArgs];
    const literal = !!pathPrefix;
    const [diffRaw, untrackedRaw] = await Promise.all([
      gitExec(diffArgs, root, undefined, 'diff_numstat', NUMSTAT_MAX_BUFFER, literal, coalesceReads),
      gitExec(untrackedArgs, root, undefined, 'diff_numstat', NUMSTAT_MAX_BUFFER, literal, coalesceReads),
    ]);
    const rawEntries = parseNumstatZ(diffRaw).filter((e) => matchesPathPrefix(e.path, pathPrefix));
    const seen = new Set(rawEntries.map((e) => e.path));
    const entries: GitNumstatEntry[] = [];
    for (const entry of rawEntries) {
      if (!isSessionConfigPath(entry.path)) {
        entries.push(entry);
        continue;
      }
      const before = await readSessionConfigTreeSide(root, ref, entry.path);
      const after = await isBehindFolderLink(root, entry.path) ? null : await readSessionConfigSide(root, entry.path, 'worktree');
      const reconciled = reconcileSessionConfigSides(entry.path, before, after);
      if (!reconciled.changed) continue;
      const diff = readOnlyTextDiff(reconciled.original, reconciled.modified, entry.path);
      if (!diff) throw new SessionConfigRefusalError('session_config_diff_too_large', entry.path);
      entries.push({ path: entry.path, added: diff.additions, removed: diff.deletions, binary: false });
    }
    const untracked = untrackedRaw
      .split('\0')
      .filter((p) => p && !seen.has(p) && matchesPathPrefix(p, pathPrefix))
      .slice(0, UNTRACKED_MAX_FILES);
    const budget = { reads: UNTRACKED_MAX_READS };
    const rootReal = untracked.length ? await fs.promises.realpath(root) : root;
    const scopeReal = pathPrefix ? path.join(rootReal, ...pathPrefix.split('/')) : rootReal;
    // Sequential so the read budget is honoured; cached files cost one stat each.
    for (const p of untracked) {
      if (isSessionConfigPath(p)) {
        const { link, raw } = await readSessionConfigSide(root, p, 'worktree');
        if (link !== null) {
          entries.push({ path: p, added: 0, removed: 0, binary: false });
          continue;
        }
        const reconciled = reconcileSessionConfigDiffOrThrow(p, null, raw);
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
  for (const { status, path: filePath } of nameStatusRecords(raw)) {
    map.set(filePath, status.startsWith('A') ? 'added' : status.startsWith('D') ? 'deleted' : 'modified');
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
  const key = `${dirPath}\0${base ?? ''}\0${counts ? 1 : 0}\0${pathPrefix ?? ''}`;
  const running = branchInFlight.get(key);
  if (running) return running;
  const run = readBranchChanges(dirPath, base, counts, pathPrefix, false).finally(() => {
    if (branchInFlight.get(key) === run) branchInFlight.delete(key);
  });
  branchInFlight.set(key, run);
  return run;
}

/** `counts` also reads how many commits the branch has and how many files are uncommitted (the review and project page). */
async function readBranchChanges(dirPath: string, base: string | undefined, counts: boolean, pathPrefix: string | undefined, coalesceReads: boolean): Promise<BranchChanges> {
  const scopeArgs = pathScopeArgs(pathPrefix);
  const op: GitOp = 'branch_changes';
  const root = await tryGitExec(['rev-parse', '--show-toplevel'], dirPath, op, false, coalesceReads);
  if (!root) return { available: false, files: [] };
  const head = await tryGitExec(['rev-parse', '--abbrev-ref', 'HEAD'], root, op, false, coalesceReads);
  // A detached HEAD shows as its short sha.
  const branch = head && head !== 'HEAD' ? head : (await tryGitExec(['rev-parse', '--short', 'HEAD'], root, op, false, coalesceReads)) ?? undefined;
  const resolved = await resolveMergeBase(root, base, coalesceReads);
  if (!resolved) return { available: true, branch, files: [], noBase: true };
  const literal = !!pathPrefix;
  const [numstat, nameStatus] = await Promise.all([
    getDiffNumstat(root, resolved.sha, pathPrefix, coalesceReads),
    gitExec(['diff', '--no-renames', '--no-ext-diff', '--no-color', '--name-status', '-z', resolved.sha, '--', ...(pathPrefix ? [pathPrefix] : [])], root, undefined, op, NUMSTAT_MAX_BUFFER, literal, coalesceReads).catch(() => ''),
  ]);
  const statuses = parseNameStatusZ(nameStatus);
  const files: ChangedFile[] = numstat
    .filter((e) => matchesPathPrefix(e.path, pathPrefix))
    .map((e) => ({ path: e.path, status: statuses.get(e.path) ?? 'added', additions: e.added, deletions: e.removed, binary: e.binary }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const out: BranchChanges = { available: true, branch, base: resolved.name, mergeBase: resolved.sha, files };
  if (counts) {
    const [ahead, dirty] = await Promise.all([
      tryGitExec(['rev-list', '--count', `${resolved.sha}..HEAD`, ...scopeArgs], root, op, literal, coalesceReads),
      gitExec(['status', '--porcelain', '-z', '--untracked-files=all', ...scopeArgs], root, undefined, op, NUMSTAT_MAX_BUFFER, literal, coalesceReads).catch(() => ''),
    ]);
    out.ahead = Number(ahead) || 0;
    let uncommitted = 0;
    for (const { x, y, path: rel, origPath: origRel } of parseStatusZ(dirty)) {
      if (!matchesPathPrefix(rel, pathPrefix)) continue;
      if (touchesSessionConfig(rel, origRel)) {
        const keep = await classifyStatusSessionConfigRow(root, x, y, `${x}${y}`.trim(), rel, origRel);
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
  const scopeArgs = pathScopeArgs(pathPrefix);
  const op: GitOp = 'branch_log';
  const root = await tryGitExec(['rev-parse', '--show-toplevel'], dirPath, op);
  if (!root) return [];
  const resolved = await resolveMergeBase(root, base);
  if (!resolved) return [];
  const n = Math.max(1, Math.min(500, Math.floor(limit)));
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
        const filtered = filterSessionConfigSideOrThrow(repoRel, res.newText);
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
      const filtered = filterSessionConfigSideOrThrow(sessionRel, buf);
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
    const before = await readSessionConfigTreeSide(root, from, repoRel);
    const workingRaw = await isBehindFolderLink(root, repoRel) ? null : await readSessionConfigWorkingBlob(root, repoRel);
    const reconciled = reconcileSessionConfigSides(repoRel, before, { link: null, raw: workingRaw });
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
