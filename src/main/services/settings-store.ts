import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { persist } from '../telemetry/persist';
import { registerPersistBarrier } from './persist-barrier';
import { remoteManagementPrecondition } from './remote-management-authority';
import { replaceFile, syncRecoveryDirectory, tempPrefix } from '../util/atomic-file';
import type { CommitPrecondition as SettingsCommitPrecondition, ReplaceFileOptions } from '../util/atomic-file';
import { fillBuffer, fillBufferSync } from '../util/fill-buffer';
import { serialQueue } from '../util/serial-queue';
export { replaceFile, replaceFileSync } from '../util/atomic-file';
export type { AtomicReplacementOptions, CommitPrecondition as SettingsCommitPrecondition } from '../util/atomic-file';

export interface LoadedSettingsSnapshot<T> {
  readonly value: Readonly<T>;
  /** The source before default merging/migration; unreadable must not become verified defaults. */
  readonly primary: PeekedSettings;
  readonly origin: 'loaded' | 'accepted-save';
  readonly observedAt: number;
}

export interface SettingsStore<T> {
  get(): T;
  /** Cache state only: no IO, initialization, value access or extra raw snapshot retention. */
  hasLoaded?(): boolean;
  /** Inspect an already established, explicitly opted-in metadata cache only. Never load, migrate, recover or write. */
  peekLoaded?(): LoadedSettingsSnapshot<T> | undefined;
  save(settings: T, precondition?: SettingsCommitPrecondition): Promise<void>;
  /** Sequential read-modify-write: reads the current value, applies `fn`, saves, and returns the updated value. */
  update(fn: (current: T) => T, precondition?: SettingsCommitPrecondition): Promise<T>;
  /** Opt-in metadata patch: preserve stored text, using the same write queue and normalized read cache. */
  updateStoredText?(fn: (text: string) => string, precondition?: SettingsCommitPrecondition): Promise<T>;
  /** The stored text was found unreadable after load: copy it aside before the next write replaces it. */
  preserveUnreadableBeforeWrite?(): void;
}


const settingsStoreResetters = new Set<() => void>();

/** What a store tells the audit: its top-level keys, for it to decide what to keep. */
export interface SettingsStoreAuditEvent {
  key: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  /** Keys whose values are fit to keep, besides booleans. */
  keys?: readonly string[];
  /** Keys with a record of their own, or that aren't settings. */
  ignore?: readonly string[];
}

let storeAuditor: ((event: SettingsStoreAuditEvent) => Promise<void> | void) | null = null;

/** Set by settings-audit, not imported: this module is below the logger, which the audit needs. */
export function setSettingsStoreAuditor(auditor: typeof storeAuditor): void {
  storeAuditor = auditor;
}

/** For a settings file a person's choices live in: its audit key, and what else it may say. */
export interface SettingsStoreAudit<T = unknown> {
  key: string;
  keys?: readonly string[];
  ignore?: readonly string[];
  /** Select the fields to compare in the context of this write. */
  project?: (before: T, after: T) => Pick<SettingsStoreAuditEvent, 'before' | 'after' | 'keys'>;
}

function cloneSettings<T>(settings: T): T {
  if (typeof globalThis.structuredClone === 'function') {
    return globalThis.structuredClone(settings);
  }
  return JSON.parse(JSON.stringify(settings)) as T;
}

/**
 * Resets all in-memory settings caches.
 *
 * This is only intended for unit tests that exercise module-level singleton
 * stores across multiple test cases.
 */
export function resetAllSettingsStoresForTests(): void {
  for (const reset of settingsStoreResetters) {
    reset();
  }
}

export type PeekedSettings = Record<string, unknown> | 'missing' | 'unreadable';

/** Opt-in bound for passive display readers; ordinary startup callers retain their existing read. */
export interface SettingsPeekOptions { maxBytes: number }
const MAX_SETTINGS_PEEK_BYTES = 1024 * 1024;
const validPeekLimit = (limit: number, maximum = MAX_SETTINGS_PEEK_BYTES) => Number.isSafeInteger(limit) && limit > 0 && limit <= maximum;
const samePeekFile = (a: fs.BigIntStats, b: fs.BigIntStats) => a.dev === b.dev && a.ino === b.ino
  && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const decodePeek = (bytes: Buffer): PeekedSettings => parsePeeked(new TextDecoder('utf-8', { fatal: true }).decode(bytes));

function readErrorKind(err: unknown): 'missing' | 'unreadable' {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unreadable';
}

function parsePeeked(raw: string): Record<string, unknown> | 'unreadable' {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : 'unreadable';
  } catch {
    // telemetry-exempt: the caller reports the source as uncertain
    return 'unreadable';
  }
}

/**
 * What a settings file holds right now, before any defaults are merged in, for
 * telling a saved value from an absent one (#2653). Reads and nothing else: no
 * cache, no recovery. A save still queued shows on the next read.
 */
export async function peekStoredSettings(filename: string, options?: SettingsPeekOptions): Promise<PeekedSettings> {
  if (options) return boundedSettingsPeek(filename, options.maxBytes);
  let raw: string;
  try {
    raw = await fs.promises.readFile(path.join(app.getPath('userData'), filename), 'utf-8');
  } catch (err) {
    // telemetry-exempt: the caller reports the source as uncertain
    return readErrorKind(err);
  }
  return parsePeeked(raw);
}

/** `peekStoredSettings` for a decision that can't wait: the startup path, or a telemetry gate. */
export function peekStoredSettingsSync(filename: string, options?: SettingsPeekOptions): PeekedSettings {
  if (options) return boundedSettingsPeekSync(filename, options.maxBytes);
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(app.getPath('userData'), filename), 'utf-8');
  } catch (err) {
    // telemetry-exempt: the caller reports the source as uncertain
    return readErrorKind(err);
  }
  return parsePeeked(raw);
}

/** Trusted fixed host metadata path only, never a caller-supplied remote path. Same bounded passive reader. */
export async function peekMetadataFileForDisplay(admittedPath: string, maxBytes: number): Promise<PeekedSettings> {
  return boundedSettingsPeek('', maxBytes, admittedPath, 4 * 1024 * 1024);
}

/** Synchronous final-assembly check for the same trusted fixed metadata path. */
export function peekMetadataFileForDisplaySync(admittedPath: string, maxBytes: number): PeekedSettings {
  return boundedSettingsPeekSync('', maxBytes, admittedPath, 4 * 1024 * 1024);
}

/** No SettingsStore load, migration, backup, temp sweep, cache warming, or write. */
async function boundedSettingsPeek(filename: string, maxBytes: number, admittedPath?: string, maximum = MAX_SETTINGS_PEEK_BYTES): Promise<PeekedSettings> {
  if (!validPeekLimit(maxBytes, maximum)) return 'unreadable';
  const file = admittedPath ?? path.join(app.getPath('userData'), filename);
  let handle: Awaited<ReturnType<typeof fs.promises.open>>;
  try { handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); }
  catch (error) { /* telemetry-exempt: caller reports uncertainty */ return readErrorKind(error); }
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maxBytes)) return 'unreadable';
    const bytes = Buffer.alloc(Number(before.size));
    if (await fillBuffer(handle, bytes) !== bytes.length) return 'unreadable';
    if (!samePeekFile(before, await handle.stat({ bigint: true }))
      || !samePeekFile(before, await fs.promises.stat(file, { bigint: true }))) return 'unreadable';
    return decodePeek(bytes);
  } catch { /* telemetry-exempt: caller reports uncertainty */ return 'unreadable'; }
  finally { await handle.close(); }
}

function boundedSettingsPeekSync(filename: string, maxBytes: number, admittedPath?: string, maximum = MAX_SETTINGS_PEEK_BYTES): PeekedSettings {
  if (!validPeekLimit(maxBytes, maximum)) return 'unreadable';
  const file = admittedPath ?? path.join(app.getPath('userData'), filename);
  let handle: number;
  try { handle = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); }
  catch (error) { /* telemetry-exempt: caller reports uncertainty */ return readErrorKind(error); }
  try {
    const before = fs.fstatSync(handle, { bigint: true });
    if (!before.isFile() || before.size > BigInt(maxBytes)) return 'unreadable';
    const bytes = Buffer.alloc(Number(before.size));
    if (fillBufferSync(handle, bytes) !== bytes.length) return 'unreadable';
    if (!samePeekFile(before, fs.fstatSync(handle, { bigint: true }))
      || !samePeekFile(before, fs.statSync(file, { bigint: true }))) return 'unreadable';
    return decodePeek(bytes);
  } catch { /* telemetry-exempt: caller reports uncertainty */ return 'unreadable'; }
  finally { fs.closeSync(handle); }
}

const MAX_RECOVERY_COPIES = 100;

const recoveryCopyPath = (source: string, n: number): string => `${source}.unreadable${n === 0 ? '' : `.${n}`}`;

/**
 * Copy a file next to itself as `<name>.unreadable`, with its permissions, before
 * something overwrites it. An existing copy is never overwritten: different bytes
 * get the next number (`.unreadable.1`), and the same bytes need no second copy,
 * so a file that stays broken across launches is copied once. Throws if it can't.
 */
export function backupUnreadableSettings(filename: string): void {
  backupUnreadableFile(path.join(app.getPath('userData'), filename));
}

/** The same bounded, durable recovery copies for project-local settings. */
export function backupUnreadableFile(source: string, privateMode?: number): void {
  const bytes = fs.readFileSync(source);
  const mode = privateMode ?? (fs.statSync(source).mode & 0o777);
  for (let n = 0; n < MAX_RECOVERY_COPIES; n++) {
    const target = recoveryCopyPath(source, n);
    if (fs.existsSync(target)) {
      if (!fs.readFileSync(target).equals(bytes)) continue;
      // A prior attempt may have written the bytes but failed to flush them.
      const handle = fs.openSync(target, process.platform === 'win32' ? 'r+' : 'r');
      try { fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
    } else {
      const handle = fs.openSync(target, 'wx', mode);
      try {
        fs.writeFileSync(handle, bytes);
        // Creation is subject to umask; carry over the original permissions too.
        if (process.platform !== 'win32') fs.fchmodSync(handle, mode);
        fs.fsyncSync(handle);
      } finally {
        fs.closeSync(handle);
      }
    }
    syncRecoveryDirectory(path.dirname(source));
    return;
  }
  throw new Error('Too many recovery copies');
}

/** The newest recovery copy of a settings file, if there is one. */
export function latestRecoveryCopy(filename: string): string | undefined {
  const source = path.join(app.getPath('userData'), filename);
  let latest: string | undefined;
  for (let n = 0; n < MAX_RECOVERY_COPIES && fs.existsSync(recoveryCopyPath(source, n)); n++) latest = recoveryCopyPath(source, n);
  return latest;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LEFTOVER_TEMP_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Count (never remove) generated temp files left beside `filePath` and its
 * `.bak` by other processes at least a day ago. Only the store's own folder
 * and exact dot-prefixed generated names are considered.
 */
export function countLeftoverTempFiles(filePath: string): number {
  const dir = path.dirname(filePath);
  const base = escapeRegExp(path.basename(filePath));
  const generated = new RegExp(`^\\.${base}(?:\\.bak)?\\.tmp-([1-9]\\d*)-[1-9]\\d*$`);
  let count = 0;
  forEachLeftover(dir, (name) => generated.exec(name)?.[1], () => { count++; });
  return count;
}

/** Visit each file in `dir` that another process made at least a day ago. `pidOf` reads the maker from a generated name. */
function forEachLeftover(dir: string, pidOf: (name: string) => string | undefined, visit: (file: string) => void): void {
  let names: string[];
  try { names = fs.readdirSync(dir); }
  catch { /* telemetry-exempt: no leftovers to find when the folder can't be listed */ return; }
  const oldest = Date.now() - LEFTOVER_TEMP_AGE_MS;
  for (const name of names) {
    const pid = pidOf(name);
    if (!pid || Number(pid) === process.pid) continue;
    try {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (stat.isFile() && stat.mtimeMs <= oldest) visit(file);
    } catch { /* telemetry-exempt: a file that vanished is no leftover, and one that can't be removed is harmless; the next launch tries again */ }
  }
}

/**
 * Remove temp files a crash left beside `filePath`, from other processes only:
 * this one's own may still be in flight. Only exact generated names at least
 * a day old are eligible; similarly named user recovery files stay untouched.
 */
function sweepTempFiles(filePath: string): void {
  const dir = path.dirname(filePath);
  const prefixes = [path.basename(tempPrefix(filePath)), `${path.basename(filePath)}.tmp-`];
  forEachLeftover(dir, (name) => {
    const prefix = prefixes.find((candidate) => name.startsWith(candidate));
    return prefix ? /^([1-9]\d*)-[1-9]\d*$/.exec(name.slice(prefix.length))?.[1] : undefined;
  }, (file) => fs.rmSync(file, { force: true }));
}

export function createSettingsStore<T>(
  filename: string,
  defaults: T,
  migrate?: (raw: Record<string, unknown>) => T,
  options?: {
    mode?: number;
    /** Retain passive display provenance for this metadata-only store. Never opt credentials into display. */
    displaySnapshot?: true;
    /** Observe the actual initial load, including a fallback to defaults. */
    onLoad?: (result: { raw: string } | { error: unknown }) => void;
    audit?: SettingsStoreAudit<T>;
    /**
     * Publish values and display snapshots only after disk replacement succeeds.
     * Off by default: some stores rely on publishing before persistence
     * (telemetry's migration must hold for the run even if it can't be saved).
     */
    rollBackFailedSaves?: boolean;
    /** Shared final publication order for stores whose committed settings depend on one another. */
    publicationQueue?: ReplaceFileOptions['publicationQueue'];
    /** Keep the runtime view optimistic during a serialized save and restore it on failure. */
    publishPendingSave?: true | ((current: T, attempted: T) => boolean);
    /**
     * Skip persistence and audit when update returns its exact current object.
     * Opt-in only: callbacks must leave that object (including nested values)
     * untouched to signal a no-op. save() always writes.
     */
    skipUnchangedUpdates?: boolean;
    /**
     * Write a temp file next to the target, flush it, then rename it over the
     * target, so a crash or power loss mid-write leaves the old file whole
     * instead of a torn one that loads as defaults. Temp files left by a crash
     * are removed at the next load. A symlinked file is replaced by a regular
     * one. Always enabled; retained for callers that previously opted in.
     */
    atomic?: true;
  },
): SettingsStore<T> {
  // Resolve filePath lazily on each access. `createSettingsStore` runs at
  // module-load time (e.g. when ipc/app-handlers imports a settings module),
  // which is *before* main/index.ts gets to call `app.setPath('userData', …)`
  // for CLUBHOUSE_USER_DATA. Capturing the path eagerly would freeze it to
  // the default userData location and silently ignore the override, so any
  // pre-seeded settings file in the test's temp dir would never be read.
  const getFilePath = () => path.join(app.getPath('userData'), filename);
  let cachedSettings: T | null = null;
  let cacheLoaded = false;
  let displaySnapshot: LoadedSettingsSnapshot<T> | undefined;
  type SaveSnapshot = { value: T; display: LoadedSettingsSnapshot<T> | undefined };
  let latestOptimisticSave: { fallback: SaveSnapshot } | undefined;
  let needsRecoveryCopy = false;
  let pendingWrite: Promise<void> = Promise.resolve();
  // Serializes read-modify-writes and, for committed-cache stores, full saves.
  let updateLock = serialQueue();
  const barrierName = path.basename(filename);

  async function settlePendingWrites(): Promise<void> {
    while (true) {
      const write = pendingWrite;
      const locked = updateLock.settled();
      await Promise.allSettled([locked, write]);
      if (pendingWrite === write && updateLock.settled() === locked) break;
    }
  }

  let unregisterBarrier: (() => void) | null = registerPersistBarrier(barrierName, settlePendingWrites);
  function ensureBarrierRegistered(): void {
    unregisterBarrier ??= registerPersistBarrier(barrierName, settlePendingWrites);
  }

  function parseSettings(raw: string): T {
    const merged = {
      ...cloneSettings(defaults),
      ...JSON.parse(raw),
    } as Record<string, unknown>;
    const parsed = migrate ? migrate(merged) : (merged as T);
    return cloneSettings(parsed);
  }

  function notifyLoad(result: { raw: string } | { error: unknown }): void {
    try { options?.onLoad?.(result); }
    catch (err) {
      // telemetry-exempt: logged; an observer must not turn a successful load into a reset
      // An observer must not turn a successful load into a reset to defaults.
      console.warn(`[settings-store] Load observer for ${filename} failed:`, err instanceof Error ? err.message : err);
    }
  }

  function loadSettings(): void {
    const filePath = getFilePath();
    sweepTempFiles(filePath);
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      cachedSettings = parseSettings(raw);
      displaySnapshot = options?.displaySnapshot ? { value: cachedSettings as Readonly<T>, primary: parsePeeked(raw), origin: 'loaded', observedAt: Date.now() } : undefined;
      cacheLoaded = true;
      notifyLoad({ raw });
    } catch (err) {
      // telemetry-exempt: the reset to defaults is recorded by persist.recovery telemetry and logged
      notifyLoad({ error: err });
      if (fs.existsSync(filePath)) {
        needsRecoveryCopy = true;
        try {
          backupUnreadableSettings(filename);
          needsRecoveryCopy = false;
        } catch (backupError) {
          // telemetry-exempt: logged; the recovery-copy flag blocks a save that would destroy the only copy
          // Defaults remain readable, but a save must not destroy the only copy.
          console.warn(`[settings-store] Could not preserve unreadable ${filename}:`, backupError instanceof Error ? backupError.message : backupError);
        }
        persist.recovery('settings', 'reset_to_default');
        // A parser's message quotes the file, which stays out of the log.
        console.warn(
          `[settings-store] Failed to parse ${filename}, using defaults:`,
          err instanceof SyntaxError ? 'invalid JSON' : err instanceof Error ? err.message : err,
        );
      }
      cachedSettings = cloneSettings(defaults);
      displaySnapshot = options?.displaySnapshot ? { value: cachedSettings as Readonly<T>, primary: readErrorKind(err), origin: 'loaded', observedAt: Date.now() } : undefined;
      cacheLoaded = true;
    }
  }

  function queueWrite(settings: T, precondition?: SettingsCommitPrecondition, storedText?: string, onRenamed?: () => void): Promise<void> {
    ensureBarrierRegistered();
    const snapshot = cloneSettings(settings);
    const serialized = storedText ?? JSON.stringify(snapshot, null, 2);
    const filePath = getFilePath();
    const writeTask = pendingWrite
      .catch((err): void => {
        // Previous write in the queue failed — log but continue so the next write proceeds.
        // Note: appLog cannot be imported here (circular: settings-store → log-service → log-settings → settings-store).
        console.warn(`[settings-store] Previous write to ${filename} failed:`, err instanceof Error ? err.message : err);
      })
      .then(() => persist.timed('settings', async () => {
        if (precondition) { await precondition.prepare(); precondition.check(); }
        if (needsRecoveryCopy) {
          backupUnreadableSettings(filename);
          needsRecoveryCopy = false;
        }
        if (options?.publicationQueue) {
          await replaceFile(filePath, serialized, options.mode, precondition, { publicationQueue: options.publicationQueue, onRenamed });
        } else {
          await replaceFile(filePath, serialized, options?.mode, precondition);
        }
      }))
      .catch((err) => {
        const failure = precondition?.logicalCommit ? new Error('Conditional settings persistence failed.') : err;
        console.error(`[settings-store] Write to ${filename} failed — cache may diverge from disk:`, failure instanceof Error ? failure.message : failure);
        throw failure;
      });
    pendingWrite = writeTask;
    return writeTask;
  }

  /** What a save is about to replace, if anyone is recording it. Never stops the save. */
  function auditSnapshot(): T | undefined {
    if (!options?.audit || !storeAuditor) return undefined;
    try {
      return cloneSettings(store.get());
    } catch (err) {
      // telemetry-exempt: logged; the audit is skipped and the write proceeds
      console.warn(`[settings-store] Audit of ${filename} skipped:`, err instanceof Error ? err.message : err);
      return undefined;
    }
  }

  function auditEvent(before: T, after: T): SettingsStoreAuditEvent | undefined {
    const audit = options?.audit;
    if (!audit || !storeAuditor) return undefined;
    try {
      const snapshot = cloneSettings(after);
      return {
        key: audit.key,
        ...(audit.keys && { keys: audit.keys }),
        ...(audit.ignore && { ignore: audit.ignore }),
        ...(audit.project ? audit.project(before, snapshot) : {
          before: before as Record<string, unknown>,
          after: snapshot as Record<string, unknown>,
        }),
      };
    } catch (err) {
      // telemetry-exempt: logged; the audit is skipped and the write proceeds
      console.warn(`[settings-store] Audit of ${filename} skipped:`, err instanceof Error ? err.message : err);
      return undefined;
    }
  }

  async function reportAudit(event: SettingsStoreAuditEvent | undefined): Promise<void> {
    if (!event || !storeAuditor) return;
    try {
      await storeAuditor(event);
    } catch (err) {
      // telemetry-exempt: logged; the write itself succeeded
      // Note: appLog cannot be imported here. The write itself succeeded.
      console.warn(`[settings-store] Audit of ${filename} failed:`, err instanceof Error ? err.message : err);
    }
  }

  function prepareSave(settings: T, precondition?: SettingsCommitPrecondition): () => Promise<void> {
    const logicalCommit = precondition?.logicalCommit;
    precondition = remoteManagementPrecondition(precondition);
    if (logicalCommit) precondition = { ...precondition!, logicalCommit };
    precondition?.check();
    // Even save-before-get must preserve an unreadable existing file.
    if (!cacheLoaded) loadSettings();
    const immediateBefore = options?.rollBackFailedSaves ? undefined : auditSnapshot();
    const attempted = cloneSettings(settings);

    return () => {
      const before = options?.rollBackFailedSaves ? auditSnapshot() : immediateBefore;
      const event = before === undefined ? undefined : auditEvent(before, attempted);
      const commit = () => {
        cachedSettings = attempted;
        displaySnapshot = options?.displaySnapshot ? { value: attempted as Readonly<T>, primary: attempted !== null && typeof attempted === 'object' && !Array.isArray(attempted) ? cloneSettings(attempted) as Record<string, unknown> : 'unreadable', origin: 'accepted-save', observedAt: Date.now() } : undefined;
        cacheLoaded = true;
      };
      let written: Promise<void>;
      const optimistic = typeof options?.publishPendingSave === 'function'
        ? options.publishPendingSave(store.get(), attempted)
        : options?.publishPendingSave;
      if (options?.rollBackFailedSaves && !optimistic) {
        const write = () => {
          written = options.publicationQueue
            ? queueWrite(attempted, precondition, undefined, commit)
            : queueWrite(attempted, precondition).then(commit);
        };
        if (logicalCommit) logicalCommit(write); else write();
        if (!written) throw new Error('Conditional settings save was not admitted.');
      } else {
        // Optimistic saves restore the prior accepted state on a conditional
        // refusal or when the store opts into rollback on any failure.
        const previous = { value: cachedSettings!, display: displaySnapshot };
        const previousSave = latestOptimisticSave;
        const save = { fallback: previous };
        const publish = () => {
          commit();
          latestOptimisticSave = save;
          save.fallback = { value: attempted, display: displaySnapshot };
        };
        if (logicalCommit) logicalCommit(publish); else publish();
        written = queueWrite(attempted, precondition).then(() => {
          if (latestOptimisticSave === save) latestOptimisticSave = undefined;
        }, (err: unknown) => {
          if (precondition || options?.rollBackFailedSaves) {
            save.fallback = previousSave?.fallback ?? previous;
            if (latestOptimisticSave === save) {
              cachedSettings = save.fallback.value;
              displaySnapshot = save.fallback.display;
            }
          }
          if (latestOptimisticSave === save) latestOptimisticSave = undefined;
          throw err;
        });
        pendingWrite = written;
      }
      // A failed write stays this promise's failure, and records nothing. The audit's own failure stays out of it.
      if (event) {
        void written.then(() => reportAudit(event), (): void => undefined);
      }
      return written;
    };
  }

  const store: SettingsStore<T> = {
    hasLoaded() { return cacheLoaded && cachedSettings !== null; },
    peekLoaded() {
      if (!displaySnapshot) return undefined;
      // Detach every exposed level. Freezing a live cache (or returning nested
      // provenance aliases) would let display callers affect ordinary settings.
      const primary = typeof displaySnapshot.primary === 'object' ? Object.freeze(cloneSettings(displaySnapshot.primary)) : displaySnapshot.primary;
      const value = Object.freeze(cloneSettings(cachedSettings!)) as Readonly<T>;
      return Object.freeze({ ...displaySnapshot, primary, value });
    },
    get() {
      if (!cacheLoaded || cachedSettings === null) {
        loadSettings();
      }
      return Object.freeze(cachedSettings!) as T;
    },
    save(settings: T, precondition?: SettingsCommitPrecondition) {
      ensureBarrierRegistered();
      const write = prepareSave(settings, precondition);
      return options?.rollBackFailedSaves ? updateLock(write) : write();
    },
    preserveUnreadableBeforeWrite() {
      if (fs.existsSync(getFilePath())) needsRecoveryCopy = true;
    },
    updateStoredText(fn, precondition) {
      ensureBarrierRegistered();
      precondition = remoteManagementPrecondition(precondition);
      return updateLock(async (): Promise<T> => {
        await pendingWrite.catch(() => {});
        if (precondition) { await precondition.prepare(); precondition.check(); }
        const before = auditSnapshot();
        const original = await fs.promises.readFile(getFilePath(), 'utf-8');
        const text = fn(original);
        const parsed = parseSettings(text);
        const event = text !== original && before !== undefined ? auditEvent(before, parsed) : undefined;
        if (text !== original) await queueWrite(parsed, precondition, text);
        cachedSettings = parsed;
        cacheLoaded = true;
        displaySnapshot = options?.displaySnapshot ? { value: parsed as Readonly<T>, primary: parsePeeked(text), origin: text === original ? 'loaded' : 'accepted-save', observedAt: Date.now() } : undefined;
        if (event) await reportAudit(event);
        return cloneSettings(parsed);
      });
    },
    update(fn: (current: T) => T, precondition?: SettingsCommitPrecondition): Promise<T> {
      ensureBarrierRegistered();
      const logicalCommit = precondition?.logicalCommit;
      precondition = remoteManagementPrecondition(precondition);
      if (logicalCommit) precondition = { ...precondition!, logicalCommit };
      return updateLock(async (): Promise<T> => {
        if (precondition) { await precondition.prepare(); precondition.check(); }
        const current = store.get();
        const updated = fn(current);
        if (options?.skipUnchangedUpdates && updated === current) return cloneSettings(current);
        return prepareSave(updated, precondition)().then(() => cloneSettings(updated));
      });
    },
  };

  settingsStoreResetters.add(() => {
    cachedSettings = null;
    latestOptimisticSave = undefined;
    cacheLoaded = false;
    displaySnapshot = undefined;
    needsRecoveryCopy = false;
    pendingWrite = Promise.resolve();
    updateLock = serialQueue();
    unregisterBarrier?.();
    unregisterBarrier = null;
  });

  return store;
}
