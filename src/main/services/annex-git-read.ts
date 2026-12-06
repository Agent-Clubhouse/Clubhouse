/**
 * Read-only git answers a paired controller needs (#4669, #4709).
 * The caller resolves the project and worktree (`cwd`) from the host's own
 * registrations; nothing here takes a folder from the request. When a project
 * is a subfolder of a repository, reads follow the project folder.
 */
import { access, constants, lstat, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import type { BranchFilePatch } from '../../shared/git-branch';
import type { RemoteWorktreeEntry } from '../../shared/remote-worktree';
import * as gitService from './git-service';
import { listConfinedWorktrees } from './annex-git-target';
import { readOnlyWorktreeFile } from './read-only-worktree-file';
import {
  MAX_SESSION_CONFIG_BYTES,
  SessionConfigRefusalError,
  filterSessionConfigSide,
  isSessionConfigPath,
  sessionConfigRefusalMessage,
} from './clubhouse-session-config';

export interface GitReadReply { status: number; body: unknown }

export type PathScope = 'repo' | 'cwd';

export interface GitScope {
  /** Canonical path of the selected project folder (or `<worktree>/<prefix>` for a subfolder project's worktree). */
  cwdReal: string;
  /** Canonical path of `git rev-parse --show-toplevel`. */
  topReal: string;
  /** POSIX path relative to `topReal`: `''` at repository root or `'sub'` without a trailing slash. */
  prefix: string;
}

const refuse = (status: number, error: string): GitReadReply => ({ status, body: { error } });
const refuseSessionConfig = (reason: string, relPath?: string): GitReadReply => ({
  status: 422,
  body: {
    error: 'session_config_refused',
    reason,
    message: sessionConfigRefusalMessage(reason, relPath),
  },
});

const isNotGitReply = (reply: GitReadReply): boolean =>
  reply.status === 409 && (reply.body as { error?: unknown } | null)?.error === 'not_git_repo';

/** The full sha `base` names in this repository, or why it can't be used. */
async function requireCommit(cwd: string, base: string): Promise<{ sha: string } | GitReadReply> {
  if (!/^[0-9a-f]{4,64}$/i.test(base)) return refuse(400, 'invalid_commit');
  const sha = await gitService.resolveCommitSha(cwd, base);
  return sha ? { sha } : refuse(404, 'commit_not_found');
}

const within = (root: string, target: string) =>
  target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

const hasInvalidPrefixSegment = (prefix: string): boolean =>
  prefix.includes('\0')
  || prefix.includes('\\')
  || prefix.startsWith('/')
  || prefix.endsWith('/')
  || prefix.split('/').some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === '.git');

/**
 * The largest working copy a diff carries; a bigger reply wouldn't cross the connection.
 * Kept as a closed 413 `file_too_large` refusal rather than truncating mid-file: side-by-side
 * diffs over a partial file would fabricate deletions/additions at the cut boundary and break
 * session-config filtering (#4669).
 */
const MAX_WORKING_BYTES = 32 * 1024 * 1024;
/** Untracked branch patch size cap, matching git-service.ts. */
const BRANCH_PATCH_MAX_BYTES = 1024 * 1024;
/** Explicit item and UTF-8 JSON byte caps for remote diff-numstat replies (#4669). */
export const MAX_REMOTE_NUMSTAT_ENTRIES = 2_000;
export const MAX_REMOTE_NUMSTAT_BYTES = 512 * 1024;
/** Explicit item and UTF-8 JSON byte caps for remote list-worktrees replies (#4669). */
export const MAX_REMOTE_WORKTREES = 256;
export const MAX_REMOTE_WORKTREES_BYTES = 256 * 1024;

// Reserve bytes for the enclosing `{"entries":[],"truncated":true}` JSON wrapper.
const CAPPED_LIST_ENVELOPE_BYTES = Buffer.byteLength('{"entries":[],"truncated":true}', 'utf-8');

function capJsonList<T>(
  items: readonly T[],
  maxItems: number,
  maxBytes: number,
): { entries: T[]; truncated: boolean } {
  const entries: T[] = [];
  let bytes = CAPPED_LIST_ENVELOPE_BYTES;
  let truncated = false;
  for (let i = 0; i < items.length; i++) {
    if (entries.length >= maxItems) {
      truncated = true;
      break;
    }
    const itemBytes = Buffer.byteLength(JSON.stringify(items[i]), 'utf-8') + (entries.length > 0 ? 1 : 0);
    if (bytes + itemBytes > maxBytes) {
      truncated = true;
      break;
    }
    entries.push(items[i]);
    bytes += itemBytes;
  }
  return { entries, truncated };
}

// ── Normalization (kept separate from authorization) ───────────────────────

async function resolveOwnGitScope(cwd: string): Promise<GitScope | GitReadReply> {
  const cwdReal = await realpath(path.resolve(cwd)).catch((): null => null);
  if (!cwdReal) return refuse(403, 'path_traversal');
  const stat = await lstat(cwdReal).catch((): null => null);
  if (!stat?.isDirectory()) return refuse(403, 'path_traversal');

  const topProbe = await gitService.probeRepoTopLevel(cwdReal);
  if ('notRepo' in topProbe) return refuse(409, 'not_git_repo');
  if ('error' in topProbe) return refuse(500, 'git_scope_failed');

  const topReal = await realpath(topProbe.top).catch((): null => null);
  if (!topReal || !within(topReal, cwdReal)) return refuse(403, 'path_traversal');

  const prefix = topReal === cwdReal
    ? ''
    : path.relative(topReal, cwdReal).split(path.sep).join('/').replace(/\/+$/, '');
  if (prefix && hasInvalidPrefixSegment(prefix)) return refuse(403, 'path_traversal');

  return { cwdReal, topReal, prefix };
}

/** Verify no existing segment of `prefix` under `topReal` is a symlink or non-directory. */
async function verifyPrefixChain(topReal: string, prefixSegments: string[]): Promise<boolean> {
  let probe = topReal;
  for (const seg of prefixSegments) {
    probe = path.join(probe, seg);
    try {
      const st = await lstat(probe);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return true;
      return false;
    }
  }
  return true;
}

/**
 * Resolve the canonical repository scope for `cwd`.
 * When `owningProjectPath` is a subfolder of a repository and `cwd` is one of
 * its linked agent worktrees (checked out at the repository root), the project's
 * prefix is carried onto the worktree so reads remain under `<worktree>/<prefix>`.
 */
export async function resolveGitScope(cwd: string, owningProjectPath?: string): Promise<GitScope | GitReadReply> {
  const cwdScope = await resolveOwnGitScope(cwd);
  if (!('topReal' in cwdScope) || !owningProjectPath) return cwdScope;

  const projectReal = await realpath(path.resolve(owningProjectPath)).catch((): null => null);
  if (!projectReal) return refuse(403, 'path_traversal');
  if (projectReal === cwdScope.cwdReal) return cwdScope;

  const projectScope = await resolveOwnGitScope(owningProjectPath);
  if (!('topReal' in projectScope)) {
    // A non-git project folder may contain a nested git repo only when the repo is inside it.
    if (isNotGitReply(projectScope) && within(projectReal, cwdScope.topReal)) return cwdScope;
    return projectScope;
  }

  if (!projectScope.prefix) return cwdScope;

  if (!cwdScope.prefix) {
    const segments = projectScope.prefix.split('/');
    if (!await verifyPrefixChain(cwdScope.topReal, segments)) return refuse(403, 'path_traversal');
    const carriedCwd = path.join(cwdScope.topReal, ...segments);
    if (!within(cwdScope.topReal, carriedCwd)) return refuse(403, 'path_traversal');
    return { cwdReal: carriedCwd, topReal: cwdScope.topReal, prefix: projectScope.prefix };
  }

  if (cwdScope.prefix === projectScope.prefix || cwdScope.prefix.startsWith(`${projectScope.prefix}/`)) {
    return cwdScope;
  }

  return refuse(403, 'path_traversal');
}

/**
 * Normalize a caller-supplied file path into one canonical repo-relative POSIX
 * path (`repoRel`). Rejects empty, absolute, backslash, NUL, leading `-` or `:`,
 * empty segments, and `.`, `..` or `.git` segments.
 */
export function normalizeRepoPath(
  file: string,
  scope: GitScope,
  pathScope: PathScope,
): { repoRel: string } | GitReadReply {
  if (typeof file !== 'string' || !file) return refuse(400, 'invalid_path');
  if (file.includes('\0') || file.includes('\\')) return refuse(400, 'invalid_path');
  if (path.isAbsolute(file) || file.startsWith('/') || /^[a-zA-Z]:/.test(file)) return refuse(400, 'invalid_path');
  if (file.startsWith('-') || file.startsWith(':')) return refuse(400, 'invalid_path');

  const segments = file.split('/');
  for (const segment of segments) {
    if (!segment) return refuse(400, 'invalid_path');
    if (segment === '.' || segment === '..' || segment.toLowerCase() === '.git') return refuse(403, 'path_traversal');
  }

  const repoRel = pathScope === 'cwd' && scope.prefix ? `${scope.prefix}/${file}` : file;
  return { repoRel };
}

// ── Authorization ──────────────────────────────────────────────────────────

/**
 * Require `repoRel` to stay strictly inside `scope.prefix/`.
 * Uses separator-strict checking (`prefix + '/'`) so sibling prefixes like
 * `sub2/` never match `sub`. Returns `cwdRel` (the path relative to `cwdReal`).
 */
export function assertWithinScope(repoRel: string, scope: GitScope): { cwdRel: string } | GitReadReply {
  if (!repoRel) return refuse(403, 'path_traversal');
  if (!scope.prefix) return { cwdRel: repoRel };
  const required = `${scope.prefix}/`;
  if (!repoRel.startsWith(required)) return refuse(403, 'path_traversal');
  const cwdRel = repoRel.slice(required.length);
  if (!cwdRel) return refuse(403, 'path_traversal');
  return { cwdRel };
}

// ── Working-copy confinement ───────────────────────────────────────────────

/** A file inside the project folder, found before git is asked anything. `relative` has no links; null means there is no file. */
interface Spot {
  root: string;
  folder: string;
  relative: string | null;
  missingPrefix?: { topReal: string; segments: string[] };
}

const folderIdentity = async (folder: string) => {
  const stat = await lstat(folder, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.isDirectory()}`;
};

/** Where `cwdRel` is inside `scope.cwdReal`, or why it can't be read. Links are followed to where the read would land. */
async function locate(scope: GitScope, cwdRel: string): Promise<Spot | GitReadReply> {
  if (path.isAbsolute(cwdRel) || cwdRel.includes('\0')) return refuse(400, 'invalid_path');
  const root = path.resolve(scope.cwdReal);

  // A carried worktree prefix folder may not exist on disk in the checked-out branch.
  if (scope.prefix) {
    const cwdStat = await lstat(root).catch((): null => null);
    if (!cwdStat) {
      const segments = scope.prefix.split('/');
      if (!await verifyPrefixChain(scope.topReal, segments)) return refuse(403, 'path_traversal');
      const topFolder = await folderIdentity(scope.topReal).catch((): null => null);
      if (!topFolder) return refuse(403, 'path_traversal');
      return { root: scope.topReal, folder: topFolder, relative: null, missingPrefix: { topReal: scope.topReal, segments } };
    }
    if (cwdStat.isSymbolicLink() || !cwdStat.isDirectory()) return refuse(403, 'path_traversal');
  }

  const target = path.resolve(root, cwdRel);
  if (target === root || !within(root, target)) return refuse(403, 'path_traversal');
  const rootReal = await realpath(root).catch((): null => null);
  const folder = rootReal && await folderIdentity(rootReal).catch((): null => null);
  if (!rootReal || !folder) return refuse(403, 'path_traversal');

  // A deleted file has no real path: its nearest existing folder decides.
  for (let probe = target; ; probe = path.dirname(probe)) {
    try {
      const real = await realpath(probe);
      if (!within(rootReal, real)) return refuse(403, 'path_traversal');
      // A file that can't be read is refused rather than shown as empty, staged or not.
      if (probe === target) await access(real, constants.R_OK);
      const relative = probe === target ? path.relative(rootReal, real).split(path.sep).join('/') : '';
      if (relative && relative.split('/').some((s) => s.toLowerCase() === '.git')) return refuse(403, 'path_traversal');
      return { root: rootReal, folder, relative: relative || null };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // telemetry-exempt: a missing path is expected for deleted files; anything else refuses the read.
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return refuse(403, 'path_traversal');
      // A link that leads nowhere is not a deleted file.
      if ((await lstat(probe).catch((): null => null))?.isSymbolicLink()) return refuse(403, 'path_traversal');
    }
  }
}

/** Whether the project folder is still the one `locate` found. */
const unmoved = async (spot: Spot): Promise<boolean> => {
  if (await folderIdentity(spot.root).catch((): null => null) !== spot.folder) return false;
  if (spot.missingPrefix) {
    return verifyPrefixChain(spot.missingPrefix.topReal, spot.missingPrefix.segments);
  }
  return true;
};

/**
 * The working copy, read through a pinned handle that follows no link and checks the identity of every folder
 * down to the file: a path that changed since `locate` is refused. The folder itself is compared before and
 * after, so a same-user swap of it and back again within that window remains possible.
 */
async function readWorking(spot: Spot, repoRel: string): Promise<{ text: string | null } | GitReadReply> {
  if (spot.relative === null) return { text: null };
  if (!await unmoved(spot)) return refuse(403, 'path_traversal');
  const repoIsSession = isSessionConfigPath(repoRel);
  const resolvedIsSession = isSessionConfigPath(spot.relative);
  const isSession = repoIsSession || resolvedIsSession;
  const maxBytes = isSession ? MAX_SESSION_CONFIG_BYTES : MAX_WORKING_BYTES;
  const read = await readOnlyWorktreeFile(spot.root, spot.relative, maxBytes);
  if (!await unmoved(spot)) return refuse(403, 'path_traversal');
  switch (read.state) {
    case 'ok': {
      if (!isSession) return { text: read.bytes.toString('utf-8') };
      const sessionPath = resolvedIsSession ? spot.relative : repoRel;
      const filtered = filterSessionConfigSide(sessionPath, read.bytes);
      if (filtered.kind === 'refuse') return refuseSessionConfig(filtered.reason, sessionPath);
      if (filtered.kind === 'absent') return { text: null };
      // When `repoRel` itself is a session config path, `getFileDiff` reconciles
      // both sides together (preserving tracked empty skeletons). When only the
      // symlink-resolved target is a session config path, return sanitized text now.
      if (repoIsSession) return { text: read.bytes.toString('utf-8') };
      if (filtered.kind === 'omit') return { text: '' };
      return { text: filtered.content };
    }
    case 'missing':
    case 'directory': return { text: null };
    case 'too-large': return isSession ? refuseSessionConfig('session_config_too_large', resolvedIsSession ? spot.relative : repoRel) : refuse(413, 'file_too_large');
    case 'unsafe': return refuse(403, 'path_traversal');
    default: return refuse(409, 'file_changed');
  }
}

type FileDiff = { original: string; modified: string };

/** Both sides of a diff, the working copy read from `spot`, with the folder still the one it was found in. */
async function diffFrom(
  spot: Spot,
  topReal: string,
  repoRel: string,
  staged: boolean,
  base?: string,
): Promise<{ diff: FileDiff } | GitReadReply> {
  const refusals: GitReadReply[] = [];
  let diff: FileDiff;
  try {
    diff = await gitService.getFileDiff(topReal, repoRel, staged, base, async () => {
      const working = await readWorking(spot, repoRel);
      if ('text' in working) return working.text;
      refusals.push(working);
      return null;
    });
  } catch (err) {
    if (refusals.length) return refusals[0];
    if (err instanceof SessionConfigRefusalError) return refuseSessionConfig(err.reason, err.relPath);
    throw err;
  }
  if (refusals.length) return refusals[0];
  if (!await unmoved(spot)) return refuse(403, 'path_traversal');
  return { diff };
}

/** Pre-check a branch-file-patch target inside `scope.cwdReal` before invoking git. */
async function inspectPatchTarget(scope: GitScope, cwdRel: string): Promise<Spot | GitReadReply> {
  const root = path.resolve(scope.cwdReal);
  if (scope.prefix) {
    const cwdStat = await lstat(root).catch((): null => null);
    if (!cwdStat) {
      const segments = scope.prefix.split('/');
      if (!await verifyPrefixChain(scope.topReal, segments)) return refuse(403, 'path_traversal');
      const topFolder = await folderIdentity(scope.topReal).catch((): null => null);
      if (!topFolder) return refuse(403, 'path_traversal');
      return { root: scope.topReal, folder: topFolder, relative: null, missingPrefix: { topReal: scope.topReal, segments } };
    }
    if (cwdStat.isSymbolicLink() || !cwdStat.isDirectory()) return refuse(403, 'path_traversal');
  }

  const rootReal = await realpath(root).catch((): null => null);
  const folder = rootReal && await folderIdentity(rootReal).catch((): null => null);
  if (!rootReal || !folder) return refuse(403, 'path_traversal');

  const segments = cwdRel.split('/');
  let probe = rootReal;
  for (let i = 0; i < segments.length; i++) {
    probe = path.join(probe, segments[i]);
    const isLeaf = i === segments.length - 1;
    let stat: Awaited<ReturnType<typeof lstat>>;
    try {
      stat = await lstat(probe);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // telemetry-exempt: missing path on disk is expected for files deleted on the branch.
      if (code === 'ENOENT' || code === 'ENOTDIR') return { root: rootReal, folder, relative: null };
      return refuse(403, 'path_traversal');
    }
    if (stat.isSymbolicLink()) {
      const realTarget = await realpath(probe).catch((): null => null);
      if (!realTarget || !within(rootReal, realTarget)) return refuse(403, 'path_traversal');
      if (isLeaf) return { root: rootReal, folder, relative: cwdRel };
    }
  }
  return { root: rootReal, folder, relative: cwdRel };
}

/** Read an untracked file for `branch-file-patch`, pinned within `spot.root`, refusing out-of-folder symlinks. */
async function readUntrackedPatch(spot: Spot, cwdRel: string, repoRel: string): Promise<{ patch: BranchFilePatch } | GitReadReply> {
  if (spot.missingPrefix) return { patch: {} };
  if (!await unmoved(spot)) return refuse(403, 'path_traversal');

  const leaf = path.join(spot.root, ...cwdRel.split('/'));
  const stat = await lstat(leaf).catch((): null => null);
  if (stat?.isSymbolicLink()) {
    const realTarget = await realpath(leaf).catch((): null => null);
    if (!realTarget || !within(spot.root, realTarget)) return refuse(403, 'path_traversal');
    if (!await unmoved(spot)) return refuse(403, 'path_traversal');
    const relTarget = path.relative(spot.root, realTarget).split(path.sep).join('/');
    return { patch: { link: relTarget } };
  }

  const isSession = isSessionConfigPath(repoRel);
  const maxBytes = isSession ? Math.min(BRANCH_PATCH_MAX_BYTES, MAX_SESSION_CONFIG_BYTES) : BRANCH_PATCH_MAX_BYTES;
  const read = await readOnlyWorktreeFile(spot.root, cwdRel, maxBytes);
  if (!await unmoved(spot)) return refuse(403, 'path_traversal');
  switch (read.state) {
    case 'ok':
      if (isSession) {
        const filtered = filterSessionConfigSide(repoRel, read.bytes);
        if (filtered.kind === 'refuse') return refuseSessionConfig(filtered.reason, repoRel);
        if (filtered.kind === 'omit' || filtered.kind === 'absent') return { patch: {} };
        return { patch: { newText: filtered.content } };
      }
      return read.bytes.includes(0)
        ? { patch: { binary: true } }
        : { patch: { newText: read.bytes.toString('utf-8') } };
    case 'too-large':
      return isSession ? refuseSessionConfig('session_config_too_large', repoRel) : { patch: { tooLarge: true } };
    case 'missing':
    case 'directory':
      return { patch: {} };
    case 'unsafe':
      return refuse(403, 'path_traversal');
    default:
      return refuse(409, 'file_changed');
  }
}

/**
 * Require a committed or indexed symlink target to stay inside `scope.prefix`.
 * Targets must be relative POSIX paths without NUL, backslash, newlines, `.git`
 * segments, or traversal above the project folder.
 */
function isSymlinkTargetWithinScope(target: string, repoRel: string, scope: GitScope): boolean {
  if (!target || target.includes('\0') || target.includes('\\') || target.includes('\r') || target.includes('\n')) return false;
  if (path.isAbsolute(target) || target.startsWith('/') || /^[a-zA-Z]:/.test(target)) return false;

  const linkDir = path.posix.dirname(repoRel);
  const normalized = path.posix.normalize(linkDir === '.' ? target : `${linkDir}/${target}`);
  const resolved = normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
  if (!resolved || resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) return false;
  if (resolved.split('/').some((s) => s.toLowerCase() === '.git')) return false;

  if (!scope.prefix) return true;
  return resolved === scope.prefix || resolved.startsWith(`${scope.prefix}/`);
}

/** Check a tree entry at `ref`; refuse mode 120000 links whose target leaves the project folder. */
async function authorizeGitTreeEntry(scope: GitScope, ref: string, repoRel: string): Promise<GitReadReply | null> {
  const commitSha = await gitService.resolveTreeCommit(scope.topReal, ref);
  if (!commitSha) return null;
  const entry = await gitService.readTreeEntry(scope.topReal, commitSha, repoRel);
  if (entry?.mode === '120000') {
    const target = await gitService.readBlobRaw(scope.topReal, entry.oid);
    if (!isSymlinkTargetWithinScope(target, repoRel, scope)) return refuse(403, 'path_traversal');
  }
  return null;
}

/** Check index stage entries for `repoRel`; refuse mode 120000 links whose target leaves the project folder. */
async function authorizeGitIndexEntry(scope: GitScope, repoRel: string): Promise<GitReadReply | null> {
  const entries = await gitService.readIndexEntries(scope.topReal, repoRel);
  for (const entry of entries) {
    if (entry.mode === '120000') {
      const target = await gitService.readBlobRaw(scope.topReal, entry.oid);
      if (!isSymlinkTargetWithinScope(target, repoRel, scope)) return refuse(403, 'path_traversal');
    }
  }
  return null;
}

/** Verify any symlink mode hunks in a unified tracked diff stay within `scope`. */
function authorizeTrackedPatchModes(patchText: string, repoRel: string, scope: GitScope): boolean {
  let oldIsLink = false;
  let newIsLink = false;
  let inHunk = false;
  for (const line of patchText.split('\n')) {
    if (line.startsWith('diff --git ')) {
      oldIsLink = false;
      newIsLink = false;
      inHunk = false;
      continue;
    }
    if (!inHunk) {
      if (line === 'old mode 120000' || line === 'deleted file mode 120000') oldIsLink = true;
      else if (line === 'new mode 120000' || line === 'new file mode 120000') newIsLink = true;
      else if (/^index [0-9a-f]+\.\.[0-9a-f]+ 120000$/i.test(line)) { oldIsLink = true; newIsLink = true; }
      else if (line.startsWith('@@ ')) inHunk = true;
      continue;
    }
    if (!oldIsLink && !newIsLink) continue;
    if (line.startsWith('-') && oldIsLink && !isSymlinkTargetWithinScope(line.slice(1), repoRel, scope)) return false;
    if (line.startsWith('+') && newIsLink && !isSymlinkTargetWithinScope(line.slice(1), repoRel, scope)) return false;
  }
  return true;
}

/** Refuse a symlink sitting directly at a session config path before reading its target. */
async function checkSessionConfigSymlink(scope: GitScope, cwdRel: string, repoRel: string): Promise<GitReadReply | null> {
  if (!isSessionConfigPath(repoRel)) return null;
  const leaf = path.join(scope.cwdReal, ...cwdRel.split('/'));
  const stat = await lstat(leaf).catch((): null => null);
  if (stat?.isSymbolicLink()) return refuseSessionConfig('session_config_symlink', repoRel);
  return null;
}

// ── Public remote git read entrypoints ─────────────────────────────────────

/** A file at HEAD and now, in the working tree or the index. */
export async function readDiff(
  cwd: string,
  file: string,
  staged: boolean,
  pathScope: PathScope = 'repo',
  owningProjectPath?: string,
): Promise<GitReadReply> {
  const scope = await resolveGitScope(cwd, owningProjectPath);
  if (!('topReal' in scope)) return scope;
  const norm = normalizeRepoPath(file, scope, pathScope);
  if (!('repoRel' in norm)) return norm;
  const auth = assertWithinScope(norm.repoRel, scope);
  if (!('cwdRel' in auth)) return auth;
  const linkCheck = await checkSessionConfigSymlink(scope, auth.cwdRel, norm.repoRel);
  if (linkCheck) return linkCheck;
  const spot = await locate(scope, auth.cwdRel);
  if (!('root' in spot)) return spot;
  const headCheck = await authorizeGitTreeEntry(scope, 'HEAD', norm.repoRel);
  if (headCheck) return headCheck;
  if (staged) {
    const indexCheck = await authorizeGitIndexEntry(scope, norm.repoRel);
    if (indexCheck) return indexCheck;
  }
  const read = await diffFrom(spot, scope.topReal, norm.repoRel, staged);
  if (!('diff' in read)) return read;
  const postHeadCheck = await authorizeGitTreeEntry(scope, 'HEAD', norm.repoRel);
  if (postHeadCheck) return postHeadCheck;
  if (staged) {
    const postIndexCheck = await authorizeGitIndexEntry(scope, norm.repoRel);
    if (postIndexCheck) return postIndexCheck;
  }
  return { status: 200, body: read.diff };
}

/** A file at a run's start commit and now. The reply names the commit, so a controller can tell it was used. */
export async function readDiffSinceCommit(
  cwd: string,
  file: string,
  staged: boolean,
  base: string,
  pathScope: PathScope = 'cwd',
  owningProjectPath?: string,
): Promise<GitReadReply> {
  const scope = await resolveGitScope(cwd, owningProjectPath);
  if (!('topReal' in scope)) return scope;
  const norm = normalizeRepoPath(file, scope, pathScope);
  if (!('repoRel' in norm)) return norm;
  const auth = assertWithinScope(norm.repoRel, scope);
  if (!('cwdRel' in auth)) return auth;
  const linkCheck = await checkSessionConfigSymlink(scope, auth.cwdRel, norm.repoRel);
  if (linkCheck) return linkCheck;
  const spot = await locate(scope, auth.cwdRel);
  if (!('root' in spot)) return spot;
  const commit = await requireCommit(scope.topReal, base);
  if (!('sha' in commit)) return commit;
  const baseCheck = await authorizeGitTreeEntry(scope, commit.sha, norm.repoRel);
  if (baseCheck) return baseCheck;
  if (staged) {
    const indexCheck = await authorizeGitIndexEntry(scope, norm.repoRel);
    if (indexCheck) return indexCheck;
  }
  const read = await diffFrom(spot, scope.topReal, norm.repoRel, staged, commit.sha);
  if (!('diff' in read)) return read;
  if (staged) {
    const postIndexCheck = await authorizeGitIndexEntry(scope, norm.repoRel);
    if (postIndexCheck) return postIndexCheck;
  }
  return { status: 200, body: { ...read.diff, base: commit.sha } };
}

/** Repository status, branch, and recent log, scoped to the project folder. */
export async function readInfo(cwd: string, owningProjectPath?: string): Promise<GitReadReply> {
  const scope = await resolveGitScope(cwd, owningProjectPath);
  if (!('topReal' in scope)) {
    if (isNotGitReply(scope)) {
      return {
        status: 200,
        body: { branch: '', branches: [], status: [], log: [], hasGit: false, ahead: 0, behind: 0, remote: '', stashCount: 0, hasConflicts: false },
      };
    }
    return scope;
  }
  try {
    const info = scope.prefix
      ? await gitService.getGitInfo(scope.topReal, scope.prefix)
      : await gitService.getGitInfo(scope.topReal);
    return { status: 200, body: info };
  } catch (err) {
    if (err instanceof SessionConfigRefusalError) return refuseSessionConfig(err.reason, err.relPath);
    throw err;
  }
}

/** Paginated commit log, scoped to the project folder. */
export async function readLog(
  cwd: string,
  limit: number,
  offset: number,
  owningProjectPath?: string,
): Promise<GitReadReply> {
  const scope = await resolveGitScope(cwd, owningProjectPath);
  if (!('topReal' in scope)) {
    return isNotGitReply(scope) ? { status: 200, body: [] } : scope;
  }
  const log = scope.prefix
    ? await gitService.getLog(scope.topReal, limit, offset, scope.prefix)
    : await gitService.getLog(scope.topReal, limit, offset);
  return { status: 200, body: log };
}

/** Files changed in one commit, scoped to the project folder. */
export async function readShowCommit(
  cwd: string,
  hash: string,
  owningProjectPath?: string,
): Promise<GitReadReply> {
  const scope = await resolveGitScope(cwd, owningProjectPath);
  if (!('topReal' in scope)) return scope;
  const commit = await requireCommit(scope.topReal, hash);
  if (!('sha' in commit)) return commit;
  try {
    const detail = scope.prefix
      ? await gitService.showCommit(scope.topReal, commit.sha, scope.prefix)
      : await gitService.showCommit(scope.topReal, commit.sha);
    return { status: 200, body: detail };
  } catch (err) {
    if (err instanceof SessionConfigRefusalError) return refuseSessionConfig(err.reason, err.relPath);
    throw err;
  }
}

/** Before/after content of one file in one commit, authorized against the project folder before any git read. */
export async function readCommitDiff(
  cwd: string,
  hash: string,
  file: string,
  owningProjectPath?: string,
): Promise<GitReadReply> {
  const scope = await resolveGitScope(cwd, owningProjectPath);
  if (!('topReal' in scope)) return scope;
  const norm = normalizeRepoPath(file, scope, 'repo');
  if (!('repoRel' in norm)) return norm;
  const auth = assertWithinScope(norm.repoRel, scope);
  if (!('cwdRel' in auth)) return auth;
  const commit = await requireCommit(scope.topReal, hash);
  if (!('sha' in commit)) return commit;
  const parentCheck = await authorizeGitTreeEntry(scope, `${commit.sha}^`, norm.repoRel);
  if (parentCheck) return parentCheck;
  const commitCheck = await authorizeGitTreeEntry(scope, commit.sha, norm.repoRel);
  if (commitCheck) return commitCheck;
  const pinRoot = scope.prefix && !(await lstat(scope.cwdReal).catch((): null => null)) ? scope.topReal : scope.cwdReal;
  const folder = await folderIdentity(pinRoot).catch((): null => null);
  if (!folder) return refuse(403, 'path_traversal');
  let diff: FileDiff;
  try {
    diff = await gitService.getCommitFileDiff(scope.topReal, commit.sha, norm.repoRel);
  } catch (err) {
    if (err instanceof SessionConfigRefusalError) return refuseSessionConfig(err.reason, err.relPath);
    throw err;
  }
  if (await folderIdentity(pinRoot).catch((): null => null) !== folder) return refuse(403, 'path_traversal');
  return { status: 200, body: diff };
}

/** Line counts against a run's start commit, or against HEAD without one, scoped to the project folder. */
export async function readNumstat(
  cwd: string,
  base: string | null,
  owningProjectPath?: string,
): Promise<GitReadReply> {
  const scope = await resolveGitScope(cwd, owningProjectPath);
  if (!('topReal' in scope)) {
    if (isNotGitReply(scope)) {
      if (base !== null && !/^[0-9a-f]{4,64}$/i.test(base)) return refuse(400, 'invalid_commit');
      return { status: 200, body: { entries: [] } };
    }
    return scope;
  }
  const prefix = scope.prefix || undefined;
  try {
    let rows: Awaited<ReturnType<typeof gitService.getDiffNumstat>>;
    if (base === null) {
      rows = prefix ? await gitService.getDiffNumstat(scope.topReal, undefined, prefix) : await gitService.getDiffNumstat(scope.topReal);
    } else {
      const commit = await requireCommit(scope.topReal, base);
      if (!('sha' in commit)) return commit;
      rows = prefix ? await gitService.getDiffNumstat(scope.topReal, commit.sha, prefix) : await gitService.getDiffNumstat(scope.topReal, commit.sha);
    }
    const capped = capJsonList(rows, MAX_REMOTE_NUMSTAT_ENTRIES, MAX_REMOTE_NUMSTAT_BYTES);
    return {
      status: 200,
      body: capped.truncated ? { entries: capped.entries, truncated: true } : { entries: capped.entries },
    };
  } catch (err) {
    if (err instanceof SessionConfigRefusalError) return refuseSessionConfig(err.reason, err.relPath);
    throw err;
  }
}

/** Branch changes against main/base, scoped to the project folder. */
export async function readBranchChanges(
  cwd: string,
  base?: string,
  counts = false,
  owningProjectPath?: string,
): Promise<GitReadReply> {
  const scope = await resolveGitScope(cwd, owningProjectPath);
  if (!('topReal' in scope)) {
    return isNotGitReply(scope) ? { status: 200, body: { available: false, files: [] } } : scope;
  }
  try {
    const changes = scope.prefix
      ? await gitService.getBranchChanges(scope.topReal, base, counts, scope.prefix)
      : await gitService.getBranchChanges(scope.topReal, base, counts);
    return { status: 200, body: changes };
  } catch (err) {
    if (err instanceof SessionConfigRefusalError) return refuseSessionConfig(err.reason, err.relPath);
    throw err;
  }
}

/** Branch commits since leaving main/base, scoped to the project folder. */
export async function readBranchLog(
  cwd: string,
  base?: string,
  owningProjectPath?: string,
): Promise<GitReadReply> {
  const scope = await resolveGitScope(cwd, owningProjectPath);
  if (!('topReal' in scope)) {
    return isNotGitReply(scope) ? { status: 200, body: [] } : scope;
  }
  const log = scope.prefix
    ? await gitService.getBranchLog(scope.topReal, base, 100, scope.prefix)
    : await gitService.getBranchLog(scope.topReal, base);
  return { status: 200, body: log };
}

/** One file's patch on the branch, authorized against the project folder and pinned for untracked reads. */
export async function readBranchFilePatch(
  cwd: string,
  file: string,
  base?: string,
  owningProjectPath?: string,
): Promise<GitReadReply> {
  const scope = await resolveGitScope(cwd, owningProjectPath);
  if (!('topReal' in scope)) return scope;
  const norm = normalizeRepoPath(file, scope, 'repo');
  if (!('repoRel' in norm)) return norm;
  const auth = assertWithinScope(norm.repoRel, scope);
  if (!('cwdRel' in auth)) return auth;
  const linkCheck = await checkSessionConfigSymlink(scope, auth.cwdRel, norm.repoRel);
  if (linkCheck) return linkCheck;
  if (base !== undefined && (!base || base.startsWith('-') || base.includes('\0') || base.includes(':') || base.includes('..'))) {
    return refuse(400, 'invalid_base');
  }
  const resolvedBase = await gitService.resolveMergeBase(scope.topReal, base);
  const from = resolvedBase?.sha ?? 'HEAD';
  const fromCheck = await authorizeGitTreeEntry(scope, from, norm.repoRel);
  if (fromCheck) return fromCheck;
  const spot = await inspectPatchTarget(scope, auth.cwdRel);
  if (!('folder' in spot)) return spot;
  const refusals: GitReadReply[] = [];
  let patch: BranchFilePatch;
  try {
    patch = await gitService.getBranchFilePatch(
      scope.topReal,
      norm.repoRel,
      base,
      async () => {
        const untracked = await readUntrackedPatch(spot, auth.cwdRel, norm.repoRel);
        if ('patch' in untracked) return untracked.patch;
        refusals.push(untracked);
        return {};
      },
      { literalPathspecs: true, resolvedFrom: from },
    );
  } catch (err) {
    if (refusals.length) return refusals[0];
    if (err instanceof SessionConfigRefusalError) return refuseSessionConfig(err.reason, err.relPath);
    throw err;
  }
  if (refusals.length) return refusals[0];
  if (!await unmoved(spot)) return refuse(403, 'path_traversal');
  const postTarget = await inspectPatchTarget(scope, auth.cwdRel);
  if (!('folder' in postTarget)) return postTarget;
  if (from === 'HEAD') {
    const postFromCheck = await authorizeGitTreeEntry(scope, 'HEAD', norm.repoRel);
    if (postFromCheck) return postFromCheck;
  }
  if (patch.patch && !authorizeTrackedPatchModes(patch.patch, norm.repoRel, scope)) {
    return refuse(403, 'path_traversal');
  }
  return { status: 200, body: patch };
}

/** Pull request metadata for the checked-out branch. */
export async function readPullRequestInfo(cwd: string, owningProjectPath?: string): Promise<GitReadReply> {
  const scope = await resolveGitScope(cwd, owningProjectPath);
  if (!('topReal' in scope)) {
    return isNotGitReply(scope) ? { status: 200, body: { available: false } } : scope;
  }
  return { status: 200, body: await gitService.getPullRequestInfo(scope.topReal) };
}

export async function readHeadSha(cwd: string, owningProjectPath?: string): Promise<GitReadReply> {
  const scope = await resolveGitScope(cwd, owningProjectPath);
  if (!('topReal' in scope)) {
    return isNotGitReply(scope) ? { status: 200, body: { sha: null } } : scope;
  }
  return { status: 200, body: { sha: await gitService.getHeadSha(scope.topReal) } };
}

/**
 * The repository's confined worktrees from `git worktree list --porcelain` (#4669).
 * Each entry is resolved and confined to the registered project's repository,
 * carries a stable opaque `worktreeId`, redacts host home paths in display, and
 * names any agent that owns the folder.
 */
export async function readWorktrees(
  cwd: string,
  agents: ReadonlyArray<{ id: string; worktreePath?: string | null }>,
  options: { homeDir?: () => string; listConfined?: typeof listConfinedWorktrees } = {},
): Promise<GitReadReply> {
  const real = (folder: string) => realpath(folder).catch((): null => null);
  const owners = new Map<string, Required<Pick<RemoteWorktreeEntry, 'agentId' | 'agentRoot'>>>();
  for (const agent of agents) {
    const folder = agent.worktreePath && await real(agent.worktreePath);
    if (folder && !owners.has(folder)) owners.set(folder, { agentId: agent.id, agentRoot: agent.worktreePath! });
  }
  const listFn = options.listConfined ?? listConfinedWorktrees;
  const confined = await listFn(cwd, {
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    maxEntries: MAX_REMOTE_WORKTREES + 1,
  });
  if ('error' in confined) return refuse(confined.status, confined.error);
  const itemTruncated = confined.entries.length > MAX_REMOTE_WORKTREES;
  const enriched: RemoteWorktreeEntry[] = confined.entries.slice(0, MAX_REMOTE_WORKTREES).map((wt) => ({
    path: wt.displayPath,
    displayPath: wt.displayPath,
    label: wt.label,
    branch: wt.branch,
    isBare: wt.isBare,
    isMain: wt.isMain,
    worktreeId: wt.worktreeId,
    ...owners.get(wt.realPath),
  }));
  const capped = capJsonList(enriched, MAX_REMOTE_WORKTREES, MAX_REMOTE_WORKTREES_BYTES);
  const truncated = itemTruncated || capped.truncated;
  return {
    status: 200,
    body: truncated ? { entries: capped.entries, truncated: true } : { entries: capped.entries },
  };
}

/** The folder's GitHub repository as "owner/repo" only: the remote's address, and anything in it, stays here. */
export async function readGithubRepo(cwd: string): Promise<GitReadReply> {
  return { status: 200, body: { repo: await gitService.getGithubRepo(cwd) } };
}
