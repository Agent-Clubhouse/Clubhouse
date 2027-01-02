/**
 * The durable record of what each turn used (docs/usage-attribution.md): one
 * file per UTC day, `~/.clubhouse/usage/usage-YYYY-MM-DD.jsonl`. Retention is
 * unbounded by default. The diagnostic log's live copy shares rotation and a
 * byte budget with other lines, so a busy day can rotate it out within hours.
 *
 * It holds only ids, labels and counts (the field lists below), each checked,
 * never free text. It is written under the same logging settings as the
 * `core:usage` lines, so turning those off stops this too. The Logging
 * retention tier doesn't apply to it. Exports are explicit local actions.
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
import { createHash } from 'crypto';
import { isBuiltinProviderId, PROVIDER_DESCRIPTORS } from '../../shared/providers/descriptors';
import { isRecord } from '../../shared/records';
import { isUsageIdentifier, USAGE_CACHE_SEMANTICS, type UsageCacheSemantics, type UsageLedgerTurn, type UsageRetentionDays } from '../../shared/usage-ledger';
import { LOG_LEVEL_PRIORITY, type LoggingSettings } from '../../shared/types';
import { replaceFileSync } from '../util/atomic-file';
import { appLog } from './log-service';
import { every } from './timing';
import { keptUsageFiles, oldestKeptUsageDay, openPlainFile, readUsageFilePolicy, removePlainFile, requirePlainDir, USAGE_BACKFILL_STATE_FILE, USAGE_DAY_FILE_MAX_BYTES, USAGE_PREFERENCES_FILE, usageFileDay } from './usage-store-files.mjs';
import { UsageLedgerLines } from './usage-ledger-lines';
import { listenerSet } from '../util/listener-set';

const DAY_MS = 24 * 60 * 60_000;
const TRACKING_FILE = 'tracking.json';
const TRACKING_VERSION = 1;
const MAX_TRACKING_BYTES = 4 * 1024;

const TEXT_FIELDS = [
  'recordId', 'agentId', 'role', 'parentAgentId', 'projectId', 'sessionId', 'nativeSessionId', 'turnId',
  'driver', 'provider', 'model', 'effort', 'kind', 'source', 'scope', 'completeness', 'coverage', 'stopReason',
] as const;
const COUNT_FIELDS = ['input', 'cachedInput', 'cacheWrite', 'output', 'reasoning', 'durationMs', 'turns'] as const;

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
const turnListeners = listenerSet<[agentId: string]>();
const liveWrittenIds = new Set<string>();
let liveDay: { file: string; ids: Set<string> } | undefined;

export const readUsageLedgerPreferences = readUsageFilePolicy;

export function replaceUsageStoreMetadata(dir: string, name: string, body: string): void {
  ensureDir(dir);
  const file = path.join(dir, name);
  if (fs.lstatSync(file, { throwIfNoEntry: false })) fs.closeSync(openPlainFile(file, { maxBytes: MAX_TRACKING_BYTES }));
  replaceFileSync(file, body, 0o600, { syncDirectory: true });
}

export async function setUsageRetentionDays(dir: string, retentionDays: UsageRetentionDays, now = Date.now()): Promise<void> {
  replaceUsageStoreMetadata(dir, USAGE_PREFERENCES_FILE, JSON.stringify({ ...readUsageLedgerPreferences(dir), retentionDays }));
  await pruneUsageStore(dir, now);
}

export function clearUsageHistory(dir: string, now = Date.now()): void {
  // Save the privacy cutoff first. If one removal fails, even an older reader
  // in this process must not resurrect cleared rows from the legacy log.
  replaceUsageStoreMetadata(dir, USAGE_PREFERENCES_FILE, JSON.stringify({ ...readUsageLedgerPreferences(dir), clearedAt: now }));
  liveWrittenIds.clear();
  liveDay = undefined;
  let failures = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!usageFileDay(name) && name !== USAGE_BACKFILL_STATE_FILE) continue;
    try { removePlainFile(path.join(dir, name)); }
    catch (err) {
      // telemetry-exempt: return a static partial-failure message after the other days are removed.
      if (codeOf(err) !== 'ENOENT') failures++;
    }
  }
  syncDir(dir);
  if (failures) throw new Error('Some usage files could not be removed safely.');
}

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

function appendLines(file: string, lines: string[], maxBytes: number): void {
  const fd = openPlainFile(file, { maxBytes, flags: fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT, mode: 0o600 });
  try {
    const stat = fs.fstatSync(fd);
    if (tooOpen(stat)) fs.fchmodSync(fd, 0o600);
    // A crash or a full disk can leave half a line at the end: never add to it.
    const last = Buffer.alloc(1);
    const torn = stat.size > 0 && (fs.readSync(fd, last, 0, 1, stat.size - 1) !== 1 || last[0] !== 0x0a);
    const data = Buffer.from(`${torn ? '\n' : ''}${lines.join('\n')}\n`, 'utf-8');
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
    if (codeOf(err) !== 'ENOENT') {
      // The code only: an error message can name the file, and usage lines carry no paths.
      appLog('core:usage', 'warn', 'Could not remove the usage record marker', { meta: { code: codeOf(err) } });
    }
  }
}

/** Delete day files past the retention period. Only files that pass the store's checks are touched. */
export async function pruneUsageStore(dir: string, now: number): Promise<void> {
  try {
    requirePlainDir(dir);
    const oldest = oldestKeptUsageDay(now, readUsageLedgerPreferences(dir).retentionDays);
    if (!oldest) return;
    for (const name of fs.readdirSync(dir)) {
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

export function usageCacheSemantics(provider: unknown): UsageCacheSemantics {
  return isBuiltinProviderId(provider) ? PROVIDER_DESCRIPTORS[provider].usageLedger.cacheSemantics : 'unknown';
}

function storedMeta(meta: Record<string, unknown>, redact: (text: string) => string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of TEXT_FIELDS) {
    const value = meta[key];
    if (isUsageIdentifier(value, key === 'model') && redact(value) === value) out[key] = value;
  }
  for (const key of COUNT_FIELDS) {
    const value = meta[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) out[key] = value;
  }
  const cost = meta.costUsdEquiv;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) out.costUsdEquiv = cost;
  if (USAGE_CACHE_SEMANTICS.some((item) => item === meta.cacheSemantics)) out.cacheSemantics = meta.cacheSemantics;
  if (meta.sourceKind === 'live' || meta.sourceKind === 'backfill') out.sourceKind = meta.sourceKind;
  if (meta.partial === true) out.partial = true;
  return out;
}

const identity = (value: string): string => value;

export function usageRecordId(meta: Record<string, unknown>, ts: string): string {
  if (isUsageIdentifier(meta.recordId)) return meta.recordId;
  const key = meta.sourceKind === 'backfill'
    ? [meta.provider, meta.nativeSessionId ?? meta.sessionId ?? meta.agentId, meta.turnId ?? ts, 'backfill']
    : [meta.provider, meta.agentId, meta.sessionId, meta.nativeSessionId, meta.turnId, ts, 'live'];
  return `u-${createHash('sha256').update(JSON.stringify(key)).digest('base64url')}`;
}

/** Claude copies request IDs across sessions. Canonicalize earlier imports on read as well. */
export function usageBackfillRecordId(turn: UsageLedgerTurn): string {
  const { provider, turnId, timestamp } = turn;
  if (turnId && isBuiltinProviderId(provider) && PROVIDER_DESCRIPTORS[provider].usageLedger.historyFormat === 'claude_jsonl') {
    return usageRecordId({ provider, turnId, sourceKind: 'backfill' }, timestamp);
  }
  return usageRecordId({ ...turn, sourceKind: 'backfill' }, timestamp);
}

function readDayIds(file: string, maxBytes: number): Set<string> {
  const ids = new Set<string>();
  const fd = openPlainFile(file, { maxBytes });
  try {
    const day = usageFileDay(path.basename(file));
    const accept = (line: string | null) => {
      if (!line) return;
      const record = storedTurn(line);
      if (record && record.meta.sourceKind !== 'backfill' && record.ts.slice(0, 10) === day) {
        ids.add(usageRecordId(record.meta, record.ts));
      }
    };
    const chunk = Buffer.alloc(64 * 1024);
    const lines = new UsageLedgerLines();
    let remaining = fs.fstatSync(fd).size;
    while (remaining > 0) {
      const length = fs.readSync(fd, chunk, 0, Math.min(remaining, chunk.length), null);
      if (!length) break;
      remaining -= length;
      for (const line of lines.push(chunk.subarray(0, length))) accept(line);
    }
    accept(lines.finish());
  } finally {
    fs.closeSync(fd);
  }
  return ids;
}

/** Check only the UTC day being appended to. Imports index retained days asynchronously. */
function liveDayIds(file: string, maxBytes: number): Set<string> {
  if (liveDay?.file === file) return liveDay.ids;
  let ids: Set<string>;
  try {
    ids = readDayIds(file, maxBytes);
  } catch (err) {
    // telemetry-exempt: a missing day means the first write has not happened yet.
    if (codeOf(err) !== 'ENOENT') throw err;
    ids = new Set();
  }
  liveDay = { file, ids };
  return ids;
}

/**
 * Keep one turn or run that finished at `at`. Written synchronously, so a quit
 * or crash right after a turn doesn't lose it: one short append per model turn.
 */
export function recordUsageTurn(meta: Record<string, unknown>, at: number): void {
  if (!store) return;
  keepTurn(store, meta, at);
  if (typeof meta.agentId !== 'string') return;
  turnListeners.emit(meta.agentId);
}

/** Hear whose turn or run just finished, whether or not it could be kept. Returns the unsubscribe. */
export const onUsageTurn = turnListeners.on;

function keepTurn(options: UsageStoreOptions, meta: Record<string, unknown>, at: number): void {
  const { dir, recording, redact } = options;
  try {
    if (!recording()) {
      dropMarker(dir);
      return;
    }
    const clean = storedMeta(meta, redact ?? identity);
    if (appendUsageTurn(options, clean, at)) track(dir, at);
  } catch (err) {
    // telemetry-exempt: logged; a usage record never affects the turn it describes
    warn('Could not write the usage record', err);
    noteBreak(dir);
  }
}

function appendUsageTurn(options: UsageStoreOptions, clean: Record<string, unknown>, at: number): boolean {
  const { dir, maxFileBytes = USAGE_DAY_FILE_MAX_BYTES } = options;
  ensureDir(dir);
  const ts = new Date(at).toISOString();
  const file = path.join(dir, `usage-${ts.slice(0, 10)}.jsonl`);
  const id = usageRecordId(clean, ts);
  if (liveWrittenIds.has(id) || liveDayIds(file, maxFileBytes).has(id)) return false;
  appendLines(file, [JSON.stringify({ ts, ns: 'core:usage', msg: 'Usage turn', meta: clean })], maxFileBytes);
  liveWrittenIds.add(id);
  return true;
}

export function recordingUsageLedger(): boolean {
  return store?.recording() === true;
}

/** A bounded same-day import batch, with one durability barrier. It never marks live coverage. */
export function recordBackfilledTurns(turns: readonly UsageLedgerTurn[], importedIds: Set<string>): void {
  const options = store;
  if (!options?.recording() || turns.length === 0) return;
  const maxBytes = options.maxFileBytes ?? USAGE_DAY_FILE_MAX_BYTES;
  const day = turns[0].timestamp.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Invalid usage day.');
  ensureDir(options.dir);
  const file = path.join(options.dir, `usage-${day}.jsonl`);
  const newIds = new Set<string>();
  const lines = [];
  for (const turn of turns) {
    if (!turn.timestamp.startsWith(day)) throw new Error('Invalid usage batch.');
    const meta = storedMeta({ ...turn, sourceKind: 'backfill' }, options.redact ?? identity);
    const id = usageRecordId(meta, turn.timestamp);
    if (importedIds.has(id) || newIds.has(id)) continue;
    newIds.add(id);
    lines.push(JSON.stringify({ ts: turn.timestamp, ns: 'core:usage', msg: 'Usage turn', meta: { ...meta, recordId: id } }));
  }
  if (!lines.length) return;
  appendLines(file, lines, maxBytes);
  for (const id of newIds) importedIds.add(id);
}

/** The day files in retention from `since` (a UTC day) on, oldest first. `undefined` when they can't be listed. */
export function usageStoreFiles(dir: string, since?: string, now = Date.now()): string[] | undefined {
  try {
    return keptUsageFiles(dir, since, now, readUsageLedgerPreferences(dir).retentionDays);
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

interface StoredUsageRecord {
  ts: string;
  ns: 'core:usage';
  msg: 'Usage turn';
  meta: Record<string, unknown>;
}

/** Reconstruct the allowlist on read, including for manually altered files. */
function storedTurn(line: string): StoredUsageRecord | null {
  try {
    const record: unknown = JSON.parse(line);
    const at = usageTurnTime(record);
    if (at === undefined || !isRecord(record) || !isRecord(record.meta)) return null;
    return {
      ts: new Date(at).toISOString(), ns: 'core:usage', msg: 'Usage turn',
      meta: storedMeta(record.meta, store?.redact ?? identity),
    };
  } catch {
    // telemetry-exempt: the caller marks the day damaged
    return null;
  }
}

export function projectLedgerTurn(record: unknown): UsageLedgerTurn | undefined {
  if (!isRecord(record) || !isRecord(record.meta) || typeof record.ts !== 'string') return undefined;
  const m = record.meta;
  const { provider, model, sessionId, nativeSessionId, projectId, agentId, turnId } = m as Partial<UsageLedgerTurn>;
  const cacheSemantics = (m.cacheSemantics as UsageCacheSemantics | undefined) ?? usageCacheSemantics(provider);
  const count = (key: keyof UsageLedgerTurn): number | undefined => typeof m[key] === 'number' ? m[key] : undefined;
  const cachedInput = count('cachedInput');
  const cacheWrite = count('cacheWrite');
  const reportedInput = count('input');
  // Before the cache semantics marker, Claude input already included both cache parts.
  const input = reportedInput !== undefined && cacheSemantics === 'anthropic_additive' && m.cacheSemantics === undefined
    ? Math.max(0, reportedInput - (cachedInput ?? 0) - (cacheWrite ?? 0)) : reportedInput;
  const hasTokens = ['input', 'output', 'cachedInput', 'cacheWrite', 'reasoning'].some((key) => m[key] !== undefined);
  const completeness = !hasTokens ? 'unreported' : m.completeness === 'complete' && m.partial !== true ? 'complete' : 'partial';
  const turn: UsageLedgerTurn = {
    timestamp: record.ts, provider, model, sessionId, nativeSessionId, projectId, agentId, turnId,
    recordId: usageRecordId(m, record.ts), kind: m.kind === 'run' ? 'run' : 'turn',
    turns: count('turns') || 1, cacheSemantics, completeness, sourceKind: m.sourceKind === 'backfill' ? 'backfill' : 'live',
    input, output: count('output'), cachedInput, cacheWrite,
    reasoning: count('reasoning'), durationMs: count('durationMs'), costUsdEquiv: count('costUsdEquiv'),
  };
  if (turn.sourceKind === 'backfill') turn.recordId = usageBackfillRecordId(turn);
  return turn;
}

/**
 * Read day files (usageStoreFiles, oldest first), giving `each` every line's
 * record, or `null` for a damaged one. `damagedDay` is the latest day with a
 * damaged line or a file that couldn't be read: history is whole only after it.
 * `unreadableDays` counts file-level failures separately from malformed rows.
 */
export async function readStoredUsage(files: readonly string[], each: (record: unknown) => void, includeBackfill = false): Promise<{ damagedDay?: string; unreadableDays?: number }> {
  let damagedDay: string | undefined;
  let unreadableDays = 0;
  let directory: string | undefined;
  let clearedAt = -Infinity;
  for (const file of files) {
    let whole = true;
    try {
      if (path.dirname(file) !== directory) {
        clearedAt = readUsageLedgerPreferences(path.dirname(file)).clearedAt ?? -Infinity;
        directory = path.dirname(file);
      }
      const fd = openPlainFile(file, { maxBytes: USAGE_DAY_FILE_MAX_BYTES });
      const size = fs.fstatSync(fd).size;
      if (size === 0) { fs.closeSync(fd); continue; }
      const lines = new UsageLedgerLines();
      const day = usageFileDay(path.basename(file));
      const accept = (line: string | null) => {
        if (line === '') return;
        const decoded = line === null ? null : storedTurn(line);
        const record = decoded && decoded.ts.slice(0, 10) === day ? decoded : null;
        if (!record) whole = false;
        if (record && Date.parse(record.ts) <= clearedAt) return;
        if (includeBackfill || record?.meta.sourceKind !== 'backfill') each(record);
      };
      const input = fs.createReadStream(file, { fd, end: size - 1 });
      for await (const chunk of input) for (const line of lines.push(chunk as Buffer)) accept(line);
      accept(lines.finish());
      if (input.bytesRead !== size) { whole = false; unreadableDays++; }
    } catch (err) {
      // telemetry-exempt: logged; the other days still count, and the period isn't called whole
      warn('Could not read a usage file', err);
      whole = false;
      unreadableDays++;
    }
    // Files come oldest first, so this ends as the latest.
    if (!whole) damagedDay = usageFileDay(path.basename(file));
  }
  return { ...(damagedDay && { damagedDay }), ...(unreadableDays && { unreadableDays }) };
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
  let preferences: ReturnType<typeof readUsageLedgerPreferences>;
  try { preferences = readUsageLedgerPreferences(dir); }
  catch { /* telemetry-exempt: failed policy reads cannot establish continuous coverage */ return { joinsLogs: false }; }
  const saved = readTrackingSync(dir, now);
  if (typeof saved === 'string') return { joinsLogs: saved === 'none' };
  const oldest = oldestKeptUsageDay(now, preferences.retentionDays);
  return {
    startMs: Math.max(Date.parse(saved.since), oldest ? Date.parse(oldest) : 0, preferences.clearedAt ?? 0),
    joinsLogs: !saved.resumed && preferences.clearedAt === undefined,
  };
}

export function _resetUsageStoreForTesting(): void {
  pruneTimer?.stop();
  pruneTimer = null;
  store = null;
  tracking = undefined;
  broken = false;
  breakSaved = false;
  liveWrittenIds.clear();
  liveDay = undefined;
}
