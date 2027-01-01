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
  maxPlausibleUsedDiffBp,
  peekCachedPeerForecastsForProvider,
  peekLocalActivePoolCounts,
  setQuotaForecastHostBridge,
  triggerSharedPeerForecastRefresh,
  type ConfiguredPeerForecast,
} from './quota-burn-forecast';
import { BURN_RATE_MAX_BP_PER_HR, BURN_RATE_MIN_SPAN_MS } from '../../shared/helper-quota-pacing';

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
    // Exact recency-weighted rate using 0.7 * 2^(-age/24h) + 0.3 * 2^(-age/72h):
    // 2 intervals @ 100 bp/hr (49h, 48h old) + 2 intervals @ 400 bp/hr (1h, 0h old) => 320 bp/hr.
    expect(result.fixedRateBpPerHr).toBe(320);
    expect(result.sampleSpanMs).toBe(2 * DAY + 2 * HOUR);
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

  it('sanitizes/sorts/deduplicates samples, enforces exact span/gap/reset boundaries, and clamps extreme rates', () => {
    // Invalid rows at distinct timestamps must all be skipped without aborting the loop:
    const prevReset = RESET - 7 * DAY;
    const samples: QuotaHistorySampleV2[] = [
      sample(0, 100, RESET, { fixedActive: 1, helperActive: 0 }),
      { at: Number.NaN, usedPercent: 50, resetsAt: RESET },
      { at: -1, usedPercent: 50, resetsAt: RESET },
      { at: NOW + 1, usedPercent: 50, resetsAt: RESET },
      { at: NOW - 5_000, usedPercent: -0.1, resetsAt: RESET },
      { at: NOW - 6_000, usedPercent: 100.1, resetsAt: RESET },
      { at: NOW - 7_000, usedPercent: Number.NaN, resetsAt: RESET },
      { at: NOW - 8_000, usedPercent: 50, resetsAt: -1 },
      { at: NOW - 9_000, usedPercent: 50, resetsAt: Number.NaN },
      // Cross-reset with positive delta (+5%) that MUST be dropped by sameReset (not negative delta):
      sample(-4 * HOUR, 0, prevReset, { fixedActive: 1, helperActive: 0 }),
      // Duplicate at -3h: first says 99, second (latest) says 0 -> latest must win.
      sample(-3 * HOUR, 99, RESET, { fixedActive: 1, helperActive: 0 }),
      sample(-3 * HOUR, 0, RESET, { fixedActive: 1, helperActive: 0 }),
      // Exact 2h gap (BURN_RATE_MAX_GAP_MS) IS accepted: 0% -> 2% over 2h = 100 bp/hr.
      sample(-1 * HOUR, 2, RESET, { fixedActive: 1, helperActive: 0 }),
      // 30m: 2% -> 2.5% = 100 bp/hr
      sample(-30 * 60_000, 2.5, RESET, { fixedActive: 1, helperActive: 0 }),
    ];
    const clean = computeBurnDecomposition({
      provider: 'claude-code',
      pool: 'default',
      windowKey: 'weekly',
      now: NOW,
      usedBp: Number.NaN,
      ceilingBp: 15_000,
      resetsAtMs: RESET,
      samples,
      activeFixedCount: 1.9,
      activeHelperCount: -3,
      resetToleranceMs: Number.NaN,
    });
    expect(clean.confidence).toBe('qualified');
    expect(clean.usedBp).toBe(0);
    expect(clean.ceilingBp).toBe(10_000);
    expect(clean.activeFixedCount).toBe(1);
    expect(clean.activeHelperCount).toBe(0);
    expect(clean.sampleCount).toBe(5);
    expect(clean.fixedIntervalCount).toBe(3);
    expect(clean.sampleSpanMs).toBe(3 * HOUR);

    // Boundary at=0 and resetsAt=0 are accepted as valid non-negative timestamps:
    const epochZero = computeBurnDecomposition({
      provider: 'claude-code', pool: 'default', windowKey: 'weekly', now: 3 * HOUR,
      usedBp: 300, ceilingBp: 9000, resetsAtMs: 0,
      samples: [
        { at: 0, usedPercent: 0, resetsAt: 0, activity: { fixedActive: 1, helperActive: 0 } },
        { at: HOUR, usedPercent: 1, resetsAt: 0, activity: { fixedActive: 1, helperActive: 0 } },
        { at: 2 * HOUR, usedPercent: 2, resetsAt: 0, activity: { fixedActive: 1, helperActive: 0 } },
        { at: 3 * HOUR, usedPercent: 3, resetsAt: 0, activity: { fixedActive: 1, helperActive: 0 } },
      ],
      activeFixedCount: 1, activeHelperCount: 0,
    });
    expect(epochZero.confidence).toBe('qualified');
    expect(epochZero.sampleCount).toBe(4);

    // Rate clamping at BURN_RATE_MAX_BP_PER_HR (100_000 bp/hr): old intervals decay to tiny weight while
    // a recent 0% -> 100% jump in 10s drives weighted rate above 100_000 bp/hr -> clamped.
    const spiky = computeBurnDecomposition({
      provider: 'claude-code',
      pool: 'default',
      windowKey: 'weekly',
      now: NOW,
      usedBp: -50,
      ceilingBp: 9000,
      resetsAtMs: RESET,
      samples: [
        sample(-30 * DAY - 2 * HOUR, 0, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(-30 * DAY - HOUR, 0, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(-30 * DAY, 0, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(-10_000, 0, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(0, 100, RESET, { fixedActive: 1, helperActive: 0 }),
      ],
      activeFixedCount: 1,
      activeHelperCount: 0,
    });
    expect(spiky.confidence).toBe('qualified');
    expect(spiky.usedBp).toBe(0);
    expect(spiky.fixedRateBpPerHr).toBe(BURN_RATE_MAX_BP_PER_HR);
    expect(spiky.totalRateBpPerHr).toBe(BURN_RATE_MAX_BP_PER_HR);

    // Exact span & staleness boundaries: 3 x 20min = exact 60min (BURN_RATE_MIN_SPAN_MS) ending exactly BURN_RATE_MAX_GAP_MS ago -> qualified.
    const exactSpan = computeBurnDecomposition({
      provider: 'claude-code',
      pool: 'default',
      windowKey: 'weekly',
      now: NOW,
      usedBp: 1500,
      ceilingBp: 9000,
      resetsAtMs: RESET,
      samples: [
        sample(-BURN_RATE_MAX_GAP_MS - BURN_RATE_MIN_SPAN_MS, 10, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(-BURN_RATE_MAX_GAP_MS - 40 * 60_000, 11, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(-BURN_RATE_MAX_GAP_MS - 20 * 60_000, 12, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(-BURN_RATE_MAX_GAP_MS, 13, RESET, { fixedActive: 1, helperActive: 0 }),
      ],
      activeFixedCount: 1,
      activeHelperCount: 0,
    });
    expect(exactSpan.confidence).toBe('qualified');
    expect(exactSpan.fixedRateBpPerHr).toBe(300);

    // 1ms short of BURN_RATE_MIN_SPAN_MS -> insufficient.
    const shortSpan = computeBurnDecomposition({
      provider: 'claude-code',
      pool: 'default',
      windowKey: 'weekly',
      now: NOW,
      usedBp: 1500,
      ceilingBp: 9000,
      resetsAtMs: RESET,
      samples: [
        sample(-BURN_RATE_MIN_SPAN_MS + 1, 10, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(-40 * 60_000, 11, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(-20 * 60_000, 12, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(0, 13, RESET, { fixedActive: 1, helperActive: 0 }),
      ],
      activeFixedCount: 1,
      activeHelperCount: 0,
    });
    expect(shortSpan.confidence).toBe('insufficient');

    // Custom resetToleranceMs: drift of 5s accepted with tolerance=10_000, rejected with tolerance=1_000.
    const driftedSamples: QuotaHistorySampleV2[] = [
      sample(-3 * HOUR, 10, RESET, { fixedActive: 1, helperActive: 0 }),
      sample(-2 * HOUR, 11, RESET + 5_000, { fixedActive: 1, helperActive: 0 }),
      sample(-1 * HOUR, 12, RESET + 10_000, { fixedActive: 1, helperActive: 0 }),
      sample(0, 13, RESET + 15_000, { fixedActive: 1, helperActive: 0 }),
    ];
    expect(computeBurnDecomposition({
      provider: 'claude-code', pool: 'default', windowKey: 'weekly', now: NOW,
      usedBp: 1300, ceilingBp: 9000, resetsAtMs: RESET, samples: driftedSamples,
      activeFixedCount: 1, activeHelperCount: 0, resetToleranceMs: 10_000,
    }).confidence).toBe('qualified');
    expect(computeBurnDecomposition({
      provider: 'claude-code', pool: 'default', windowKey: 'weekly', now: NOW,
      usedBp: 1300, ceilingBp: 9000, resetsAtMs: RESET, samples: driftedSamples,
      activeFixedCount: 1, activeHelperCount: 0, resetToleranceMs: 1_000,
    }).confidence).toBe('insufficient');
  });

  it('handles untagged intervals, prev-activity carry-over, historical fixed presence, helper excess vs solo rate, and zero-delta idle intervals', () => {
    // Untagged samples with no activeFixedCount qualify for totalRateBpPerHr only (all sub-rates null).
    const untagged = computeBurnDecomposition({
      provider: 'claude-code', pool: 'default', windowKey: 'weekly', now: NOW,
      usedBp: 1300, ceilingBp: 9000, resetsAtMs: RESET,
      samples: [sample(-3 * HOUR, 10), sample(-2 * HOUR, 11), sample(-1 * HOUR, 12), sample(0, 13)],
      activeFixedCount: 0, activeHelperCount: 0,
    });
    expect(untagged).toMatchObject({
      confidence: 'qualified',
      fixedRateBpPerHr: null,
      helperRateBpPerHr: null,
      residualRateBpPerHr: null,
      totalRateBpPerHr: 100,
    });

    // Historical fixed presence (fixedActive > 0 in an interval) with 0 fixed-only intervals stays insufficient
    // even when activeFixedCount is currently 0.
    const historicalFixedNoBaseline = computeBurnDecomposition({
      provider: 'claude-code', pool: 'default', windowKey: 'weekly', now: NOW,
      usedBp: 1600, ceilingBp: 9000, resetsAtMs: RESET,
      samples: [
        sample(-3 * HOUR, 10, RESET, { fixedActive: 1, helperActive: 0 }),
        sample(-2 * HOUR, 12, RESET, { fixedActive: 0, helperActive: 1 }), // prev had fixedActive=1 -> max=1!
        sample(-1 * HOUR, 14, RESET, { fixedActive: 0, helperActive: 1 }),
        sample(0, 16, RESET, { fixedActive: 0, helperActive: 1 }),
      ],
      activeFixedCount: 0, activeHelperCount: 1,
    });
    expect(historicalFixedNoBaseline.confidence).toBe('insufficient');

    // Helper interval WITH fixedActive > 0 subtracts fixedRateBpPerHr; helper interval with fixedActive === 0 does NOT.
    // Also tests prev untagged -> curr tagged, and 0-delta idle intervals keeping residualRateBpPerHr null.
    const mixedAndSolo = computeBurnDecomposition({
      provider: 'claude-code', pool: 'default', windowKey: 'weekly', now: NOW,
      usedBp: 1800, ceilingBp: 9000, resetsAtMs: RESET,
      samples: [
        sample(-4 * HOUR, 10, RESET), // untagged prev
        sample(-3 * HOUR, 11, RESET, { fixedActive: 1, helperActive: 0 }), // fixed_only: 100 bp/hr
        sample(-2 * HOUR, 14, RESET, { fixedActive: 1, helperActive: 1 }), // mixed: 300 - 100 = 200 bp/hr excess
        sample(-1 * HOUR, 14, RESET, { fixedActive: 0, helperActive: 0 }), // helper (from prev) 0 delta, fixed=1 -> 0 excess
        sample(-30 * 60_000, 14, RESET, { fixedActive: 0, helperActive: 0 }), // idle 0 delta -> residual must stay null
        sample(0, 16, RESET, { fixedActive: 0, helperActive: 1 }), // solo helper (no fixed): 400 bp/hr full rate
      ],
      activeFixedCount: 0, activeHelperCount: 1,
    });
    expect(mixedAndSolo.confidence).toBe('qualified');
    expect(mixedAndSolo.fixedRateBpPerHr).toBe(100);
    expect(mixedAndSolo.residualRateBpPerHr).toBeNull();
    expect(mixedAndSolo.residualIntervalCount).toBe(0);
    // Solo helper at 400 bp/hr (0.5h) + mixed excess 200 bp/hr (1h) + 0 excess (1h) => ~160 bp/hr;
    // omitting fixed subtraction on mixed would jump it > 195 bp/hr; subtracting on solo would drop it < 145 bp/hr.
    expect(mixedAndSolo.helperRateBpPerHr).toBeGreaterThan(155);
    expect(mixedAndSolo.helperRateBpPerHr).toBeLessThan(170);
  });

  it('drops prior-epoch intervals after a weekly reset so previous-week burn never leaks into a fresh 0%-used week', () => {
    const prevReset = NOW - 30 * 60_000;
    const newReset = NOW + 7 * DAY - 30 * 60_000;
    const samples: QuotaHistorySampleV2[] = [
      sample(-4 * HOUR, 60, prevReset, { fixedActive: 1, helperActive: 0 }),
      sample(-3 * HOUR, 61.1, prevReset, { fixedActive: 1, helperActive: 0 }),
      sample(-2 * HOUR, 62.2, prevReset, { fixedActive: 1, helperActive: 0 }),
      sample(-1 * HOUR, 63.3, prevReset, { fixedActive: 1, helperActive: 0 }),
      sample(0, 0, newReset, { fixedActive: 1, helperActive: 0 }),
    ];
    const result = computeBurnDecomposition({
      provider: 'antigravity-cli',
      pool: 'Gemini Models',
      windowKey: 'bucket:Gemini Models|weekly|Weekly limit',
      now: NOW,
      usedBp: 0,
      ceilingBp: 10_000,
      resetsAtMs: newReset,
      samples,
      activeFixedCount: 1,
      activeHelperCount: 0,
    });
    expect(result.confidence).toBe('insufficient');
    expect(result.fixedRateBpPerHr).toBeNull();
    expect(result.totalRateBpPerHr).toBeNull();
  });

  it('computes fixedDutyCycle across fixed_only and idle_clubhouse intervals and avoids inflating total rate when no fixed agent is active', () => {
    const samples: QuotaHistorySampleV2[] = [
      sample(-4 * HOUR, 1, RESET, { fixedActive: 1, helperActive: 0 }),
      sample(-3 * HOUR, 2, RESET, { fixedActive: 1, helperActive: 0 }), // 1h fixed_only @ 100 bp/hr
      sample(-2 * HOUR, 2, RESET, { fixedActive: 0, helperActive: 0 }), // 1h fixed_only (carried from prev) @ 0 bp/hr
      sample(-1 * HOUR, 2, RESET, { fixedActive: 0, helperActive: 0 }), // 1h idle_clubhouse @ 0 bp/hr
      sample(0, 2, RESET, { fixedActive: 0, helperActive: 0 }),         // 1h idle_clubhouse @ 0 bp/hr
    ];
    const local = computeBurnDecomposition({
      provider: 'antigravity-cli',
      pool: 'Gemini Models',
      windowKey: 'bucket:Gemini Models|weekly|Weekly limit',
      now: NOW,
      usedBp: 200,
      ceilingBp: 9000,
      resetsAtMs: RESET,
      samples,
      activeFixedCount: 0,
      activeHelperCount: 0,
    });
    expect(local.confidence).toBe('qualified');
    expect(local.fixedDutyCycle).toBeGreaterThan(0);
    expect(local.fixedDutyCycle).toBeLessThan(0.6);

    const agg = aggregateLocalAndPeerForecasts({
      local,
      localCalibrationPlan: null,
      configuredPeers: [],
      now: NOW,
    });
    expect(agg.fixedDutyCycle).toBe(local.fixedDutyCycle);
    expect(agg.combinedTotalRateBpPerHr).toBe(local.totalRateBpPerHr);
  });
});

describe('computeBurnDecomposition reader jitter', () => {
  const MIN = 60_000;
  const FIXED = { fixedActive: 1, helperActive: 0 };
  const HELPER = { fixedActive: 0, helperActive: 1 };
  const IDLE = { fixedActive: 0, helperActive: 0 };

  /** Readings `stepMs` apart, the last one now. */
  const every = (stepMs: number, used: number[], activity = FIXED, resetsAt: number | null = RESET) =>
    used.map((value, i) => sample((i - used.length + 1) * stepMs, value, resetsAt, activity));
  const burn = (samples: QuotaHistorySampleV2[], resetsAtMs: number | null = RESET) => computeBurnDecomposition({
    provider: 'claude-code', pool: 'default', windowKey: 'weekly', now: NOW, usedBp: 7700, ceilingBp: 9000,
    resetsAtMs, samples, activeFixedCount: 0, activeHelperCount: 0,
  });
  const repeat = (pair: number[], times: number) => Array.from({ length: times }, () => pair).flat();

  it.each([
    ['one point, from the higher reading', [77, 76], 20 * MIN],
    ['two points, from the higher reading', [77, 75], 20 * MIN],
    ['one point, from the lower reading', [76, 77], 5 * MIN],
    ['two points, from the lower reading', [75, 77], 5 * MIN],
  ])('reads readers alternating by %s as no burn, whoever is active', (_name, pair, step) => {
    const used = repeat(pair, 10);
    const fixed = burn(every(step, used, FIXED));
    expect(fixed).toMatchObject({ confidence: 'qualified', totalRateBpPerHr: 0, fixedRateBpPerHr: 0 });
    // The lower readings are zero burn over real time, not missing time.
    expect(fixed.fixedIntervalCount).toBe(used.length - 1);
    expect(fixed.sampleSpanMs).toBe((used.length - 1) * step);
    expect(burn(every(step, used, HELPER))).toMatchObject({ confidence: 'qualified', totalRateBpPerHr: 0, helperRateBpPerHr: 0 });
    expect(burn(every(step, used, IDLE))).toMatchObject({ confidence: 'qualified', totalRateBpPerHr: 0, residualRateBpPerHr: null, residualIntervalCount: 0 });
  });

  it('counts a slow alternation that starts low once, not once a cycle', () => {
    // One point in 9.5 hours is about 10 bp/hr. A point per cycle would be over 100.
    const { totalRateBpPerHr } = burn(every(30 * MIN, repeat([76, 77], 10)));
    expect(totalRateBpPerHr).toBeGreaterThan(0);
    expect(totalRateBpPerHr).toBeLessThan(11);
  });

  it('measures a jittery climb as its net rise', () => {
    // 73 to 79 in 90 minutes is 400 bp/hr, and recency weighs the later rises slightly more.
    const climb = burn(every(15 * MIN, [73, 72, 74, 75, 77, 76, 79]));
    expect(climb).toMatchObject({ confidence: 'qualified', fixedIntervalCount: 6, sampleSpanMs: 90 * MIN });
    expect(climb.totalRateBpPerHr).toBeGreaterThanOrEqual(400);
    expect(climb.totalRateBpPerHr).toBeLessThan(410);
  });

  it('keeps a real rise of more than jitter in the first minutes of a run that later dips', () => {
    // 73 to 78 in an hour: none of the first four points may be taken for a disagreement.
    const rate = burn([sample(-60 * MIN, 73), sample(-57 * MIN, 77), sample(-30 * MIN, 76), sample(0, 78)]).totalRateBpPerHr;
    expect(rate).toBeGreaterThan(480);
    expect(rate).toBeLessThanOrEqual(500);
  });

  it('credits the activity that took used past its highest reading, not the one that regained it', () => {
    const result = burn([
      sample(-4 * HOUR, 76, RESET, FIXED), sample(-3 * HOUR, 77, RESET, FIXED), sample(-2 * HOUR, 76, RESET, IDLE),
      sample(-HOUR, 77, RESET, IDLE), sample(-30 * MIN, 77, RESET, IDLE), sample(0, 79, RESET, HELPER),
    ]);
    expect(result).toMatchObject({ confidence: 'qualified', residualRateBpPerHr: null, residualIntervalCount: 0, helperRateBpPerHr: 400 });
  });

  it.each([0, 5, 74])('measures burn after a fall from 77 to %s from there, not from the old peak', (after) => {
    const result = burn(every(30 * MIN, [76, 77, after, after + 1, after + 2, after + 3]));
    expect(result.confidence).toBe('qualified');
    // The fall itself is no interval, and every other one rose a point in half an hour.
    expect(result.fixedIntervalCount).toBe(4);
    expect(result.totalRateBpPerHr).toBe(200);
  });

  it('starts over after a fall in a window with no reset time', () => {
    expect(burn(every(30 * MIN, [77, 0, 1, 2, 3], FIXED, null), null)).toMatchObject({ totalRateBpPerHr: 200, fixedIntervalCount: 3 });
  });

  // As floats, 64.1 - 62.1 is a hair under 2 and 64.4 - 62.4 a hair over.
  it.each([[64.1, 62.1], [64.4, 62.4]])('takes exactly two points as jitter, however %s and %s round', (high, low) => {
    expect(burn(every(30 * MIN, [high, low, high, low, high]))).toMatchObject({ totalRateBpPerHr: 0, fixedIntervalCount: 4 });
  });

  it('starts over at a new reset time even when used is within jitter of the old peak', () => {
    const result = burn([
      ...[-5, -4, -3].map((h, i) => sample(h * HOUR, 75 + i, RESET - 7 * DAY, FIXED)),
      ...every(30 * MIN, [76, 76, 77, 78]),
    ]);
    // Two points in 90 minutes, both counted though the old window peaked at 77.
    expect(result).toMatchObject({ confidence: 'qualified', fixedIntervalCount: 3 });
    expect(result.totalRateBpPerHr).toBeGreaterThanOrEqual(133);
    expect(result.totalRateBpPerHr).toBeLessThan(140);
  });

  it('drops a gap over two hours, but not the peak before it', () => {
    const result = burn([
      sample(-6 * HOUR, 76.5, RESET, FIXED), sample(-5 * HOUR, 77, RESET, FIXED), ...every(30 * MIN, [76, 77, 76, 77], HELPER),
    ]);
    expect(result).toMatchObject({ confidence: 'qualified', fixedIntervalCount: 1, helperIntervalCount: 3, helperRateBpPerHr: 0 });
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
      peerLimitReached: false,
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
    expect(partial.mismatchedPeerCount).toBe(0);
    expect(partial.peerRejections).toEqual([{ machine: PEER_B, reason: 'offline' }]);
  });

  it('computes maxPlausibleUsedDiffBp with linear skew allowance and 4000 bp cap', () => {
    expect(maxPlausibleUsedDiffBp(NOW, NOW)).toBe(1500);
    expect(maxPlausibleUsedDiffBp(NOW, NOW - 30 * 60_000)).toBe(3000);
    expect(maxPlausibleUsedDiffBp(NOW - 30 * 60_000, NOW)).toBe(3000);
    expect(maxPlausibleUsedDiffBp(NOW, NOW - 2 * HOUR)).toBe(4000);
  });

  it('enforces all peer congruence statuses, exact freshness/skew/plan boundaries, and pool key matching', () => {
    const local = {
      provider: 'claude-code',
      pool: 'default',
      windowKey: 'weekly',
      asOfMs: NOW,
      usedBp: 3000,
      resetsAtMs: RESET,
    };
    const check = (peer: ConfiguredPeerForecast, localPlan: string | null = 'pro') =>
      evaluatePeerPoolCongruence({ local, localCalibrationPlan: localPlan, peer, now: NOW });

    expect(check({ machine: PEER_B, status: 'offline' })).toEqual({ ok: false, reason: 'offline' });
    expect(check({ machine: PEER_B, status: 'unsupported' })).toEqual({ ok: false, reason: 'unsupported' });
    expect(check({ machine: PEER_B, status: 'stale', snapshot: snapshot(PEER_B, [peerPool()]) })).toEqual({ ok: false, reason: 'stale' });
    expect(check({ machine: PEER_B, status: 'fresh' })).toEqual({ ok: false, reason: 'stale' });

    // Exact snapshot generatedAtMs boundaries: now - MAX_AGE and now + tolerance are valid; 1ms beyond is stale.
    expect(check({ machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool()], NOW - PEER_FORECAST_MAX_AGE_MS) }).ok).toBe(true);
    expect(check({ machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool()], NOW + SAME_RESET_TOLERANCE_MS) }).ok).toBe(true);
    expect(check({ machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool()], NOW + SAME_RESET_TOLERANCE_MS + 1) }))
      .toEqual({ ok: false, reason: 'stale' });

    // Exact entry.asOfMs freshness boundaries:
    expect(check({ machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ asOfMs: NOW - PEER_FORECAST_MAX_AGE_MS })]) }).ok).toBe(true);
    expect(check({ machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ asOfMs: NOW - PEER_FORECAST_MAX_AGE_MS - 1 })]) }))
      .toEqual({ ok: false, reason: 'stale' });
    expect(check({ machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ asOfMs: NOW + SAME_RESET_TOLERANCE_MS })]) }).ok).toBe(true);
    expect(check({ machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ asOfMs: NOW + SAME_RESET_TOLERANCE_MS + 1 })]) }))
      .toEqual({ ok: false, reason: 'stale' });

    // Pool matching requires provider AND pool AND windowKey:
    for (const override of [{ provider: 'codex-cli' }, { pool: 'other' }, { windowKey: 'fiveHour' }]) {
      expect(check({ machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool(override)]) }))
        .toEqual({ ok: false, reason: 'pool_mismatch' });
    }

    // Empty-string calibrationPlan behaves as unknown (fails closed against known plan, passes against null/unknown):
    expect(check({ machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ calibrationPlan: '' })]) }, 'pro'))
      .toEqual({ ok: false, reason: 'plan_mismatch' });
    expect(check({ machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ calibrationPlan: 'pro' })]) }, ''))
      .toEqual({ ok: false, reason: 'plan_mismatch' });
    expect(check({ machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ calibrationPlan: '' })]) }, null).ok)
      .toBe(true);
    expect(check({ machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ calibrationPlan: null })]) }, '').ok)
      .toBe(true);

    // Exact usedBp divergence boundary (asOfMs === NOW => maxPlausibleUsedDiffBp = 1500):
    expect(check({ machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ asOfMs: NOW, usedBp: 4500 })]) }).ok).toBe(true);
    expect(check({ machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ asOfMs: NOW, usedBp: 4501 })]) }))
      .toEqual({ ok: false, reason: 'pool_mismatch' });
  });

  it('tracks mismatchedPeerCount, continues past rejected peers, merges limitReached/fiveHour/rates, and preserves local insufficiency', () => {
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

    // Rejected peers before a valid peer do not halt aggregation; only plan/reset/pool mismatches increment mismatchedPeerCount.
    const multi = aggregateLocalAndPeerForecasts({
      local,
      localCalibrationPlan: 'pro',
      localFiveHour: { usedBp: 2000, resetsAtMs: NOW + 3 * HOUR },
      configuredPeers: [
        { machine: PEER_B, status: 'offline' },
        { machine: PEER_B, status: 'stale' },
        { machine: PEER_B, status: 'unsupported' },
        { machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ calibrationPlan: 'max' })]) },
        { machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ resetsAtMs: RESET + DAY })]) },
        { machine: PEER_B, status: 'fresh', snapshot: snapshot(PEER_B, [peerPool({ usedBp: 8000 })]) },
        // Matched peer: totalRateBpPerHr=100 (equal to local) & fixedRate=100 -> combinedFixed=200 > maxTotal=100 => combinedTotal=200!
        {
          machine: PEER_A,
          status: 'fresh',
          snapshot: snapshot(PEER_A, [peerPool({
            activeFixedCount: 2,
            fixedRateBpPerHr: 100,
            totalRateBpPerHr: 100,
            limitReached: true,
            fiveHour: { usedBp: 5500, resetsAtMs: NOW + 3 * HOUR },
          })]),
        },
      ],
      now: NOW,
    });
    expect(multi).toMatchObject({
      confidence: 'qualified',
      peerCoverage: 'partial',
      matchedPeerCount: 1,
      mismatchedPeerCount: 3,
      activeFixedCount: 3, // 1 local + 2 peer
      peerLimitReached: true,
      effectiveFiveHourUsedBp: 5500,
      combinedFixedRateBpPerHr: 200,
      combinedTotalRateBpPerHr: 200,
    });

    // Five-hour congruence when localFiveHour is present vs absent, plus fiveHour.limitReached propagation:
    const mismatch5h = aggregateLocalAndPeerForecasts({
      local,
      localCalibrationPlan: 'pro',
      localFiveHour: { usedBp: 2000, resetsAtMs: NOW + 3 * HOUR },
      configuredPeers: [{
        machine: PEER_A,
        status: 'fresh',
        snapshot: snapshot(PEER_A, [peerPool({
          fiveHour: { usedBp: 9000, resetsAtMs: NOW + 4 * HOUR, limitReached: true },
        })]),
      }],
      now: NOW,
    });
    expect(mismatch5h.effectiveFiveHourUsedBp).toBe(2000);
    expect(mismatch5h.peerLimitReached).toBe(false);

    // Without localFiveHour: null or future resetsAtMs is accepted (including fiveHour.limitReached), expired (<= now) is ignored.
    const adoptedNull5h = aggregateLocalAndPeerForecasts({
      local,
      localCalibrationPlan: 'pro',
      configuredPeers: [{
        machine: PEER_A,
        status: 'fresh',
        snapshot: snapshot(PEER_A, [peerPool({
          activeFixedCount: 0,
          fixedRateBpPerHr: null, // 0 active fixed -> NOT unknownFixedBaseline!
          confidence: 'insufficient', // unqualified peer totalRate must NOT override local totalRate!
          totalRateBpPerHr: 9999,
          fiveHour: { usedBp: 6200, resetsAtMs: null, limitReached: true },
        })]),
      }],
      now: NOW,
    });
    expect(adoptedNull5h).toMatchObject({
      confidence: 'qualified',
      unknownFixedBaseline: false,
      effectiveFiveHourUsedBp: 6200,
      peerLimitReached: true,
      combinedTotalRateBpPerHr: 100,
    });

    const expiredPeer5h = aggregateLocalAndPeerForecasts({
      local,
      localCalibrationPlan: 'pro',
      configuredPeers: [{
        machine: PEER_A,
        status: 'fresh',
        snapshot: snapshot(PEER_A, [peerPool({
          fiveHour: { usedBp: 8800, resetsAtMs: NOW, limitReached: true },
        })]),
      }],
      now: NOW,
    });
    expect(expiredPeer5h.effectiveFiveHourUsedBp).toBeUndefined();
    expect(expiredPeer5h.peerLimitReached).toBe(false);

    // Qualified peer totalRate > local totalRate updates combinedTotalRateBpPerHr via Math.max,
    // while local > peer preserves local max for both totalRate and fiveHour, and peer without fiveHour merges cleanly:
    const higherPeerTotal = aggregateLocalAndPeerForecasts({
      local,
      localCalibrationPlan: 'pro',
      localFiveHour: { usedBp: 6000, resetsAtMs: NOW + HOUR },
      configuredPeers: [
        {
          machine: PEER_A,
          status: 'fresh',
          snapshot: snapshot(PEER_A, [peerPool({
            activeFixedCount: 0,
            fixedRateBpPerHr: 0,
            confidence: 'qualified',
            totalRateBpPerHr: 450,
            fiveHour: { usedBp: 3100, resetsAtMs: NOW + HOUR },
          })]),
        },
        {
          machine: PEER_B,
          status: 'fresh',
          snapshot: snapshot(PEER_B, [peerPool({
            activeFixedCount: 0,
            fixedRateBpPerHr: 0,
            confidence: 'qualified',
            totalRateBpPerHr: 50,
            fiveHour: undefined,
          })]),
        },
      ],
      now: NOW,
    });
    expect(higherPeerTotal).toMatchObject({
      confidence: 'qualified',
      matchedPeerCount: 2,
      effectiveFiveHourUsedBp: 6000,
      combinedTotalRateBpPerHr: 450,
    });

    // Insufficient local forecast stays insufficient even when matched peer is qualified:
    const insufficientLocal = computeBurnDecomposition({
      provider: 'claude-code', pool: 'default', windowKey: 'weekly', now: NOW,
      usedBp: 3000, ceilingBp: 9000, resetsAtMs: RESET, samples: [],
      activeFixedCount: 0, activeHelperCount: 0,
    });
    const combinedInsufficient = aggregateLocalAndPeerForecasts({
      local: insufficientLocal,
      localCalibrationPlan: 'pro',
      configuredPeers: [{ machine: PEER_A, status: 'fresh', snapshot: snapshot(PEER_A, [peerPool()]) }],
      now: NOW,
    });
    expect(combinedInsufficient).toMatchObject({
      confidence: 'insufficient',
      unknownFixedBaseline: false,
      combinedTotalRateBpPerHr: null,
      matchedPeerCount: 1,
    });
  });

  it('delegates through the optional host bridge and falls back cleanly when unset', () => {
    setQuotaForecastHostBridge(undefined);
    expect(peekCachedPeerForecastsForProvider('claude-code', NOW)).toEqual([]);
    expect(peekLocalActivePoolCounts('claude-code')).toEqual({ fixedActive: 0, helperActive: 0 });
    expect(() => triggerSharedPeerForecastRefresh()).not.toThrow();

    let refreshed = 0;
    const cachedPeer: ConfiguredPeerForecast = { machine: PEER_A, status: 'offline' };
    try {
      setQuotaForecastHostBridge({
        readCachedPeerForecastsForProvider: (provider, at) => (provider === 'claude-code' && at === NOW ? [cachedPeer] : []),
        localActivePoolCounts: (provider, pool) => (provider === 'claude-code' && pool === 'default' ? { fixedActive: 2, helperActive: 3 } : { fixedActive: 0, helperActive: 0 }),
        triggerSharedPeerForecastRefresh: () => { refreshed++; },
      });
      expect(peekCachedPeerForecastsForProvider('claude-code', NOW)).toEqual([cachedPeer]);
      expect(peekLocalActivePoolCounts('claude-code')).toEqual({ fixedActive: 2, helperActive: 3 });
      triggerSharedPeerForecastRefresh();
      expect(refreshed).toBe(1);
    } finally {
      setQuotaForecastHostBridge(undefined);
    }
    expect(peekCachedPeerForecastsForProvider('claude-code', NOW)).toEqual([]);
  });
});
