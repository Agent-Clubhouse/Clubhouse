/**
 * What Clubhouse last wrote over each file it delivers into a worktree
 * (instructions and MCP config), as SHA-256, so the dispose checks can tell an
 * untouched delivery from someone's edit (see clubhouse-owned-files.ts).
 *
 * Kept on disk, so it holds across app restarts, in a private folder of
 * Clubhouse's own data: nothing is written into the worktree. One receipt per
 * worktree, named by the hash of its real path, so every reader that has only
 * the folder finds it. It is bound to that worktree's identity: one made again
 * at the same path does not inherit it.
 *
 * Only a receipt that is genuinely absent counts as "nothing delivered". Any
 * other failure to find, read or write one is thrown, so the dispose checks and
 * a delivery stop rather than carry on without it.
 */
import { createHash } from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { replaceFile } from '../util/atomic-file';
import { getBaseDirPath } from './base-dir';
import { readOnlyWorktreeFile } from './read-only-worktree-file';
import { orIfMissing } from '../util/missing-file';
import { keyedSerialQueue } from '../util/serial-queue';

/** The only files a receipt may name, and how each is compared. */
export const DELIVERED_FILES: ReadonlyMap<string, 'exact' | 'config'> = new Map([
  ['CLAUDE.md', 'exact'],
  ['AGENTS.md', 'exact'],
  ['.github/copilot-instructions.md', 'exact'],
  ['.mcp.json', 'config'],
  ['.github/mcp.json', 'config'],
]);

export interface DeliveredFile {
  /** `exact`: the hash of the file's bytes. `config`: of its JSON without Clubhouse's own live entries. */
  kind: 'exact' | 'config';
  /** Null while a write is under way or after one failed: nothing matches it. */
  sha256: string | null;
  /** Exact bytes and mode of a whole config delivery in a plain agent folder. */
  wholeFile?: WholeFileDelivery;
  /** An unfinished plain config delivery, which can only be completed by its own writer. */
  pending?: string;
}

export interface WholeFileDelivery {
  sha256: string;
  mode: number;
}

const MAX_RECEIPT_BYTES = 16 * 1024;
const POSIX = process.platform !== 'win32';

/** A receipt that is there but can't be trusted, or can't be written. */
export class DeliveredReceiptError extends Error {
  constructor(why: string, file?: string) {
    super(`Clubhouse's record of the files it delivered can't be trusted (${why})${file ? `: ${file}` : ''}`);
    this.name = 'DeliveredReceiptError';
  }
}

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** lstat, or null when there is genuinely nothing there. */
const lstatIfPresent = (file: string) => orIfMissing(fsp.lstat(file, { bigint: true }), null);

const realpathIfPresent = (file: string) => orIfMissing(fsp.realpath(file), null);

/** The worktree's real path and receipt, also for one already removed; null when its parent is gone too. */
async function locate(worktree: string): Promise<{ real: string; file: string } | null> {
  let real = await realpathIfPresent(worktree);
  if (real === null) {
    const parent = await realpathIfPresent(path.dirname(worktree));
    if (parent === null) return null;
    real = path.join(parent, path.basename(worktree));
  }
  return { real, file: path.join(getBaseDirPath(), 'delivered-files', `${sha256(real)}.json`) };
}

/** `v2:<dev>:<ino>:<born>:` of the folder, then what its `.git` is. Anything else in a receipt is damage. */
// Each number as a bigint prints it: no leading zero and no `-0`.
const NUMBER = String.raw`(?:0|-?[1-9]\d*)`;
const PAIR = `${NUMBER}:${NUMBER}`;
const IDENTITY = new RegExp(`^v2:${PAIR}:${NUMBER}:(?:none|dir:${PAIR}|file:[a-f0-9]{64}:${PAIR})$`);
/** The leading parts of an identity that name the folder alone. */
const FOLDER_PARTS = 4;

/** A repository's own `.git` folder by inode; a linked worktree's `.git` file by what it says and the folder it points at. */
async function gitOf(real: string): Promise<string> {
  const entry = path.join(real, '.git');
  const git = await lstatIfPresent(entry);
  if (!git) return 'none';
  if (git.isDirectory()) return `dir:${git.dev}:${git.ino}`;
  if (!git.isFile() || git.size > BigInt(MAX_RECEIPT_BYTES)) throw new DeliveredReceiptError('the folder\'s .git entry is not a git link', entry);
  const text = (await fsp.readFile(entry, 'utf-8')).trim();
  const link = /^gitdir: (.+)/.exec(text)?.[1];
  // A pruned git folder is part of the answer.
  const target = link ? await orIfMissing(fsp.stat(path.resolve(real, link), { bigint: true }), null) : null;
  return `file:${sha256(text)}:${target ? `${target.dev}:${target.ino}` : '0:0'}`;
}

/**
 * Tells this worktree from another made later at the same path: the folder by
 * device and inode, and what its `.git` is. No times that a touch moves. Null
 * when there is no folder there.
 */
async function identityOf(real: string): Promise<string | null> {
  const folder = await lstatIfPresent(real);
  if (!folder) return null;
  // Linux hands a freed inode number straight back, and there alone no program can set a birth time.
  const born = process.platform === 'linux' ? folder.birthtimeNs : BigInt(0);
  return `v2:${folder.dev}:${folder.ino}:${born}:${await gitOf(real)}`;
}

interface Receipt {
  worktree: string;
  files: Map<string, DeliveredFile>;
}

/** An object with exactly these keys. */
function hasShape(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join() === keys.join();
}

const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function isDeliveredDigest(value: unknown): value is string | null {
  return value === null || isDigest(value);
}

function isWholeFileDelivery(value: unknown): value is WholeFileDelivery {
  return hasShape(value, ['mode', 'sha256']) && isDigest(value.sha256)
    && typeof value.mode === 'number' && Number.isInteger(value.mode)
    && value.mode >= 0 && value.mode <= 0o666 && (value.mode & ~0o666) === 0;
}

/** Exactly what saveDeliveredFiles writes; anything else is refused. */
function parseReceipt(bytes: Buffer, file: string): Receipt {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    // telemetry-exempt: rethrown as a receipt error
    throw new DeliveredReceiptError('it does not parse', file);
  }
  if (!hasShape(parsed, ['files', 'version', 'worktree']) || parsed.version !== 1 || typeof parsed.worktree !== 'string' || !IDENTITY.test(parsed.worktree)
    || !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files) || Object.keys(parsed.files).length === 0) {
    throw new DeliveredReceiptError('it has an unknown shape', file);
  }
  const files = new Map<string, DeliveredFile>();
  const plain = parsed.worktree.endsWith(':none');
  for (const [rel, value] of Object.entries(parsed.files)) {
    const kind = DELIVERED_FILES.get(rel);
    if (kind && hasShape(value, ['kind', 'sha256']) && value.kind === kind && isDeliveredDigest(value.sha256)) {
      files.set(rel, { kind, sha256: value.sha256 });
    } else if (kind === 'config' && plain && hasShape(value, ['kind', 'sha256', 'wholeFile'])
      && value.kind === kind && isDigest(value.sha256) && isWholeFileDelivery(value.wholeFile)) {
      files.set(rel, { kind, sha256: value.sha256, wholeFile: value.wholeFile });
    } else if (kind === 'config' && plain && hasShape(value, ['kind', 'pending', 'sha256'])
      && value.kind === kind && value.sha256 === null && typeof value.pending === 'string'
      && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.pending)) {
      files.set(rel, { kind, sha256: null, pending: value.pending });
    } else {
      throw new DeliveredReceiptError('it has an unknown entry', file);
    }
  }
  return { worktree: parsed.worktree, files };
}

/** A real file or folder (never a link) that only this user can reach. */
function isPrivate(stat: { mode: bigint; uid: bigint }): boolean {
  return !POSIX || ((stat.mode & BigInt(0o077)) === BigInt(0) && stat.uid === BigInt(process.getuid!()));
}

/** Whether the receipt folder is there. One others could have written into is refused. */
async function privateFolder(file: string): Promise<boolean> {
  const dir = await lstatIfPresent(path.dirname(file));
  if (!dir) return false;
  if (!dir.isDirectory() || !isPrivate(dir)) throw new DeliveredReceiptError('its folder is not private', path.dirname(file));
  return true;
}

/** The receipt at `file`, or null when there is none. Never through a link, and only from a private folder. */
async function loadReceipt(file: string): Promise<Receipt | null> {
  if (!await privateFolder(file)) return null;
  const before = await lstatIfPresent(file);
  if (!before) return null;
  if (!before.isFile() || !isPrivate(before)) throw new DeliveredReceiptError('it is not a private file', file);
  // Bounded, no-follow, and refused if the file or a folder above it changes while it is read.
  const read = await readOnlyWorktreeFile(path.dirname(path.dirname(file)), `delivered-files/${path.basename(file)}`, MAX_RECEIPT_BYTES, { strictMissing: true });
  const after = await lstatIfPresent(file);
  if (read.state !== 'ok' || !after || after.dev !== before.dev || after.ino !== before.ino) {
    throw new DeliveredReceiptError('it could not be read', file);
  }
  return parseReceipt(read.bytes, file);
}

/** One queue per receipt: every read and change of it takes its turn. */
const queued = keyedSerialQueue();

/** One worktree as it was at one moment: what a delivery or a removal is bound to. */
export interface WorktreeWitness {
  real: string;
  file: string;
  /** Null when the folder was not there. */
  identity: string | null;
}

export async function witnessWorktree(worktree: string): Promise<WorktreeWitness | null> {
  const at = await locate(worktree);
  return at && { ...at, identity: await identityOf(at.real) };
}

/**
 * Throws unless the folder at `worktree` is still the witnessed one. Called just
 * before writing into it or removing it.
 */
export async function assertSameWorktree(
  witness: WorktreeWitness | null,
  worktree: string,
  /** `goneIsFine`: nothing left is nothing to lose. `folderOnly`: git may already have taken its `.git`. */
  options: { goneIsFine?: boolean; folderOnly?: boolean } = {},
): Promise<void> {
  const now = await witnessWorktree(worktree);
  if (options.goneIsFine && !now?.identity) return;
  const of = (at: WorktreeWitness | null) => {
    const identity = at?.identity ?? null;
    return identity && options.folderOnly ? identity.split(':').slice(0, FOLDER_PARTS).join(':') : identity;
  };
  if (of(now) !== of(witness) || (now?.identity && now.real !== witness?.real)) {
    throw new Error(`The agent folder was replaced while Clubhouse was working in it: ${worktree}`);
  }
}

/**
 * What was delivered to this worktree, by worktree-relative path; empty when
 * there is no receipt, or it is an earlier worktree's. Throws when that can't
 * be told.
 */
export async function readDeliveredFiles(worktree: string): Promise<Map<string, DeliveredFile>> {
  const at = await locate(worktree);
  if (!at) return new Map();
  return queued(at.file, async () => {
    const receipt = await loadReceipt(at.file);
    return receipt && receipt.worktree === await identityOf(at.real) ? receipt.files : new Map<string, DeliveredFile>();
  });
}

type DeliveryAttempt = { begin: string } | { finish: string; wholeFile?: WholeFileDelivery };
export type DeliveryUpdate = [rel: string, sha256: string | null, attempt?: DeliveryAttempt];

/**
 * Set the hashes of `entries` (null: unverified) in the witnessed worktree's
 * receipt, keeping its other entries. Return the entries from before the write.
 * A superseded attempt cannot publish proof. Writes nothing, and throws, when
 * the worktree has been replaced or its receipt can't be trusted.
 */
export function saveDeliveredFiles(witness: WorktreeWitness, entries: DeliveryUpdate[]): Promise<ReadonlyMap<string, DeliveredFile>> {
  return queued(witness.file, async () => {
    if (witness.identity === null || await identityOf(witness.real) !== witness.identity) {
      throw new DeliveredReceiptError('the worktree was removed or replaced');
    }
    const dir = path.dirname(witness.file);
    // Creates a missing folder private; an existing one is judged as it is, never tightened and then trusted.
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await privateFolder(witness.file);
    const previous = await loadReceipt(witness.file);
    const prior = previous?.worktree === witness.identity ? previous.files : new Map<string, DeliveredFile>();
    const files = new Map(prior);
    const plain = witness.identity.endsWith(':none');
    let updated = false;
    for (const [rel, hash, attempt] of entries) {
      const kind = DELIVERED_FILES.get(rel);
      if (!kind) continue;
      const entry: DeliveredFile = { kind, sha256: hash };
      if (kind === 'config' && plain && attempt) {
        if ('begin' in attempt) {
          entry.sha256 = null;
          entry.pending = attempt.begin;
        } else {
          if (files.get(rel)?.pending !== attempt.finish) continue;
          if (hash !== null && attempt.wholeFile) entry.wholeFile = attempt.wholeFile;
        }
      }
      files.set(rel, entry);
      updated = true;
    }
    if (updated) {
      await replaceFile(witness.file, JSON.stringify({ version: 1, worktree: witness.identity, files: Object.fromEntries(files) }), 0o600);
    }
    return prior;
  });
}

/**
 * Drop the witnessed worktree's receipt once that worktree is gone. A receipt
 * belonging to another is kept. Never throws; identity binding covers a miss.
 */
export async function forgetDeliveredFiles(witness: WorktreeWitness | null): Promise<void> {
  if (!witness) return;
  try {
    await queued(witness.file, async () => {
      if (await identityOf(witness.real) !== null) return;
      // With no worktree there, a damaged one protects nothing and would block the next.
      const receipt = await loadReceipt(witness.file).catch((): 'damaged' => 'damaged');
      if (receipt && (receipt === 'damaged' || witness.identity === null || receipt.worktree === witness.identity)) {
        await fsp.rm(witness.file, { force: true });
      }
    });
  } catch {
    // telemetry-exempt: a receipt left behind is bound to the removed worktree and matches no other
  }
}
