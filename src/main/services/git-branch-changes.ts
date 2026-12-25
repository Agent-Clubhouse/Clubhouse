/** What a branch changed since it left its base: files, line counts, commits and patches. */
import * as fs from 'fs';
import * as path from 'path';
import type { ChangedFile } from '../../shared/chat-checkpoints';
import type { BranchChanges, BranchFilePatch, BranchFileStatus } from '../../shared/git-branch';
import { readOnlyTextDiff } from '../../shared/read-only-diff';
import type { GitOp } from '../../shared/telemetry/attributes';
import { GitLogEntry, GitNumstatEntry } from '../../shared/types';
import {
  filterSessionConfigSideOrThrow, isSessionConfigPath, MAX_SESSION_CONFIG_BYTES, reconcileSessionConfigDiffOrThrow, SessionConfigRefusalError,
} from './clubhouse-session-config';
import { matchesPathPrefix, normalizeGitRelPath, pathScopeArgs, validateBaseRef, validateFilePath } from './git-arguments';
import { branchInFlight, gitExec, NUMSTAT_MAX_BUFFER, tryGitExec } from './git-exec';
import { nameStatusRecords } from './git-history';
import {
  classifyStatusSessionConfigRow, isBehindFolderLink, readSessionConfigSide, readSessionConfigTreeSide, readSessionConfigWorkingBlob,
  reconcileSessionConfigSides, touchesSessionConfig,
} from './git-session-config';
import { parseStatusZ } from './session-config-git';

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
