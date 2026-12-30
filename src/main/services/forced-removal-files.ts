/**
 * A local filesystem witness for one reviewed forced removal. Capture it before the checkout is read,
 * report what was read, and assert it just before submission. It runs no Git and writes nothing.
 *
 * It covers the listed names, their ancestors, everything under a listed directory and the index.
 * A directory with no listed name under it is not looked inside.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sameExactFileIdentity } from '../util/exact-file-identity';
import { fillBufferSync } from '../util/fill-buffer';
import { FolderInspectionRefusal } from './agent-errors';
import { WORKTREE_CHANGED } from './agent-folder-review';

const MAX_ENTRIES = 32_768;
/** Applies to the sampled files together, and separately to the index. */
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_NAME_LENGTH = 4096;
/** For the capture, and again for each assertion. */
const MAX_MILLISECONDS = 10_000;

export interface ForcedRemovalFiles {
  assertCurrent(): void;
  sampled(relative: string, content: Buffer | string | null): void;
}

type Stat = fs.BigIntStats;

// Native errors and names can carry private paths, so only this refusal leaves the module.
const refusal = () => new FolderInspectionRefusal(WORKTREE_CHANGED);
function refuse(): never {
  throw refusal();
}

const stat = (file: string): Stat | undefined => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const digest = (content: Buffer | string) => createHash('sha256').update(content).digest('hex');

/** `null` records that nothing was there. */
function unchanged(now: Stat | undefined, before: Stat | null): boolean {
  if (!before) return !now;
  return !!now && sameExactFileIdentity(now, before) && now.mode === before.mode && now.nlink === before.nlink
    && now.size === before.size && now.birthtimeNs === before.birthtimeNs
    && now.mtimeNs === before.mtimeNs && now.ctimeNs === before.ctimeNs;
}

/** Read a file without following a link, only while it is still the one pinned. */
function readPinned(file: string, expected: Stat): Buffer {
  if (!expected.isFile() || expected.size > BigInt(MAX_BYTES)) refuse();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!unchanged(fs.fstatSync(fd, { bigint: true }), expected)) refuse();
    const bytes = Buffer.alloc(Number(expected.size) + 1);
    const size = fillBufferSync(fd, bytes);
    if (BigInt(size) !== expected.size || !unchanged(fs.fstatSync(fd, { bigint: true }), expected)
      || !unchanged(stat(file), expected)) refuse();
    return bytes.subarray(0, size);
  } finally {
    fs.closeSync(fd);
  }
}

// A replacement character means the real name could not be decoded and would look absent.
const validSegment = (name: string) => !!name && name !== '.' && name !== '..'
  && !name.includes('\\') && !name.includes('\0') && !name.includes('\uFFFD') && Buffer.from(name).toString() === name;

function listedSegments(name: string): string[] {
  if (name.length > MAX_NAME_LENGTH) refuse();
  const segments = name.split('/');
  if (!segments.every(segment => validSegment(segment) && segment.toLowerCase() !== '.git')) refuse();
  return segments;
}

async function capture(cwd: string, indexPath: string, paths: readonly string[]): Promise<ForcedRemovalFiles> {
  const until = Date.now() + MAX_MILLISECONDS;
  if (![cwd, indexPath].every(file => path.isAbsolute(file) && path.resolve(file) === file) || paths.length > MAX_ENTRIES) refuse();
  // Only the selected root may be an alias. Where it leads is held below.
  const alias = stat(cwd) ?? refuse();
  const root = fs.realpathSync.native(cwd);
  const lock = `${indexPath}.lock`;
  const indexFolder = fs.realpathSync.native(path.dirname(indexPath));
  if (stat(lock)) refuse();
  const index = stat(indexPath) ?? refuse();
  const indexDigest = digest(readPinned(indexPath, index));

  const entries = new Map<string, Stat | null>();
  const at = (relative: string) => relative ? path.join(root, ...relative.split('/')) : root;
  const pin = async (relative: string): Promise<Stat | null> => {
    const known = entries.get(relative);
    if (known !== undefined) return known;
    if (entries.size >= MAX_ENTRIES || Date.now() > until) refuse();
    // Let the main process serve other work during a large capture.
    if (entries.size % 256 === 255) await new Promise(resolve => setImmediate(resolve));
    const found = stat(at(relative)) ?? null;
    if (found && (!sameExactFileIdentity(found, found)
      || !(found.isFile() || found.isDirectory() || found.isSymbolicLink()))) refuse();
    entries.set(relative, found);
    return found;
  };

  if (!(await pin(''))?.isDirectory()) refuse();
  const folders = new Set<string>();
  for (const name of paths) {
    const segments = listedSegments(name);
    for (let depth = 1; depth <= segments.length; depth++) {
      const found = await pin(segments.slice(0, depth).join('/'));
      if (!found) {
        // Proven absent at the first missing component; the listed name is held too.
        await pin(name);
        break;
      }
      if (depth === segments.length) {
        if (found.isDirectory()) folders.add(name);
      } else if (!found.isDirectory()) refuse();
    }
  }
  // A forced removal takes everything under a listed directory, listed or not.
  // The set also visits the directories added while it is being walked.
  for (const folder of folders) {
    const stream = fs.opendirSync(at(folder));
    try {
      for (let entry = stream.readSync(); entry; entry = stream.readSync()) {
        if (!validSegment(entry.name)) refuse();
        const child = `${folder}/${entry.name}`;
        const found = await pin(child) ?? refuse();
        if (found.isDirectory()) folders.add(child);
      }
    } finally {
      stream.closeSync();
    }
  }

  const samples = new Map<string, string>();
  let sampledBytes = 0;
  let failed = false;
  // One failure retires the witness, even if the caller handled the error.
  const guard = (check: () => void) => {
    try {
      if (failed) refuse();
      check();
    } catch {
      // telemetry-exempt: the fixed refusal blocks the removal and reaches the reviewer.
      failed = true;
      throw refusal();
    }
  };

  return {
    sampled(relative, content) {
      guard(() => {
        const held = entries.get(relative);
        if (content === null) {
          if (held !== null) refuse();
          return;
        }
        if (typeof content === 'string' ? !held?.isSymbolicLink()
          : !held?.isFile() || held.size !== BigInt(content.length)) refuse();
        const found = digest(content);
        const earlier = samples.get(relative);
        if (earlier === undefined) sampledBytes += content.length;
        if ((earlier !== undefined && earlier !== found) || sampledBytes > MAX_BYTES) refuse();
        samples.set(relative, found);
      });
    },
    assertCurrent() {
      guard(() => {
        const deadline = Date.now() + MAX_MILLISECONDS;
        const inTime = () => { if (Date.now() > deadline) refuse(); };
        // Contents first: the metadata sweep then covers anything that moved while they were read.
        for (const [relative, sample] of samples) {
          inTime();
          const held = entries.get(relative) ?? refuse();
          const now = held.isSymbolicLink() ? fs.readlinkSync(at(relative)) : readPinned(at(relative), held);
          if (digest(now) !== sample) refuse();
        }
        if (digest(readPinned(indexPath, index)) !== indexDigest) refuse();
        for (const [relative, held] of entries) {
          inTime();
          if (!unchanged(stat(at(relative)), held)) refuse();
        }
        if (!unchanged(stat(cwd), alias) || fs.realpathSync.native(cwd) !== root
          || fs.realpathSync.native(path.dirname(indexPath)) !== indexFolder
          || !unchanged(stat(indexPath), index) || stat(lock)) refuse();
      });
    },
  };
}

/**
 * `paths` are slash-separated names from Git, relative to `cwd`; they need not exist.
 * Every failure, here and on the returned witness, is the same fixed refusal.
 */
export async function captureForcedRemovalFiles(cwd: string, indexPath: string, paths: readonly string[]): Promise<ForcedRemovalFiles> {
  try {
    return await capture(cwd, indexPath, paths);
  } catch {
    // telemetry-exempt: the fixed refusal blocks the removal and reaches the reviewer.
    throw refusal();
  }
}
