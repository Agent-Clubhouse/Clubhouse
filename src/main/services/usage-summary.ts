/**
 * Settings › Usage (shared/usage-summary.ts). Reads the durable usage store
 * (usage-attribution-store.ts) and the `core:usage` lines of the local log
 * folder, which hold turns from before the store, through the same aggregator as
 * scripts/usage-rollup.mjs, and each provider's plan limits through
 * provider-quota.ts (token-free, cached; nothing is read for a provider
 * whose limits can't be). Nothing here is exported; a paired client can read the
 * summary, and the projections also come with its helper-routing read (#5044).
 */
import * as fs from 'fs';
import * as path from 'path';
import { createInterface } from 'readline';
import { PROVIDER_DESCRIPTORS } from '../../shared/providers/descriptors';
import type { QuotaView } from '../../shared/helper-routing';
import {
  quotaBars, quotaProjections, sameReset,
  type QuotaBar, type QuotaHistorySampleV2, type QuotaProjection,
} from '../../shared/quota-pace';
import { rollupUsage } from '../../shared/usage-rollup.mjs';
import type {
  ProviderQuotaHistorySeries, UsageRoleRow, UsageSummary, UsageSummaryDays, UsageSummaryProvider,
} from '../../shared/usage-summary';
import { getLogDir } from '../telemetry/local-control';
import { appLog } from './log-service';
import * as logSettings from './log-settings';
import { forceProviderQuota, peekQuotaWindowTimes, readProviderQuota } from './provider-quota';
import { mixedPoolSummary } from './provider-quota-summary';
import * as quotaHistoryService from './quota-history';
import { readUsageStoreCoverage, usageRecordingAllowed, usageStoreDir, usageStoreFiles, type UsageStoreCoverage } from './usage-attribution-store';
import { openPlainFile, USAGE_DAY_FILE_MAX_BYTES, usageFileDay } from './usage-store-files.mjs';

const DAY_MS = 24 * 60 * 60_000;
const HISTORY_LOOKBACK_MS = 15 * DAY_MS;
const MAX_HISTORY_SERIES_PER_PROVIDER = 12;
const MAX_HISTORY_SAMPLES_PER_SERIES = 360;

/**
 * The parsed `core:usage` lines of the usage store (`storeDir`) and the local
 * log files. A turn in both is there twice: rollupUsage counts it once by its
 * record id. An unreadable line is `null` (counted as malformed). With `since`
 * (a UTC day), a file from well before it is skipped unread, and a line from
 * before it isn't parsed, so the work follows the period asked for, not the
 * size of the log folder.
 */
export async function readUsageRecords(dir: string, since?: string, storeDir?: string): Promise<unknown[]> {
  const stored = storeDir ? usageStoreFiles(storeDir, since) : [];
  return (await readUsageFiles(stored ?? [], await logFiles(dir, since), since)).records;
}

interface LogFile {
  file: string;
  /** The recorder run that wrote it, and its place among that run's files. */
  run: string;
  chunk: number;
  runStartMs: number;
}

/**
 * The log files that may hold turns from `since` on, each run's in the order
 * written. A clock set back can date a file before a turn in it, so one last
 * written up to a day before `since` is read too; its older lines are left out
 * one by one.
 */
async function logFiles(dir: string, since?: string): Promise<LogFile[]> {
  let names: string[];
  try {
    names = (await fs.promises.readdir(dir)).filter((n) => /^telemetry-.*\.jsonl$/.test(n));
  } catch (err) {
    // telemetry-exempt: no log folder yet is no usage lines
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') appLog('core:usage', 'warn', 'Could not list the log folder', { meta: { code: (err as NodeJS.ErrnoException).code ?? 'error' } });
    return [];
  }
  const oldestMs = since ? Date.parse(`${since}T00:00:00.000Z`) - DAY_MS : NaN;
  const files: LogFile[] = [];
  for (const name of names) {
    if (!Number.isNaN(oldestMs)) {
      try {
        if ((await fs.promises.stat(path.join(dir, name))).mtimeMs < oldestMs) continue;
      } catch {
        // telemetry-exempt: a file retention just removed; nothing to read
        continue;
      }
    }
    const parts = /^telemetry-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2}(?:\.\d{3})?)(?:\.(\d+))?\.jsonl$/.exec(name);
    files.push({
      file: path.join(dir, name),
      run: parts ? parts.slice(1, 5).join('-') : name,
      chunk: Number(parts?.[5] ?? 0),
      runStartMs: parts ? Date.parse(`${parts[1]}T${parts[2]}:${parts[3]}:${parts[4]}Z`) : 0,
    });
  }
  return files.sort((a, b) => (a.run === b.run ? a.chunk - b.chunk : a.run < b.run ? -1 : 1));
}

/** In reading order: a turn in the log, or a sign that lines before it are gone. */
interface LogMark { at: number; hole: boolean }

/**
 * From when (ms) the logs hold turns with no known hole up to `before`,
 * where the store takes over. A guide to what is missing, never proof that
 * nothing is: logging turned off, or a run's files deleted whole, leave no trace.
 */
function logsStart(marks: readonly LogMark[], before = Infinity): number | undefined {
  let start: number | undefined;
  for (const { at, hole } of marks) {
    if (at >= before) continue;
    start = hole ? undefined : start ?? at;
  }
  return start;
}

/** When a `Usage turn` record's turn ended, as the rollup dates it. `undefined` for any other record. */
function turnTime(record: unknown): number | undefined {
  const r = record as { ns?: unknown; msg?: unknown; ts?: unknown; meta?: { at?: unknown } | null } | null;
  if (typeof r !== 'object' || r?.ns !== 'core:usage' || r.msg !== 'Usage turn' || !r.meta || typeof r.meta !== 'object') return undefined;
  const at = Date.parse(typeof r.meta.at === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(r.meta.at) ? r.meta.at : String(r.ts));
  return Number.isNaN(at) ? undefined : at;
}

/** A line of the usage store, or `null` for one that isn't a whole turn: a write was cut short, or it was changed. */
function storedTurn(line: string): unknown {
  try {
    const record: unknown = JSON.parse(line);
    return turnTime(record) === undefined ? null : record;
  } catch {
    // telemetry-exempt: the caller marks the day damaged
    return null;
  }
}

async function readUsageFiles(stored: readonly string[], logs: readonly LogFile[], since?: string): Promise<{ records: unknown[]; marks: LogMark[]; damagedDay?: string }> {
  const records: unknown[] = [];
  const marks: LogMark[] = [];
  const readLog = async (file: string): Promise<void> => {
    try {
      const lines = createInterface({ input: fs.createReadStream(file, 'utf-8'), crlfDelay: Infinity });
      for await (const line of lines) {
        const dropped = line.startsWith('{"t":"dropped"');
        if (!dropped && !line.includes('"core:usage"')) continue;
        // The recorder writes `ts` first: a line from before the period isn't parsed at all. A turn has its own time, `at`.
        const ts = /"ts":"(\d{4}-\d{2}-\d{2}[^"]*)"/.exec(line)?.[1];
        const turnDay = dropped ? undefined : /"at":"(\d{4}-\d{2}-\d{2})T/.exec(line)?.[1];
        if (since && ts && (turnDay ?? ts.slice(0, 10)) < since) continue;
        const at = Date.parse(ts ?? '');
        if (dropped) {
          // The recorder left out diagnostic lines, and doesn't say whose.
          if (/"diag":[1-9]/.test(line)) marks.push({ at, hole: true });
          continue;
        }
        try {
          const record = JSON.parse(line) as { ns?: unknown; msg?: unknown } | null;
          records.push(record);
          if (record?.ns === 'core:usage' && typeof record.msg === 'string' && record.msg.startsWith('Usage lines dropped')) marks.push({ at, hole: true });
          const turnAt = turnTime(record);
          if (turnAt !== undefined && !(since && turnAt < Date.parse(`${since}T00:00:00.000Z`))) marks.push({ at: turnAt, hole: false });
        } catch {
          // telemetry-exempt: counted by the rollup as malformed
          records.push(null);
          marks.push({ at, hole: true });
        }
      }
    } catch (err) {
      // telemetry-exempt: a file retention removed while it was read; the others still count
      appLog('core:usage', 'warn', 'Could not read a log file for usage', { meta: { code: (err as NodeJS.ErrnoException).code ?? 'error' } });
      marks.push({ at: 0, hole: true });
    }
  };
  let damagedDay: string | undefined;
  for (const file of stored) {
    let whole = true;
    try {
      const fd = openPlainFile(file, { maxBytes: USAGE_DAY_FILE_MAX_BYTES });
      for await (const line of createInterface({ input: fs.createReadStream(file, { fd, encoding: 'utf-8' }), crlfDelay: Infinity })) {
        if (!line) continue;
        const record = storedTurn(line);
        records.push(record);
        if (!record) whole = false;
      }
    } catch (err) {
      // telemetry-exempt: logged; the other days still count, and the period isn't called whole
      appLog('core:usage', 'warn', 'Could not read a usage file', { meta: { code: (err as NodeJS.ErrnoException).code ?? 'error' } });
      whole = false;
    }
    // Files come oldest first, so this ends as the latest.
    if (!whole) damagedDay = usageFileDay(path.basename(file));
  }
  let previous: LogFile | undefined;
  for (const log of logs) {
    // A run's files are numbered from 0; a missing number was rotated away.
    if (log.chunk !== (previous?.run === log.run ? previous.chunk + 1 : 0)) marks.push({ at: log.runStartMs, hole: true });
    await readLog(log.file);
    previous = log;
  }
  return { records, marks, ...(damagedDay && { damagedDay }) };
}

/**
 * The burn-rate projections of one provider's reading, by window key
 * (quota-pace.ts). Empty with too few readings. Settings > Usage and a phone's
 * helper-routing read (#5044) both get theirs here, so they say the same.
 */
export function providerQuotaProjections(providerId: string, quota: QuotaView | undefined, history: typeof quotaHistoryService.quotaHistory = quotaHistoryService.quotaHistory, now: number = Date.now()): Record<string, QuotaProjection[]> {
  return quota ? quotaProjections(quotaBars(quota), history(providerId), now) : {};
}

function sanitizeHistorySample(raw: QuotaHistorySampleV2): QuotaHistorySampleV2 | undefined {
  if (!Number.isFinite(raw.at) || raw.at < 0) return undefined;
  if (!Number.isFinite(raw.usedPercent) || raw.usedPercent < 0 || raw.usedPercent > 100) return undefined;
  const resetsAt = raw.resetsAt === null ? null : (Number.isFinite(raw.resetsAt) && raw.resetsAt >= 0 ? raw.resetsAt : undefined);
  if (resetsAt === undefined) return undefined;
  const activity = raw.activity && Number.isInteger(raw.activity.fixedActive) && raw.activity.fixedActive >= 0
    && Number.isInteger(raw.activity.helperActive) && raw.activity.helperActive >= 0
    ? { fixedActive: raw.activity.fixedActive, helperActive: raw.activity.helperActive }
    : undefined;
  return {
    at: raw.at,
    usedPercent: raw.usedPercent,
    resetsAt,
    ...(raw.limitReached === true && { limitReached: true }),
    ...(activity && { activity }),
  };
}

function selectUniformIndices(sortedIndices: readonly number[], limit: number): number[] {
  if (sortedIndices.length <= limit) return [...sortedIndices];
  if (limit <= 1) return [sortedIndices[0]];
  if (limit === 2) return [sortedIndices[0], sortedIndices[sortedIndices.length - 1]];
  const out: number[] = [sortedIndices[0]];
  const lastIdx = sortedIndices.length - 1;
  for (let k = 1; k < limit - 1; k++) {
    const pos = Math.round((k * lastIdx) / (limit - 1));
    const clamped = Math.min(lastIdx - 1, Math.max(1, pos));
    const value = sortedIndices[clamped];
    if (value !== out[out.length - 1]) out.push(value);
  }
  out.push(sortedIndices[lastIdx]);
  return out;
}

function boundHistorySamples(samples: readonly QuotaHistorySampleV2[], maxSamples: number): QuotaHistorySampleV2[] {
  const ordered = samples
    .map(sanitizeHistorySample)
    .filter((s): s is QuotaHistorySampleV2 => s !== undefined)
    .sort((a, b) => a.at - b.at);
  if (ordered.length <= maxSamples) return ordered;
  const keep = new Set<number>([0, ordered.length - 1]);
  for (let i = 1; i < ordered.length; i++) {
    if (!sameReset(ordered[i].resetsAt, ordered[i - 1].resetsAt) || ordered[i].usedPercent < ordered[i - 1].usedPercent) {
      keep.add(i - 1);
      keep.add(i);
    }
  }
  const sortedKeep = [...keep].sort((a, b) => a - b);
  if (sortedKeep.length > maxSamples) {
    return selectUniformIndices(sortedKeep, maxSamples).map((i) => ordered[i]);
  }
  if (keep.size < maxSamples) {
    const step = (ordered.length - 1) / (maxSamples - 1);
    for (let k = 1; k < maxSamples - 1 && keep.size < maxSamples; k++) {
      keep.add(Math.round(k * step));
    }
  }
  return [...keep].sort((a, b) => a - b).map((i) => ordered[i]);
}

function historyWindowMeta(windowKey: string, bars: readonly QuotaBar[]): { label: string; group?: string } {
  const matched = bars.find((b) => b.key === windowKey);
  if (matched) return { label: matched.label, ...(matched.group !== undefined && { group: matched.group }) };
  if (windowKey === 'weekly') return { label: 'Weekly' };
  if (windowKey === 'fiveHour') return { label: '5-hour' };
  if (windowKey === 'daily') return { label: 'Daily' };
  if (windowKey.startsWith('model:')) {
    const raw = windowKey.slice('model:'.length);
    const name = raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : 'Model';
    return { label: `Weekly, ${name}` };
  }
  if (windowKey.startsWith('bucket:')) {
    const parts = windowKey.slice('bucket:'.length).split('|');
    const group = parts[0] || undefined;
    const win = parts[1] || '';
    const label = win === 'weekly' || win === 'week' ? 'Weekly'
      : win === '5h' || win === 'fiveHour' || win === 'five_hour' ? '5-hour'
      : win === 'daily' || win === '1d' || win === '24h' ? 'Daily'
      : win || parts[2] || windowKey;
    return { label, ...(group !== undefined && { group }) };
  }
  return { label: windowKey };
}

function buildProviderQuotaHistory(
  providerId: string,
  bars: readonly QuotaBar[],
  readHistoryV2: typeof quotaHistoryService.quotaHistoryV2 | undefined,
  now: number,
): ProviderQuotaHistorySeries[] {
  if (!readHistoryV2) return [];
  const rawByKey = readHistoryV2(providerId, { since: now - HISTORY_LOOKBACK_MS, until: now });
  if (!rawByKey || typeof rawByKey !== 'object') return [];
  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  for (const bar of bars) {
    if (Object.prototype.hasOwnProperty.call(rawByKey, bar.key) && !seen.has(bar.key)) {
      orderedKeys.push(bar.key);
      seen.add(bar.key);
    }
  }
  for (const key of Object.keys(rawByKey)) {
    if (!seen.has(key)) {
      orderedKeys.push(key);
      seen.add(key);
    }
  }
  const series: ProviderQuotaHistorySeries[] = [];
  for (const windowKey of orderedKeys) {
    if (series.length >= MAX_HISTORY_SERIES_PER_PROVIDER) break;
    const rawSamples = rawByKey[windowKey];
    if (!Array.isArray(rawSamples) || rawSamples.length === 0) continue;
    const samples = boundHistorySamples(rawSamples, MAX_HISTORY_SAMPLES_PER_SERIES);
    if (samples.length === 0) continue;
    const meta = historyWindowMeta(windowKey, bars);
    series.push({ windowKey, ...meta, samples });
  }
  return series;
}

/** What the store vouches for, less everything up to the end of a day with a damaged or unreadable file. */
function storeCoverage(storeDir: string | undefined, damagedDay: string | undefined, now: number): UsageStoreCoverage {
  const coverage = storeDir ? readUsageStoreCoverage(storeDir, now) : { joinsLogs: true };
  if (!damagedDay) return coverage;
  const next = Date.parse(`${damagedDay}T00:00:00.000Z`) + DAY_MS;
  return {
    joinsLogs: false,
    // Damaged today: no day can be named yet.
    ...(coverage.startMs !== undefined && next <= now && { startMs: Math.max(coverage.startMs, next) }),
  };
}

export async function readUsageSummary(days: UsageSummaryDays, deps: { dir?: string; storeDir?: string; now?: number; refreshQuota?: boolean; readQuota?: typeof readProviderQuota; windowTimes?: typeof peekQuotaWindowTimes; history?: typeof quotaHistoryService.quotaHistory; historyV2?: typeof quotaHistoryService.quotaHistoryV2; linesRecorded?: boolean } = {}): Promise<UsageSummary> {
  const now = deps.now ?? Date.now();
  const since = new Date(now - (days - 1) * DAY_MS).toISOString().slice(0, 10);
  const dir = deps.dir ?? getLogDir();
  const storeDir = deps.storeDir ?? (deps.dir === undefined ? usageStoreDir(dir) : undefined);
  const sinceMs = Date.parse(`${since}T00:00:00.000Z`);
  const stored = storeDir ? usageStoreFiles(storeDir, since, now) : [];
  const { records, marks, damagedDay } = await readUsageFiles(stored ?? [], await logFiles(dir, since), since);
  const coverage = storeCoverage(stored ? storeDir : undefined, damagedDay, now);
  if (!stored) coverage.joinsLogs = false;
  const coverageStartMs = (coverage.joinsLogs ? logsStart(marks, coverage.startMs) : undefined) ?? coverage.startMs;
  // One pass: by provider, by global role, and by (provider, role).
  const byProvider = rollupUsage(records, { groupBy: ['provider'], alsoGroupBy: [['role'], ['provider', 'role']], since });
  const roleRows = byProvider.also[0] ?? [];
  const providerRoleRows = byProvider.also[1] ?? [];
  // `refreshQuota` is the page just opened: ask each CLI now, and wait longer for the answer.
  const readQuota = deps.readQuota ?? (deps.refreshQuota ? async (id: string): Promise<QuotaView> => {
    const { quota, outcome } = await forceProviderQuota(id);
    // The service retains recent evidence for its other consumers even when
    // this read fails or times out. Those numbers aren't this refresh's answer:
    // Settings keeps its dated bars and marks the refresh as missed instead.
    if (outcome === 'failed' || outcome === 'timed_out') {
      return {
        state: 'unknown', unknownReason: outcome === 'failed' ? 'read_failed' : 'not_read',
        source: quota.source, asOf: quota.asOf,
      };
    }
    return quota;
  } : readProviderQuota);
  const history = deps.history ?? quotaHistoryService.quotaHistory;
  const historyV2 = deps.historyV2 ?? (typeof quotaHistoryService.quotaHistoryV2 === 'function' ? quotaHistoryService.quotaHistoryV2 : undefined);
  const windowTimes = deps.windowTimes ?? peekQuotaWindowTimes;
  const known = new Set<string>();
  const providers: UsageSummaryProvider[] = await Promise.all(Object.values(PROVIDER_DESCRIPTORS).map(async (d) => {
    known.add(d.id);
    const row = byProvider.rows.find((r) => r.provider === d.id);
    const quotaKind = d.helperRouting.quota;
    const raw = quotaKind === 'reader' ? await readQuota(d.id).catch((): undefined => undefined) : undefined;
    const quota = raw && (mixedPoolSummary(d.id, raw, deps.now ?? Date.now())?.quota ?? raw);
    const { provider: _p, ...usage } = row ?? {};
    const bars = quotaBars(quota);
    const readNow = deps.now ?? Date.now();
    // Taken straight after the read, so they are the times of the windows it answered with.
    const times = quota ? windowTimes(d.id) : {};
    const windowReadAt = Object.fromEntries(bars.flatMap((b) => (times[b.key] === undefined ? [] : [[b.key, new Date(times[b.key]).toISOString()]])));
    // Timed after the read, which may just have added a reading.
    const projections = providerQuotaProjections(d.id, quota, history, readNow);
    const series = quotaKind === 'reader' ? buildProviderQuotaHistory(d.id, bars, historyV2, readNow) : [];
    const providerRoles: UsageRoleRow[] = providerRoleRows
      .filter((r) => r.provider === d.id)
      .map(({ provider: _rp, role, ...t }) => ({ role: role ?? 'unknown', ...t }));
    return {
      id: d.id, name: d.displayName, quotaKind, ...(quota && { quota }),
      ...(Object.keys(windowReadAt).length > 0 && { windowReadAt }),
      ...(Object.keys(projections).length > 0 && { projections }),
      ...(series.length > 0 && { quotaHistory: series }),
      ...(row && { usage: usage as UsageSummaryProvider['usage'] }),
      roles: providerRoles,
    };
  }));
  const otherProviders = byProvider.rows.filter((r) => !known.has(r.provider ?? '')).map(({ provider, ...t }) => ({ provider: provider ?? 'unknown', ...t }));
  const roles = roleRows.map(({ role, ...t }) => ({ role: role ?? 'unknown', ...t }));
  let linesRecorded = deps.linesRecorded;
  let settingsRead = true;
  if (linesRecorded === undefined) {
    try {
      linesRecorded = usageRecordingAllowed(logSettings.getSettings());
    } catch {
      // telemetry-exempt: the page then says only that no lines were found
      linesRecorded = true;
      settingsRead = false;
    }
  }
  return {
    days, since,
    ...(coverageStartMs !== undefined && { coverageStart: new Date(coverageStartMs).toISOString().slice(0, 10) }),
    // Only the store can vouch for a whole period, and only while turns are being recorded.
    partialHistory: !linesRecorded || !settingsRead || coverage.startMs === undefined || coverage.startMs > sinceMs,
    providers, roles, otherProviders, noLines: byProvider.noLines, linesRecorded,
  };
}
