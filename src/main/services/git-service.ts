import { execFile as nodeExecFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { GitLogEntry, GitOpResult, GitCommitDetail, GitCommitFileEntry, GitNumstatEntry } from '../../shared/types';
import type { ChangedFile } from '../../shared/chat-checkpoints';
import type { BranchChanges, BranchFilePatch, BranchFileStatus, PullRequestInfo } from '../../shared/git-branch';
import { getShellEnvironment } from '../util/shell';
import { type GitOp } from '../../shared/telemetry/attributes';
import { readOnlyTextDiff } from '../../shared/read-only-diff';
import {
  MAX_SESSION_CONFIG_BYTES, SessionConfigRefusalError, filterSessionConfigSideOrThrow, isSessionConfigPath, reconcileSessionConfigDiffOrThrow,
} from './clubhouse-session-config';
import { parseStatusZ, withinPath } from './session-config-git';
import { matchesPathPrefix, normalizeGitRelPath, pathScopeArgs, validateBaseRef, validateCommitHash, validateFilePath } from './git-arguments';
import { branchInFlight, gitExec, gitOp, NUMSTAT_MAX_BUFFER, refused, run, runResultDetailed, tryGitExec } from './git-exec';
import { resolveRepoTopRoot } from './git-repo';
import {
  classifyStatusSessionConfigRow, isBehindFolderLink, readSessionConfigSide, readSessionConfigTreeSide, readSessionConfigWorkingBlob,
  reconcileSessionConfigSides, touchesSessionConfig,
} from './git-session-config';
import { resolvePushRemote } from './git-remotes';
import { parseLogLines } from './git-status';

export { checkout, commit, discardFile, stage, stageAll, stash, stashPop, unstage, unstageAll } from './git-changes';
export { pull, push, pushUpstream, resolvePushRemote } from './git-remotes';
export { getGitInfo } from './git-status';

export { invalidateGitQueryCache } from './git-exec';
export { findGitCommonDir, getCheckedOutBranch, getCurrentBranch, getDefaultBranch, getHeadSha, getOriginUrl, isInsideGitRepo, listWorktrees, probeRepoTopLevel, readBlobRaw, readIndexEntries, readTreeEntry, readWorkTreeBranch, resolveCommitSha, resolveTreeCommit, stripUrlCredentials } from './git-repo';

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

// ── Run diff stats (headless run monitor, #2033) ───────────────────────────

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
    if (!href) return refused('That page isn\u2019t this repository\u2019s pull request on GitHub.');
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
