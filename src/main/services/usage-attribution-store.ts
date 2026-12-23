/**
 * The durable record of what each turn used (docs/usage-attribution.md): one
 * file per UTC day, `~/.clubhouse/usage/usage-YYYY-MM-DD.jsonl`, kept for
 * USAGE_STORE_RETENTION_DAYS. The same turns also go to the diagnostic log, but
 * there they share rotation, an hourly byte budget and size limits with every
 * other line, so a busy day pushes them out within hours. Nothing but age
 * removes them here.
 *
 * It holds only ids, labels and counts (the field lists below), each checked,
 * never free text. It is written under the same logging settings as the
 * `core:usage` lines, so turning those off stops this too. The Logging
 * retention tier doesn't apply to it. It is never exported.
 *
 * `tracking.json` says since when every turn has been recorded without a
 * break, so a day with no turns can be told from a day nobody recorded. When a
 * write fails, a break is noted there at once. When recording is off, nothing
 * is written: the marker is removed, if there is one, and day files without a
 * marker read as a break. So does any marker it can't trust.
 *
 * The folder and its files must be real ones of the user's own, with no other
 * link to them (usage-store-files.mjs): anything else is refused, not followed.
 *
 * Does nothing until startUsageStore() is given a folder. Never throws.
 */
import * as fs from 'fs';
import * as path from 'path';
import { createInterface } from 'readline';
import { LOG_LEVEL_PRIORITY, type LoggingSettings } from '../../shared/types';
import { replaceFileSync } from '../util/atomic-file';
import { appLog } from './log-service';
import { every } from './timing';
import { keptUsageFiles, oldestKeptUsageDay, openPlainFile, removePlainFile, requirePlainDir, USAGE_DAY_FILE_MAX_BYTES, usageFileDay } from './usage-store-files.mjs';

const DAY_MS = 24 * 60 * 60_000;
const TRACKING_FILE = 'tracking.json';
const TRACKING_VERSION = 1;
const MAX_TRACKING_BYTES = 4 * 1024;

const TEXT_FIELDS = [
  'recordId', 'agentId', 'role', 'parentAgentId', 'projectId', 'sessionId', 'nativeSessionId', 'turnId',
  'driver', 'provider', 'model', 'effort', 'kind', 'source', 'scope', 'completeness', 'coverage',
] as const;
const COUNT_FIELDS = ['input', 'cachedInput', 'cacheWrite', 'output', 'reasoning'] as const;
/** One id or label: no slash, backslash, space, `~` or control character, so no path and no sentence. */
const TOKEN = /^[A-Za-z0-9][\w.:+()[\]-]*$/;

/** The only words that may come before a slash, in a model id (`github-copilot/gpt-5`): any other could be a folder. */
const MODEL_VENDORS: ReadonlySet<string> = new Set([
  'amazon', 'anthropic', 'azure', 'bedrock', 'cohere', 'copilot', 'deepseek', 'github-copilot', 'google',
  'meta-llama', 'mistralai', 'openai', 'openrouter', 'qwen', 'vertex', 'x-ai',
]);
const MAX_TEXT_CHARS = 128;

export interface UsageStoreOptions {
  dir: string;
  /** Whether the logging settings let usage be recorded now. */
  recording: () => boolean;
  /** The diagnostic log's redaction. A text it changes is left out. */
  redact?: (text: string) => string;
  now?: () => number;
  /** The most one day file may hold. Readers refuse a file past the default. */
  maxFileBytes?: number;
}

interface Tracking {
  /** ISO time since when recording has had no known break. */
  since: string;
  /** Recording broke at some time before `since`, so older logs can't be joined to it. */
  resumed?: true;
}

/** `none`: nothing was ever stored here. `broken`: a turn went unrecorded, or the marker can't be trusted. */
type TrackingState = Tracking | 'none' | 'broken';

let store: UsageStoreOptions | null = null;
let tracking: Tracking | undefined;
/** The unbroken record starts again at the next turn recorded. */
let broken = false;
/** The break is on disk, so a restart knows of it too. */
let breakSaved = false;
let pruneTimer: ReturnType<typeof every> | null = null;
const turnListeners = new Set<(agentId: string) => void>();

const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException)?.code ?? 'error';

/** The store's folder, beside the log folder. */
export function usageStoreDir(logDir: string): string {
  return path.join(path.dirname(logDir), 'usage');
}

/** Whether these logging settings let usage lines be written: logging on, `core:usage` on, level info or lower. */
export function usageRecordingAllowed(settings: Partial<LoggingSettings>): boolean {
  return settings.enabled !== false && settings.namespaces?.['core:usage'] !== false
    && LOG_LEVEL_PRIORITY[settings.minLogLevel ?? 'info'] <= LOG_LEVEL_PRIORITY.info;
}

function warn(what: string, err: unknown): void {
  // The code only: an error message can name the file, and usage lines carry no paths.
  appLog('core:usage', 'warn', what, { meta: { code: codeOf(err) } });
}

const posix = (): boolean => process.platform !== 'win32';
const tooOpen = (stat: fs.Stats): boolean => posix() && (stat.mode & 0o077) !== 0;

/** Run `fn` on the open folder itself, so a link put in its place meanwhile isn't followed. Not on Windows. */
function withDir(dir: string, fn: (fd: number) => void): void {
  if (!posix()) return;
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    fn(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** The folder, private to the user, created if missing. */
function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (tooOpen(requirePlainDir(dir))) withDir(dir, (fd) => fs.fchmodSync(fd, 0o700));
}

function appendLine(file: string, line: string, maxBytes: number): void {
  const fd = openPlainFile(file, { maxBytes, flags: fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT, mode: 0o600 });
  try {
    const stat = fs.fstatSync(fd);
    if (tooOpen(stat)) fs.fchmodSync(fd, 0o600);
    // A crash or a full disk can leave half a line at the end: never add to it.
    const last = Buffer.alloc(1);
    const torn = stat.size > 0 && (fs.readSync(fd, last, 0, 1, stat.size - 1) !== 1 || last[0] !== 0x0a);
    const data = Buffer.from(`${torn ? '\n' : ''}${line}\n`, 'utf-8');
    // A file past the limit would be refused whole by every reader: lose this turn, not the day.
    if (stat.size + data.byteLength > maxBytes) throw Object.assign(new Error('Usage file full'), { code: 'EFBIG' });
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    if (stat.size === 0) syncDir(path.dirname(file));
  } finally {
    fs.closeSync(fd);
  }
}

/** Keep a file's creation or removal through a power loss, where the file system can. */
function syncDir(dir: string): void {
  try {
    withDir(dir, (fd) => fs.fsyncSync(fd));
  } catch (err) {
    // telemetry-exempt: these file systems don't sync folders; any other failure is the caller's
    if (!['EINVAL', 'ENOTSUP', 'ENOSYS', 'EBADF'].includes(codeOf(err))) throw err;
  }
}

/** A marker this version wrote. Damaged, or from a version it doesn't know: `broken`. */
function parseTracking(text: string): Tracking | 'broken' {
  try {
    const raw = JSON.parse(text) as { version?: unknown; since?: unknown; resumed?: unknown; broken?: unknown } | null;
    if (raw?.version !== TRACKING_VERSION || raw.broken !== undefined) return 'broken';
    if (typeof raw.since !== 'string' || !Number.isFinite(Date.parse(raw.since))) return 'broken';
    if (raw.resumed !== undefined && raw.resumed !== true) return 'broken';
    return { since: raw.since, ...(raw.resumed === true && { resumed: true }) };
  } catch {
    // telemetry-exempt: a damaged marker vouches for nothing
    return 'broken';
  }
}

function readTrackingSync(dir: string, now: number): TrackingState {
  try {
    const fd = openPlainFile(path.join(dir, TRACKING_FILE), { maxBytes: MAX_TRACKING_BYTES });
    try {
      const saved = parseTracking(fs.readFileSync(fd, 'utf-8'));
      // From the future: the clock moved, so its time says nothing.
      return typeof saved === 'object' && Date.parse(saved.since) > now ? 'broken' : saved;
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    // telemetry-exempt: a marker that can't be read vouches for nothing
    if (codeOf(err) !== 'ENOENT') return 'broken';
  }
  try {
    // Turns with no marker: it was removed, so what happened since is unknown.
    return fs.readdirSync(dir).some((name) => usageFileDay(name)) ? 'broken' : 'none';
  } catch (err) {
    // telemetry-exempt: no folder yet is a new store
    return codeOf(err) === 'ENOENT' ? 'none' : 'broken';
  }
}

function saveMarker(dir: string, marker: Tracking | { broken: true }): void {
  ensureDir(dir);
  replaceFileSync(path.join(dir, TRACKING_FILE), `${JSON.stringify({ version: TRACKING_VERSION, ...marker })}\n`, 0o600, { syncDirectory: true });
}

/** Make sure `tracking.json` says since when recording is unbroken, up to `at`. */
function track(dir: string, at: number): void {
  if (tracking && !broken) return;
  const next: Tracking = { since: new Date(at).toISOString(), ...(broken && { resumed: true }) };
  saveMarker(dir, next);
  tracking = next;
  broken = false;
  breakSaved = false;
}

/** A turn couldn't be written. Saved now, so neither a reader nor a restart takes the old marker's word. */
function noteBreak(dir: string): void {
  broken = true;
  if (breakSaved) return;
  try {
    saveMarker(dir, { broken: true });
    breakSaved = true;
  } catch (err) {
    // telemetry-exempt: logged; still known in memory, and saved again at the next failed write
    warn('Could not note a break in the usage record', err);
    // Removing needs no free space.
    dropMarker(dir);
  }
}

/** Recording broke, and nothing may be written: remove what the marker says, if there is one. */
function dropMarker(dir: string): void {
  broken = true;
  breakSaved = false;
  try {
    requirePlainDir(dir);
    fs.unlinkSync(path.join(dir, TRACKING_FILE));
    syncDir(dir);
  } catch (err) {
    // telemetry-exempt: usually there is none; otherwise logged, still known in memory, and tried again
    if (codeOf(err) !== 'ENOENT') warn('Could not remove the usage record marker', err);
  }
}

/** Delete day files past the retention period. Only files that pass the store's checks are touched. */
export async function pruneUsageStore(dir: string, now: number): Promise<void> {
  try {
    requirePlainDir(dir);
    const oldest = oldestKeptUsageDay(now);
    for (const name of await fs.promises.readdir(dir)) {
      const day = usageFileDay(name);
      if (!day || day >= oldest) continue;
      try {
        removePlainFile(path.join(dir, name));
      } catch (err) {
        // telemetry-exempt: logged; the other files are still removed, and this one is never read
        if (codeOf(err) !== 'ENOENT') warn('Could not remove an old usage file', err);
      }
    }
  } catch (err) {
    // telemetry-exempt: logged; tried again the next day
    if (codeOf(err) !== 'ENOENT') warn('Could not remove old usage files', err);
  }
}

/** Start recording into `options.dir`, and remove old files now and daily, whether or not recording is on. */
export function startUsageStore(options: UsageStoreOptions): void {
  _resetUsageStoreForTesting();
  store = options;
  const now = options.now ?? Date.now;
  const saved = readTrackingSync(options.dir, now());
  if (typeof saved === 'object') tracking = saved;
  else broken = saved !== 'none';
  try {
    if (options.recording()) track(options.dir, now());
  } catch (err) {
    // telemetry-exempt: logged; the next turn tries again
    warn('Could not start the usage record', err);
  }
  const sweep = (): Promise<void> => pruneUsageStore(options.dir, now());
  pruneTimer = every(sweep, DAY_MS);
  pruneTimer.start();
  void sweep();
}

/** A model id after the vendor it may name. Any other slash stays, and is refused. */
function withoutVendor(model: string): string {
  const slash = model.indexOf('/');
  return slash > 0 && MODEL_VENDORS.has(model.slice(0, slash).toLowerCase()) ? model.slice(slash + 1) : model;
}

function storedMeta(meta: Record<string, unknown>, redact: (text: string) => string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of TEXT_FIELDS) {
    const value = meta[key];
    // Left out, not cut or cleaned: part of a path is still a path. The rollup reads a missing one as unknown.
    if (typeof value === 'string' && value.length <= MAX_TEXT_CHARS && TOKEN.test(key === 'model' ? withoutVendor(value) : value) && !value.includes('..') && !/^[A-Za-z]:/.test(value) && redact(value) === value) out[key] = value;
  }
  for (const key of COUNT_FIELDS) {
    const value = meta[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value;
  }
  if (meta.partial === true) out.partial = true;
  return out;
}

/**
 * Keep one turn or run that finished at `at`. Written synchronously, so a quit
 * or crash right after a turn doesn't lose it: one short append per model turn.
 */
export function recordUsageTurn(meta: Record<string, unknown>, at: number): void {
  if (!store) return;
  keepTurn(store, meta, at);
  if (typeof meta.agentId !== 'string') return;
  for (const listener of turnListeners) {
    try {
      listener(meta.agentId);
    } catch {
      // telemetry-exempt: a listener never affects the turn it hears about
    }
  }
}

/** Hear whose turn or run just finished, whether or not it could be kept. Returns the unsubscribe. */
export function onUsageTurn(listener: (agentId: string) => void): () => void {
  turnListeners.add(listener);
  return () => { turnListeners.delete(listener); };
}

function keepTurn(options: UsageStoreOptions, meta: Record<string, unknown>, at: number): void {
  const { dir, recording, redact, maxFileBytes } = options;
  try {
    if (!recording()) {
      dropMarker(dir);
      return;
    }
    ensureDir(dir);
    const ts = new Date(at).toISOString();
    appendLine(path.join(dir, `usage-${ts.slice(0, 10)}.jsonl`), JSON.stringify({ ts, ns: 'core:usage', msg: 'Usage turn', meta: storedMeta(meta, redact ?? ((text) => text)) }), maxFileBytes ?? USAGE_DAY_FILE_MAX_BYTES);
    // After the turn is kept, so a failing write never first claims a new unbroken start.
    track(dir, at);
  } catch (err) {
    // telemetry-exempt: logged; a usage record never affects the turn it describes
    warn('Could not write the usage record', err);
    noteBreak(dir);
  }
}

/** The day files in retention from `since` (a UTC day) on, oldest first. `undefined` when they can't be listed. */
export function usageStoreFiles(dir: string, since?: string, now = Date.now()): string[] | undefined {
  try {
    return keptUsageFiles(dir, since, now);
  } catch (err) {
    // telemetry-exempt: no store yet has no files; anything else is logged and reported to the caller
    if (codeOf(err) === 'ENOENT') return [];
    warn('Could not list the usage folder', err);
    return undefined;
  }
}

/** When a `Usage turn` record's turn ended, as the rollup dates it. `undefined` for any other record. */
export function usageTurnTime(record: unknown): number | undefined {
  const r = record as { ns?: unknown; msg?: unknown; ts?: unknown; meta?: { at?: unknown } | null } | null;
  if (typeof r !== 'object' || r?.ns !== 'core:usage' || r.msg !== 'Usage turn' || !r.meta || typeof r.meta !== 'object') return undefined;
  const at = Date.parse(typeof r.meta.at === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(r.meta.at) ? r.meta.at : String(r.ts));
  return Number.isNaN(at) ? undefined : at;
}

/** A line of the usage store, or `null` for one that isn't a whole turn: a write was cut short, or it was changed. */
function storedTurn(line: string): unknown {
  try {
    const record: unknown = JSON.parse(line);
    return usageTurnTime(record) === undefined ? null : record;
  } catch {
    // telemetry-exempt: the caller marks the day damaged
    return null;
  }
}

/**
 * Read day files (usageStoreFiles, oldest first), giving `each` every line's
 * record, or `null` for a damaged one. `damagedDay` is the latest day with a
 * damaged line or a file that couldn't be read: history is whole only after it.
 */
export async function readStoredUsage(files: readonly string[], each: (record: unknown) => void): Promise<{ damagedDay?: string }> {
  let damagedDay: string | undefined;
  for (const file of files) {
    let whole = true;
    try {
      const fd = openPlainFile(file, { maxBytes: USAGE_DAY_FILE_MAX_BYTES });
      for await (const line of createInterface({ input: fs.createReadStream(file, { fd, encoding: 'utf-8' }), crlfDelay: Infinity })) {
        if (!line) continue;
        const record = storedTurn(line);
        each(record);
        if (!record) whole = false;
      }
    } catch (err) {
      // telemetry-exempt: logged; the other days still count, and the period isn't called whole
      warn('Could not read a usage file', err);
      whole = false;
    }
    // Files come oldest first, so this ends as the latest.
    if (!whole) damagedDay = usageFileDay(path.basename(file));
  }
  return damagedDay ? { damagedDay } : {};
}

/** The folder this process records into. Absent until startUsageStore(). */
export function activeUsageStoreDir(): string | undefined {
  return store?.dir;
}

export interface UsageStoreCoverage {
  /** Since when (ms) every turn is in the store. Absent when it can't vouch for that now. */
  startMs?: number;
  /** Whether older logs may be read as leading up to the store: false after a break. */
  joinsLogs: boolean;
}

/** What the store can vouch for. A break this process knows of counts even if it couldn't be saved. */
export function readUsageStoreCoverage(dir: string, now: number): UsageStoreCoverage {
  if (broken && store && path.resolve(store.dir) === path.resolve(dir)) return { joinsLogs: false };
  const saved = readTrackingSync(dir, now);
  if (typeof saved === 'string') return { joinsLogs: saved === 'none' };
  return {
    startMs: Math.max(Date.parse(saved.since), Date.parse(`${oldestKeptUsageDay(now)}T00:00:00.000Z`)),
    joinsLogs: !saved.resumed,
  };
}

export function _resetUsageStoreForTesting(): void {
  pruneTimer?.stop();
  pruneTimer = null;
  store = null;
  tracking = undefined;
  broken = false;
  breakSaved = false;
}
