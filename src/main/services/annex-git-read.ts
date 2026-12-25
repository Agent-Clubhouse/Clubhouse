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
import {
  findGitScope,
  isMissing,
  listConfinedWorktrees,
  realPathOf,
  statOf,
  verifyPrefixChain,
  within,
  type GitScope,
} from './annex-git-target';
import { answered, answerWith, isRouteAnswer, refuse } from './annex-parity-access';
import type { ParityReply } from './annex-parity-routes';
import { readOnlyWorktreeFile } from './read-only-worktree-file';
import {
  MAX_SESSION_CONFIG_BYTES,
  SessionConfigRefusalError,
  filterSessionConfigSide,
  isSessionConfigPath,
  sessionConfigRefusalMessage,
} from './clubhouse-session-config';

export type GitReadReply = ParityReply;

export type PathScope = 'repo' | 'cwd';

// Every step below ends the read with its answer when it can't go on. `fromRepo` hands that to the caller.
const outOfBounds = (): never => answerWith(refuse(403, 'path_traversal'));
const invalidPath = (): never => answerWith(refuse(400, 'invalid_path'));
const refusedSessionConfig = (reason: string, relPath?: string): GitReadReply => ({
  status: 422,
  body: { error: 'session_config_refused', reason, message: sessionConfigRefusalMessage(reason, relPath) },
});
const refuseSessionConfig = (reason: string, relPath?: string): never => answerWith(refusedSessionConfig(reason, relPath));

const requireCommitName = (base: string): string => (/^[0-9a-f]{4,64}$/i.test(base) ? base : answerWith(refuse(400, 'invalid_commit')));

/** The full sha `base` names in this repository. */
const requireCommit = async (cwd: string, base: string): Promise<string> => (
  await gitService.resolveCommitSha(cwd, requireCommitName(base)) ?? answerWith(refuse(404, 'commit_not_found'))
);

const orNull = (): null => null;
const posix = (relative: string): string => relative.split(path.sep).join('/');

/**
 * The largest working copy a diff carries; a bigger reply wouldn't cross the connection.
 * Kept as a closed 413 `file_too_large` refusal rather than truncating mid-file: side-by-side
 * diffs over a partial file would fabricate deletions/additions at the cut boundary and break
 * session-config filtering (#4669).
 */
const MAX_WORKING_BYTES = 32 * 1024 * 1024;
/** Untracked branch patch size cap, matching git-branch-changes.ts. */
const BRANCH_PATCH_MAX_BYTES = 1024 * 1024;
/** Explicit item and UTF-8 JSON byte caps for remote diff-numstat replies (#4669). */
export const MAX_REMOTE_NUMSTAT_ENTRIES = 2_000;
export const MAX_REMOTE_NUMSTAT_BYTES = 512 * 1024;
/** Explicit item and UTF-8 JSON byte caps for remote list-worktrees replies (#4669). */
export const MAX_REMOTE_WORKTREES = 256;
export const MAX_REMOTE_WORKTREES_BYTES = 256 * 1024;

// Reserve bytes for the enclosing `{"entries":[],"truncated":true}` JSON wrapper.
const CAPPED_LIST_ENVELOPE_BYTES = Buffer.byteLength('{"entries":[],"truncated":true}', 'utf-8');

/** As many items as fit, and whether any were left out. */
function capJsonList<T>(items: readonly T[], maxItems: number, maxBytes: number): { entries: T[]; truncated?: true } {
  const entries: T[] = [];
  let bytes = CAPPED_LIST_ENVELOPE_BYTES;
  for (const item of items) {
    bytes += Buffer.byteLength(JSON.stringify(item), 'utf-8') + (entries.length > 0 ? 1 : 0);
    if (entries.length >= maxItems || bytes > maxBytes) return { entries, truncated: true };
    entries.push(item);
  }
  return { entries };
}

// ── Normalization (kept separate from authorization) ───────────────────────

/** The repository a folder is in, or null when it's in none. */
async function resolveOwnGitScope(cwd: string): Promise<GitScope | null> {
  const scope = await findGitScope(cwd);
  if (!('error' in scope)) return scope;
  return scope.status === 409 ? null : answerWith(refuse(scope.status, scope.error));
}

/**
 * Resolve the canonical repository scope for `cwd`, or null when it's in no repository.
 * When `owningProjectPath` is a subfolder of a repository and `cwd` is one of
 * its linked agent worktrees (checked out at the repository root), the project's
 * prefix is carried onto the worktree so reads remain under `<worktree>/<prefix>`.
 */
export async function resolveGitScope(cwd: string, owningProjectPath?: string): Promise<GitScope | null> {
  const cwdScope = await resolveOwnGitScope(cwd);
  if (!cwdScope || !owningProjectPath) return cwdScope;

  const projectReal = await realPathOf(path.resolve(owningProjectPath)) ?? outOfBounds();
  if (projectReal === cwdScope.cwdReal) return cwdScope;

  const projectScope = await resolveOwnGitScope(owningProjectPath);
  // A non-git project folder may contain a nested git repo only when the repo is inside it.
  if (!projectScope) return within(projectReal, cwdScope.topReal) ? cwdScope : null;

  const { prefix } = projectScope;
  if (!prefix || cwdScope.prefix === prefix || cwdScope.prefix.startsWith(`${prefix}/`)) return cwdScope;
  if (cwdScope.prefix) return outOfBounds();

  const segments = prefix.split('/');
  const cwdReal = path.join(cwdScope.topReal, ...segments);
  if (!await verifyPrefixChain(cwdScope.topReal, segments) || !within(cwdScope.topReal, cwdReal)) return outOfBounds();
  return { cwdReal, topReal: cwdScope.topReal, prefix };
}

/**
 * Normalize a caller-supplied file path into one canonical repo-relative POSIX
 * path (`repoRel`). Rejects empty, absolute, backslash, NUL, leading `-` or `:`,
 * empty segments, and `.`, `..` or `.git` segments.
 */
function normalizeRepoPath(file: string, scope: GitScope, pathScope: PathScope): string {
  if (typeof file !== 'string' || file.includes('\0') || file.includes('\\')) return invalidPath();
  if (path.isAbsolute(file) || /^([-:/]|[a-zA-Z]:)/.test(file)) return invalidPath();
  for (const segment of file.split('/')) {
    if (!segment) return invalidPath();
    if (segment === '.' || segment === '..' || segment.toLowerCase() === '.git') return outOfBounds();
  }
  return pathScope === 'cwd' && scope.prefix ? `${scope.prefix}/${file}` : file;
}

// ── Authorization ──────────────────────────────────────────────────────────

/**
 * The file a caller asks for, by its path in the repository and in the project folder. Requires it to stay
 * strictly inside `scope.prefix/`: with the separator, so sibling prefixes like `sub2/` never match `sub`.
 */
function requireFile(file: string, scope: GitScope, pathScope: PathScope): { repoRel: string; cwdRel: string } {
  const repoRel = normalizeRepoPath(file, scope, pathScope);
  const folder = scope.prefix && `${scope.prefix}/`;
  return repoRel.startsWith(folder) && repoRel !== folder ? { repoRel, cwdRel: repoRel.slice(folder.length) } : outOfBounds();
}

// ── Working-copy confinement ───────────────────────────────────────────────

/** A file inside the project folder, found before git is asked anything. `relative` has no links; null means there is no file. */
interface Spot {
  root: string;
  folder: string;
  relative: string | null;
  /** The project folder's segments below `root`, when the checked-out branch doesn't have it. */
  missingPrefix?: string[];
}

const folderIdentity = async (folder: string): Promise<string | null> => {
  const stat = await lstat(folder, { bigint: true }).catch(orNull);
  return stat && `${stat.dev}:${stat.ino}:${stat.isDirectory()}`;
};

/** The project folder, without a file yet. */
async function locateRoot(scope: GitScope): Promise<Spot> {
  // A carried worktree prefix folder may not exist on disk in the checked-out branch.
  if (scope.prefix) {
    const stat = await statOf(scope.cwdReal);
    if (!stat) {
      const missingPrefix = scope.prefix.split('/');
      if (!await verifyPrefixChain(scope.topReal, missingPrefix)) return outOfBounds();
      return { root: scope.topReal, folder: await folderIdentity(scope.topReal) ?? outOfBounds(), relative: null, missingPrefix };
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return outOfBounds();
  }
  const root = await realPathOf(scope.cwdReal) ?? outOfBounds();
  return { root, folder: await folderIdentity(root) ?? outOfBounds(), relative: null };
}

/** Where `cwdRel` is inside `scope.cwdReal`. Links are followed to where the read would land. */
async function locate(scope: GitScope, cwdRel: string): Promise<Spot> {
  if (path.isAbsolute(cwdRel)) return invalidPath();
  const spot = await locateRoot(scope);
  if (spot.missingPrefix) return spot;
  const target = path.resolve(scope.cwdReal, cwdRel);
  if (target === scope.cwdReal || !within(scope.cwdReal, target)) return outOfBounds();

  // A deleted file has no real path: its nearest existing folder decides.
  for (let probe = target; ; probe = path.dirname(probe)) {
    try {
      const real = await realpath(probe);
      if (!within(spot.root, real)) return outOfBounds();
      if (probe !== target) return spot;
      // A file that can't be read is refused rather than shown as empty, staged or not.
      await access(real, constants.R_OK);
      const relative = posix(path.relative(spot.root, real));
      return relative.split('/').some((s) => s.toLowerCase() === '.git') ? outOfBounds() : { ...spot, relative: relative || null };
    } catch (err) {
      // telemetry-exempt: a missing path is expected for deleted files; anything else refuses the read.
      // A link that leads nowhere is not a deleted file.
      if (!isMissing(err) || (await statOf(probe))?.isSymbolicLink()) return outOfBounds();
    }
  }
}

/** Requires the project folder to still be the one `locateRoot` found. */
async function requireUnmoved(spot: Spot): Promise<void> {
  if (await folderIdentity(spot.root) !== spot.folder) outOfBounds();
  if (spot.missingPrefix && !await verifyPrefixChain(spot.root, spot.missingPrefix)) outOfBounds();
}

/**
 * A file's bytes, read through a pinned handle that follows no link and checks the identity of every folder
 * down to the file: a path that changed since `locate` is refused. The folder itself is compared before and
 * after, so a same-user swap of it and back again within that window remains possible.
 */
async function readPinned(spot: Spot, relative: string, maxBytes: number): Promise<Buffer | 'missing' | 'too-large'> {
  await requireUnmoved(spot);
  const read = await readOnlyWorktreeFile(spot.root, relative, maxBytes);
  await requireUnmoved(spot);
  switch (read.state) {
    case 'ok': return read.bytes;
    case 'missing':
    case 'directory': return 'missing';
    case 'too-large': return 'too-large';
    case 'unsafe': return outOfBounds();
    default: return answerWith(refuse(409, 'file_changed'));
  }
}

/** The working copy as text, or null when there is none. */
async function readWorking(spot: Spot, repoRel: string): Promise<string | null> {
  if (spot.relative === null) return null;
  const sessionPath = [spot.relative, repoRel].find(isSessionConfigPath);
  const bytes = await readPinned(spot, spot.relative, sessionPath ? MAX_SESSION_CONFIG_BYTES : MAX_WORKING_BYTES);
  if (bytes === 'missing') return null;
  if (bytes === 'too-large') return sessionPath ? refuseSessionConfig('session_config_too_large', sessionPath) : answerWith(refuse(413, 'file_too_large'));
  if (!sessionPath) return bytes.toString('utf-8');
  const filtered = filterSessionConfigSide(sessionPath, bytes);
  if (filtered.kind === 'refuse') return refuseSessionConfig(filtered.reason, sessionPath);
  if (filtered.kind === 'absent') return null;
  // When `repoRel` itself is a session config path, `getFileDiff` reconciles
  // both sides together (preserving tracked empty skeletons). When only the
  // symlink-resolved target is a session config path, return sanitized text now.
  if (isSessionConfigPath(repoRel)) return bytes.toString('utf-8');
  return filtered.kind === 'omit' ? '' : filtered.content;
}

/**
 * Runs a git read that reads the project's own files through `read`. git isn't told why one was refused, and
 * goes on with `instead`; the answer is the refusal all the same. The folder has to be the same one at the end.
 */
async function withPinnedRead<Read, Result>(spot: Spot, read: () => Promise<Read>, instead: Read, run: (read: () => Promise<Read>) => Promise<Result>): Promise<Result> {
  let refused: unknown;
  let result: Result;
  try {
    result = await run(async () => {
      try {
        return await read();
      } catch (err) {
        // telemetry-exempt: a refusal is thrown below, anything else right here.
        if (!isRouteAnswer(err)) throw err;
        refused ??= err;
        return instead;
      }
    });
  } catch (err) {
    throw refused ?? err;
  }
  if (refused) throw refused;
  await requireUnmoved(spot);
  return result;
}

/** Pre-check a branch-file-patch target inside `scope.cwdReal` before invoking git. */
async function inspectPatchTarget(scope: GitScope, cwdRel: string): Promise<Spot> {
  const spot = await locateRoot(scope);
  if (spot.missingPrefix) return spot;
  let probe = spot.root;
  for (const segment of cwdRel.split('/')) {
    probe = path.join(probe, segment);
    try {
      if (!(await lstat(probe)).isSymbolicLink()) continue;
    } catch (err) {
      // telemetry-exempt: missing path on disk is expected for files deleted on the branch.
      return isMissing(err) ? spot : outOfBounds();
    }
    const real = await realPathOf(probe);
    if (!real || !within(spot.root, real)) return outOfBounds();
  }
  return { ...spot, relative: cwdRel };
}

/** Read an untracked file for `branch-file-patch`, pinned within `spot.root`, refusing out-of-folder symlinks. */
async function readUntrackedPatch(spot: Spot, cwdRel: string, repoRel: string): Promise<BranchFilePatch> {
  if (spot.missingPrefix) return {};
  await requireUnmoved(spot);

  const leaf = path.join(spot.root, ...cwdRel.split('/'));
  if ((await statOf(leaf))?.isSymbolicLink()) {
    const real = await realPathOf(leaf);
    if (!real || !within(spot.root, real)) return outOfBounds();
    await requireUnmoved(spot);
    return { link: posix(path.relative(spot.root, real)) };
  }

  const isSession = isSessionConfigPath(repoRel);
  const bytes = await readPinned(spot, cwdRel, isSession ? Math.min(BRANCH_PATCH_MAX_BYTES, MAX_SESSION_CONFIG_BYTES) : BRANCH_PATCH_MAX_BYTES);
  if (bytes === 'missing') return {};
  if (bytes === 'too-large') return isSession ? refuseSessionConfig('session_config_too_large', repoRel) : { tooLarge: true };
  if (!isSession) return bytes.includes(0) ? { binary: true } : { newText: bytes.toString('utf-8') };
  const filtered = filterSessionConfigSide(repoRel, bytes);
  if (filtered.kind === 'refuse') return refuseSessionConfig(filtered.reason, repoRel);
  return filtered.kind === 'omit' || filtered.kind === 'absent' ? {} : { newText: filtered.content };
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

type LinkEntry = { mode: string; oid: string };

/** Refuse mode 120000 links whose target leaves the project folder. */
async function authorizeLink(scope: GitScope, repoRel: string, entry: LinkEntry | null): Promise<void> {
  if (entry?.mode !== '120000') return;
  if (!isSymlinkTargetWithinScope(await gitService.readBlobRaw(scope.topReal, entry.oid), repoRel, scope)) outOfBounds();
}

/** Check a tree entry at `ref`. */
async function authorizeGitTreeEntry(scope: GitScope, ref: string, repoRel: string): Promise<void> {
  const commitSha = await gitService.resolveTreeCommit(scope.topReal, ref);
  if (commitSha) await authorizeLink(scope, repoRel, await gitService.readTreeEntry(scope.topReal, commitSha, repoRel));
}

/** Check index stage entries for `repoRel`. */
async function authorizeGitIndexEntry(scope: GitScope, repoRel: string): Promise<void> {
  for (const entry of await gitService.readIndexEntries(scope.topReal, repoRel)) await authorizeLink(scope, repoRel, entry);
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
async function refuseSessionConfigLink(scope: GitScope, cwdRel: string, repoRel: string): Promise<void> {
  if (!isSessionConfigPath(repoRel)) return;
  if ((await statOf(path.join(scope.cwdReal, ...cwdRel.split('/'))))?.isSymbolicLink()) refuseSessionConfig('session_config_symlink', repoRel);
}

// ── Public remote git read entrypoints ─────────────────────────────────────

/**
 * Answers with what `read` finds in the repository of a project folder. A folder that's in none is
 * answered with `outside`, or refused without it.
 */
function fromRepo(cwd: string, owningProjectPath: string | undefined, read: (scope: GitScope) => Promise<unknown>, outside?: () => unknown): Promise<GitReadReply> {
  return answered(async () => {
    const scope = await resolveGitScope(cwd, owningProjectPath);
    if (!scope) return outside ? { status: 200, body: outside() } : refuse(409, 'not_git_repo');
    try {
      return { status: 200, body: await read(scope) };
    } catch (err) {
      if (err instanceof SessionConfigRefusalError) return refusedSessionConfig(err.reason, err.relPath);
      throw err;
    }
  });
}

/** Both sides of a file, from `base` or HEAD to the working tree or the index. */
async function diffIn(scope: GitScope, file: string, staged: boolean, pathScope: PathScope, base?: string): Promise<{ original: string; modified: string; base?: string }> {
  const { repoRel, cwdRel } = requireFile(file, scope, pathScope);
  await refuseSessionConfigLink(scope, cwdRel, repoRel);
  const spot = await locate(scope, cwdRel);
  const sha = base === undefined ? undefined : await requireCommit(scope.topReal, base);
  await authorizeGitTreeEntry(scope, sha ?? 'HEAD', repoRel);
  if (staged) await authorizeGitIndexEntry(scope, repoRel);
  const diff = await withPinnedRead(spot, () => readWorking(spot, repoRel), null, (read) => gitService.getFileDiff(scope.topReal, repoRel, staged, sha, read));
  // HEAD and the index can move during the read, a commit can't.
  if (!sha) await authorizeGitTreeEntry(scope, 'HEAD', repoRel);
  if (staged) await authorizeGitIndexEntry(scope, repoRel);
  return sha ? { ...diff, base: sha } : diff;
}

/** A file at HEAD and now, in the working tree or the index. */
export const readDiff = (cwd: string, file: string, staged: boolean, pathScope: PathScope = 'repo', owningProjectPath?: string): Promise<GitReadReply> => (
  fromRepo(cwd, owningProjectPath, (scope) => diffIn(scope, file, staged, pathScope))
);

/** A file at a run's start commit and now. The reply names the commit, so a controller can tell it was used. */
export const readDiffSinceCommit = (cwd: string, file: string, staged: boolean, base: string, pathScope: PathScope = 'cwd', owningProjectPath?: string): Promise<GitReadReply> => (
  fromRepo(cwd, owningProjectPath, (scope) => diffIn(scope, file, staged, pathScope, base))
);

/** Repository status, branch, and recent log, scoped to the project folder. */
export const readInfo = (cwd: string, owningProjectPath?: string): Promise<GitReadReply> => (
  fromRepo(cwd, owningProjectPath, ({ topReal, prefix }) => gitService.getGitInfo(topReal, prefix || undefined), () => (
    { branch: '', branches: [], status: [], log: [], hasGit: false, ahead: 0, behind: 0, remote: '', stashCount: 0, hasConflicts: false }
  ))
);

/** Paginated commit log, scoped to the project folder. */
export const readLog = (cwd: string, limit: number, offset: number, owningProjectPath?: string): Promise<GitReadReply> => (
  fromRepo(cwd, owningProjectPath, ({ topReal, prefix }) => gitService.getLog(topReal, limit, offset, prefix || undefined), () => [])
);

/** Files changed in one commit, scoped to the project folder. */
export const readShowCommit = (cwd: string, hash: string, owningProjectPath?: string): Promise<GitReadReply> => (
  fromRepo(cwd, owningProjectPath, async ({ topReal, prefix }) => gitService.showCommit(topReal, await requireCommit(topReal, hash), prefix || undefined))
);

/** Before/after content of one file in one commit, authorized against the project folder before any git read. */
export const readCommitDiff = (cwd: string, hash: string, file: string, owningProjectPath?: string): Promise<GitReadReply> => (
  fromRepo(cwd, owningProjectPath, async (scope) => {
    const { repoRel } = requireFile(file, scope, 'repo');
    const sha = await requireCommit(scope.topReal, hash);
    await authorizeGitTreeEntry(scope, `${sha}^`, repoRel);
    await authorizeGitTreeEntry(scope, sha, repoRel);
    const pinRoot = scope.prefix && !await statOf(scope.cwdReal) ? scope.topReal : scope.cwdReal;
    const folder = await folderIdentity(pinRoot) ?? outOfBounds();
    const diff = await gitService.getCommitFileDiff(scope.topReal, sha, repoRel);
    return await folderIdentity(pinRoot) === folder ? diff : outOfBounds();
  })
);

/** Line counts against a run's start commit, or against HEAD without one, scoped to the project folder. */
export const readNumstat = (cwd: string, base: string | null, owningProjectPath?: string): Promise<GitReadReply> => (
  fromRepo(cwd, owningProjectPath, async ({ topReal, prefix }) => {
    const sha = base === null ? undefined : await requireCommit(topReal, base);
    return capJsonList(await gitService.getDiffNumstat(topReal, sha, prefix || undefined), MAX_REMOTE_NUMSTAT_ENTRIES, MAX_REMOTE_NUMSTAT_BYTES);
  }, () => {
    if (base !== null) requireCommitName(base);
    return { entries: [] };
  })
);

/** Branch changes against main/base, scoped to the project folder. */
export const readBranchChanges = (cwd: string, base?: string, counts = false, owningProjectPath?: string): Promise<GitReadReply> => (
  fromRepo(cwd, owningProjectPath, ({ topReal, prefix }) => gitService.getBranchChanges(topReal, base, counts, prefix || undefined), () => ({ available: false, files: [] }))
);

/** Branch commits since leaving main/base, scoped to the project folder. */
export const readBranchLog = (cwd: string, base?: string, owningProjectPath?: string): Promise<GitReadReply> => (
  fromRepo(cwd, owningProjectPath, ({ topReal, prefix }) => gitService.getBranchLog(topReal, base, 100, prefix || undefined), () => [])
);

const isUnsafeBase = (base: string): boolean => !base || base.startsWith('-') || ['\0', ':', '..'].some((part) => base.includes(part));

/** One file's patch on the branch, authorized against the project folder and pinned for untracked reads. */
export const readBranchFilePatch = (cwd: string, file: string, base?: string, owningProjectPath?: string): Promise<GitReadReply> => (
  fromRepo(cwd, owningProjectPath, async (scope) => {
    const { repoRel, cwdRel } = requireFile(file, scope, 'repo');
    await refuseSessionConfigLink(scope, cwdRel, repoRel);
    if (base !== undefined && isUnsafeBase(base)) return answerWith(refuse(400, 'invalid_base'));
    const from = (await gitService.resolveMergeBase(scope.topReal, base))?.sha ?? 'HEAD';
    await authorizeGitTreeEntry(scope, from, repoRel);
    const spot = await inspectPatchTarget(scope, cwdRel);
    const patch = await withPinnedRead(spot, () => readUntrackedPatch(spot, cwdRel, repoRel), {}, (read) => (
      gitService.getBranchFilePatch(scope.topReal, repoRel, base, read, { literalPathspecs: true, resolvedFrom: from })
    ));
    await inspectPatchTarget(scope, cwdRel);
    if (from === 'HEAD') await authorizeGitTreeEntry(scope, 'HEAD', repoRel);
    return patch.patch && !authorizeTrackedPatchModes(patch.patch, repoRel, scope) ? outOfBounds() : patch;
  })
);

/** Pull request metadata for the checked-out branch. */
export const readPullRequestInfo = (cwd: string, owningProjectPath?: string): Promise<GitReadReply> => (
  fromRepo(cwd, owningProjectPath, ({ topReal }) => gitService.getPullRequestInfo(topReal), () => ({ available: false }))
);

export const readHeadSha = (cwd: string, owningProjectPath?: string): Promise<GitReadReply> => (
  fromRepo(cwd, owningProjectPath, async ({ topReal }) => ({ sha: await gitService.getHeadSha(topReal) }), () => ({ sha: null }))
);

/**
 * The repository's confined worktrees from `git worktree list --porcelain` (#4669).
 * Each entry is resolved and confined to the registered project's repository,
 * carries a stable opaque `worktreeId`, redacts host home paths in display, and
 * names any agent that owns the folder.
 */
export async function readWorktrees(
  cwd: string,
  agents: ReadonlyArray<{ id: string; worktreePath?: string | null }>,
  { homeDir, listConfined = listConfinedWorktrees }: { homeDir?: () => string; listConfined?: typeof listConfinedWorktrees } = {},
): Promise<GitReadReply> {
  const owners = new Map<string, Required<Pick<RemoteWorktreeEntry, 'agentId' | 'agentRoot'>>>();
  for (const { id, worktreePath } of agents) {
    const folder = worktreePath && await realPathOf(worktreePath);
    if (folder && !owners.has(folder)) owners.set(folder, { agentId: id, agentRoot: worktreePath });
  }
  // One more than is sent, to tell whether there are more.
  const confined = await listConfined(cwd, { ...(homeDir && { homeDir }), maxEntries: MAX_REMOTE_WORKTREES + 1 });
  if ('error' in confined) return refuse(confined.status, confined.error);
  const entries = confined.entries.map(({ displayPath, label, branch, isBare, isMain, worktreeId, realPath }): RemoteWorktreeEntry => (
    { path: displayPath, displayPath, label, branch, isBare, isMain, worktreeId, ...owners.get(realPath) }
  ));
  return { status: 200, body: capJsonList(entries, MAX_REMOTE_WORKTREES, MAX_REMOTE_WORKTREES_BYTES) };
}

/** The folder's GitHub repository as "owner/repo" only: the remote's address, and anything in it, stays here. */
export async function readGithubRepo(cwd: string): Promise<GitReadReply> {
  return { status: 200, body: { repo: await gitService.getGithubRepo(cwd) } };
}
