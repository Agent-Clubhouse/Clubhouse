import { describe, expect, it } from 'vitest';
import {
  BURN_RATE_MAX_GAP_MS,
  PEER_FORECAST_MAX_AGE_MS,
  parseAnnexQuotaForecastSnapshot,
  type AnnexQuotaForecastSnapshot,
  type PeerPoolForecast,
} from '../../shared/helper-quota-pacing';
import { SAME_RESET_TOLERANCE_MS, type QuotaHistorySampleV2 } from '../../shared/quota-pace';
import {
  aggregateLocalAndPeerForecasts,
  computeBurnDecomposition,
  evaluatePeerPoolCongruence,
  type ConfiguredPeerForecast,
} from './quota-burn-forecast';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;
const RESET = NOW + 3 * DAY;
const PEER_A = Array(32).fill('aa').join(':');
const PEER_B = Array(32).fill('bb').join(':');

function sample(
  offsetMs: number,
  usedPercent: number,
  resetsAt: number | null = RESET,
  activity?: { fixedActive: number; helperActive: number },
): QuotaHistorySampleV2 {
  return {
    at: NOW + offsetMs,
    usedPercent,
    resetsAt,
    ...(activity && { activity }),
  };
}

describe('computeBurnDecomposition (#5935 Phase 2)', () => {
  it('separates fixed-only, helper-active excess, and idle-Clubhouse residual rates purely from quota deltas', () => {
    // Fixed-only: +1%/hr (100 bp/hr) over two 1-hour intervals.
    // Helper-active (with 1 fixed + 1 helper): +3%/hr total -> excess 200 bp/hr attributed to helper.
    // Idle-Clubhouse (0 fixed, 0 helper): +0.5%/hr (50 bp/hr) external residual.
    const samples: QuotaHistorySampleV2[] = [
      sample(-4 * HOUR, 10, RESET, { fixedActive: 1, helperActive: 0 }),
      sample(-3 * HOUR, 11, RESET, { fixedActive: 1, helperActive: 0 }),
      sample(-2 * HOUR, 12, RESET, { fixedActive: 1, helperActive: 0 }),
      sample(-1 * HOUR, 15, RESET, { fixedActive: 1, helperActive: 1 }),
      sample(-30 * 60_000, 15, RESET, { fixedActive: 0, helperActive: 0 }),
      sample(0, 15.25, RESET, { fixedActive: 0, helperActive: 0 }),
    ];
    const result = computeBurnDecomposition({
      provider: 'claude-code',
      pool: 'default',
      windowKey: 'weekly',
      now: NOW,
      usedBp: 1525,
      ceilingBp: 9000,
      resetsAtMs: RESET,
      samples,
      activeFixedCount: 1,
      activeHelperCount: 0,
    });
    expect(result.confidence).toBe('qualified');
    expect(result.fixedRateBpPerHr).toBe(100);
    // Helper-active interval [-2h,-1h] burned 300 bp/hr; [-1h,-0.5h] boundary had helperActive=1 at prev, 0 delta -> weighted excess.
    expect(result.helperRateBpPerHr).toBeGreaterThan(100);
    expect(result.helperRateBpPerHr).toBeLessThanOrEqual(200);
    expect(result.residualRateBpPerHr).toBe(50);
    expect(result.totalRateBpPerHr).toBeGreaterThan(100);
    expect(result.fixedIntervalCount).toBe(2);
    expect(result.helperIntervalCount).toBe(2);
    expect(result.residualIntervalCount).toBe(1);
  });

  it('drops cross-reset intervals, negative jumps, and gaps > 2h without corrupting rates', () => {
    const prevReset = RESET - 7 * DAY;
    const samples: QuotaHistorySampleV2[] = [
      // Prior epoch before reset
      sample(-6 * HOUR, 80, prevReset, { fixedActive: 1, helperActive: 0 }),
      sample(-5 * HOUR, 81, prevReset, { fixedActive: 1, helperActive: 0 }),
      // Reset transition (dropped: different resetsAt and negative delta)
      sample(-4.5 * HOUR, 2, RESET, { fixedActive: 1, helperActive: 0 }),
      // Gap > 2h (dropped)
      sample(-2 * HOUR, 40, RESET, { fixedActive: 1, helperActive: 0 }),
      // Negative jump (dropped)
      sample(-1.5 * HOUR, 10, RESET, { fixedActive: 1, helperActive: 0 }),
      // Clean same-epoch fixed-only intervals at 100 bp/hr
      sample(-1 * HOUR, 10.5, RESET, { fixedActive: 1, helperActive: 0 }),
      sample(-30 * 60_000, 11, RESET, { fixedActive: 1, helperActive: 0 }),
      sample(0, 11.5, RESET, { fixedActive: 1, helperActive: 0 }),
    ];
    const result = computeBurnDecomposition({
      provider: 'claude-code',
      pool: 'default',
      windowKey: 'weekly',
      now: NOW,
      usedBp: 1150,
      ceilingBp: 9000,
      resetsAtMs: RESET,
      samples,
      activeFixedCount: 1,
      activeHelperCount: 0,
    });
    expect(result.confidence).toBe('qualified');
    expect(result.fixedRateBpPerHr).toBe(100);
    expect(result.totalRateBpPerHr).toBe(100);
  });

  it('applies recency-weighted exponential decay (24h half-life + 72h baseline floor)', () => {
    // 2 days ago: 100 bp/hr; last 2 hours: 400 bp/hr.
    // Recent rate should dominate (> 250 bp/hr) while 72h floor keeps it strictly below 400 bp/hr.
    const samples: QuotaHistorySampleV2[] = [
      sample(-2 * DAY - 2 * HOUR, 10, RESET, { fixedActive: 1, helperActive: 0 }),
      sample(-2 * DAY - 1 * HOUR, 11, RESET, { fixedActive: 1, helperActive: 0 }),
      sample(-2 * DAY, 12, RESET, { fixedActive: 1, helperActive: 0 }),
      sample(-2 * HOUR, 20, RESET, { fixedActive: 1, helperActive: 0 }),
      sample(-1 * HOUR, 24, RESET, { fixedActive: 1, helperActive: 0 }),
      sample(0, 28, RESET, { fixedActive: 1, helperActive: 0 }),
    ];
    const result = computeBurnDecomposition({
      provider: 'claude-code',
      pool: 'default',
      windowKey: 'weekly',
      now: NOW,
      usedBp: 2800,
      ceilingBp: 9000,
      resetsAtMs: RESET,
      samples,
      activeFixedCount: 1,
      activeHelperCount: 0,
    });
    expect(result.confidence).toBe('qualified');
    expect(result.fixedRateBpPerHr!).toBeGreaterThan(280);
    expect(result.fixedRateBpPerHr!).toBeLessThan(390);
  });

  it('supports untimed Antigravity buckets (resetsAt: null) cleanly', () => {
    const samples: QuotaHistorySampleV2[] = [
      sample(-90 * 60_000, 10, null, { fixedActive: 0, helperActive: 1 }),
      sample(-60 * 60_000, 12, null, { fixedActive: 0, helperActive: 1 }),
      sample(-30 * 60_000, 14, null, { fixedActive: 0, helperActive: 1 }),
      sample(0, 16, null, { fixedActive: 0, helperActive: 1 }),
    ];
    const result = computeBurnDecomposition({
      provider: 'antigravity-cli',
      pool: 'Claude/GPT',
      windowKey: 'bucket:Claude/GPT|weekly|weekly',
      now: NOW,
      usedBp: 1600,
      ceilingBp: 9000,
      resetsAtMs: null,
      samples,
      activeFixedCount: 0,
      activeHelperCount: 1,
    });
    expect(result.confidence).toBe('qualified');
    expect(result.resetsAtMs).toBeNull();
    expect(result.helperRateBpPerHr).toBe(400);
    expect(result.fixedRateBpPerHr).toBeNull();
    expect(result.totalRateBpPerHr).toBe(400);
  });

  it('never fabricates zero burn rates on cold start or stale histories', () => {
    // Too few intervals (< 3)
    const sparse = computeBurnDecomposition({
      provider: 'claude-code',
      pool: 'default',
      windowKey: 'weekly',
      now: NOW,
      usedBp: 1000,
      ceilingBp: 9000,
      resetsAtMs: RESET,
      samples: [
        sample(-HOUR, 9, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(0, 10, RESET, { fixedActive: 1, helperActive: 0 }),
      ],
      activeFixedCount: 1,
      activeHelperCount: 0,
    });
    expect(sparse.confidence).toBe('insufficient');
    expect(sparse.fixedRateBpPerHr).toBeNull();
    expect(sparse.helperRateBpPerHr).toBeNull();
    expect(sparse.residualRateBpPerHr).toBeNull();
    expect(sparse.totalRateBpPerHr).toBeNull();

    // Stale newest sample (> 2h old)
    const stale = computeBurnDecomposition({
      provider: 'claude-code',
      pool: 'default',
      windowKey: 'weekly',
      now: NOW,
      usedBp: 1500,
      ceilingBp: 9000,
      resetsAtMs: RESET,
      samples: [
        sample(-BURN_RATE_MAX_GAP_MS - 3 * HOUR, 10, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(-BURN_RATE_MAX_GAP_MS - 2 * HOUR, 11, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(-BURN_RATE_MAX_GAP_MS - 1 * HOUR, 12, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(-BURN_RATE_MAX_GAP_MS - 1_000, 13, RESET, { fixedActive: 1, helperActive: 0 }),
      ],
      activeFixedCount: 1,
      activeHelperCount: 0,
    });
    expect(stale.confidence).toBe('insufficient');
    expect(stale.totalRateBpPerHr).toBeNull();
  });

  it('keeps burn decomposition insufficient with null rates when all intervals are mixed (fixedActive > 0 && helperActive > 0) with no fixed-only baseline', () => {
    const allMixed: QuotaHistorySampleV2[] = [
      sample(-3 * HOUR, 10, RESET, { fixedActive: 1, helperActive: 1 }),
      sample(-2 * HOUR, 13, RESET, { fixedActive: 1, helperActive: 1 }),
      sample(-1 * HOUR, 16, RESET, { fixedActive: 1, helperActive: 1 }),
      sample(0, 19, RESET, { fixedActive: 1, helperActive: 1 }),
    ];
    const result = computeBurnDecomposition({
      provider: 'claude-code',
      pool: 'default',
      windowKey: 'weekly',
      now: NOW,
      usedBp: 1900,
      ceilingBp: 9000,
      resetsAtMs: RESET,
      samples: allMixed,
      activeFixedCount: 1,
      activeHelperCount: 1,
    });
    expect(result.confidence).toBe('insufficient');
    expect(result.fixedRateBpPerHr).toBeNull();
    expect(result.helperRateBpPerHr).toBeNull();
    expect(result.totalRateBpPerHr).toBeNull();
    expect(result.fixedIntervalCount).toBe(0);
    expect(result.helperIntervalCount).toBe(3);
  });
});

describe('parseAnnexQuotaForecastSnapshot & fail-closed peer congruence (#5935 Phase 2)', () => {
  function peerPool(overrides: Partial<PeerPoolForecast> = {}): PeerPoolForecast {
    return {
      provider: 'claude-code',
      pool: 'default',
      calibrationPlan: 'pro',
      windowKey: 'weekly',
      asOfMs: NOW - 60_000,
      usedBp: 3400,
      resetsAtMs: RESET + 30_000,
      activeFixedCount: 1,
      activeHelperCount: 2,
      fixedRateBpPerHr: 80,
      helperRateBpPerHr: 120,
      totalRateBpPerHr: 200,
      confidence: 'qualified',
      fiveHour: { usedBp: 4500, resetsAtMs: NOW + 3 * HOUR },
      ...overrides,
    };
  }

  function snapshot(machine: string, pools: PeerPoolForecast[], generatedAtMs = NOW - 30_000): AnnexQuotaForecastSnapshot {
    return { version: 1, machine, generatedAtMs, pools };
  }

  it('parses valid wire snapshots and rejects unknown/malformed fields strictly', () => {
    const valid = snapshot(PEER_A, [peerPool()]);
    expect(parseAnnexQuotaForecastSnapshot(valid)).toEqual(valid);

    for (const bad of [
      null,
      { ...valid, version: 2 },
      { ...valid, machine: PEER_A.toUpperCase() },
      { ...valid, extra: 'leaked@example.com' },
      { ...valid, pools: [{ ...peerPool(), email: 'a@b.com' }] },
      { ...valid, pools: [{ ...peerPool(), calibrationPlan: 'secret-org-id' }] },
      { ...valid, pools: [{ ...peerPool(), usedBp: 10_001 }] },
      { ...valid, pools: [{ ...peerPool(), fixedRateBpPerHr: -1 }] },
      { ...valid, pools: [{ ...peerPool(), fiveHour: { usedBp: 500, resetsAtMs: null, extra: true } }] },
    ]) {
      expect(() => parseAnnexQuotaForecastSnapshot(bad)).toThrow('Invalid quota forecast response');
    }
  });

  it('aggregates congruent fresh peers and degrades fail-closed on stale, offline, unnegotiated, or mismatched peers', () => {
    const local = computeBurnDecomposition({
      provider: 'claude-code',
      pool: 'default',
      windowKey: 'weekly',
      now: NOW,
      usedBp: 3000,
      ceilingBp: 9000,
      resetsAtMs: RESET,
      samples: [
        sample(-3 * HOUR, 27, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(-2 * HOUR, 28, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(-1 * HOUR, 29, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(0, 30, RESET, { fixedActive: 1, helperActive: 0 }),
      ],
      activeFixedCount: 1,
      activeHelperCount: 1,
    });

    // No peers configured -> local_only
    const localOnly = aggregateLocalAndPeerForecasts({
      local,
      localCalibrationPlan: 'pro',
      localFiveHour: { usedBp: 2000, resetsAtMs: NOW + 3 * HOUR },
      configuredPeers: [],
      now: NOW,
    });
    expect(localOnly).toMatchObject({
      peerCoverage: 'local_only',
      matchedPeerCount: 0,
      effectiveUsedBp: 3000,
      effectiveFiveHourUsedBp: 2000,
      combinedFixedRateBpPerHr: 100,
      combinedActiveHelperLoad: 1,
    });

    // Fresh congruent peer -> complete, max usedBp/5h, summed fixed rate & helper load
    const peerFresh: ConfiguredPeerForecast = { machine: PEER_A, status: 'fresh', snapshot: snapshot(PEER_A, [peerPool()]) };
    const merged = aggregateLocalAndPeerForecasts({
      local,
      localCalibrationPlan: 'pro',
      localFiveHour: { usedBp: 2000, resetsAtMs: NOW + 3 * HOUR },
      configuredPeers: [peerFresh],
      now: NOW,
    });
    expect(merged).toMatchObject({
      peerCoverage: 'complete',
      matchedPeerCount: 1,
      mismatchedPeerCount: 0,
      effectiveUsedBp: 3400,
      effectiveFiveHourUsedBp: 4500,
      combinedFixedRateBpPerHr: 180,
      combinedActiveHelperLoad: 3,
    });

    // Structural congruence rejections:
    expect(evaluatePeerPoolCongruence({
      local,
      localCalibrationPlan: 'pro',
      peer: { machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ calibrationPlan: 'max' })]) },
      now: NOW,
    })).toEqual({ ok: false, reason: 'plan_mismatch' });

    // Asymmetric calibrationPlan (one side known, other side null/'unknown') fails closed:
    for (const peerPlan of [null, 'unknown'] as const) {
      expect(evaluatePeerPoolCongruence({
        local,
        localCalibrationPlan: 'pro',
        peer: { machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ calibrationPlan: peerPlan })]) },
        now: NOW,
      })).toEqual({ ok: false, reason: 'plan_mismatch' });
    }
    for (const localPlan of [null, 'unknown'] as const) {
      expect(evaluatePeerPoolCongruence({
        local,
        localCalibrationPlan: localPlan,
        peer: { machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ calibrationPlan: 'pro' })]) },
        now: NOW,
      })).toEqual({ ok: false, reason: 'plan_mismatch' });
    }
    // Both unknown/null (providers that never report plan names) still pass plan congruence:
    expect(evaluatePeerPoolCongruence({
      local,
      localCalibrationPlan: null,
      peer: { machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ calibrationPlan: null })]) },
      now: NOW,
    }).ok).toBe(true);

    // Matched peer with active fixed sessions but unknown fixed rate marks combined forecast insufficient:
    const peerUnknownFixed = aggregateLocalAndPeerForecasts({
      local,
      localCalibrationPlan: 'pro',
      configuredPeers: [{
        machine: PEER_B,
        status: 'fresh',
        snapshot: snapshot(PEER_B, [peerPool({ activeFixedCount: 1, fixedRateBpPerHr: null })]),
      }],
      now: NOW,
    });
    expect(peerUnknownFixed).toMatchObject({
      confidence: 'insufficient',
      unknownFixedBaseline: true,
      combinedFixedRateBpPerHr: null,
      combinedTotalRateBpPerHr: null,
      matchedPeerCount: 1,
    });

    expect(evaluatePeerPoolCongruence({
      local,
      localCalibrationPlan: 'pro',
      peer: { machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ resetsAtMs: RESET + SAME_RESET_TOLERANCE_MS + 60_000 })]) },
      now: NOW,
    })).toEqual({ ok: false, reason: 'reset_mismatch' });

    // Distinct accounts with same plan/reset but wildly divergent usedBp -> pool_mismatch
    expect(evaluatePeerPoolCongruence({
      local,
      localCalibrationPlan: 'pro',
      peer: { machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ usedBp: 7500 })]) },
      now: NOW,
    })).toEqual({ ok: false, reason: 'pool_mismatch' });

    // Stale > 15m -> stale
    expect(evaluatePeerPoolCongruence({
      local,
      localCalibrationPlan: 'pro',
      peer: { machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool()], NOW - PEER_FORECAST_MAX_AGE_MS - 1_000) },
      now: NOW,
    })).toEqual({ ok: false, reason: 'stale' });

    // Mixed: one matched + one offline -> partial coverage, matched peer still merged cleanly
    const partial = aggregateLocalAndPeerForecasts({
      local,
      localCalibrationPlan: 'pro',
      localFiveHour: { usedBp: 2000, resetsAtMs: NOW + 3 * HOUR },
      configuredPeers: [peerFresh, { machine: PEER_B, status: 'offline' }],
      now: NOW,
    });
    expect(partial.peerCoverage).toBe('partial');
    expect(partial.matchedPeerCount).toBe(1);
    expect(partial.peerRejections).toEqual([{ machine: PEER_B, reason: 'offline' }]);
  });
});
