import * as fs from 'fs';
import * as path from 'path';
import type { TelemetryMutationToken } from '../telemetry/mutation-lock';

export interface CommitPrecondition {
  prepare(): Promise<void>;
  check(): void;
  /** Optional caller fence after opening staging and before writing its body. */
  beforeWrite?(): void;
  /** Inspect the closed, flushed staging file before the first rename attempt. */
  staged?(filePath: string): void;
  /** Private exact candidate after atomic rename, never a grant or a retry instruction. */
  atomicCommitted?(body: string): void;
  /** Main-only opt-in. Existing callers retain their ordinary persistence path. */
  telemetryMutation?: TelemetryMutationToken;
  logicalCommit?(commit: () => void): void;
}

/** Persist the new directory entry where directory fsync is supported. */
export function syncRecoveryDirectory(dir: string): void {
  if (process.platform === 'win32') return;
  let handle: number | undefined;
  try {
    handle = fs.openSync(dir, 'r');
    fs.fsyncSync(handle);
  } catch (err) {
    // telemetry-exempt: these filesystems do not implement directory fsync.
    if (!['EINVAL', 'ENOTSUP', 'ENOSYS', 'EBADF'].includes((err as NodeJS.ErrnoException)?.code ?? '')) throw err;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

let tempFileCounter = 0;

// Dot-prefixed siblings stay on the same filesystem and out of ordinary file listings.
export const tempPrefix = (filePath: string): string => path.join(path.dirname(filePath), `.${path.basename(filePath)}.tmp-`);

/** Ownership starts with a successful exclusive create. Pending creates settle to whether they succeeded. */
const liveTempFiles = new Map<string, true | Promise<boolean>>();

/**
 * The temp files beside `filePath` that no save is using: what a crash between
 * the write and the rename left, or a cleanup that failed. Only ordinary files
 * whose whole name is one `replaceFile` makes for `filePath`; never a folder or
 * a link. This run's saves are left out by the files they hold, not by process id.
 *
 * Never rejects: a folder that can't be read, or a matching file that can't be
 * looked at, goes to `unreadable`, and the rest is still returned.
 */
export async function strandedTempFiles(
  filePath: string, unreadable: (path: string, error: unknown) => void,
  options: { configuredFile?: string; capture?: (file: string, stat: fs.Stats) => void } = {},
): Promise<string[]> {
  const prefix = path.basename(tempPrefix(filePath));
  let names: string[];
  try {
    names = await fs.promises.readdir(path.dirname(filePath));
  } catch (err) {
    // telemetry-exempt: handed to the caller, which decides what it means
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') unreadable(path.dirname(filePath), err);
    return [];
  }
  const found: string[] = [];
  for (const name of names.sort()) {
    if (!name.startsWith(prefix) || !/^[1-9]\d*-[1-9]\d*$/.test(name.slice(prefix.length))) continue;
    const file = path.join(path.dirname(filePath), name);
    try {
      const stat = await fs.promises.lstat(file);
      if (!stat.isFile()) continue;
      const configured = options.configuredFile && path.join(path.dirname(options.configuredFile), name);
      if (await liveTempFiles.get(file) || (configured && await liveTempFiles.get(configured))) continue;
      options.capture?.(file, stat);
      found.push(file);
    } catch (err) {
      // telemetry-exempt: handed to the caller, which decides what it means
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') unreadable(file, err);
    }
  }
  return found;
}

function isOrdinaryFile(stat: fs.Stats | undefined, options: CleanupOptions): boolean {
  return !!stat?.isFile() && (!options.requireSingleLink || stat.nlink === 1)
    && (options.expected === undefined || cleanupFileIdentity(stat) === options.expected);
}

const STRANDED_RETRIES = 5;
const STRANDED_RETRY_DELAY_MS = 100;

/**
 * Delete one file `strandedTempFiles` returned. Each try requires the same
 * parent directory, an ordinary file, and no save using or creating it.
 * Retried, since Windows can refuse while a scanner has it open; then throws.
 */
export async function removeStrandedTempFile(file: string): Promise<void> {
  await removeCleanupFile(file, await fs.promises.lstat(path.dirname(file)));
}

export async function verifyCleanupParent(directory: string, parent: fs.Stats): Promise<void> {
  assertCleanupParent(await fs.promises.lstat(directory), parent);
}

function assertCleanupParent(current: fs.Stats, parent: fs.Stats): void {
  if (!current.isDirectory() || current.dev !== parent.dev || current.ino !== parent.ino) {
    throw new Error('Cleanup file parent changed during cleanup.');
  }
}

// An opaque snapshot for comparing a cleanup candidate on every unlink attempt.
type CleanupFileIdentity = string;

export function cleanupFileIdentity(stat: fs.Stats): CleanupFileIdentity {
  return JSON.stringify([stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs]);
}

interface CleanupOptions {
  requireSingleLink?: boolean;
  expected?: CleanupFileIdentity;
  beforeUnlink?: () => void;
  /** Another spelling of the same temp path, used by the configured save. */
  configuredTemp?: string;
}

/**
 * Apply the same cleanup checks to a file found in a previously verified directory.
 * A caller with a configured directory alias can recheck its mapping before each unlink.
 */
export async function removeCleanupFile(file: string, parent: fs.Stats, options: CleanupOptions = {}): Promise<boolean> {
  const directory = path.dirname(file);
  if (!parent.isDirectory()) throw new Error('Cleanup file parent must be a directory.');
  for (let attempt = 0; ; attempt++) {
    let checkingParent = false;
    try {
      let stat: fs.Stats | undefined;
      try {
        stat = await fs.promises.lstat(file);
      } catch (err) {
        // telemetry-exempt: a missing leaf still requires checking the parent.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      checkingParent = true;
      await verifyCleanupParent(directory, parent);
      assertCleanupParent(fs.lstatSync(directory), parent);
      checkingParent = false;
      if (!isOrdinaryFile(stat, options) || !isOrdinaryFile(fs.lstatSync(file, { throwIfNoEntry: false }), options)) return false;
      if (liveTempFiles.has(file) || (options.configuredTemp && liveTempFiles.has(options.configuredTemp))) return false;
      checkingParent = true;
      options.beforeUnlink?.();
      checkingParent = false;
      await fs.promises.unlink(file);
      return true;
    } catch (err) {
      if (checkingParent) throw err;
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      if (attempt >= STRANDED_RETRIES) throw err;
      await renameSleep(STRANDED_RETRY_DELAY_MS);
    }
  }
}

/**
 * Windows can refuse a rename while another process (often a virus scanner or
 * the search indexer) has the file open. Retry with backoff for about 3 seconds.
 */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
export const RENAME_RETRY_DELAYS_MS: readonly number[] = [50, 100, 200, 400, 800, 1500];
const renameWait = new Int32Array(new SharedArrayBuffer(4));
let renameSleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let renameSleepSync: (ms: number) => void = (ms) => { Atomics.wait(renameWait, 0, 0, ms); };

/** Replace the retry sleep for tests; returns a restore function. */
export function _setRenameSleepForTesting(fn: (ms: number) => Promise<void>): () => void {
  const previous = renameSleep;
  renameSleep = fn;
  return () => { renameSleep = previous; };
}

/** Replace the synchronous retry sleep for tests; returns a restore function. */
export function _setRenameSyncSleepForTesting(fn: (ms: number) => void): () => void {
  const previous = renameSleepSync;
  renameSleepSync = fn;
  return () => { renameSleepSync = previous; };
}
function renameRetryDelay(attempt: number, error: unknown, retryCodes: ReadonlySet<string> = RENAME_RETRY_CODES): number | undefined {
  const code = (error as NodeJS.ErrnoException)?.code;
  return process.platform === 'win32' && code && retryCodes.has(code) ? RENAME_RETRY_DELAYS_MS[attempt] : undefined;
}
function renameOverSync(from: string, to: string, renameSync: typeof fs.renameSync = fs.renameSync): void {
  for (let attempt = 0; ; ++attempt) {
    try { renameSync(from, to); return; }
    catch (error) {
      const delay = renameRetryDelay(attempt, error);
      if (delay === undefined) throw error;
      renameSleepSync(delay);
    }
  }
}


type PublicationQueue = <T>(publish: () => Promise<T>) => Promise<T>;

async function renameOver(
  from: string, to: string, precondition?: CommitPrecondition, retryCodes?: ReadonlySet<string>, onRenameFailure?: () => void,
  publicationQueue?: PublicationQueue, onPublished?: () => void,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    if (precondition) await precondition.prepare();
    const publish = async () => {
      precondition?.check();
      try {
        await fs.promises.rename(from, to);
      } catch (err) {
        const delay = renameRetryDelay(attempt, err, retryCodes);
        if (delay === undefined) { onRenameFailure?.(); throw err; }
        return delay;
      }
      onPublished?.();
      return undefined;
    };
    const delay = await (publicationQueue ? publicationQueue(publish) : publish());
    if (delay === undefined) return;
    await renameSleep(delay);
  }
}

/** Standalone publication of an already-staged file uses the same retry policy. */
export { renameOver as renameWithRetry, renameOverSync as renameSyncWithRetry };

/** The target's permission bits, to carry over to its replacement. */
async function existingMode(filePath: string): Promise<number | undefined> {
  try {
    return (await fs.promises.stat(filePath)).mode & 0o777;
  } catch {
    // telemetry-exempt: no file yet, so the new one gets the default permissions
    return undefined;
  }
}

/**
 * Write `body` to a temp file beside `filePath`, flush it to disk, then rename
 * it over `filePath`. The flush keeps a power loss from committing the rename
 * before the data. The replacement gets `mode`, or the old file's permissions.
 */
interface ReplacementHandle {
  writeFile(body: string, encoding: 'utf-8'): void | Promise<void>;
  sync(): void | Promise<void>;
  close(): void | Promise<void>;
}
const REPLACEMENT_OPEN_FLAGS = 'wx';
interface ReplacementIO {
  existingMode(file: string): number | undefined | Promise<number | undefined>;
  open(file: string, mode: number): ReplacementHandle | Promise<ReplacementHandle>;
  chmod(file: string, mode: number): void | Promise<void>;
  rename(from: string, to: string, precondition?: CommitPrecondition, retryCodes?: ReadonlySet<string>, onRenameFailure?: () => void, publicationQueue?: PublicationQueue, onPublished?: () => void): void | Promise<void>;
  remove(file: string): void | Promise<void>;
}
export interface AtomicReplacementOptions {
  /** Persist the directory entry where supported. */
  syncDirectory?: boolean;
  /** Runs immediately after rename, even if a subsequent durability barrier fails. */
  onRenamed?: () => void;
}

/** Async-only, caller-owned fallback for a fully written, flushed and closed candidate. */
export interface ReplaceFileOptions extends AtomicReplacementOptions {
  /** Order the final synchronous check, native rename and publication observers together. */
  publicationQueue?: PublicationQueue;
  /** Optional Windows retry codes; the default remains EPERM/EACCES/EBUSY. */
  retryCodes?: ReadonlySet<string>;
  /**
   * Runs only after a native rename exhausts retries, never for a precondition
   * refusal. recovered: remove staging and return without
   * native-rename observations; retain: preserve staging and rethrow the original
   * rename error; undefined: ordinary cleanup and rethrow. A rejected hook also
   * retains the candidate and preserves the original error.
   */
  onRenameError?: (error: unknown, tempPath: string) => Promise<'recovered' | 'retain' | undefined>;
}

// Both drivers execute this one plan: naming, modes, write/flush/close ordering,
// permissions, rename, directory durability and cleanup cannot diverge.
function* replacementSteps(
  filePath: string, body: string, mode: number | undefined, io: ReplacementIO,
  precondition?: CommitPrecondition, options: ReplaceFileOptions = {},
): Generator<unknown, void, unknown> {
  const tmp = `${tempPrefix(filePath)}${process.pid}-${++tempFileCounter}`;
  const keep = mode ?? (process.platform === 'win32' ? undefined : (yield io.existingMode(filePath)) as number | undefined);
  let created = false;
  let retain = false;
  try {
    if (precondition) { yield precondition.prepare(); precondition.check(); }
    const handle = (yield io.open(tmp, keep ?? 0o666)) as ReplacementHandle;
    created = true;
    liveTempFiles.set(tmp, true);
    try {
      precondition?.beforeWrite?.();
      yield handle.writeFile(body, 'utf-8');
      yield handle.sync();
    } finally { yield handle.close(); }
    // Private credential files are created private and are never chmodded as
    // temporary files. Other stores retain the previous permission-bit behavior.
    if (keep != null && keep !== 0o600 && process.platform !== 'win32') yield io.chmod(tmp, keep);
    precondition?.staged?.(tmp);
    const notifyPublished = () => {
      try { precondition?.atomicCommitted?.(body); } catch { /* telemetry-exempt: a private observer cannot reinterpret an accepted atomic write. */ }
      options.onRenamed?.();
    };
    let renameFailed = false;
    try {
      yield io.rename(tmp, filePath, precondition, options.retryCodes, () => { renameFailed = true; },
        options.publicationQueue, options.publicationQueue ? notifyPublished : undefined);
    } catch (err) {
      if (!renameFailed || !options.onRenameError) throw err;
      let recovery: unknown;
      try { recovery = yield options.onRenameError(err, tmp); }
      catch {
        // telemetry-exempt: preserve complete recovery bytes and the original publication error.
        retain = true;
        throw err;
      }
      if (recovery === 'recovered') {
        yield io.remove(tmp);
        created = false;
        return;
      }
      retain = recovery === 'retain';
      throw err;
    }
    if (!options.publicationQueue) notifyPublished();
    if (options.syncDirectory) syncRecoveryDirectory(path.dirname(filePath));
  } catch (err) {
    if (created && !retain) { try { yield io.remove(tmp); } catch { /* telemetry-exempt: best-effort cleanup of this write's own temporary file */ } }
    throw err;
  } finally {
    liveTempFiles.delete(tmp);
  }
}

const asynchronousReplacementIO: ReplacementIO = {
  existingMode,
  open: (file, mode) => {
    const opening = fs.promises.open(file, REPLACEMENT_OPEN_FLAGS, mode);
    liveTempFiles.set(file, opening.then(() => true, () => false));
    return opening;
  },
  chmod: (file, mode) => fs.promises.chmod(file, mode),
  rename: renameOver,
  remove: (file) => fs.promises.rm(file, { force: true }),
};
const synchronousReplacementIO: ReplacementIO = {
  existingMode: (file) => { try { return fs.statSync(file).mode & 0o777; } catch {
    // telemetry-exempt: no file yet, so the new one gets the default permissions.
    return undefined;
  } },
  open: (file, mode) => {
    const fd = fs.openSync(file, REPLACEMENT_OPEN_FLAGS, mode);
    return { writeFile: (body, encoding) => fs.writeFileSync(fd, body, encoding),
      sync: () => fs.fsyncSync(fd), close: () => fs.closeSync(fd) };
  },
  chmod: (file, mode) => fs.chmodSync(file, mode),
  rename: (from, to) => renameOverSync(from, to),
  remove: (file) => fs.rmSync(file, { force: true }),
};

export async function replaceFile(
  filePath: string, body: string, mode: number | undefined, precondition?: CommitPrecondition, options?: ReplaceFileOptions,
): Promise<void> {
  const steps = replacementSteps(filePath, body, mode, asynchronousReplacementIO, precondition, options);
  let step = steps.next();
  while (!step.done) {
    let result: unknown;
    try { result = await step.value; }
    catch (err) {
      // telemetry-exempt: forward the failure into the replacement plan for cleanup and rethrow.
      step = steps.throw(err); continue;
    }
    step = steps.next(result);
  }
}

/** Same atomic plan, without yielding the main-process trust mutation order. */
export function replaceFileSync(filePath: string, body: string, mode: number | undefined, options?: AtomicReplacementOptions): void {
  const steps = replacementSteps(filePath, body, mode, synchronousReplacementIO, undefined, options);
  let step = steps.next();
  while (!step.done) step = steps.next(step.value);
}
