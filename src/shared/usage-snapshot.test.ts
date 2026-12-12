import { describe, expect, it } from 'vitest';
import { SNAPSHOT_OBSERVED_AT, SNAPSHOT_READ_AT, SNAPSHOT_RESET_AT, usageSummaryFixture } from './__fixtures__/usage-snapshot';
import { BUILTIN_PROVIDER_IDS } from './providers/descriptors';
import { projectProviderUsage } from './provider-usage-report';
import { createUsageSnapshot, projectUsageSample, type UsageValue } from './usage-snapshot';
import { classifyQuota, QUOTA_STALE_MS, type QuotaWindow } from './helper-routing';

const create = (summary = usageSummaryFixture(), readAt = SNAPSHOT_READ_AT) => createUsageSnapshot(summary, { id: 'snapshot-1', readAt });

describe('usage snapshot contract', () => {
  it('gives all compatibility projections one identity without changing their values', () => {
    const summary = usageSummaryFixture();
    const bundle = create(summary);
    expect(bundle.snapshot.version).toBe(1);
    expect(bundle.snapshot.providers.map((row) => row.id)).toEqual([...BUILTIN_PROVIDER_IDS]);
    expect(bundle.snapshot.period).toEqual({ days: 1, since: '2026-12-12', timeZone: 'UTC' });
    expect([bundle.settings.snapshotId, bundle.dispatcher.snapshotId, bundle.quota.snapshotId]).toEqual(['snapshot-1', 'snapshot-1', 'snapshot-1']);
    expect(bundle.settings.value).toEqual(summary);
    expect(bundle.dispatcher.value).toEqual(projectProviderUsage(summary, SNAPSHOT_READ_AT));
    for (const row of bundle.snapshot.providers) {
      const settings = bundle.settings.value.providers.find((provider) => provider.id === row.id)!;
      const dispatcher = bundle.dispatcher.value.providers.find((provider) => provider.provider === row.id)!;
      const quota = bundle.quota.value.find((provider) => provider.provider === row.id)!;
      expect(row.tokens.input.value).toBe(settings.usage?.input ?? null);
      expect(row.tokens.input.value).toBe(dispatcher.usage.figures.input);
      expect(quota.quota).toEqual(settings.quota ?? null);
    }
  });

  it('preserves reported zero, missing figures and partial per-figure coverage', () => {
    const { providers } = create().snapshot;
    const codex = providers.find((row) => row.id === 'codex-cli')!;
    expect(codex.tokens.input).toMatchObject({ status: 'reported', value: 0, unit: 'tokens', source: 'local_rollup', coverage: { state: 'complete', reportedRecords: 2, missingRecords: 0 } });
    expect(codex.tokens.cacheWrite.value).toBe(0);
    const agy = providers.find((row) => row.id === 'antigravity-cli')!;
    expect(agy.tokens.input).toMatchObject({ status: 'reported', value: 400, coverage: { state: 'partial', reportedRecords: 1, missingRecords: 1 } });
    expect(agy.tokens.cacheWrite).toMatchObject({ status: 'not_reported', value: null, coverage: { state: 'partial', reportedRecords: 0, missingRecords: 2 } });
    expect(agy.tokens.output.coverage.state).toBe('complete');
    const copilot = providers.find((row) => row.id === 'copilot-cli')!;
    expect(copilot.tokens.input).toMatchObject({ status: 'not_reported', value: null, reason: 'no_usage_logged' });
  });

  it('does not invent totals, absolute allowances, user turns, calls, runs or pool attribution', () => {
    const { providers } = create().snapshot;
    const claude = providers.find((row) => row.id === 'claude-code')!;
    expect(claude.tokens.cacheWrite.value).toBe(20);
    expect(claude.tokens.total).toMatchObject({ status: 'not_reported', value: null });
    expect(claude.counts.loggedRecords).toMatchObject({ status: 'reported', value: 2, unit: 'records' });
    for (const key of ['userTurns', 'modelCalls', 'completedRuns'] as const) expect(claude.counts[key].status).toBe('not_reported');
    expect(claude.pools[0].windows[0].allowance).toMatchObject({ status: 'not_reported', value: null, unit: 'unknown' });
    const agy = providers.find((row) => row.id === 'antigravity-cli')!;
    expect(agy.pools.map((pool) => pool.id)).toEqual(['group:Gemini Models', 'group:Claude and GPT models']);
    expect(agy.unattributedTokens?.input.value).toBe(400);
    for (const pool of agy.pools) expect(pool.tokens.input).toMatchObject({ status: 'not_reported', value: null, reason: 'pool_attribution_unavailable' });
    expect(agy.pools[0].windows[0].used.value).toBe(100);
    expect(agy.pools[1].windows[0].remaining.value).toBe(98);
    // The provider's exhausted headline is not projected into another pool.
    expect(agy.pools[1].windows[0].limitReached).toBeNull();
  });

  it('keeps read time separate from evidence time and never freshens tokens on read', () => {
    const first = create();
    const later = create(undefined, '2026-12-12T12:20:00.000Z');
    expect(first.snapshot.collection).toEqual({ watermark: null, lastEventAt: null, coverage: 'unknown' });
    expect(first.snapshot.providers[0].tokens.input.observedAt).toBeNull();
    expect(later.snapshot.providers[0].tokens.input.freshness).toEqual({ stale: null, reason: 'collection_watermark_missing' });
    const window = first.snapshot.providers[0].pools[0].windows[0];
    expect(window.observedAt).toBe(SNAPSHOT_OBSERVED_AT);
    expect(window.durationMs).toBe(7 * 24 * 60 * 60_000);
    expect(window.used).toMatchObject({ status: 'reported', unit: 'percent', value: 40 });
    expect(window.remaining).toMatchObject({ status: 'reported', value: 60, derivation: 'complement' });
    expect(window.freshness).toEqual({ stale: false, reason: null });
    expect(later.snapshot.providers[0].pools[0].windows[0].freshness).toEqual({ stale: true, reason: 'stale' });
    // The legacy Dispatcher contract deliberately retains its existing read-time asOf.
    expect(first.dispatcher.value.providers[0].usage.asOf).toBe(SNAPSHOT_READ_AT);
  });

  it.each([
    { observedAt: null, reset: SNAPSHOT_RESET_AT, stale: null, reason: 'missing_timestamp' },
    { observedAt: '2026-12-12T12:10:00.000Z', reset: SNAPSHOT_RESET_AT, stale: null, reason: 'future_timestamp' },
    { observedAt: SNAPSHOT_OBSERVED_AT, reset: '2026-12-12T12:01:00.000Z', stale: true, reason: 'reset' },
  ])('marks $reason evidence without replacing the provider-reported measurement', ({ observedAt, reset, stale, reason }) => {
    const summary = usageSummaryFixture();
    const quota = summary.providers[0].quota!;
    quota.asOf = observedAt;
    quota.weekly!.resetsAt = reset;
    const window = create(summary).snapshot.providers[0].pools[0].windows[0];
    expect(window.freshness).toEqual({ stale, reason });
    expect(window.used.value).toBe(40);
  });

  it('preserves individual window timestamps and rejects invalid numeric evidence', () => {
    const summary = usageSummaryFixture();
    summary.providers[0].windowReadAt = { weekly: '2026-12-12T11:00:00.000Z' };
    summary.providers[0].quota!.weekly!.usedPercent = NaN;
    summary.providers[0].usage!.input = -1;
    const row = create(summary).snapshot.providers[0];
    expect(row.tokens.input).toMatchObject({ status: 'not_reported', value: null, reason: 'invalid_reading' });
    expect(row.pools[0].windows[0].freshness).toEqual({ stale: true, reason: 'stale' });
    expect(row.pools[0].windows[0].used).toMatchObject({ status: 'not_reported', value: null, reason: 'invalid_reading' });
    expect(row.pools[0].windows[0].remaining.value).toBeNull();
  });

  describe('classifier incomplete evidence', () => {
    const now = Date.parse(SNAPSHOT_READ_AT);
    const cases: Array<{ name: string; weekly: QuotaWindow; filtered: boolean }> = [
      { name: 'stale', weekly: { name: 'week', usedPercent: 42, asOf: now - QUOTA_STALE_MS - 1 }, filtered: true },
      { name: 'expired', weekly: { name: 'week', usedPercent: 42, asOf: now, resetsAt: now - 1 }, filtered: true },
      { name: 'invalid reset', weekly: { name: 'week', usedPercent: 42, asOf: now, resetsAt: NaN }, filtered: true },
      { name: 'invalid percentage retained by classifier', weekly: { name: 'week', usedPercent: 101, asOf: now }, filtered: false },
      { name: 'future timestamp retained by classifier', weekly: { name: 'week', usedPercent: 42, asOf: now + 1 }, filtered: false },
    ];

    it.each(cases)('preserves $name weekly evidence without guessing why it is incomplete', ({ weekly, filtered }) => {
      const quota = classifyQuota([weekly, { name: '5h', usedPercent: 10, asOf: now }], now);
      expect(quota.incompleteWindows).toEqual(['weekly']);
      expect(quota.weekly === null).toBe(filtered);
      const summary = usageSummaryFixture();
      summary.providers[0].quota = { ...quota, source: 'cli_query' };
      const bundle = create(summary);
      const provider = bundle.snapshot.providers[0];
      const window = provider.pools[0].windows.find((item) => item.id === 'weekly')!;
      expect(provider.quota.incompleteWindows).toEqual(['weekly']);
      expect(window).toMatchObject({ incomplete: true, observedAt: null, resetsAt: null, limitReached: null,
        freshness: { stale: null, reason: 'incomplete' },
        used: { status: 'not_reported', value: null, reason: 'incomplete' },
        remaining: { status: 'not_reported', value: null, reason: 'incomplete' } });
      expect(bundle.dispatcher.value.providers[0].quota.weekly.reason).toBe('incomplete');
      const fiveHour = provider.pools[0].windows.find((item) => item.id === 'fiveHour')!;
      expect(fiveHour).toMatchObject({ incomplete: false, used: { status: 'reported', value: 10 }, remaining: { status: 'reported', value: 90 } });
    });

    it('distinguishes an omitted incomplete window from one never reported', () => {
      const summary = usageSummaryFixture();
      summary.providers[0].quota = { ...classifyQuota([{ name: '5h', usedPercent: 10, asOf: now }], now), source: 'cli_query' };
      const provider = create(summary).snapshot.providers[0];
      expect(provider.quota.incompleteWindows).toEqual([]);
      expect(provider.pools[0].windows.some((window) => window.id === 'weekly')).toBe(false);
    });

    it('keeps the exact incomplete model window identity from the classifier', () => {
      const summary = usageSummaryFixture();
      const quota = classifyQuota([
        { name: 'week:Sonnet', usedPercent: 42, asOf: now - QUOTA_STALE_MS - 1 },
        { name: '5h', usedPercent: 10, asOf: now },
      ], now, { model: 'Sonnet' });
      expect(quota.incompleteWindows).toEqual(['model:Sonnet']);
      summary.providers[0].quota = { ...quota, source: 'cli_query' };
      const provider = create(summary).snapshot.providers[0];
      expect(provider.quota.incompleteWindows).toEqual(['model:Sonnet']);
      expect(provider.pools[0].windows.find((window) => window.id === 'model:Sonnet')).toMatchObject({
        incomplete: true, used: { status: 'not_reported', value: null, reason: 'incomplete' },
      });
    });

    it('preserves a broad other category without guessing which current duration it belongs to', () => {
      const summary = usageSummaryFixture();
      const quota = classifyQuota([
        { name: '90m', usedPercent: 42, asOf: now - QUOTA_STALE_MS - 1 },
        { name: '30m', usedPercent: 8, asOf: now },
      ], now);
      expect(quota.incompleteWindows).toEqual(['other']);
      summary.providers[0].quota = { ...quota, source: 'cli_query' };
      const provider = create(summary).snapshot.providers[0];
      expect(provider.quota.incompleteWindows).toEqual(['other']);
      expect(provider.pools[0].windows).toHaveLength(1);
      expect(provider.pools[0].windows[0]).toMatchObject({ id: 'other:0', incomplete: false, used: { status: 'reported', value: 8 } });
    });
  });

  it('keeps every provider explicit with disabled logging and no lines', () => {
    const summary = usageSummaryFixture();
    summary.providers = [];
    summary.noLines = true;
    summary.linesRecorded = false;
    for (const row of create(summary).snapshot.providers) {
      expect(row.tokens.input).toMatchObject({ status: 'not_reported', value: null, reason: 'logging_disabled' });
      expect(row.counts.loggedRecords.value).toBeNull();
    }
  });

  it('detaches and deeply freezes snapshots and legacy views without freezing the source', () => {
    const summary = usageSummaryFixture();
    const bundle = create(summary);
    summary.providers[0].usage!.input = 999;
    summary.providers[0].quota!.weekly!.usedPercent = 99;
    expect(bundle.snapshot.providers[0].tokens.input.value).toBe(150);
    expect(bundle.settings.value.providers[0].usage!.input).toBe(150);
    expect(bundle.dispatcher.value.providers[0].quota.weekly.usedPercent).toBe(40);
    expect(Object.isFrozen(summary.providers[0].usage)).toBe(false);
    expect(Object.isFrozen(bundle.quota.value[0].quota?.weekly)).toBe(true);
    expect(() => { (bundle.snapshot.providers[0].tokens.input as { value: number }).value = 1; }).toThrow(TypeError);
  });

  it('requires an identity and valid materialization timestamp', () => {
    expect(() => createUsageSnapshot(usageSummaryFixture(), { id: '', readAt: SNAPSHOT_READ_AT })).toThrow('invalid_usage_snapshot_identity');
    expect(() => createUsageSnapshot(usageSummaryFixture(), { id: 'id', readAt: 'invalid' })).toThrow('invalid_usage_snapshot_identity');
  });

  it('can represent estimates only with an explicit method and range', () => {
    const estimate: UsageValue<'tokens'> = { ...create().snapshot.providers[0].tokens.input, status: 'estimated', value: 100,
      reason: null, estimate: { method: 'fixture-only', lower: 80, upper: 120 } };
    expect(estimate.estimate).toEqual({ method: 'fixture-only', lower: 80, upper: 120 });
    expect(create().snapshot.providers.flatMap((row) => Object.values(row.tokens)).some((value) => value.status === 'estimated')).toBe(false);
  });
});

describe('existing public usage samples', () => {
  it('preserves scope, measured time, cumulative derivation and final resume baselines without adding them', () => {
    const turn = projectUsageSample({ kind: 'turn', source: 'cumulative_delta', dedup: 'turn_id', scope: 'inclusive',
      figures: { input: 0, output: 20, reasoning: 8 }, completeness: 'complete', measuredAtMs: Date.parse(SNAPSHOT_OBSERVED_AT) });
    expect(turn.tokens.input).toMatchObject({ status: 'reported', value: 0, observedAt: SNAPSHOT_OBSERVED_AT, derivation: 'cumulative_delta', coverage: { scope: 'inclusive' } });
    expect(turn.tokens.total.status).toBe('not_reported');
    const final = projectUsageSample({ kind: 'final', source: 'provider_session_cumulative', dedup: 'thread_cumulative', scope: 'main',
      figures: { input: 10_000 }, completeness: 'partial', measuredAtMs: Date.parse(SNAPSHOT_OBSERVED_AT), baseline: 'lifetime', reset: true, subagentExcluded: true });
    expect(final).toMatchObject({ aggregation: 'cross_check', baseline: 'lifetime', scope: 'main', reset: true, subagentExcluded: true });
    expect(final.tokens.output).toMatchObject({ status: 'not_reported', value: null });
  });
});
