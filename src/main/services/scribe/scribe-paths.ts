/**
 * Dedicated `<baseDir>/scribe/` path layout, safe identifier validation,
 * symlink/junction rejection, and Windows-safe path containment (#4754).
 *
 * Sibling to `dispatcher/` and `dispatcher-chat/` under `getBaseDirPath()`.
 * Never uses POSIX path literals and never authorizes deletes outside
 * managed Scribe JSONL segments.
 */

import * as fsp from 'fs/promises';
import * as path from 'path';
import { getBaseDirPath } from '../base-dir';
import { sameExactFileIdentity, type ExactFileIdentity } from '../../util/exact-file-identity';

export type ScribeDirectoryIdentity = ExactFileIdentity;

/** Strict identifier: alphanumeric start, safe filename characters, max 128 chars, no trailing dot. */
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Windows reserved device names (with or without extension). */
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

export const RAW_SEGMENT_NAME_RE = /^events-\d+-\d+\.jsonl$/;
export const EPISODE_SEGMENT_NAME_RE = /^episodes-\d+-\d+\.jsonl$/;

/** Root directory for all Scribe data: `<baseDir>/scribe/`. */
export function getScribeRootPath(baseDir?: string): string {
  return path.join(baseDir ?? getBaseDirPath(), 'scribe');
}

export function getScribeRegistryPath(root: string): string {
  return path.join(root, 'scribes.json');
}

export function getScribeExampleBriefsPath(root: string): string {
  return path.join(root, 'example-briefs.json');
}

export function getScribeActiveJudgeHelpersPath(root: string): string {
  return path.join(root, 'active-judge-helpers.json');
}

export function getScribeRawDir(root: string, scribeId?: string): string {
  return scribeId !== undefined
    ? path.join(root, 'raw', validateScribeId(scribeId, 'scribeId'))
    : path.join(root, 'raw');
}

export function getScribeEpisodesDir(root: string, scribeId?: string): string {
  return scribeId !== undefined
    ? path.join(root, 'episodes', validateScribeId(scribeId, 'scribeId'))
    : path.join(root, 'episodes');
}

export function getScribeFindingsDir(root: string): string {
  return path.join(root, 'findings');
}

export function getScribeFindingsIndexPath(root: string): string {
  return path.join(root, 'findings', 'index.json');
}

export function getScribeFindingPath(root: string, findingId: string): string {
  return path.join(root, 'findings', `${validateScribeId(findingId, 'findingId')}.json`);
}

export function getScribeWorkDir(root: string, scribeId?: string): string {
  return scribeId !== undefined
    ? path.join(root, 'work', validateScribeId(scribeId, 'scribeId'))
    : path.join(root, 'work');
}

/** Validate a scribe or finding identifier for safe cross-platform filesystem use. */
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

async function readDirectoryIdentity(dir: string): Promise<ScribeDirectoryIdentity | undefined> {
  const stat = await fsp.lstat(dir, { bigint: true }).catch((err: NodeJS.ErrnoException): undefined => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
  if (!stat) return undefined;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Scribe storage path is not a private directory (symlink or non-directory): ${path.basename(dir)}`);
  }
  if (!sameExactFileIdentity(stat, stat)) {
    return { dev: stat.dev > 0n ? stat.dev : 1n, ino: stat.ino > 0n ? stat.ino : 1n };
  }
  return { dev: stat.dev, ino: stat.ino };
}

async function ensurePrivateSingleDir(dir: string): Promise<ScribeDirectoryIdentity> {
  const existing = await readDirectoryIdentity(dir);
  if (existing) return existing;
  await fsp.mkdir(dir, { mode: 0o700 });
  if (process.platform !== 'win32') {
    await fsp.chmod(dir, 0o700).catch(() => {});
  }
  const created = await readDirectoryIdentity(dir);
  if (!created) {
    throw new Error(`Scribe storage directory could not be verified: ${path.basename(dir)}`);
  }
  return created;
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

/**
 * Strict delete guard: only allows deleting a regular, non-symlink JSONL
 * segment file inside `<root>/raw/<scribeId>/` or `<root>/episodes/<scribeId>/`.
 * Findings, `scribes.json`, `work/`, stray files, symlinks, and any path
 * outside `<baseDir>/scribe/` are always rejected.
 */
export async function assertSafeScribeDeletePath(
  root: string,
  targetFile: string,
  tier: 'raw' | 'episodes',
): Promise<void> {
  const resolvedRoot = path.resolve(root);
  const tierRoot = path.join(resolvedRoot, tier);
  const resolvedTarget = path.resolve(targetFile);

  if (!isPathContainedIn(tierRoot, resolvedTarget)) {
    throw new Error('Refusing to delete file outside Scribe tier directory');
  }

  const rel = path.relative(tierRoot, resolvedTarget);
  const parts = rel.split(path.sep).filter(Boolean);
  if (parts.length !== 2) {
    throw new Error('Refusing to delete file that is not a managed Scribe segment');
  }
  const [scribeId, fileName] = parts;
  validateScribeId(scribeId, 'scribeId');

  const segmentRe = tier === 'raw' ? RAW_SEGMENT_NAME_RE : EPISODE_SEGMENT_NAME_RE;
  if (!segmentRe.test(fileName)) {
    throw new Error('Refusing to delete non-segment file inside Scribe storage');
  }

  const parentDir = path.dirname(resolvedTarget);
  const verifiedParent = await verifyExistingContainedDir(resolvedRoot, parentDir);
  if (!verifiedParent) {
    throw new Error('Scribe segment directory does not exist or failed containment verification');
  }

  const stat = await fsp.lstat(resolvedTarget);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Refusing to delete symlink or non-regular file inside Scribe storage');
  }

  const realTierRoot = await fsp.realpath(tierRoot);
  const realParent = await fsp.realpath(parentDir);
  if (!isPathContainedIn(realTierRoot, realParent)) {
    throw new Error('Resolved segment parent escapes Scribe tier root');
  }
}
