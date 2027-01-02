import * as fs from 'fs';
import * as path from 'path';
import { homedir } from 'os';
import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { renameWithRetry, syncRecoveryDirectory } from '../util/atomic-file';
import { listenerSet } from '../util/listener-set';
import type {
  UsageBackfillProgress, UsageBackfillState, UsageExportFormat, UsageInsightsQuery, UsageLedgerReply, UsageLedgerTurn,
} from '../../shared/usage-ledger';
import { runUsageBackfill, readUsageBackfillState } from './usage-backfill';
import { clearUsageHistory, readUsageLedgerPreferences, setUsageRetentionDays } from './usage-attribution-store';
import { defaultUsageLedgerDir, readLedgerWindow, readUsageInsights } from './usage-insights';
import { openPlainFile, removePlainFile, requirePlainDir } from './usage-store-files.mjs';

export const BACKFILL_PROGRESS_THROTTLE_MS = 150;

let pending: Promise<unknown> = Promise.resolve();

interface ActiveBackfill {
  controller: AbortController;
  latest: UsageBackfillProgress;
  emit: (progress: UsageBackfillProgress, force?: boolean) => void;
  persistCancelled: boolean;
}

const activeBackfills = new Set<ActiveBackfill>();
const progressListeners = listenerSet<[progress: UsageBackfillProgress]>();

/** Subscribe to throttled usage backfill progress snapshots (including running=false resets). */
export const onUsageBackfillProgress = progressListeners.on;

/** Serializes retention, import, clear, export and dashboard reads with one another. */
export function withUsageLedger<T>(operation: () => Promise<T>): Promise<T> {
  const next = pending.then(operation);
  pending = next.catch((): undefined => undefined);
  return next;
}

export function isUsageBackfillRunning(): boolean {
  return activeBackfills.size > 0;
}

/**
 * Abort any queued or running usage backfill immediately without waiting behind
 * the ledger queue. Pass `{ persistCancelled: false }` on app shutdown so an
 * interrupted startup backfill retries cleanly on next launch.
 */
export function cancelUsageBackfill(options: { persistCancelled?: boolean } = {}): boolean {
  if (activeBackfills.size === 0) return false;
  for (const entry of activeBackfills) {
    if (!entry.controller.signal.aborted) {
      if (options.persistCancelled === false) entry.persistCancelled = false;
      entry.controller.abort();
      entry.emit({ ...entry.latest, running: true, phase: 'cancelling' }, true);
    }
  }
  return true;
}

export interface ManagedUsageBackfillOptions {
  home?: string;
  now?: number;
  onProgress?: (progress: UsageBackfillProgress) => void;
  batchSize?: number;
  throttleMs?: number;
}

async function runManagedBackfillInternal(
  options: ManagedUsageBackfillOptions,
  shouldRun?: () => boolean,
): Promise<UsageBackfillState | null> {
  const controller = new AbortController();
  const throttleMs = options.throttleMs ?? BACKFILL_PROGRESS_THROTTLE_MS;
  const sink = (progress: UsageBackfillProgress) => {
    options.onProgress?.(progress);
    progressListeners.emit(progress);
  };
  let lastEmitAt = 0;
  let lastProvider: UsageBackfillProgress['provider'];
  let lastPhase: UsageBackfillProgress['phase'] | undefined;
  let emittedOnce = false;
  const initial: UsageBackfillProgress = {
    running: true,
    phase: 'indexing',
    filesScanned: 0,
    bytesScanned: 0,
    turnsImported: 0,
    skipped: 0,
  };

  const emit = (progress: UsageBackfillProgress, force = false): void => {
    entry.latest = progress;
    const nowMs = Date.now();
    const providerChanged = progress.provider !== lastProvider;
    const cancellingStarted = progress.phase === 'cancelling' && lastPhase !== 'cancelling';
    const immediate = force || !emittedOnce || !progress.running || cancellingStarted || providerChanged;
    if (!immediate && nowMs - lastEmitAt < throttleMs) return;
    emittedOnce = true;
    lastEmitAt = nowMs;
    lastProvider = progress.provider;
    lastPhase = progress.phase;
    sink(progress);
  };

  const entry: ActiveBackfill = { controller, latest: initial, emit, persistCancelled: true };
  // Register BEFORE waiting on withUsageLedger so cancel_backfill aborts even while queued.
  activeBackfills.add(entry);
  try {
    return await withUsageLedger(async () => {
      if (shouldRun && !shouldRun()) return null;
      return runUsageBackfill(options.home, options.now, {
        signal: controller.signal,
        batchSize: options.batchSize,
        shouldPersistCancelled: () => entry.persistCancelled,
        onProgress: (progress) => {
          emit(controller.signal.aborted ? { ...progress, phase: 'cancelling' } : progress);
        },
      });
    });
  } finally {
    activeBackfills.delete(entry);
    if (emittedOnce) {
      emit({ ...entry.latest, running: false, provider: undefined }, true);
    }
  }
}

export async function runManagedUsageBackfill(options: ManagedUsageBackfillOptions = {}): Promise<UsageBackfillState> {
  return (await runManagedBackfillInternal(options))!;
}

export async function readUsageDashboard(query: UsageInsightsQuery): Promise<UsageLedgerReply> {
  const dir = defaultUsageLedgerDir();
  return { dashboard: {
    insights: await readUsageInsights(query, dir), retentionDays: readUsageLedgerPreferences(dir).retentionDays,
    backfill: readUsageBackfillState(dir),
  } };
}

export async function backfillUsageOnce(options: ManagedUsageBackfillOptions = {}): Promise<void> {
  const dir = defaultUsageLedgerDir();
  // Development and isolated test profiles must never import the user's provider history.
  if (path.resolve(dir) !== path.join(homedir(), '.clubhouse', 'usage')) return;
  await runManagedBackfillInternal(
    options,
    () => readUsageLedgerPreferences(dir).clearedAt === undefined && !readUsageBackfillState(dir),
  );
}

export const updateUsageRetention = (days: Parameters<typeof setUsageRetentionDays>[1]): Promise<void> =>
  setUsageRetentionDays(defaultUsageLedgerDir(), days);

export function clearLocalUsageHistory(): void {
  clearUsageHistory(defaultUsageLedgerDir());
}

const EXPORT_COLUMNS = [
  'timestamp', 'recordId', 'provider', 'model', 'sessionId', 'nativeSessionId', 'projectId', 'agentId', 'turnId', 'kind', 'turns',
  'input', 'output', 'cachedInput', 'cacheWrite', 'reasoning', 'durationMs', 'costUsdEquiv', 'cacheSemantics', 'sourceKind', 'completeness',
] as const;

export function usageCsvField(value: string | number | undefined): string {
  if (value === undefined) return '';
  if (typeof value === 'number') return String(value);
  // eslint-disable-next-line no-control-regex -- Spreadsheet formula guards must catch leading control characters.
  const safe = /^[\s\u0000-\u001f]*[=+@-]|^[\t\r\n]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function* usageExportRows(format: UsageExportFormat, turns: readonly UsageLedgerTurn[]): Iterable<string> {
  if (format === 'csv') {
    yield EXPORT_COLUMNS.join(',') + '\r\n';
    for (const turn of turns) yield EXPORT_COLUMNS.map((key) => usageCsvField(turn[key])).join(',') + '\r\n';
    return;
  }
  yield '{"version":1,"turns":[\n';
  for (const [index, turn] of turns.entries()) {
    const exact = Object.fromEntries(EXPORT_COLUMNS.map((key) => [key, turn[key]]));
    yield `${index ? ',\n' : ''}${JSON.stringify(exact)}`;
  }
  yield '\n]}\n';
}

function within(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

export async function exportUsageLedger(file: string, format: UsageExportFormat, query: UsageInsightsQuery): Promise<void> {
  const dir = defaultUsageLedgerDir();
  const parent = fs.realpathSync(path.dirname(file));
  const destination = path.join(parent, path.basename(file));
  const blocked = [dir, ...['.claude', '.codex', '.copilot', '.gemini'].map((name) => path.join(homedir(), name))];
  if (blocked.some((folder) => within(folder, destination) || (fs.existsSync(folder) && within(fs.realpathSync(folder), destination)))) {
    throw new Error('Choose a location outside usage and provider storage.');
  }
  const parentStat = requirePlainDir(parent);
  const { turns } = await readLedgerWindow(query, dir);
  const temp = path.join(parent, `.usage-export-${randomUUID()}.tmp`);
  const fd = openPlainFile(temp, { flags: fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, mode: 0o600 });
  try {
    const output = fs.createWriteStream(temp, { fd, flush: true });
    await pipeline(Readable.from(usageExportRows(format, turns)), output);
    // Publish the already flushed stream without buffering the export as text.
    await renameWithRetry(temp, destination, {
      prepare: () => Promise.resolve(),
      check: () => {
        const current = requirePlainDir(parent);
        if (current.dev !== parentStat.dev || current.ino !== parentStat.ino) throw new Error('Export destination changed.');
        fs.closeSync(openPlainFile(temp));
        if (fs.lstatSync(destination, { throwIfNoEntry: false })) fs.closeSync(openPlainFile(destination));
      },
    });
    syncRecoveryDirectory(parent);
  } catch (err) {
    // telemetry-exempt: the caller returns a static error; discard only this staging file.
    try { removePlainFile(temp); } catch { /* telemetry-exempt: no additional cleanup on an unsafe path */ }
    throw err;
  }
}
