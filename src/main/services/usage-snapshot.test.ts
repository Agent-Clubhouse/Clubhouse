import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SNAPSHOT_OBSERVED_AT, SNAPSHOT_READ_AT, usageSummaryFixture } from '../../shared/__fixtures__/usage-snapshot';
import { projectUsageSample } from '../../shared/usage-snapshot';
import type { UsageSummary } from '../../shared/usage-summary';
import type { UsageSample } from '../telemetry/helper-usage-accounting';

vi.mock('./usage-summary', () => ({ readUsageSummary: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { appLog } from './log-service';
import { readUsageSummary } from './usage-summary';
import { createUsageSnapshotService } from './usage-snapshot';

beforeEach(() => { vi.clearAllMocks(); });
const now = () => Date.parse(SNAPSHOT_READ_AT);

describe('staged usage snapshot service', () => {
  it('performs no reads on creation, subscription or peek, then reads the existing summary once', async () => {
    const read = vi.fn(async () => usageSummaryFixture());
    const store = createUsageSnapshotService({ readSummary: read, now, newId: () => 'id-1' });
    const subscriber = vi.fn();
    const unsubscribe = store.subscribe(subscriber);
    expect(store.peek(1)).toBeNull();
    expect(read).not.toHaveBeenCalled();
    const result = await store.read(1, { refreshQuota: true });
    expect(read).toHaveBeenCalledExactlyOnceWith(1, { refreshQuota: true });
    expect(result.snapshot).toMatchObject({ id: 'id-1', readAt: SNAPSHOT_READ_AT });
    expect(subscriber).toHaveBeenCalledExactlyOnceWith(result);
    expect(store.peek(1)).toBe(result);
    expect(store.peek(7)).toBeNull();
    unsubscribe();
    await store.read(1);
    expect(read).toHaveBeenLastCalledWith(1);
    expect(subscriber).toHaveBeenCalledTimes(1);
  });

  it('keeps independent 1/7-day snapshots and preserves evidence ages across refreshes', async () => {
    let index = 0;
    const read = vi.fn(async (days: 1 | 7) => ({ ...usageSummaryFixture(), days, since: days === 1 ? '2026-12-12' : '2026-12-06' }));
    const store = createUsageSnapshotService({ readSummary: read, now, newId: () => `id-${++index}` });
    const today = await store.read(1);
    const week = await store.read(7);
    const refreshed = await store.read(1, { refreshQuota: true });
    expect(store.peek(7)).toBe(week);
    expect(store.peek(1)).toBe(refreshed);
    expect(today.snapshot.id).not.toBe(refreshed.snapshot.id);
    expect(today.snapshot.providers[0].tokens.input.observedAt).toBeNull();
    expect(refreshed.snapshot.providers[0].tokens.input.observedAt).toBeNull();
    expect(refreshed.snapshot.providers[0].pools[0].windows[0].observedAt).toBe(SNAPSHOT_OBSERVED_AT);
  });

  it('does not publish an older in-flight read after a newer read has settled', async () => {
    const answers: Array<(summary: UsageSummary) => void> = [];
    const read = vi.fn(() => new Promise<UsageSummary>((resolve) => { answers.push(resolve); }));
    const store = createUsageSnapshotService({ readSummary: read, now, newId: () => 'id' });
    const subscriber = vi.fn();
    store.subscribe(subscriber);
    const old = store.read(1);
    const fresh = store.read(1, { refreshQuota: true });
    const newSummary = usageSummaryFixture();
    newSummary.providers[0].usage!.input = 900;
    answers[1](newSummary);
    const newer = await fresh;
    answers[0](usageSummaryFixture());
    await old;
    expect(store.peek(1)).toBe(newer);
    expect(store.peek(1)?.snapshot.providers[0].tokens.input.value).toBe(900);
    expect(subscriber).toHaveBeenCalledTimes(1);
  });

  it('retains the previous dated snapshot on read failure without a fresh publication', async () => {
    const read = vi.fn().mockResolvedValueOnce(usageSummaryFixture()).mockRejectedValueOnce(new Error('Unavailable'));
    const store = createUsageSnapshotService({ readSummary: read, now, newId: () => 'id' });
    const prior = await store.read(1);
    const subscriber = vi.fn();
    store.subscribe(subscriber);
    await expect(store.read(1)).rejects.toThrow('Unavailable');
    expect(store.peek(1)).toBe(prior);
    expect(subscriber).not.toHaveBeenCalled();
  });

  it('rejects a period mismatch without caching it under the selected period', async () => {
    const read = vi.fn(async () => ({ ...usageSummaryFixture(), days: 7 as const }));
    const store = createUsageSnapshotService({ readSummary: read, now });
    await expect(store.read(1)).rejects.toThrow('usage_snapshot_period_mismatch');
    expect(store.peek(1)).toBeNull();
  });

  it('isolates subscriber errors and uses the existing reader by default', async () => {
    vi.mocked(readUsageSummary).mockResolvedValue(usageSummaryFixture());
    const store = createUsageSnapshotService({ now, newId: () => 'default-reader' });
    store.subscribe(() => { throw new Error('Do not log subscriber details'); });
    const observer = vi.fn();
    store.subscribe(observer);
    const result = await store.read(1);
    expect(readUsageSummary).toHaveBeenCalledExactlyOnceWith(1);
    expect(observer).toHaveBeenCalledExactlyOnceWith(result);
    expect(appLog).toHaveBeenCalledExactlyOnceWith('core:usage', 'warn', 'Usage snapshot listener failed');
  });

  it('accepts the unchanged public RunUsageTracker sample type through the structural adapter', () => {
    const sample: UsageSample = { kind: 'turn', source: 'summed_calls', dedup: 'turn_id', scope: 'inclusive',
      figures: { input: 100, cacheWrite: 5, output: 0 }, completeness: 'complete', measuredAtMs: Date.parse(SNAPSHOT_OBSERVED_AT) };
    expect(projectUsageSample(sample).tokens.output).toMatchObject({ status: 'reported', value: 0, derivation: 'sum' });
    expect(sample.figures).toEqual({ input: 100, cacheWrite: 5, output: 0 });
  });
});
