/** Reads one session config file from a commit, the index or the working tree, refusing what can't be read safely. */
import * as fs from 'fs';
import * as path from 'path';
import { MAX_SESSION_CONFIG_BYTES, SessionConfigRefusalError } from './clubhouse-session-config';

/** Conflict status codes from git porcelain format. */
export const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

/** How a caller runs git in one worktree. */
export interface SessionConfigGit {
  /** The command's output, with every pathspec taken literally. */
  text(args: string[]): Promise<string>;
  /** The raw bytes of a blob within the session config size limit. */
  blob(oid: string): Promise<Buffer>;
  /** Whether `ref` names a commit; an unborn HEAD or a root commit's parent doesn't. */
  hasCommit(ref: string): Promise<boolean>;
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

/**
 * Whether git says the file is gone from the worktree. Reading its path could
 * then follow a link that took its folder's place. A conflict's "deleted by
 * them" doesn't count, because the file can still be there.
 */
export function isGoneFromWorktree(x: string, y: string): boolean {
  return y === 'D' && !CONFLICT_CODES.has(`${x}${y}`);
}

/** Separator-strict path containment check. */
export function withinPath(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  size: string;
  path: string;
}

/** One entry of `git ls-tree -z -l`, or null for text that isn't one. */
export function parseTreeEntry(item: string): TreeEntry | null {
  const match = /^(\d+) (blob|tree|commit) ([0-9a-f]{40,64})\s+(\d+|-)\t([\s\S]+)$/.exec(item);
  return match && { mode: match[1], type: match[2], oid: match[3], size: match[4], path: match[5] };
}

/** Refuses a tree entry that isn't a regular file within the size limit. */
export function assertRegularTreeEntry(entry: TreeEntry): void {
  if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) {
    throw new SessionConfigRefusalError('session_config_unsupported_mode', entry.path);
  }
  const size = Number(entry.size);
  if (!Number.isSafeInteger(size) || size > MAX_SESSION_CONFIG_BYTES) {
    throw new SessionConfigRefusalError('session_config_too_large', entry.path);
  }
}

/** The file at `ref:rel`, or null when `ref` or `rel` does not exist. */
export async function readSessionConfigTreeBlob(git: SessionConfigGit, ref: string, rel: string): Promise<{ mode: string; oid: string; raw: Buffer } | null> {
  let raw: string;
  try {
    raw = await git.text(['ls-tree', '-z', '-l', ref, '--', rel]);
  } catch {
    // A missing revision means absent; anything else fails closed.
    if (!(await git.hasCommit(ref))) return null;
    throw new SessionConfigRefusalError('session_config_git_read_failed', rel);
  }
  const [item] = raw.split('\0').filter(Boolean);
  if (!item) return null;
  const entry = parseTreeEntry(item);
  if (entry?.path !== rel) throw new SessionConfigRefusalError('session_config_unsupported_mode', rel);
  assertRegularTreeEntry(entry);
  try {
    return { mode: entry.mode, oid: entry.oid, raw: await git.blob(entry.oid) };
  } catch {
    throw new SessionConfigRefusalError('session_config_git_read_failed', rel);
  }
}

export interface IndexEntry {
  mode: string;
  oid: string;
  stage: string;
}

/** The index stage entries of `rel`. */
export async function readIndexEntries(git: Pick<SessionConfigGit, 'text'>, rel: string): Promise<IndexEntry[]> {
  const raw = await git.text(['ls-files', '--stage', '-z', '--', rel]);
  const entries: IndexEntry[] = [];
  for (const item of raw.split('\0').filter(Boolean)) {
    const match = /^(\d+) ([0-9a-f]{40,64}) (\d+)\t([\s\S]+)$/.exec(item);
    if (match && match[4] === rel) entries.push({ mode: match[1], oid: match[2], stage: match[3] });
  }
  return entries;
}

/**
 * The `git update-index` options that give an entry the marks in its
 * `git ls-files -v` row. Each needs a command of its own: git takes only the last.
 */
export function indexMarkOptions(row: string): string[] {
  return [...(/^S/i.test(row) ? ['--skip-worktree'] : []), ...(/^[a-z]/.test(row) ? ['--assume-unchanged'] : [])];
}

/** `readIndexEntries`, failing closed when git can't say. */
export async function readSessionConfigIndexEntries(git: SessionConfigGit, rel: string): Promise<IndexEntry[]> {
  try {
    return await readIndexEntries(git, rel);
  } catch {
    throw new SessionConfigRefusalError('session_config_git_read_failed', rel);
  }
}

/**
 * The file at `rel` on disk, or null when it is absent. Refuses symlinks,
 * non-regular files, escapes outside `workRoot`, or >2 MiB files.
 */
export async function readSessionConfigDiskFile(workRoot: string, rel: string): Promise<{ mode: string; raw: Buffer } | null> {
  const full = path.join(workRoot, ...rel.split('/'));
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(full);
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
    const [realRoot, realFull] = await Promise.all([fs.promises.realpath(workRoot), fs.promises.realpath(full)]);
    if (!withinPath(realRoot, realFull)) {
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
    const raw = await fs.promises.readFile(full);
    return { mode: stat.mode & 0o111 ? '100755' : '100644', raw: Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8') };
  } catch {
    throw new SessionConfigRefusalError('session_config_unreadable', rel);
  }
}
