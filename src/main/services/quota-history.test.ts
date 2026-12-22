import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuotaWindow } from '../../shared/helper-routing';
import { QUOTA_HISTORY_MAX_SAMPLES, QUOTA_HISTORY_MIN_GAP_MS, QUOTA_HISTORY_RETENTION_MS, QUOTA_HISTORY_MAX_WINDOWS, QUOTA_HISTORY_BUCKET_MS, compactQuotaHistory, quotaHistory, quotaHistoryV2, quotaHistorySummary, recordQuotaHistory, readQuotaPacingCohorts, recordQuotaPacingCohorts } from './quota-history';
import { QuotaPacingTracker, setQuotaPacingPersistence, observeQuotaPacingSample, peekQuotaPacingRatio, _resetQuotaPacingForTesting } from './helper-quota-pacing';
import type { QuotaView } from '../../shared/helper-routing';
import type { QuotaHistorySampleV2 } from '../../shared/quota-pace';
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

  it('queries an inclusive range and returns detached summaries and samples', () => {
    recordQuotaHistory('codex-cli', [week(10, NOW)], NOW);
    recordQuotaHistory('codex-cli', [week(20, NOW + 60_000)], NOW + 60_000);
    expect(quotaHistorySummary('codex-cli', { since: NOW + 60_000 }).weekly).toEqual({ sampleCount: 1, firstAt: NOW + 60_000, lastAt: NOW + 60_000, minUsedPercent: 20, maxUsedPercent: 20 });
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
