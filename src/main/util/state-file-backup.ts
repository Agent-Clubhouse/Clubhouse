import * as fs from 'fs';
import { replaceFile, replaceFileSync, renameWithRetry, renameSyncWithRetry } from './atomic-file';
import type { AtomicReplacementOptions, CommitPrecondition, ReplaceFileOptions } from './atomic-file';
import { errorText } from '../../shared/error-text';

/** Errors stay with their file: callers decide what to log, repair, or block. */
export type StateFileRead<T> =
  | { state: 'good'; value: T; raw: string }
  | { state: 'missing'; error: unknown }
  | { state: 'corrupt' | 'io-failed'; error: unknown };

export interface StateFileReader<T> {
  parse(raw: string): T;
  /** For stores with existing retries or a different definition of absence. */
  isMissing?(error: unknown): boolean;
}
export interface StateFileReaderSync<T> extends StateFileReader<T> { read?(file: string): string }
export interface StateFileReaderAsync<T> extends StateFileReader<T> { read?(file: string): Promise<string> }

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
function readFailure<T>(error: unknown, reader: StateFileReader<T>): StateFileRead<T> {
  return { state: (reader.isMissing ?? isMissing)(error) ? 'missing' : 'io-failed', error };
}
function parseState<T>(raw: string, reader: StateFileReader<T>): StateFileRead<T> {
  try { return { state: 'good', value: reader.parse(raw), raw }; }
  catch (error) {
    // telemetry-exempt: return the parse failure to the store's recovery/reporting policy.
    return { state: 'corrupt', error };
  }
}

export function readStateFileSync<T>(file: string, reader: StateFileReaderSync<T>): StateFileRead<T> {
  let raw: string;
  try { raw = reader.read ? reader.read(file) : fs.readFileSync(file, 'utf-8'); }
  catch (error) {
    // telemetry-exempt: absence and IO errors are returned distinctly for caller reporting.
    return readFailure(error, reader);
  }
  return parseState(raw, reader);
}

export async function readStateFile<T>(file: string, reader: StateFileReaderAsync<T>): Promise<StateFileRead<T>> {
  let raw: string;
  try { raw = reader.read ? await reader.read(file) : await fs.promises.readFile(file, 'utf-8'); }
  catch (error) {
    // telemetry-exempt: absence and IO errors are returned distinctly for caller reporting.
    return readFailure(error, reader);
  }
  return parseState(raw, reader);
}

export interface StateFileFallback<T> {
  primary: StateFileRead<T>;
  /** Undefined when the primary was good or caller policy refused fallback. */
  backup?: StateFileRead<T>;
}
interface FallbackOptions<T, R extends StateFileReader<T>> {
  backupPath: string;
  primary: R;
  /** May be stricter than the primary reader for legacy stores. */
  backup?: R;
  shouldFallback?(primary: StateFileRead<T>): boolean;
}

/** Read-only: never repairs, quarantines, or silently treats damaged files as absent. */
export function readStateFileWithBackupSync<T>(file: string, options: FallbackOptions<T, StateFileReaderSync<T>>): StateFileFallback<T> {
  const primary = readStateFileSync(file, options.primary);
  return { primary, backup: primary.state !== 'good' && (options.shouldFallback?.(primary) ?? true)
    ? readStateFileSync(options.backupPath, options.backup ?? options.primary) : undefined };
}

export async function readStateFileWithBackup<T>(file: string, options: FallbackOptions<T, StateFileReaderAsync<T>>): Promise<StateFileFallback<T>> {
  const primary = await readStateFile(file, options.primary);
  return { primary, backup: primary.state !== 'good' && (options.shouldFallback?.(primary) ?? true)
    ? await readStateFile(options.backupPath, options.backup ?? options.primary) : undefined };
}

export type StateFileBackupPreparation =
  /** Only validated primary bytes can replace a last-good backup. */
  | { kind: 'last-good'; parse(raw: string): unknown }
  /** Caller-owned snapshot or trust-invalidation marker; no implicit rotation. */
  | { kind: 'body'; body: string }
  /** Recovery, explicit restore, or a store that separately refreshes its backup. */
  | { kind: 'preserve' };

interface StateFileWriteOptions {
  backupPath: string;
  backup: StateFileBackupPreparation;
  mode?: number;
  backupMode?: number;
  options?: AtomicReplacementOptions;
  backupOptions?: AtomicReplacementOptions;
  /** Runs after backup publication and its requested durability barrier succeed. */
  onBackupWritten?(): void;
}
export interface StateFileWriteAsyncOptions extends Omit<StateFileWriteOptions, 'options' | 'backupOptions'> {
  precondition?: CommitPrecondition;
  /** Defaults to precondition so backup writes cannot escape the caller's fence. */
  backupPrecondition?: CommitPrecondition;
  options?: ReplaceFileOptions;
  backupOptions?: ReplaceFileOptions;
}

/**
 * Commit the backup BEFORE the primary. A backup failure stops publication; a
 * failed primary leaves the completed backup intact. Corrupt/missing primary
 * bytes never rotate over an existing backup. Callers serialize store writes.
 * Mode and atomic commit/durability hooks are carried through independently.
 */
export function writeStateFileWithBackupSync(file: string, body: string, options: StateFileWriteOptions): void {
  let backupBody: string | undefined;
  let backupMode = options.backupMode ?? options.mode;
  if (options.backup.kind === 'body') backupBody = options.backup.body;
  else if (options.backup.kind === 'last-good') {
    const primary = readStateFileSync(file, options.backup);
    if (primary.state === 'good') {
      backupBody = primary.raw;
      backupMode ??= fs.statSync(file).mode & 0o777;
    } else if (primary.state === 'io-failed') throw primary.error;
  }
  if (backupBody !== undefined) {
    replaceFileSync(options.backupPath, backupBody, backupMode, options.backupOptions);
    options.onBackupWritten?.();
  }
  replaceFileSync(file, body, options.mode, options.options);
}

export async function writeStateFileWithBackup(file: string, body: string, options: StateFileWriteAsyncOptions): Promise<void> {
  let backupBody: string | undefined;
  let backupMode = options.backupMode ?? options.mode;
  if (options.backup.kind === 'body') backupBody = options.backup.body;
  else if (options.backup.kind === 'last-good') {
    const primary = await readStateFile(file, options.backup);
    if (primary.state === 'good') {
      backupBody = primary.raw;
      backupMode ??= (await fs.promises.stat(file)).mode & 0o777;
    } else if (primary.state === 'io-failed') throw primary.error;
  }
  if (backupBody !== undefined) {
    await replaceFile(options.backupPath, backupBody, backupMode, options.backupPrecondition ?? options.precondition, options.backupOptions);
    options.onBackupWritten?.();
  }
  await replaceFile(file, body, options.mode, options.precondition, options.options);
}

export interface StateFileSetAsideOptions {
  /** Attempt 0 is the exact legacy name; subsequent attempts must choose other names. */
  setAsidePath(attempt: number): string;
  maxAttempts?: number;
}

/**
 * Reserve a destination exclusively, close its handle, then use atomic-file's
 * Windows-aware move. Existing copies (including dangling symlinks) are never
 * replaced. The caller owns serialization of the source and its directory.
 * A failed move removes only this operation's reservation and propagates.
 */
export function setAsideStateFileSync(file: string, options: StateFileSetAsideOptions): string {
  for (let attempt = 0; attempt < (options.maxAttempts ?? 100); attempt++) {
    const target = options.setAsidePath(attempt);
    if (target === file) throw new Error('Set-aside path must differ from the primary');
    let handle: number;
    try { handle = fs.openSync(target, 'wx', 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
      throw error;
    }
    try {
      fs.closeSync(handle);
      renameSyncWithRetry(file, target);
    } catch (error) {
      try { fs.unlinkSync(target); } catch {
        // telemetry-exempt: best-effort reservation cleanup; preserve the original move error.
      }
      throw error;
    }
    return target;
  }
  throw new Error('Too many recovery copies');
}

export async function setAsideStateFile(file: string, options: StateFileSetAsideOptions): Promise<string> {
  for (let attempt = 0; attempt < (options.maxAttempts ?? 100); attempt++) {
    const target = options.setAsidePath(attempt);
    if (target === file) throw new Error('Set-aside path must differ from the primary');
    let handle: fs.promises.FileHandle;
    try { handle = await fs.promises.open(target, 'wx', 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
      throw error;
    }
    try {
      await handle.close();
      await renameWithRetry(file, target);
    } catch (error) {
      try { await fs.promises.unlink(target); } catch {
        // telemetry-exempt: best-effort reservation cleanup; preserve the original move error.
      }
      throw error;
    }
    return target;
  }
  throw new Error('Too many recovery copies');
}

/** What a store reports, each with the error, when its file can't be used. */
export interface StateFileProblems { unreadable: string; damaged: string; notSetAside: string }

/**
 * Read a store that starts empty when its file is missing or damaged. A damaged
 * file is set aside first. Null while the file can't be read or set aside: the
 * caller must not save over it.
 */
export function openStateFileSync<T>(
  file: string, parse: (raw: string) => T, problems: StateFileProblems, warn: (message: string, error: string) => void,
): { saved?: T } | null {
  const read = readStateFileSync(file, { parse });
  if (read.state === 'good') return { saved: read.value };
  if (read.state === 'missing') return {};
  if (read.state === 'io-failed') {
    warn(problems.unreadable, errorText(read.error));
    return null;
  }
  warn(problems.damaged, errorText(read.error));
  try {
    setAsideStateFileSync(file, { setAsidePath: (attempt) => `${file}.corrupt-${Date.now()}-${attempt}` });
    return {};
  } catch (error) {
    // telemetry-exempt: reported by the caller; the damaged file stays where it is and is not saved over
    warn(problems.notSetAside, errorText(error));
    return null;
  }
}
