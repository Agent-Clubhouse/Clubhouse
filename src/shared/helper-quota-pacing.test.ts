import { describe, expect, it } from 'vitest';
import {
  isQuotaKey, normalizePacingCohorts, normalizeSharedQuotaPools, parseAnnexQuotaForecastSnapshot,
  AUTO_FIVE_HOUR_MS, DEFAULT_FIVE_HOUR_WINDOWS_PER_WEEK, MIN_LEARNED_FIVE_HOUR_DELTA_BP,
  PACING_END_OF_WEEK_MS, PACING_URGENT_END_OF_WEEK_MS, PEER_FORECAST_FAILURE_BACKOFF_MS,
  PEER_FORECAST_MAX_AGE_MS, PEER_FORECAST_REFRESH_MS, readAutoBurnPacingReceipt,
  type AutoBurnPacingReceipt, type PeerPoolForecast,
} from './helper-quota-pacing';

const now = 1_800_000_000_000;
const cutoff = now - 30 * 86_400_000;
const pair = (atMs: number, delta5hBp = 10, deltaWeeklyBp = 2) => ({ atMs, delta5hBp, deltaWeeklyBp });
const cohort = { provider: 'codex', plan: 'pro', modelGroup: 'base', touchedAtMs: now, pairs: [pair(now)] };
const machine = Array(16).fill('ab').join(':');
const pool: PeerPoolForecast = {
  provider: 'codex', pool: 'default', calibrationPlan: null, windowKey: 'weekly', asOfMs: now,
  usedBp: 500, resetsAtMs: null, activeFixedCount: 0, activeHelperCount: 1,
  fixedRateBpPerHr: null, helperRateBpPerHr: 1.5, fiveHour: { usedBp: 100, resetsAtMs: now + 1 },
};
const snapshot = { version: 1, machine, generatedAtMs: now, pools: [pool] };

describe('quota history', () => {
  it('starts with three windows until 50 points of movement and escalates at 48 and 24 hours', () => {
    const hour = 3_600_000;
    expect(AUTO_FIVE_HOUR_MS).toBe(5 * hour);
    expect(DEFAULT_FIVE_HOUR_WINDOWS_PER_WEEK).toBe(3);
    expect(MIN_LEARNED_FIVE_HOUR_DELTA_BP).toBe(5000);
    expect(PACING_END_OF_WEEK_MS).toBe(48 * hour);
    expect(PACING_URGENT_END_OF_WEEK_MS).toBe(24 * hour);
  });

  it('rejects reserved keys, paths, addresses and control characters', () => {
    expect(isQuotaKey('a'.repeat(200))).toBe(true);
    for (const key of [null, 3, '', '__proto__', 'constructor', 'prototype', 'a/b', 'a\\b', 'a@b', 'a\nb', 'a\u007f', 'a'.repeat(201)]) {
      expect(isQuotaKey(key), String(key)).toBe(false);
    }
  });

  it('rejects malformed history, unsafe identities and invalid touches independently', () => {
    expect(normalizePacingCohorts(null, now)).toEqual([]);
    expect(normalizePacingCohorts([
      null, { ...cohort, provider: 'a@b' }, { ...cohort, modelGroup: 'private/path' },
      { ...cohort, touchedAtMs: NaN }, { ...cohort, touchedAtMs: now + 1 },
      { ...cohort, pairs: null }, { ...cohort, pairs: [null, pair(now, 1, 1.5)] },
    ], now)).toEqual([]);
  });

  it('drops stale cohorts, invalid plans, and unusable movements', () => {
    const pairs = [pair(now), pair(now + 1), pair(cutoff - 1), pair(now - 1, 0, 0), pair(now - 2, -1)];
    expect(normalizePacingCohorts([
      { ...cohort, provider: 'old', touchedAtMs: cutoff - 1 },
      { ...cohort, plan: 'personal-id' }, { ...cohort, pairs },
    ], now)).toEqual([cohort]);
  });

  it('merges by timestamp, keeping the later reading and most recent touch', () => {
    const older = pair(now - 10);
    const replacement = pair(now, 80);
    expect(normalizePacingCohorts([cohort, {
      ...cohort, touchedAtMs: now - 1, pairs: [replacement, older],
    }], now)).toEqual([{ ...cohort, pairs: [older, replacement] }]);
  });

  it('keeps one-sided deltas at both retention boundaries without carrying private fields', () => {
    const first = pair(cutoff, 0, 10_000);
    const last = pair(now, 10_000, 0);
    const unknown = { ...cohort, plan: 'unknown', touchedAtMs: cutoff, pairs: [first] };
    const otherModel = { ...cohort, modelGroup: 'other', pairs: [last] };
    expect(normalizePacingCohorts([
      { ...unknown, account: 'private', pairs: [{ ...first, token: 'private' }] }, cohort, otherModel,
    ], now)).toStrictEqual([unknown, cohort, otherModel]);
  });

  it('retains the newest 128 distinct readings after merging overlapping histories', () => {
    const pairs = Array.from({ length: 130 }, (_, i) => pair(now - 129 + i));
    expect(normalizePacingCohorts([
      { ...cohort, pairs: pairs.slice(50).reverse() }, { ...cohort, pairs: pairs.slice(0, 60) },
    ], now)).toEqual([{ ...cohort, pairs: pairs.slice(2) }]);
  });

  it('evicts the least recently touched cohort independently of input order', () => {
    const rows = Array.from({ length: 33 }, (_, i) => ({
      ...cohort, provider: 'provider-' + i, touchedAtMs: now - 32 + i,
    }));
    expect(normalizePacingCohorts([...rows].reverse(), now)).toEqual(rows.slice(1));
  });
});

describe('shared quota forecasts', () => {
  it('separates failure backoff, normal refresh and stale cutoffs', () => {
    expect(PEER_FORECAST_FAILURE_BACKOFF_MS).toBe(60_000);
    expect(PEER_FORECAST_REFRESH_MS).toBe(300_000);
    expect(PEER_FORECAST_MAX_AGE_MS).toBe(900_000);
  });

  it('normalizes opted-in peers and filters invalid and repeated providers', () => {
    expect(normalizeSharedQuotaPools({
      [` ${machine.toUpperCase()} `]: ['z', 'a', 'z', 'a@b'], bad: ['codex'],
    })).toEqual({ [machine]: ['a', 'z'] });
  });

  it('keeps unknown rates and reset times distinct from zero and copies nested windows', () => {
    const parsed = parseAnnexQuotaForecastSnapshot(snapshot);
    expect(parsed).toStrictEqual(snapshot);
    expect(parsed.pools[0].fiveHour).not.toBe(pool.fiveHour);
  });

  it('unions aliases, sorts and caps providers on both initial and merged entries', () => {
    const names = Array.from({ length: 33 }, (_, i) => 'p' + (10 + i));
    const reverse = [...names].reverse();
    expect(normalizeSharedQuotaPools({ [machine]: reverse })).toEqual({ [machine]: names.slice(0, 32) });
    expect(normalizeSharedQuotaPools({
      [machine.toUpperCase()]: reverse.slice(0, 17), [machine]: reverse.slice(16),
    })).toEqual({ [machine]: names.slice(0, 32) });
    expect(normalizeSharedQuotaPools({ [machine]: 'codex' })).toEqual({});
    expect(normalizeSharedQuotaPools({ [machine]: ['__proto__', null] })).toEqual({});
  });

  it('admits at most 200 peers in deterministic key order', () => {
    const entries = Array.from({ length: 201 }, (_, i) => [
      i.toString(16).padStart(2, '0') + machine.slice(2), ['codex'],
    ]);
    const input = Object.fromEntries([...entries].reverse());
    expect(normalizeSharedQuotaPools(input)).toEqual(Object.fromEntries(entries.slice(0, 200)));
  });

  it('accepts inclusive rate and pool limits with an unknown plan and rejects overflow', () => {
    const entry = { ...pool, calibrationPlan: 'unknown', fixedRateBpPerHr: 0, helperRateBpPerHr: 100_000 };
    const full = { ...snapshot, pools: Array(64).fill(entry) };
    expect(parseAnnexQuotaForecastSnapshot(full)).toStrictEqual(full);
    expect(() => parseAnnexQuotaForecastSnapshot({ ...full, pools: [...full.pools, entry] }))
      .toThrow('Invalid quota forecast response');
  });

  it('requires a versioned, closed envelope and canonical machine identity on the wire', () => {
    for (const invalid of [{ version: 2 }, { machine: machine.toUpperCase() }, { machine: 'ab:cd' }, { token: 'private' }]) {
      expect(() => parseAnnexQuotaForecastSnapshot({ ...snapshot, ...invalid })).toThrow('Invalid quota forecast response');
    }
  });

  it('rejects an entire response with private fields or impossible usage', () => {
    for (const invalid of [
      { email: 'a@b' }, { usedBp: 10_001 }, { fixedRateBpPerHr: -1 }, { helperRateBpPerHr: 100_001 },
      { calibrationPlan: 'account-id' }, { resetsAtMs: -1 }, { activeHelperCount: 1.5 },
      { fiveHour: { ...pool.fiveHour, email: 'a@b' } }, { fiveHour: { ...pool.fiveHour, usedBp: -1 } },
    ]) {
      expect(() => parseAnnexQuotaForecastSnapshot({ ...snapshot, pools: [pool, { ...pool, ...invalid }] }))
        .toThrow('Invalid quota forecast response');
    }
  });
});

describe('burn pacing ledger', () => {
  const receipt: AutoBurnPacingReceipt = {
    confidence: 'insufficient', usedForRanking: false, pool: 'default', effectiveUsedBp: 100,
    usableWeeklyBp: 9000, localFixedRateBpPerHr: null, localHelperRateBpPerHr: 0,
    localResidualRateBpPerHr: null, localTotalRateBpPerHr: null, combinedFixedRateBpPerHr: null,
    combinedTotalRateBpPerHr: null, combinedActiveHelperLoad: 2, projectedFixedToResetBp: null,
    steerableHeadroomBp: 0, projectedUsedAtResetBp: 10_000_000, projectedSurplusBp: null,
    projectedOvershootBp: null, coastScoreBp: -1, peerCoverage: 'partial', matchedPeerCount: 200,
  };

  it('reconstructs bounded projections with unknowns, signed scores and no absent optionals', () => {
    const raw = { ...receipt, mismatchedPeerCount: undefined };
    expect(readAutoBurnPacingReceipt(raw)).toStrictEqual(receipt);
  });

  it('discards malformed receipts instead of using them for ranking', () => {
    for (const invalid of [
      { token: 'private' }, { confidence: 'certain' }, { peerCoverage: 'none' }, { matchedPeerCount: 201 },
      { coastScoreBp: 0.5 }, { projectedUsedAtResetBp: 10_000_001 }, { effectiveUsedBp: null },
      { combinedTotalRateBpPerHr: Infinity }, { localFixedRateBpPerHr: undefined },
    ]) {
      expect(readAutoBurnPacingReceipt({ ...receipt, ...invalid })).toBeUndefined();
    }
  });
});
