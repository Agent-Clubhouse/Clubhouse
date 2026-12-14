import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuotaWindow } from '../../shared/helper-routing';
import { QUOTA_HISTORY_MAX_SAMPLES, QUOTA_HISTORY_MIN_GAP_MS, QUOTA_HISTORY_RETENTION_MS, quotaHistory, recordQuotaHistory } from './quota-history';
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-history-'));
  vi.spyOn(app, 'getPath').mockReturnValue(dir);
  resetAllSettingsStoresForTests();
});
// A save a test didn't wait for finishes before its folder goes, so it can't reach the next test's.
afterEach(async () => { await Promise.allSettled(writes.splice(0)); fs.rmSync(dir, { recursive: true, force: true }); });

describe('quota history', () => {
  it('keeps times, percentages and reset times per window, and nothing else from the reading', async () => {
    recordQuotaHistory('antigravity-cli', [
      week(10, NOW),
      { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly Limit', window: 'weekly', usedPercent: 4, resetsAt: RESET, asOf: NOW, limitReached: true, account: 'person@example.com' } as QuotaWindow,
    ], NOW);
    await written();
    expect(fs.existsSync(file())).toBe(true);
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ providers: { 'antigravity-cli': {
      weekly: [[NOW, 10, RESET]], 'bucket:Gemini Models|weekly|Weekly Limit': [[NOW, 4, RESET]],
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

  it('drops readings past retention and keeps at most the cap', async () => {
    const MAX = QUOTA_HISTORY_MAX_SAMPLES;
    const later = NOW + QUOTA_HISTORY_RETENTION_MS + 60_000;
    const edge = later - QUOTA_HISTORY_RETENTION_MS; // the oldest reading a record at `later` keeps
    const next = NOW + MAX;
    // Seeded near the cap in the file, so the case needs four real saves rather than one per reading. Every list is valid and at most the cap.
    const seeded = (count: number) => Array.from({ length: count }, (_, i) => [NOW + i, i % 100, RESET]);
    const belowCap = seeded(MAX - 1);
    const atCap = seeded(MAX);
    const retention = [[edge - 1, 1, RESET], [edge, 2, RESET], [edge + 1, 3, RESET]];
    fs.writeFileSync(file(), JSON.stringify({ providers: { 'below-cap': { weekly: belowCap }, 'at-cap': { weekly: atCap }, retention: { weekly: retention } } }));
    // The oracles below mean something only with these orderings.
    expect(next).toBeLessThan(edge);
    expect(later).toBeLessThan(RESET);
    // What loads is exactly what was written, before anything is recorded.
    expect(quotaHistory('below-cap')).toEqual({ weekly: belowCap });
    expect(quotaHistory('at-cap')).toEqual({ weekly: atCap });
    expect(quotaHistory('retention')).toEqual({ weekly: retention });

    // Every save a record starts is already in `writes`, and this case never removes any: if an assertion throws, the hook still waits for them all.
    const started = writes.length;
    const settled = async () => {
      const done = await Promise.allSettled(writes);
      expect(done.flatMap((result) => (result.status === 'rejected' ? [result.reason as unknown] : []))).toEqual([]);
    };
    const persisted = () => JSON.parse(fs.readFileSync(file(), 'utf8')).providers;
    // A percentage no seed has, so each record is a changed reading and is admitted whatever the gap.
    const ENTERING = 100;

    // At the cap, one more reading: the oldest goes, the rest stay in order, and the new one is last. Below it, nothing goes.
    recordQuotaHistory('at-cap', [week(ENTERING, next)], next);
    expect(writes.length - started).toBe(1);
    recordQuotaHistory('below-cap', [week(ENTERING, next)], next);
    expect(writes.length - started).toBe(2);
    // The oldest reading to keep, and the one a millisecond before it.
    recordQuotaHistory('retention', [week(50, later)], later);
    expect(writes.length - started).toBe(3);
    await settled();

    // The file as the records wrote it, before any reset can load it back through the cap.
    const wrote = persisted();
    expect(Object.keys(wrote).sort()).toEqual(['at-cap', 'below-cap', 'retention']);
    const atCapExpected = [...Array.from({ length: MAX - 1 }, (_, k) => [NOW + 1 + k, (1 + k) % 100, RESET]), [next, ENTERING, RESET]];
    expect(wrote['at-cap'].weekly).toHaveLength(MAX);
    expect(wrote['at-cap'].weekly).not.toContainEqual([NOW, 0, RESET]);
    expect(wrote['at-cap'].weekly).toEqual(atCapExpected);
    const belowCapExpected = [...Array.from({ length: MAX - 1 }, (_, k) => [NOW + k, k % 100, RESET]), [next, ENTERING, RESET]];
    expect(wrote['below-cap'].weekly).toHaveLength(MAX);
    expect(wrote['below-cap'].weekly).toEqual(belowCapExpected);
    expect(wrote.retention.weekly).toEqual([[edge, 2, RESET], [edge + 1, 3, RESET], [later, 50, RESET]]);

    // A list that has wholly expired is replaced by the one new reading.
    recordQuotaHistory('at-cap', [week(55, later)], later);
    expect(writes.length - started).toBe(4);
    expect(quotaHistory('at-cap')).toEqual({ weekly: [[later, 55, RESET]] });
    await settled();
    const replaced = persisted();
    expect(replaced['at-cap'].weekly).toEqual([[later, 55, RESET]]);
    expect(replaced['below-cap']).toEqual(wrote['below-cap']);
    expect(replaced.retention).toEqual(wrote.retention);

    // The same answers after a restart.
    resetAllSettingsStoresForTests();
    for (const provider of ['below-cap', 'at-cap', 'retention']) expect(quotaHistory(provider)).toEqual(replaced[provider]);
  });

  it('keeps nothing for a window it can’t place: no percentage, no reset, or already reset', () => {
    recordQuotaHistory('codex-cli', [
      { name: 'week', resetsAt: RESET, asOf: NOW },
      { name: '5h', usedPercent: 3, asOf: NOW },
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
