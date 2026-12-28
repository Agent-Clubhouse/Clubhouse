/**
 * The `<baseDir>/scribe/` folder, safe identifier validation,
 * symlink/junction rejection, and Windows-safe path containment (#4754).
 *
 * Sibling to `dispatcher/` and `dispatcher-chat/` under `getBaseDirPath()`.
 * Helper evals use the same checks for their own folder.
 */

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { getBaseDirPath } from '../base-dir';
import { sameExactFileIdentity, type ExactFileIdentity } from '../../util/exact-file-identity';

export type ScribeDirectoryIdentity = ExactFileIdentity;

/** Strict identifier: alphanumeric start, safe filename characters, max 128 chars, no trailing dot. */
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Windows reserved device names (with or without extension). */
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

/** Root directory for all Scribe data: `<baseDir>/scribe/`. */
export function getScribeRootPath(baseDir?: string): string {
  return path.join(baseDir ?? getBaseDirPath(), 'scribe');
}

/** Validate an identifier for safe cross-platform filesystem use. */
export function validateScribeId(id: string, label = 'id'): string {
  if (typeof id !== 'string' || id.length === 0 || id !== id.trim()) {
    throw new Error(`Invalid ${label}: must be a non-empty trimmed identifier`);
  }
  if (id.includes('\0') || id.includes('/') || id.includes('\\') || id.includes(':')) {
    throw new Error(`Invalid ${label}: contains forbidden path characters`);
  }
  if (id.endsWith('.') || !SAFE_ID_RE.test(id)) {
    throw new Error(`Invalid ${label}: must match safe identifier pattern without trailing dot`);
  }
  if (WINDOWS_RESERVED_NAME_RE.test(id)) {
    throw new Error(`Invalid ${label}: reserved device name is not allowed`);
  }
  return id;
}

/**
 * Pure cross-platform path containment check.
 * Handles Windows drive-letter case insensitivity, backslash separators,
 * cross-drive rejection, and sibling-prefix rejection (`scribe` vs `scribe-other`).
 */
export function isPathContainedIn(
  root: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform,
  pathMod: Pick<typeof path, 'resolve' | 'relative' | 'isAbsolute' | 'sep'> = path,
): boolean {
  const resolvedRoot = pathMod.resolve(root);
  const resolvedCandidate = pathMod.resolve(candidate);
  const normRoot = platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const normCandidate = platform === 'win32' ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  const rel = pathMod.relative(normRoot, normCandidate);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${pathMod.sep}`) || pathMod.isAbsolute(rel)) {
    return false;
  }
  return true;
}

function toDirectoryIdentity(stat: fs.BigIntStats): ScribeDirectoryIdentity {
  if (!sameExactFileIdentity(stat, stat)) {
    return { dev: stat.dev > 0n ? stat.dev : 1n, ino: stat.ino > 0n ? stat.ino : 1n };
  }
  return { dev: stat.dev, ino: stat.ino };
}

async function readDirectoryIdentity(dir: string): Promise<ScribeDirectoryIdentity | undefined> {
  const stat = await fsp.lstat(dir, { bigint: true }).catch((err: NodeJS.ErrnoException): undefined => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
  if (!stat) return undefined;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Scribe storage path is not a private directory (symlink or non-directory): ${path.basename(dir)}`);
  }
  return toDirectoryIdentity(stat);
}

async function tightenPrivateDirMode(dir: string, expected: ScribeDirectoryIdentity): Promise<void> {
  if (process.platform === 'win32') return;
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat({ bigint: true });
    if (!stat.isDirectory() || !sameExactFileIdentity(toDirectoryIdentity(stat), expected)) {
      throw new Error(`Scribe storage directory could not be verified: ${path.basename(dir)}`);
    }
    // telemetry-exempt: permission tightening is best-effort on filesystems without POSIX chmod support.
    await handle.chmod(0o700).catch((): void => undefined);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      throw new Error(`Scribe storage path is not a private directory (symlink or non-directory): ${path.basename(dir)}`);
    }
    if (code === 'ENOENT') {
      throw new Error(`Scribe storage directory could not be verified: ${path.basename(dir)}`);
    }
    throw err;
  } finally {
    await handle?.close().catch((): void => undefined);
  }
}

async function ensurePrivateSingleDir(dir: string): Promise<ScribeDirectoryIdentity> {
  const existing = await readDirectoryIdentity(dir);
  if (existing) return existing;
  try {
    await fsp.mkdir(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const verified = await readDirectoryIdentity(dir);
  if (!verified) {
    throw new Error(`Scribe storage directory could not be verified: ${path.basename(dir)}`);
  }
  await tightenPrivateDirMode(dir, verified);
  return verified;
}

/**
 * Ensures `root` and `targetDir` (contained within `root`) exist with `0o700`
 * permissions and verifies that neither `root`, nor any intermediate component,
 * nor `targetDir` is a symlink/junction, and that realpath containment holds.
 */
export async function ensureContainedPrivateDir(
  root: string,
  targetDir: string,
): Promise<ScribeDirectoryIdentity> {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(targetDir);
  if (!isPathContainedIn(resolvedRoot, resolvedTarget)) {
    throw new Error('Target directory escapes Scribe storage root');
  }

  // Ensure root parent exists, then root itself with 0o700 and no symlink.
  await fsp.mkdir(path.dirname(resolvedRoot), { recursive: true });
  let identity = await ensurePrivateSingleDir(resolvedRoot);

  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel) {
    let cursor = resolvedRoot;
    for (const part of rel.split(path.sep)) {
      if (!part || part === '.') continue;
      if (part === '..') throw new Error('Target directory escapes Scribe storage root');
      cursor = path.join(cursor, part);
      identity = await ensurePrivateSingleDir(cursor);
    }
  }

  const realRoot = await fsp.realpath(resolvedRoot);
  const realTarget = await fsp.realpath(resolvedTarget);
  if (!isPathContainedIn(realRoot, realTarget)) {
    throw new Error('Resolved Scribe directory is not contained within Scribe root');
  }
  return identity;
}

/** Verify an existing directory under `root` without creating it. Returns null if absent. */
export async function verifyExistingContainedDir(
  root: string,
  targetDir: string,
): Promise<ScribeDirectoryIdentity | null> {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(targetDir);
  if (!isPathContainedIn(resolvedRoot, resolvedTarget)) {
    throw new Error('Target directory escapes Scribe storage root');
  }

  const rootId = await readDirectoryIdentity(resolvedRoot);
  if (!rootId) return null;

  let identity = rootId;
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel) {
    let cursor = resolvedRoot;
    for (const part of rel.split(path.sep)) {
      if (!part || part === '.') continue;
      if (part === '..') throw new Error('Target directory escapes Scribe storage root');
      cursor = path.join(cursor, part);
      const next = await readDirectoryIdentity(cursor);
      if (!next) return null;
      identity = next;
    }
  }

  const realRoot = await fsp.realpath(resolvedRoot);
  const realTarget = await fsp.realpath(resolvedTarget);
  if (!isPathContainedIn(realRoot, realTarget)) {
    throw new Error('Resolved Scribe directory is not contained within Scribe root');
  }
  return identity;
}
