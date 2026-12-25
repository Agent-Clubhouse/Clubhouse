/** Config files Clubhouse writes for a session, as git sees them: only what a person changed in one counts as a change. */
import * as fs from 'fs';
import * as path from 'path';
import {
  filterSessionConfigSide, filterSessionConfigSideOrThrow, isSessionConfigPath, MAX_SESSION_CONFIG_BYTES, reconcileSessionConfigDiffOrThrow,
  SessionConfigRefusalError,
} from './clubhouse-session-config';
import { gitExec, readBlobBytes } from './git-exec';
import { sessionGit } from './git-repo';
import {
  CONFLICT_CODES, isGoneFromWorktree, parseTreeEntry, readSessionConfigDiskFile, readSessionConfigIndexEntries, readSessionConfigTreeBlob,
} from './session-config-git';

export const touchesSessionConfig = (filePath: string, origPath?: string): boolean =>
  isSessionConfigPath(filePath) || (origPath !== undefined && isSessionConfigPath(origPath));

/**
 * A config file in a commit, the index or the worktree. A link there holds no
 * config of its own: `link` is the path it leads to, and `raw` is null.
 */
export interface SessionConfigSide {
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
export async function readSessionConfigTreeSide(gitCwd: string, ref: string, repoRel: string): Promise<(SessionConfigSide & { mode: string; oid: string }) | null> {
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
export function reconcileSessionConfigSides(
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

export async function readSessionConfigWorkingBlob(workRoot: string, repoRel: string): Promise<Buffer | null> {
  return (await readSessionConfigDiskFile(workRoot, repoRel))?.raw ?? null;
}

/** The config file at `rel` in the index or the worktree. `configPath` is the name it had before a rename. */
export async function readSessionConfigSide(topRoot: string, rel: string, from: 'index' | 'worktree', configPath = rel): Promise<SessionConfigSide> {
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
export async function isBehindFolderLink(topRoot: string, rel: string): Promise<boolean> {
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
export async function classifyStatusSessionConfigRow(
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
  const differs = (side: SessionConfigSide | null) => reconcileSessionConfigSides(rel, head, side).changed;
  // Both sides are read even when the first differs: either may refuse.
  const staged = x !== ' ' && x !== '?' && differs(await readSessionConfigSide(topRoot, rel, 'index'));
  const edited = y !== ' ' && differs(isGoneFromWorktree(x, y) ? null : await readSessionConfigSide(topRoot, rel, 'worktree'));
  // A link that moved leads to the same path, so only its name tells.
  return staged || edited || (origRel !== undefined && typeof head?.link === 'string');
}
