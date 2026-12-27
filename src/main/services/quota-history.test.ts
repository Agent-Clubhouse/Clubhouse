import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuotaWindow } from '../../shared/helper-routing';
import {
  QUOTA_HISTORY_MAX_SAMPLES, QUOTA_HISTORY_MIN_GAP_MS, QUOTA_HISTORY_RETENTION_MS, QUOTA_HISTORY_FULL_RESOLUTION_MS,
  QUOTA_HISTORY_MAX_WINDOWS, QUOTA_HISTORY_BUCKET_MS, compactQuotaHistory, quotaHistory, quotaHistoryV2,
  recordQuotaHistory, readQuotaPacingCohorts, recordQuotaPacingCohorts,
} from './quota-history';
import { QuotaPacingTracker, setQuotaPacingPersistence, observeQuotaPacingSample, peekQuotaPacingRatio, _resetQuotaPacingForTesting } from './helper-quota-pacing';
import type { QuotaView } from '../../shared/helper-routing';
import { FIVE_HOUR_WINDOW_MS, WEEKLY_WINDOW_MS, quotaBars, quotaProjections, type QuotaHistorySampleV2 } from '../../shared/quota-pace';
import { computeBurnDecomposition } from './quota-burn-forecast';
import { readUsageSummary } from './usage-summary';
import { resetAllSettingsStoresForTests } from './settings-store';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
// recordQuotaHistory never waits for the disk, so the tests wait for the real store's own write
// (temp file, flush, rename) instead of polling for the file under a deadline (#5530, #4892).
const writes = vi.hoisted(() => [] as Promise<void>[]);
vi.mock('./settings-store', async (original) => {
  const real = await original<typeof import('./settings-store')>();
  return { ...real, createSettingsStore: (...args: Parameters<typeof real.createSettingsStore>) => {
    const store = real.createSettingsStore(...args);
    return { ...store, save: (...save: Parameters<typeof store.save>) => { const saved = store.save(...save); writes.push(saved); return saved; } };
  } };
});
/** Every save so far has reached the disk. */
const written = async () => { await Promise.all(writes.splice(0)); };

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const START = NOW - QUOTA_HISTORY_RETENTION_MS;
const RESET = NOW + 5 * 86_400_000;
const week = (usedPercent: number, asOf: number, extra: Partial<QuotaWindow> = {}): QuotaWindow => ({ name: 'week', usedPercent, resetsAt: RESET, asOf, ...extra });

let dir: string;
const file = () => path.join(dir, 'usage-quota-history.json');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  _resetQuotaPacingForTesting();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-history-'));
  vi.spyOn(app, 'getPath').mockReturnValue(dir);
  resetAllSettingsStoresForTests();
});
// A save a test didn't wait for finishes before its folder goes, so it can't reach the next test's.
afterEach(async () => { await Promise.allSettled(writes.splice(0)); fs.rmSync(dir, { recursive: true, force: true }); setQuotaPacingPersistence(undefined); vi.useRealTimers(); });

describe('quota history', () => {
  it('keeps times, percentages and reset times per window, and nothing else from the reading', async () => {
    recordQuotaHistory('antigravity-cli', [
      week(10, NOW),
      { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly Limit', window: 'weekly', usedPercent: 4, resetsAt: RESET, asOf: NOW, limitReached: true, account: 'person@example.com' } as QuotaWindow,
    ], NOW);
    await written();
    expect(fs.existsSync(file())).toBe(true);
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ version: 2, pacingCohorts: [], providers: { 'antigravity-cli': {
      weekly: [{ at: NOW, usedPercent: 10, resetsAt: RESET }], 'bucket:Gemini Models|weekly|Weekly Limit': [{ at: NOW, usedPercent: 4, resetsAt: RESET, limitReached: true }],
    } } });
  });

  it('is there after a restart', async () => {
    recordQuotaHistory('codex-cli', [week(10, NOW)], NOW);
    await written();
    expect(fs.existsSync(file())).toBe(true);
    resetAllSettingsStoresForTests();
    expect(quotaHistory('codex-cli')).toEqual({ weekly: [[NOW, 10, RESET]] });
    expect(quotaHistory('claude-code')).toEqual({});
  });

  it('adds a reading when it changed or enough time passed, and never an older one again', () => {
    recordQuotaHistory('codex-cli', [week(10, NOW)], NOW);
    recordQuotaHistory('codex-cli', [week(10, NOW + 1_000)], NOW + 1_000);
    recordQuotaHistory('codex-cli', [week(11, NOW + 2_000)], NOW + 2_000);
    recordQuotaHistory('codex-cli', [week(12, NOW + 2_000)], NOW + 3_000);
    recordQuotaHistory('codex-cli', [week(11, NOW + 2_000 + QUOTA_HISTORY_MIN_GAP_MS)], NOW + 2_000 + QUOTA_HISTORY_MIN_GAP_MS);
    expect(quotaHistory('codex-cli').weekly.map((s) => [s[0] - NOW, s[1]])).toEqual([[0, 10], [2_000, 11], [2_000 + QUOTA_HISTORY_MIN_GAP_MS, 11]]);
  });

  it('drops readings past retention and keeps at most the cap', () => {
    // A full file to start from: recording each of them would queue 1,200 saves, which a slow Windows disk cannot finish in time.
    fs.writeFileSync(file(), JSON.stringify({ providers: { 'codex-cli': { weekly: Array.from({ length: QUOTA_HISTORY_MAX_SAMPLES }, (_, i) => [NOW + i, i % 100, RESET]) } } }));
    expect(quotaHistory('codex-cli').weekly).toHaveLength(QUOTA_HISTORY_MAX_SAMPLES);
    for (let i = QUOTA_HISTORY_MAX_SAMPLES; i < QUOTA_HISTORY_MAX_SAMPLES + 5; i++) recordQuotaHistory('codex-cli', [week(i % 100, NOW + i)], NOW + i);
    const kept = quotaHistory('codex-cli').weekly;
    expect(kept).toHaveLength(QUOTA_HISTORY_MAX_SAMPLES);
    expect(kept.at(-1)).toEqual([NOW + QUOTA_HISTORY_MAX_SAMPLES + 4, 4, RESET]);
    const later = NOW + QUOTA_HISTORY_RETENTION_MS + 60_000;
    recordQuotaHistory('codex-cli', [week(50, later, { resetsAt: later + 86_400_000 })], later);
    expect(quotaHistory('codex-cli').weekly).toEqual([[later, 50, later + 86_400_000]]);
  });

  it('keeps nothing for a window it can’t place: no percentage, unknown key, or already reset', () => {
    recordQuotaHistory('codex-cli', [
      { name: 'week', resetsAt: RESET, asOf: NOW },
      { name: 'week_opus', usedPercent: 3, resetsAt: NOW - 1, asOf: NOW },
      { name: 'window', usedPercent: 100, resetsAt: RESET, asOf: NOW },
    ], NOW);
    expect(quotaHistory('codex-cli')).toEqual({});
  });

  it('ignores anything in the file that isn’t a reading', () => {
    fs.writeFileSync(file(), JSON.stringify({ providers: { 'codex-cli': { weekly: [[NOW, 10, RESET], ['x', 1, 2], [1, 2]], bad: 'x' }, other: 3 } }));
    expect(quotaHistory('codex-cli')).toEqual({ weekly: [[NOW, 10, RESET]] });
    expect(quotaHistory('other')).toEqual({});
  });
});


describe('quota history under sustained helper churn', () => {
  // 43,201 session events per window. Resets and exhaustion fall inside buckets.
  function busyWindow(period: number): QuotaHistorySampleV2[] {
    return Array.from({ length: QUOTA_HISTORY_RETENTION_MS / 30_000 + 1 }, (_, i) => {
      const at = START + i * 30_000;
      const elapsed = (at - START + 3 * HOUR + 7 * 60_000) % period;
      const remaining = period - elapsed;
      const spike = at === START + 97 * 60_000 || at === NOW - 31 * 60_000;
      // A one-reading limit signal independent of the percentage, right at the tier boundary.
      const pulse = at === NOW - QUOTA_HISTORY_FULL_RESOLUTION_MS;
      return {
        at, resetsAt: at + remaining,
        usedPercent: remaining <= 11 * 60_000 ? 100 : spike ? 99 : Math.floor(9000 * elapsed / period) / 100,
        ...((pulse || remaining <= 11 * 60_000) && { limitReached: true as const }),
        activity: { fixedActive: 1 + i % 2, helperActive: i % 7 },
      };
    });
  }

  function checkCoverage(rows: QuotaHistorySampleV2[], raw: QuotaHistorySampleV2[]) {
    expect(rows.length).toBeLessThanOrEqual(QUOTA_HISTORY_MAX_SAMPLES);
    expect(rows[0]).toEqual(raw[0]);
    expect(rows.at(-1)).toEqual(raw.at(-1));
    const byTime = new Map(rows.map((row) => [row.at, row]));
    for (let i = 1; i < raw.length; i++) {
      const prev = raw[i - 1], curr = raw[i];
      if (prev.resetsAt !== curr.resetsAt || prev.limitReached !== curr.limitReached || prev.usedPercent > curr.usedPercent) {
        expect(byTime.get(prev.at)).toEqual(prev);
        expect(byTime.get(curr.at)).toEqual(curr);
      }
    }
    expect(new Set(rows.map((r) => Math.floor(r.at / QUOTA_HISTORY_BUCKET_MS))).size).toBe(15 * 48 + 1);
    expect(compactQuotaHistory(rows, NOW)).toEqual(rows);
  }

  it.each([WEEKLY_WINDOW_MS, FIVE_HOUR_WINDOW_MS])('keeps all 15 days and both sides of every event (period %i ms)', (period) => {
    const raw = busyWindow(period);
    checkCoverage(compactQuotaHistory(raw, NOW), raw);
    // Repeated saves can only see what survived the last one. Advance through the 48h boundary.
    let rows: QuotaHistorySampleV2[] = [];
    for (let i = 0; i < raw.length; i += 60) {
      const batch = raw.slice(i, i + 60);
      rows = compactQuotaHistory([...rows, ...batch], batch.at(-1)!.at);
    }
    checkCoverage(rows, raw);
  });

  it('keeps the rolling cutoff within one bucket even when whole percentages form long plateaus', () => {
    const raw = busyWindow(FIVE_HOUR_WINDOW_MS).filter((_, i) => i % 2 === 0)
      .map((row) => ({ ...row, usedPercent: Math.floor(row.usedPercent) }));
    const rows = compactQuotaHistory(raw, NOW);
    checkCoverage(rows, raw);
    // As each retained sample ages out, the next one becomes the oldest.
    expect(Math.max(...rows.slice(1).map((r, i) => r.at - rows[i].at))).toBeLessThanOrEqual(QUOTA_HISTORY_BUCKET_MS);
  });

  it('migrates a dense legacy window, appends a new reading and reopens the compacted v2 file', async () => {
    const raw = busyWindow(WEEKLY_WINDOW_MS);
    const tuples = raw.slice(0, -1).map((s) => [s.at, s.usedPercent, s.resetsAt]);
    fs.writeFileSync(file(), JSON.stringify({ providers: { 'codex-cli': { weekly: tuples } } }));
    const latest = raw.at(-1)!;
    recordQuotaHistory('codex-cli', [week(latest.usedPercent, NOW, { resetsAt: latest.resetsAt })], NOW, { activity: latest.activity });
    await written();
    const kept = quotaHistoryV2('codex-cli').weekly;
    expect(kept.length).toBeLessThanOrEqual(QUOTA_HISTORY_MAX_SAMPLES);
    expect(kept.at(-1)).toEqual(latest);
    expect(quotaHistory('codex-cli').weekly[0]).toEqual(tuples[0]);
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).version).toBe(2);
    resetAllSettingsStoresForTests();
    expect(quotaHistoryV2('codex-cli').weekly).toEqual(kept);
  });

  it('bounds the actual v2 file and the usage payload across 32 busy windows and reloads unchanged', async () => {
    const rows = compactQuotaHistory(busyWindow(FIVE_HOUR_WINDOW_MS), NOW);
    const windows = Object.fromEntries(Array.from({ length: QUOTA_HISTORY_MAX_WINDOWS }, (_, i) => [i ? `model:${i}` : 'fiveHour', rows]));
    fs.writeFileSync(file(), JSON.stringify({ version: 2, providers: { 'codex-cli': windows } }));
    recordQuotaPacingCohorts([], NOW);
    await written();
    expect(fs.statSync(file()).size).toBeLessThan(10 * 1024 * 1024);
    resetAllSettingsStoresForTests();
    expect(quotaHistoryV2('codex-cli')).toEqual(windows);
    const summary = await readUsageSummary(1, { dir, now: NOW, linesRecorded: true,
      readQuota: async () => ({ state: 'unknown', source: 'cli_query', asOf: null }), windowTimes: () => ({}) });
    const series = summary.providers.find((p) => p.id === 'codex-cli')!.quotaHistory!;
    expect(series).toHaveLength(12);
    expect(series.every((s) => s.samples.length <= 360 && s.samples[0].at === START && s.samples.at(-1)?.at === NOW)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(640 * 1024);
  });

  it('spreads complete reset pairs across every day when the pairs alone exceed the cap', () => {
    const period = QUOTA_HISTORY_RETENTION_MS / 2000;
    const raw = Array.from({ length: 4001 }, (_, i) => ({
      at: START + i * period / 2, resetsAt: START + (Math.floor(i / 2) + 1) * period, usedPercent: i % 2 ? 98 : 1,
    }));
    let incremental: QuotaHistorySampleV2[] = [];
    for (const row of raw) incremental = compactQuotaHistory([...incremental, row], row.at);
    for (const rows of [compactQuotaHistory(raw, NOW), incremental]) {
      expect(rows.length).toBeLessThanOrEqual(QUOTA_HISTORY_MAX_SAMPLES);
      expect(rows[0]).toEqual(raw[0]);
      expect(rows.at(-1)).toEqual(raw.at(-1));
      expect(Math.max(...rows.slice(1).map((r, i) => r.at - rows[i].at))).toBeLessThanOrEqual(HOUR);
      const drops = rows.filter((r, i) => i && r.at - rows[i - 1].at === period / 2 && r.usedPercent < rows[i - 1].usedPercent);
      for (let day = START; day < NOW; day += 24 * HOUR) {
        expect(drops.some((r) => r.at >= day && r.at < day + 24 * HOUR)).toBe(true);
      }
      expect(compactQuotaHistory(rows, NOW)).toEqual(rows);
    }
  });

  it('keeps the hard cap even when a legacy file extends well past the local clock', () => {
    const tuples = Array.from({ length: 2000 }, (_, i) => [NOW + i * HOUR, 10, null]);
    fs.writeFileSync(file(), JSON.stringify({ providers: { 'codex-cli': { weekly: tuples } } }));
    const kept = quotaHistory('codex-cli').weekly;
    expect(kept.length).toBeLessThanOrEqual(QUOTA_HISTORY_MAX_SAMPLES);
    expect(kept.at(-1)).toEqual(tuples.at(-1));
  });

  it('keeps recent projections and fixed vs helper burn through a dense burst over old history', () => {
    const old = Array.from({ length: 13 * 48 }, (_, i) => ({ at: START + i * QUOTA_HISTORY_BUCKET_MS, usedPercent: 0, resetsAt: null }));
    const recent = Array.from({ length: 24 * 240 + 1 }, (_, i) => ({
      at: NOW - 24 * HOUR + i * 15_000, resetsAt: RESET,
      usedPercent: 10 + i / 240 + Math.max(0, i / 240 - 12),
      activity: { fixedActive: 1, helperActive: i > 12 * 240 ? 1 + i % 7 : 0 },
    }));
    const rows = compactQuotaHistory([...old, ...recent], NOW);
    expect(rows[0]).toEqual(old[0]);
    const bars = quotaBars({ state: 'known', source: 'cli_query', asOf: new Date(NOW).toISOString(),
      weekly: { usedPercent: 46, resetsAt: new Date(RESET).toISOString() } });
    const projections = (samples: QuotaHistorySampleV2[]) => quotaProjections(bars, {
      weekly: samples.map((s) => [s.at, s.usedPercent, s.resetsAt] as const),
    }, NOW);
    expect(projections(rows)).toEqual(projections(recent));
    expect(computeBurnDecomposition({ provider: 'codex-cli', pool: 'default', windowKey: 'weekly', now: NOW,
      usedBp: 4600, ceilingBp: 10000, resetsAtMs: RESET, samples: rows.filter((r) => r.resetsAt === RESET),
      activeFixedCount: 1, activeHelperCount: 1 })).toMatchObject({
      confidence: 'qualified', fixedRateBpPerHr: 100, helperRateBpPerHr: 100,
    });
  });
});

describe('v2 durable time series', () => {
  it('migrates every valid v1 tuple and writes v2 without losing old windows or privacy', async () => {
    const tuples = [[NOW - 60_000, 10, RESET], [NOW, 11, RESET]];
    fs.writeFileSync(file(), JSON.stringify({ providers: { 'codex-cli': { weekly: tuples, fiveHour: [[NOW, 5, RESET]] } } }));
    expect(quotaHistory('codex-cli').weekly).toEqual(tuples);
    recordQuotaHistory('codex-cli', [week(12, NOW + 60_000)], NOW + 60_000);
    await written();
    resetAllSettingsStoresForTests();
    expect(quotaHistory('codex-cli').weekly).toEqual([...tuples, [NOW + 60_000, 12, RESET]]);
    expect(quotaHistory('codex-cli').fiveHour).toEqual([[NOW, 5, RESET]]);
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).version).toBe(2);
  });

  it('preserves untimed Antigravity buckets, activity tags and limit transitions across restart', async () => {
    const bucket: QuotaWindow = { name: 'agy_bucket', group: 'Gemini Models', window: 'weekly', bucket: 'Weekly limit', usedPercent: 10, asOf: NOW };
    recordQuotaHistory('antigravity-cli', [bucket], NOW, { activity: { fixedActive: 1, helperActive: 2 } });
    recordQuotaHistory('antigravity-cli', [{ ...bucket, asOf: NOW + 1, limitReached: true }], NOW + 1, { activity: { fixedActive: 1, helperActive: 2 } });
    await written();
    resetAllSettingsStoresForTests();
    const rows = quotaHistoryV2('antigravity-cli')['bucket:Gemini Models|weekly|Weekly limit'];
    expect(rows).toEqual([
      { at: NOW, usedPercent: 10, resetsAt: null, activity: { fixedActive: 1, helperActive: 2 } },
      { at: NOW + 1, usedPercent: 10, resetsAt: null, limitReached: true, activity: { fixedActive: 1, helperActive: 2 } },
    ]);
    expect(quotaHistory('antigravity-cli')['bucket:Gemini Models|weekly|Weekly limit']).toEqual([[NOW, 10, null], [NOW + 1, 10, null]]);
  });

  it('retains 15 days, full resolution for 48h, and older bucket extrema/reset boundaries', () => {
    const start = Math.floor((NOW - 3 * 86_400_000) / QUOTA_HISTORY_BUCKET_MS) * QUOTA_HISTORY_BUCKET_MS;
    const points: QuotaHistorySampleV2[] = [20, 21, 45, 22, 23].map((usedPercent, i) => ({ at: start + i * 60_000, usedPercent, resetsAt: RESET }));
    const resetPoint = { at: start + 5 * 60_000, usedPercent: 5, resetsAt: RESET + 86_400_000 };
    const recent = Array.from({ length: 20 }, (_, i) => ({ at: NOW - i * 60_000, usedPercent: 5, resetsAt: null }));
    const edge = { at: NOW - QUOTA_HISTORY_RETENTION_MS, usedPercent: 3, resetsAt: null };
    const rows = compactQuotaHistory([{ ...edge, at: edge.at - 1 }, edge, ...points, resetPoint, ...recent], NOW);
    expect(rows).toContainEqual(edge);
    expect(rows).not.toContainEqual({ ...edge, at: edge.at - 1 });
    expect(rows).toContainEqual(points[0]);
    expect(rows).toContainEqual(points[2]); // local maximum
    expect(rows).not.toContainEqual(points[1]);
    expect(rows).toContainEqual(points[4]); // immediately before reset
    expect(rows).toContainEqual(resetPoint);
    expect(rows.filter((r) => r.at > NOW - 86_400_000)).toHaveLength(20);
  });

  it('keeps a normal five-minute series spanning at least fourteen days within the hard cap', () => {
    const samples = Array.from({ length: QUOTA_HISTORY_RETENTION_MS / QUOTA_HISTORY_MIN_GAP_MS + 1 }, (_, i) => ({
      at: NOW - QUOTA_HISTORY_RETENTION_MS + i * QUOTA_HISTORY_MIN_GAP_MS, usedPercent: 20, resetsAt: null,
    }));
    const rows = compactQuotaHistory(samples, NOW);
    expect(rows.length).toBeLessThanOrEqual(QUOTA_HISTORY_MAX_SAMPLES);
    expect(rows[0].at).toBeLessThan(NOW - 14 * 86_400_000);
    expect(rows[rows.length - 1].at).toBe(NOW);
  });

  it('caps every window and the number of windows even when loading oversized v2 data', () => {
    const samples = Array.from({ length: QUOTA_HISTORY_MAX_SAMPLES + 20 }, (_, i) => ({ at: NOW - 2000 + i, usedPercent: i % 100, resetsAt: null }));
    fs.writeFileSync(file(), JSON.stringify({ version: 2, providers: { 'codex-cli': Object.fromEntries(Array.from({ length: QUOTA_HISTORY_MAX_WINDOWS + 2 }, (_, i) => [`model:${i}`, samples])) } }));
    const windows = Object.values(quotaHistoryV2('codex-cli'));
    expect(windows).toHaveLength(QUOTA_HISTORY_MAX_WINDOWS);
    expect(windows.every((w) => w.length === QUOTA_HISTORY_MAX_SAMPLES)).toBe(true);
  });

  it('queries an inclusive range and returns detached samples', () => {
    recordQuotaHistory('codex-cli', [week(10, NOW)], NOW);
    recordQuotaHistory('codex-cli', [week(20, NOW + 60_000)], NOW + 60_000);
    expect(quotaHistoryV2('codex-cli', { since: NOW + 60_000 }).weekly).toEqual([{ at: NOW + 60_000, usedPercent: 20, resetsAt: RESET }]);
    const copy = quotaHistoryV2('codex-cli').weekly;
    (copy[0] as QuotaHistorySampleV2).usedPercent = 99;
    expect(quotaHistory('codex-cli').weekly[0][1]).toBe(10);
  });

  it('normalizes future provider timestamps and a backwards local clock, and tolerates configured reset jitter', () => {
    recordQuotaHistory('antigravity-cli', [week(10, NOW + 60_000)], NOW);
    expect(quotaHistory('antigravity-cli').weekly[0][0]).toBe(NOW);
    recordQuotaHistory('antigravity-cli', [week(12, NOW - 60_000, { resetsAt: RESET + 8 * 60_000 })], NOW - 60_000, { resetToleranceMs: 10 * 60_000 });
    expect(quotaHistory('antigravity-cli').weekly).toEqual([[NOW, 10, RESET], [NOW + 1, 12, RESET]]);
  });

  it('keeps missing, corrupt and unreadable stores nonfatal', () => {
    expect(quotaHistory('codex-cli')).toEqual({});
    for (const body of ['{ broken', 'null', '[]']) {
      fs.writeFileSync(file(), body);
      resetAllSettingsStoresForTests();
      expect(() => quotaHistory('codex-cli')).not.toThrow();
      expect(quotaHistory('codex-cli')).toEqual({});
    }
    fs.rmSync(file(), { force: true });
    fs.mkdirSync(file());
    resetAllSettingsStoresForTests();
    expect(quotaHistory('codex-cli')).toEqual({});
  });

  it('persists learned pacing ratios atomically with history and restores them after both store and tracker restart', async () => {
    setQuotaPacingPersistence({ load: readQuotaPacingCohorts, save: recordQuotaPacingCohorts }, NOW);
    const view = (at: number, weekly: number, five: number): QuotaView => ({ state: 'known', source: 'cli_query', asOf: new Date(at).toISOString(),
      weekly: { usedPercent: weekly, resetsAt: new Date(RESET).toISOString() }, fiveHour: { usedPercent: five, resetsAt: new Date(NOW + 5 * 3_600_000).toISOString() } });
    observeQuotaPacingSample('codex-cli', view(NOW, 10, 10), 'plus', NOW);
    observeQuotaPacingSample('codex-cli', view(NOW + 60_000, 20, 70), 'plus', NOW + 60_000);
    recordQuotaHistory('codex-cli', [week(20, NOW + 60_000)], NOW + 60_000);
    const before = peekQuotaPacingRatio('codex-cli', 'plus', 'default', NOW + 60_000);
    expect(before).toMatchObject({ source: 'learned', ratio: 6, pairs: 1 });
    await written();
    vi.setSystemTime(NOW + 60_000);
    resetAllSettingsStoresForTests();
    _resetQuotaPacingForTesting();
    expect(peekQuotaPacingRatio('codex-cli', 'plus', 'default', NOW + 60_000)).toEqual(before);
    expect(quotaHistory('codex-cli').weekly).toHaveLength(1);
    const restored = new QuotaPacingTracker(readQuotaPacingCohorts(NOW + 60_000), NOW + 60_000);
    restored.observe('codex-cli', view(NOW + 120_000, 21, 71), 'plus', NOW + 120_000);
    expect(restored.ratioFor('codex-cli', 'plus', 'default', NOW + 120_000).pairs).toBe(1); // no invented downtime interval
    recordQuotaPacingCohorts(restored.exportCohorts(NOW + 31 * 86_400_000), NOW + 31 * 86_400_000);
    expect(readQuotaPacingCohorts(NOW + 31 * 86_400_000)).toEqual([]);
  });
});
