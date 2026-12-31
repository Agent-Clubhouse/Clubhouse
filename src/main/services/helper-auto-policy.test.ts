import { describe, expect, it } from 'vitest';
import { defaultAutoBudgetPolicy } from '../../shared/helper-auto-budget';
import type { HelperAutoRule } from '../../shared/helper-auto-rules';
import {
  AUTO_COOLDOWN_AUTH_MS,
  AUTO_COOLDOWN_AVAILABILITY_MS,
  AUTO_COOLDOWN_QUOTA_MS,
  AUTO_TIE_BAND_BP,
  AUTO_WEEK_MS,
  decideAutoProvider,
  tieSetKey,
  type AutoCandidate,
  type AutoPolicyInput,
} from './helper-auto-policy';
import { aggregateLocalAndPeerForecasts, computeBurnDecomposition } from './quota-burn-forecast';

const NOW = 1_800_000_000_000;
const A = 'claude-code:default';
const B = 'codex-cli:default';
const C = 'copilot-cli:default';

function cand(key: string, used: number | null, extra: Partial<AutoCandidate> = {}): AutoCandidate {
  return {
    key,
    provider: key.split(':')[0],
    quotaState: used === null ? 'unknown' : used >= 95 ? 'near_limit' : used >= 80 ? 'low' : 'known',
    ...(used !== null && { weekly: { usedPercent: used, resetsAtMs: NOW + 3 * 24 * 3_600_000 } }),
    verified: true,
    load: 0,
    ...extra,
  };
}

function decide(candidates: AutoCandidate[], rest: Partial<AutoPolicyInput> = {}) {
  return decideAutoProvider({ now: NOW, candidates, cursors: {}, ...rest });
}

describe('decideAutoProvider', () => {
  it('lower weekly use wins, whatever the order and the helper count', () => {
    for (const candidates of [[cand(A, 40, { load: 0 }), cand(B, 20, { load: 5 })], [cand(B, 20, { load: 5 }), cand(A, 40, { load: 0 })]]) {
      expect(decide(candidates)).toMatchObject({ ok: true, key: B, reason: 'lower_pressure', basis: 'weekly_used' });
    }
  });

  it('equal readings tie, and the rotation takes the one after the last chosen', () => {
    const first = decide([cand(A, 30), cand(B, 30)]);
    expect(first).toMatchObject({ ok: true, key: A, reason: 'fair_rotation', tie: { set: [A, B], cursorKey: tieSetKey([A, B]), cursorAfter: A } });
    expect(first.evaluations.find((e) => e.key === A)?.rank).toBe(0);
    expect(first.evaluations.find((e) => e.key === B)?.rank).toBe(1);
    expect(first.ok && first.tie.cursorBefore).toBeUndefined();
    const second = decide([cand(B, 30), cand(A, 30)], { cursors: { [tieSetKey([A, B])]: A } });
    expect(second).toMatchObject({ ok: true, key: B, tie: { cursorBefore: A, cursorAfter: B } });
    // Even when passed [B, A], sorted key tie-breaking assigns rank 0 to A and rank 1 to B.
    expect(second.evaluations.find((e) => e.key === A)?.rank).toBe(0);
    expect(second.evaluations.find((e) => e.key === B)?.rank).toBe(1);
    // 3-way tie with no prior cursor starts at sorted index 0 (not index 2).
    const D = 'antigravity-cli:default';
    expect(decide([cand(B, 30), cand(A, 30), cand(D, 30)])).toMatchObject({ ok: true, key: D, tie: { cursorAfter: D } });
  });

  it('among a tie, the lighter one wins before the rotation is asked', () => {
    expect(decide([cand(A, 30, { load: 2 }), cand(B, 30, { load: 1 })], { cursors: { [tieSetKey([A, B])]: B } }))
      .toMatchObject({ ok: true, key: B, reason: 'lower_load', tie: { byLoad: true } });
  });

  it('a tie band widens what ties', () => {
    expect(decide([cand(A, 30), cand(B, 33)], { options: { tieBandBp: 500 } })).toMatchObject({ ok: true, reason: 'fair_rotation', tie: { set: [A, B], bandBp: 500 } });
    // Default tie band is 0 bp, so even a 1% (100 bp) gap does not tie.
    expect(decide([cand(A, 30), cand(B, 31)])).toMatchObject({ ok: true, key: A, reason: 'lower_pressure', tie: { bandBp: 0 } });
    expect(AUTO_TIE_BAND_BP).toBe(0);
    expect(AUTO_COOLDOWN_AUTH_MS).toBe(10 * 60_000);
    expect(AUTO_COOLDOWN_QUOTA_MS).toBe(30 * 60_000);
    expect(AUTO_COOLDOWN_AVAILABILITY_MS).toBe(5 * 60_000);
  });

  it('exhausted and near the limit are out, and with nothing left it refuses', () => {
    const decision = decide([
      cand(A, 97, { quotaLimitingWindow: 'weekly' }),
      cand(B, 50, { quotaState: 'exhausted', quotaLimitingWindow: 'fiveHour' }),
    ]);
    expect(decision.ok).toBe(false);
    expect(decision.evaluations.map((e) => [e.excluded, e.blockingWindow])).toEqual([
      ['quota_near_limit', 'weekly'],
      ['quota_exhausted', 'fiveHour'],
    ]);
  });

  it('a window past the low mark (5-hour or the model\'s) ranks behind headroom, without adding to the weekly figure', () => {
    // A's weekly is lower, but its 5-hour window made it `low`.
    expect(decide([cand(A, 10, { quotaState: 'low' }), cand(B, 60)])).toMatchObject({ ok: true, key: B, reason: 'better_quota_tier' });
  });

  it('unknown is never scored: it waits behind measured headroom, and goes ahead of a low one', () => {
    const headroom = decide([cand(A, 70), cand(B, null)]);
    expect(headroom).toMatchObject({ ok: true, key: A, reason: 'better_quota_tier' });
    expect(headroom.evaluations.find((e) => e.key === B)).toMatchObject({ tier: 'unmeasured', score: { basis: 'unmeasured' } });
    expect(headroom.evaluations.find((e) => e.key === B)!.score.pressureBp).toBeUndefined();
    expect(decide([cand(A, 85), cand(B, null)])).toMatchObject({ ok: true, key: B, reason: 'unknown_fallback', tier: 'unmeasured' });
  });

  it('only unknowns: they rotate', () => {
    const cursors: Record<string, string> = {};
    const picks: string[] = [];
    for (let i = 0; i < 4; i++) {
      const d = decide([cand(A, null), cand(B, null)], { cursors });
      if (!d.ok) throw new Error('refused');
      cursors[d.tie.cursorKey!] = d.tie.cursorAfter!;
      picks.push(d.key);
    }
    expect(picks).toEqual([A, B, A, B]);
  });

  it.each([
    ['headroom', cand(A, 79, { verified: false, load: 100 })],
    ['low', cand(A, 94, { verified: false, load: 100 })],
    ['read failed', cand(A, null, { quotaUnknownReason: 'read_failed', verified: false, load: 100 })],
    ['stale', cand(A, null, { quotaUnknownReason: 'stale', verified: false, load: 100 })],
  ])('unreadable quota never outranks %s, regardless of load, verification or order', (_name, other) => {
    const copilot = cand(C, null, { quotaUnknownReason: 'not_supported' });
    for (const candidates of [[copilot, other], [other, copilot]]) {
      const decision = decide(candidates);
      expect(decision).toMatchObject({ ok: true, key: A });
      expect(decision.evaluations.find((e) => e.key === C)).toEqual({
        key: C, provider: 'copilot-cli', verified: true, load: 0, tier: 'last_resort', rank: 1, score: { basis: 'unmeasured' },
      });
    }
  });

  it('uses the last resort only after exclusions, with an explicit reason even when it is the only candidate', () => {
    const copilot = cand(C, null, { quotaUnknownReason: 'not_supported' });
    for (const candidates of [[copilot], [cand(A, 95), copilot, cand(B, 10, { quotaState: 'exhausted' })]]) {
      expect(decide(candidates)).toMatchObject({ ok: true, key: C, reason: 'last_resort_unmeasured', tier: 'last_resort' });
    }
  });

  it('a mapping that couldn\'t be checked ranks behind one that could', () => {
    expect(decide([cand(A, 10, { verified: false }), cand(B, 50)])).toMatchObject({ ok: true, key: B });
  });

  describe('reset_schedule', () => {
    const reset = (days: number) => ({ resetsAtMs: NOW + days * 24 * 3_600_000 });

    it('prefers the plan that resets sooner, at equal use', () => {
      const d = decide([cand(A, 40, { weekly: { usedPercent: 40, ...reset(1) } }), cand(B, 40, { weekly: { usedPercent: 40, ...reset(6) } })], { options: { basis: 'reset_schedule' } });
      expect(d).toMatchObject({ ok: true, key: A, basis: 'reset_schedule', reason: 'lower_pressure' });
      expect(d.evaluations.find((e) => e.key === A)!.score).toEqual({ basis: 'reset_schedule', weeklyUsedBp: 4000, cyclePhaseBp: 8571, targetBp: 8571, pressureBp: -4571 });
    });

    it('with equal resets, orders as weekly use does', () => {
      const d = decide([cand(A, 40), cand(B, 30)], { options: { basis: 'reset_schedule' } });
      expect(d).toMatchObject({ ok: true, key: B, basis: 'reset_schedule' });
    });

    it('does not require a reset for the last-resort candidate', () => {
      expect(decide([cand(A, 40), cand(C, null, { quotaUnknownReason: 'not_supported' })], { options: { basis: 'reset_schedule' } }))
        .toMatchObject({ ok: true, key: A, basis: 'reset_schedule' });
    });

    it('falls back to weekly use when any measured reset is missing or more than a week out', () => {
      const missing = cand(B, 40, { weekly: { usedPercent: 40, resetsAtMs: null } });
      const nanReset = cand(B, 40, { weekly: { usedPercent: 40, resetsAtMs: Number.NaN } });
      const tooFar = cand(B, 40, { weekly: { usedPercent: 40, resetsAtMs: NOW + AUTO_WEEK_MS + 1 } });
      const past = cand(B, 40, { weekly: { usedPercent: 40, resetsAtMs: NOW } });
      for (const other of [missing, nanReset, tooFar, past]) {
        expect(decide([cand(A, 40, { weekly: { usedPercent: 40, ...reset(1) } }), other], { options: { basis: 'reset_schedule' } })).toMatchObject({ basis: 'weekly_used' });
      }
      // Exact AUTO_WEEK_MS boundary IS valid for reset_schedule.
      expect(decide([
        cand(A, 40, { weekly: { usedPercent: 40, ...reset(1) } }),
        cand(B, 40, { weekly: { usedPercent: 40, resetsAtMs: NOW + AUTO_WEEK_MS } }),
      ], { options: { basis: 'reset_schedule' } })).toMatchObject({ ok: true, key: A, basis: 'reset_schedule' });
    });
  });

  it('a single candidate is the only one', () => {
    expect(decide([cand(A, 50)])).toMatchObject({ ok: true, key: A, reason: 'only_candidate' });
  });

  it('treats non-finite/missing weekly readings as unmeasured, rotates across loaded subsets, and distinguishes unknown fallback from excluded peers', () => {
    // Non-finite usedPercent or known state without weekly reading -> unmeasured, not headroom.
    const nanCand = cand(A, 30, { weekly: { usedPercent: Number.NaN, resetsAtMs: NOW + 3 * 24 * 3_600_000 } });
    const knownNoWeekly = cand(B, null, { quotaState: 'known' });
    const unknownWithWeekly = cand('antigravity-cli:default', 40, { quotaState: 'unknown' });
    const res = decide([nanCand, knownNoWeekly, unknownWithWeekly, cand(C, 60)]);
    expect(res).toMatchObject({ ok: true, key: C, reason: 'better_quota_tier' });
    expect(res.evaluations.find((e) => e.key === A)?.tier).toBe('unmeasured');
    expect(res.evaluations.find((e) => e.key === B)?.tier).toBe('unmeasured');
    expect(res.evaluations.find((e) => e.key === 'antigravity-cli:default')?.score).toEqual({ basis: 'unmeasured', weeklyUsedBp: 4000 });

    // Unknown candidate when all measured candidates are excluded -> NOT unknown_fallback (better_quota_tier).
    expect(decide([cand(A, 96), cand(B, null)])).toMatchObject({ ok: true, key: B, reason: 'better_quota_tier', tier: 'unmeasured' });

    // 3-way pressure tie where middle key has higher load: rotation skips the loaded key and wraps cleanly.
    const D = 'antigravity-cli:default';
    const setKey = tieSetKey([A, B, D]);
    const tieCands = [cand(A, 30, { load: 0 }), cand(B, 30, { load: 5 }), cand(D, 30, { load: 0 })];
    const r1 = decide(tieCands, { cursors: { [setKey]: D } });
    expect(r1).toMatchObject({ ok: true, key: A, reason: 'fair_rotation', tie: { byLoad: true, cursorBefore: D, cursorAfter: A } });
    const r2 = decide(tieCands, { cursors: { [setKey]: A } });
    expect(r2).toMatchObject({ ok: true, key: D, reason: 'fair_rotation', tie: { byLoad: true, cursorBefore: A, cursorAfter: D } });

    // Two last_resort candidates rotate fairly.
    const lr1 = cand('copilot-cli:a', null, { quotaUnknownReason: 'not_supported' });
    const lr2 = cand('copilot-cli:b', null, { quotaUnknownReason: 'not_supported' });
    const lRes1 = decide([lr1, lr2]);
    expect(lRes1).toMatchObject({ ok: true, key: 'copilot-cli:a', tier: 'last_resort', reason: 'last_resort_unmeasured' });
    const lRes2 = decide([lr1, lr2], { cursors: { [tieSetKey(['copilot-cli:a', 'copilot-cli:b'])]: 'copilot-cli:a' } });
    expect(lRes2).toMatchObject({ ok: true, key: 'copilot-cli:b', tier: 'last_resort' });
  });

  describe('legacy usePacing and burnForecast receipts', () => {
    const HOUR = 3_600_000;

    it('preserves the legacy weekly-only assessment with reset-aware budgeting off', () => {
      const at = (hours: number) => cand(A, 67, { weekly: { usedPercent: 67, resetsAtMs: NOW + hours * HOUR } });
      const codex = cand(B, 10, { weekly: { usedPercent: 10, resetsAtMs: NOW + 144 * HOUR } });
      const options = { budget: undefined, usePacing: true };
      const result = decide([at(48), codex], { options });
      expect(result).toMatchObject({ key: B, basis: 'weekly_used', reason: 'lower_pressure' });
      expect(result.evaluations[0].pacing).toEqual({
        mode: 'weekly_only', ratioSource: 'none', usableWeeklyBp: 2800, atRiskWeeklyBp: 0, urgency: 'none',
      });
      expect(result.evaluations[1].pacing).toMatchObject({ atRiskWeeklyBp: 0, urgency: 'none' });
      expect(decide([at(47), codex], { options })).toMatchObject({
        key: A, pacing: { atRiskWeeklyBp: 2, urgency: 'medium', promoted: true },
      });
    });

    it('promotes urgent end-of-week candidates by urgency rank then earliest reset, respecting unverified and unreadable 5h guards', () => {
      // High urgency (10h left, 25% weekly, 10% 5h) beats mid-week lower weekly (10%) and sets pacing.promoted=true.
      const urgentA = cand(A, 25, {
        weekly: { usedPercent: 25, resetsAtMs: NOW + 10 * HOUR },
        fiveHour: { usedPercent: 10, resetsAtMs: NOW + 4 * HOUR },
      });
      const midWeekB = cand(B, 10, {
        weekly: { usedPercent: 10, resetsAtMs: NOW + 120 * HOUR },
        fiveHour: { usedPercent: 10, resetsAtMs: NOW + 4 * HOUR },
      });
      const promoted = decide([urgentA, midWeekB], { options: { usePacing: true } });
      expect(promoted).toMatchObject({
        ok: true,
        key: A,
        reason: 'pacing_end_of_week',
        pacing: { mode: 'five_hour_ratio', urgency: 'high', promoted: true },
      });
      expect(promoted.evaluations.find((e) => e.key === A)?.pacing?.promoted).toBe(true);

      // Without usePacing, pacing is neither computed nor promoted (midWeekB wins on lower weekly usage).
      const withoutPacing = decide([urgentA, midWeekB]);
      expect(withoutPacing).toMatchObject({ ok: true, key: B, reason: 'lower_pressure' });
      expect(withoutPacing.evaluations[0].pacing).toBeUndefined();

      // Low-tier candidate DOES receive pacing when usePacing is enabled; unmeasured/missing-reset receives none.
      const lowUrgent = cand(A, 82, {
        weekly: { usedPercent: 82, resetsAtMs: NOW + 10 * HOUR },
        fiveHour: { usedPercent: 10, resetsAtMs: NOW + 4 * HOUR },
      });
      const unmeasuredWithReset = cand('antigravity-cli:default', 25, {
        quotaState: 'unknown',
        weekly: { usedPercent: 25, resetsAtMs: NOW + 10 * HOUR },
      });
      const missingReset = cand(B, 25, { weekly: { usedPercent: 25, resetsAtMs: null } });
      const tierCheck = decide([lowUrgent, unmeasuredWithReset, missingReset], { options: { usePacing: true } });
      expect(tierCheck.evaluations[0].pacing).toMatchObject({ mode: 'five_hour_ratio', usableWeeklyBp: 1300 });
      expect(tierCheck.evaluations[1].pacing).toBeUndefined();
      expect(tierCheck.evaluations[2].pacing).toBeUndefined();

      // Equal high urgency breaks ties by earliest weekly reset (8h beats 12h even with higher weekly usage).
      const earlierA = cand(A, 35, {
        weekly: { usedPercent: 35, resetsAtMs: NOW + 8 * HOUR },
        fiveHour: { usedPercent: 10, resetsAtMs: NOW + 4 * HOUR },
      });
      const laterB = cand(B, 25, {
        weekly: { usedPercent: 25, resetsAtMs: NOW + 12 * HOUR },
        fiveHour: { usedPercent: 10, resetsAtMs: NOW + 4 * HOUR },
      });
      expect(decide([earlierA, laterB], { options: { usePacing: true } })).toMatchObject({
        ok: true,
        key: A,
        reason: 'pacing_end_of_week',
        pacing: { promoted: true },
      });

      // When all usable candidates share the same urgency and identical reset, pacing does NOT narrow (promoted is unset).
      const sameResetB = cand(B, 20, {
        weekly: { usedPercent: 20, resetsAtMs: NOW + 8 * HOUR },
        fiveHour: { usedPercent: 10, resetsAtMs: NOW + 4 * HOUR },
      });
      const notNarrowed = decide([earlierA, sameResetB], { options: { usePacing: true } });
      expect(notNarrowed).toMatchObject({ ok: true, key: B, reason: 'lower_pressure' });
      expect(notNarrowed.ok && notNarrowed.pacing?.promoted).toBeUndefined();

      // Medium urgency (weekly-only at 40h left with usable > remaining share) beats 'none', and 'high' beats 'medium'.
      const mediumA = cand(A, 60, { weekly: { usedPercent: 60, resetsAtMs: NOW + 40 * HOUR } });
      const noneB = cand(B, 10, { weekly: { usedPercent: 10, resetsAtMs: NOW + 120 * HOUR } });
      expect(decide([mediumA, noneB], { options: { usePacing: true } })).toMatchObject({
        ok: true,
        key: A,
        reason: 'pacing_end_of_week',
        pacing: { mode: 'weekly_only', urgency: 'medium', promoted: true },
      });

      // Unverified candidate and unreadable 5-hour candidate receive NO pacing receipt and are NOT promoted.
      const unverifiedUrgent = cand(A, 25, {
        verified: false,
        weekly: { usedPercent: 25, resetsAtMs: NOW + 10 * HOUR },
        fiveHour: { usedPercent: 10, resetsAtMs: NOW + 4 * HOUR },
      });
      const unvRes = decide([unverifiedUrgent, midWeekB], { options: { usePacing: true } });
      expect(unvRes).toMatchObject({ ok: true, key: B });
      expect(unvRes.evaluations[0].pacing).toBeUndefined();

      const unreadable5h = cand(A, 25, {
        weekly: { usedPercent: 25, resetsAtMs: NOW + 10 * HOUR },
        fiveHour: { usedPercent: null, resetsAtMs: null, unreadable: true },
      });
      const unreadRes = decide([unreadable5h, midWeekB], { options: { usePacing: true } });
      expect(unreadRes).toMatchObject({ ok: true, key: B });
      expect(unreadRes.evaluations[0].pacing).toBeUndefined();
    });

    it('attaches burnPacing receipts in legacy mode using merged effective usage without changing legacy ranking', () => {
      const a = cand(A, 30, {
        weekly: { usedPercent: 30, resetsAtMs: NOW + 48 * HOUR },
        fiveHour: { usedPercent: 25, resetsAtMs: NOW + 3 * HOUR },
        burnForecast: {
          pool: 'default',
          confidence: 'qualified',
          effectiveUsedBp: 4000,
          localFixedRateBpPerHr: 0,
          localHelperRateBpPerHr: 50,
          localResidualRateBpPerHr: null,
          localTotalRateBpPerHr: 50,
          combinedFixedRateBpPerHr: 0,
          combinedTotalRateBpPerHr: 50,
          combinedActiveHelperLoad: 0,
          peerCoverage: 'complete',
          matchedPeerCount: 1,
          mismatchedPeerCount: 2,
        },
      });
      const b = cand(B, 50, { weekly: { usedPercent: 50, resetsAtMs: NOW + 48 * HOUR } });
      const res = decide([a, b]);
      expect(res).toMatchObject({
        ok: true,
        key: A,
        reason: 'lower_pressure',
        burnPacing: {
          confidence: 'qualified',
          usedForRanking: false,
          effectiveUsedBp: 4000,
          effectiveFiveHourUsedBp: 2500,
          usableWeeklyBp: 5500, // 9500 legacy ceiling - 4000
          mismatchedPeerCount: 2,
        },
      });
      // When local weekly % exceeds burnForecast.effectiveUsedBp, Math.max keeps local (40% = 4000bp > 2000bp),
      // and mismatchedPeerCount: 0 is omitted from receipt; unmeasured candidates receive no burnPacing.
      const localHigher = cand(A, 40, {
        weekly: { usedPercent: 40, resetsAtMs: NOW + 48 * HOUR },
        burnForecast: { ...a.burnForecast!, effectiveUsedBp: 2000, mismatchedPeerCount: 0 },
      });
      const unmeasuredBurn = cand(B, 20, { quotaState: 'unknown', burnForecast: a.burnForecast });
      const maxRes = decide([localHigher, unmeasuredBurn]);
      expect(maxRes.evaluations[0].burnPacing).toMatchObject({ effectiveUsedBp: 4000, usableWeeklyBp: 5500 });
      expect(maxRes.evaluations[0].burnPacing?.mismatchedPeerCount).toBeUndefined();
      expect(maxRes.evaluations[1].burnPacing).toBeUndefined();
    });
  });
});

describe('scheduled provider preferences', () => {
  const rule: HelperAutoRule = { id: 'r1', provider: 'codex-cli', startMs: NOW, endMs: NOW + 1000, createdAtMs: NOW - 1000, zone: 'America/Los_Angeles' };
  const candidates = [cand(A, 10), cand(B, 40)];
  const scheduled = (now: number, rules: HelperAutoRule[] = [rule], cs = candidates) => decide(cs, { now, options: { providerRules: rules } });
  it('includes the start, excludes the end, and expires without a cleanup write', () => {
    expect(scheduled(NOW - 1)).toMatchObject({ key: A });
    expect(scheduled(NOW)).toMatchObject({ key: B, reason: 'scheduled_provider', appliedRule: rule });
    expect(scheduled(NOW + 999)).toMatchObject({ key: B });
    expect(scheduled(NOW + 1000)).toMatchObject({ key: A });
    expect(scheduled(NOW + 10000)).toMatchObject({ key: A });
  });
  it('uses UTC instants regardless of display zone, including DST transitions', () => {
    for (const zone of ['America/Los_Angeles', 'America/New_York', 'UTC']) {
      const startMs = Date.parse('2026-11-01T09:00:00Z');
      const r = { ...rule, zone, startMs, endMs: startMs + 3600000 };
      expect(scheduled(startMs, [r])).toMatchObject({ key: B });
      expect(scheduled(r.endMs, [r])).toMatchObject({ key: A });
    }
  });
  it('uses newest creation time then stable ID, independent of array order', () => {
    const newer = { ...rule, id: 'r2', provider: 'claude-code' as const, createdAtMs: NOW };
    for (const rs of [[rule, newer], [newer, rule]]) expect(scheduled(NOW, rs)).toMatchObject({ key: A, appliedRule: newer });
    const tied = { ...newer, createdAtMs: rule.createdAtMs };
    expect(scheduled(NOW, [rule, tied])).toMatchObject({ key: A, appliedRule: tied });
  });
  it('falls through an ineligible first rule to the next active rule, which is recorded as applied', () => {
    const old = { ...rule, id: 'r0', provider: 'claude-code' as const, createdAtMs: NOW - 2000 };
    // Codex is near its limit, so the older Claude rule applies although ordinary selection would take Antigravity.
    for (const rules of [[old, rule], [rule, old]]) {
      const result = scheduled(NOW, rules, [cand(A, 40), cand(B, 99), cand('antigravity-cli:default', 5)]);
      expect(result).toMatchObject({ ok: true, key: A, reason: 'scheduled_provider', appliedRule: old });
    }
  });
  describe('priority and shorter-window precedence', () => {
    const HOUR = 3_600_000;
    const AGY = 'antigravity-cli:default';
    // Antigravity through the weekend, written after the Claude burn before its reset.
    const broad: HelperAutoRule = { id: 'broad', provider: 'antigravity-cli', startMs: NOW - 10 * HOUR, endMs: NOW + 26 * HOUR, createdAtMs: NOW - HOUR, zone: 'UTC' };
    const burn: HelperAutoRule = { id: 'burn', provider: 'claude-code', startMs: NOW - HOUR, endMs: NOW + 3 * HOUR, createdAtMs: NOW - 20 * HOUR, zone: 'UTC' };
    // Ordinary selection would take Codex, so a chosen Claude or Antigravity is the rule's doing.
    const pools = [cand(A, 60), cand(B, 5), cand(AGY, 40)];
    const at = (now: number, rules: HelperAutoRule[], cs = pools) => [scheduled(now, rules, cs), scheduled(now, [...rules].reverse(), cs)];

    it('the shorter override wins over a broader rule created later, and the broader rule returns when it ends', () => {
      for (const d of at(burn.startMs - 1, [broad, burn])) expect(d).toMatchObject({ key: AGY, reason: 'scheduled_provider', appliedRule: broad });
      for (const d of at(NOW, [broad, burn])) expect(d).toMatchObject({ key: A, reason: 'scheduled_provider', appliedRule: burn });
      for (const d of at(burn.endMs - 1, [broad, burn])) expect(d).toMatchObject({ key: A, appliedRule: burn });
      for (const d of at(burn.endMs, [broad, burn])) expect(d).toMatchObject({ key: AGY, reason: 'scheduled_provider', appliedRule: broad });
      for (const d of at(broad.endMs, [broad, burn])) {
        expect(d).toMatchObject({ key: B });
        expect(d).not.toHaveProperty('appliedRule');
      }
    });

    it('a higher priority wins over a shorter window, and a lower one loses to an unset priority', () => {
      const raised = { ...broad, priority: 1 };
      for (const d of at(NOW, [raised, burn])) expect(d).toMatchObject({ key: AGY, appliedRule: raised });
      const lowered = { ...burn, priority: -1 };
      for (const d of at(NOW, [broad, lowered])) expect(d).toMatchObject({ key: AGY, appliedRule: broad });
      const both = [{ ...broad, priority: 5 }, { ...burn, priority: 5 }];
      for (const d of at(NOW, both)) expect(d).toMatchObject({ key: A, appliedRule: both[1] });
    });

    describe('ordered fallback', () => {
      it.each([
        ['near its limit', cand(A, 96)],
        ['exhausted', cand(A, 60, { quotaState: 'exhausted' })],
      ])('with Claude %s inside the override window, the broad rule applies at once instead of spilling onto Codex', (_name, claude) => {
        for (const d of at(NOW, [broad, burn], [claude, cand(B, 5), cand(AGY, 40)])) {
          expect(d).toMatchObject({ ok: true, key: AGY, provider: 'antigravity-cli', reason: 'scheduled_provider', appliedRule: broad });
          expect(d.evaluations.find((e) => e.key === A)!.excluded).toBeDefined();
        }
      });

      it('a reserve-blocked Claude falls through to the broad rule, and a reserve-blocked pool is skipped inside it', () => {
        const budget = { mode: 'reset_aware' as const, reserves: defaultAutoBudgetPolicy().reserves };
        const budgeted = (key: string, used: number): AutoCandidate => ({ ...cand(key, used), weekly: { usedPercent: used, resetsAtMs: NOW + 144 * HOUR },
          budgetQuota: { complete: true, asOfMs: NOW, windows: [{ name: 'weekly', usedBp: used * 100, resetsAtMs: NOW + 144 * HOUR }, { name: 'fiveHour', usedBp: 1000, resetsAtMs: NOW + 5 * HOUR }] } });
        const GEMINI = 'antigravity-cli:Gemini Models', PARTNER = 'antigravity-cli:Claude and GPT models';
        const run = (claudeUsed: number, rules = [broad, burn]) => decide([budgeted(A, claudeUsed), budgeted(B, 5), budgeted(GEMINI, 92), budgeted(PARTNER, 40)], { now: NOW, options: { budget, providerRules: rules } });

        expect(run(60)).toMatchObject({ ok: true, key: A, reason: 'scheduled_provider', appliedRule: burn });
        // The default reserve keeps 10%: Claude at 92% is out, and so is the Gemini pool.
        const blocked = run(92);
        expect(blocked.evaluations.filter((e) => e.excluded).map((e) => [e.key, e.excluded])).toEqual([[A, 'auto_reserve'], [GEMINI, 'auto_reserve']]);
        expect(blocked).toMatchObject({ ok: true, key: PARTNER, provider: 'antigravity-cli', reason: 'scheduled_provider', appliedRule: broad });
        expect(run(92, [burn, broad])).toMatchObject({ key: PARTNER, appliedRule: broad });
      });

      it('once the override ends the broad rule is first, with Claude eligible again or not', () => {
        for (const cs of [pools, [cand(A, 96), cand(B, 5), cand(AGY, 40)]]) {
          for (const d of at(burn.endMs, [broad, burn], cs)) expect(d).toMatchObject({ ok: true, key: AGY, reason: 'scheduled_provider', appliedRule: broad });
        }
      });

      it('with every active rule\'s provider ineligible, ordinary selection runs with no applied rule', () => {
        for (const d of at(NOW, [broad, burn], [cand(A, 96), cand(B, 5), cand(AGY, 97)])) {
          expect(d).toMatchObject({ ok: true, key: B, provider: 'codex-cli' });
          expect(d.ok && d.reason).not.toBe('scheduled_provider');
          expect(d).not.toHaveProperty('appliedRule');
        }
        // A provider with no candidate at all is passed over the same way.
        for (const d of at(NOW, [broad, burn], [cand(B, 5), cand(C, null, { quotaUnknownReason: 'not_supported' })])) {
          expect(d).toMatchObject({ ok: true, key: B });
          expect(d).not.toHaveProperty('appliedRule');
        }
      });

      it('walks three rules in order, skipping a scheduled one and one whose provider is ineligible', () => {
        const top: HelperAutoRule = { id: 'top', provider: 'codex-cli', startMs: NOW - 1, endMs: NOW + 1, createdAtMs: 0, zone: 'UTC', priority: 50 };
        const later: HelperAutoRule = { ...top, id: 'later', provider: 'copilot-cli', priority: 100, startMs: NOW + 1, endMs: NOW + 2 };
        const rules = [broad, burn, top, later];
        const cs = (codex: number, claude: number) => [cand(A, claude), cand(B, codex), cand(AGY, 40), cand(C, null, { quotaUnknownReason: 'not_supported' })];
        for (const d of at(NOW, rules, cs(70, 60))) expect(d).toMatchObject({ key: B, appliedRule: top });
        for (const d of at(NOW, rules, cs(97, 60))) expect(d).toMatchObject({ key: A, appliedRule: burn });
        for (const d of at(NOW, rules, cs(97, 96))) expect(d).toMatchObject({ key: AGY, appliedRule: broad });
      });

      it('never applies a rule to an explicitly empty or refused decision', () => {
        const refused = scheduled(NOW, [broad, burn], [cand(A, 96), cand(AGY, 97)]);
        expect(refused.ok).toBe(false);
        expect(refused).not.toHaveProperty('appliedRule');
      });
    });
  });
  describe('antigravity-cli multi-pool preferences', () => {
    const AGY_GEMINI = 'antigravity-cli:Gemini Models';
    const AGY_PARTNER = 'antigravity-cli:Claude and GPT models';
    const agyRule = { id: 'r-agy', provider: 'antigravity-cli' as const, startMs: NOW, endMs: NOW + 1000, createdAtMs: NOW - 1000, zone: 'UTC' };

    it('prefers antigravity-cli and compares eligible pools by ordinary quota, tier, load and rotation', () => {
      const lowerPressure = scheduled(NOW, [agyRule], [cand(A, 5), cand(AGY_GEMINI, 60), cand(AGY_PARTNER, 25)]);
      expect(lowerPressure).toMatchObject({ ok: true, key: AGY_PARTNER, provider: 'antigravity-cli', reason: 'scheduled_provider', appliedRule: agyRule });

      const betterTier = scheduled(NOW, [agyRule], [cand(A, 5), cand(AGY_GEMINI, 20, { quotaState: 'low' }), cand(AGY_PARTNER, 55)]);
      expect(betterTier).toMatchObject({ ok: true, key: AGY_PARTNER, provider: 'antigravity-cli', reason: 'scheduled_provider', appliedRule: agyRule });

      const lighterLoad = scheduled(NOW, [agyRule], [cand(A, 5), cand(AGY_GEMINI, 30, { load: 2 }), cand(AGY_PARTNER, 30, { load: 1 })]);
      expect(lighterLoad).toMatchObject({ ok: true, key: AGY_PARTNER, provider: 'antigravity-cli', reason: 'scheduled_provider', appliedRule: agyRule, tie: { byLoad: true } });

      const first = decide([cand(A, 5), cand(AGY_GEMINI, 30), cand(AGY_PARTNER, 30)], { now: NOW, options: { providerRules: [agyRule] } });
      expect(first).toMatchObject({ ok: true, key: AGY_PARTNER, reason: 'scheduled_provider', appliedRule: agyRule });
      const second = decide([cand(A, 5), cand(AGY_GEMINI, 30), cand(AGY_PARTNER, 30)], {
        now: NOW,
        cursors: { [tieSetKey([AGY_GEMINI, AGY_PARTNER])]: AGY_PARTNER },
        options: { providerRules: [agyRule] },
      });
      expect(second).toMatchObject({ ok: true, key: AGY_GEMINI, reason: 'scheduled_provider', appliedRule: agyRule });
    });

    it('skips a near-limit or exhausted pool while picking another eligible antigravity-cli pool', () => {
      const nearLimitSkipped = scheduled(NOW, [agyRule], [cand(A, 5), cand(AGY_GEMINI, 96), cand(AGY_PARTNER, 70)]);
      expect(nearLimitSkipped).toMatchObject({ ok: true, key: AGY_PARTNER, provider: 'antigravity-cli', reason: 'scheduled_provider', appliedRule: agyRule });

      const exhaustedSkipped = scheduled(NOW, [agyRule], [cand(A, 5), cand(AGY_GEMINI, 20, { quotaState: 'exhausted' }), cand(AGY_PARTNER, 70)]);
      expect(exhaustedSkipped).toMatchObject({ ok: true, key: AGY_PARTNER, provider: 'antigravity-cli', reason: 'scheduled_provider', appliedRule: agyRule });
    });

    it('falls back to the ordinary winner when all antigravity-cli pools are excluded', () => {
      const fallback = scheduled(NOW, [agyRule], [cand(A, 15), cand(AGY_GEMINI, 96), cand(AGY_PARTNER, 20, { quotaState: 'exhausted' })]);
      expect(fallback).toMatchObject({ ok: true, key: A, provider: 'claude-code' });
      expect(fallback).not.toHaveProperty('appliedRule');
    });

    it('preserves budget-admitted near_limit candidates, respects low-tier ordering across pools, and clears pacing.promoted under scheduled rules', () => {
      const HOUR = 3_600_000;
      const zeroReserve = { mode: 'reset_aware' as const, reserves: { 'claude-code': 0, 'codex-cli': 10, 'antigravity-cli': 0 } };
      const mkBudget = (key: string, used: number, fiveHourBp = 1000, hours = 10): AutoCandidate => ({
        ...cand(key, used),
        weekly: { usedPercent: used, resetsAtMs: NOW + hours * HOUR },
        fiveHour: { usedPercent: fiveHourBp / 100, resetsAtMs: NOW + 4 * HOUR },
        budgetQuota: {
          complete: true,
          asOfMs: NOW,
          windows: [
            { name: 'weekly', usedBp: used * 100, resetsAtMs: NOW + hours * HOUR },
            { name: 'fiveHour', usedBp: fiveHourBp, resetsAtMs: NOW + 4 * HOUR },
          ],
        },
      });

      // Reserve=0% admits Claude even when legacy quotaState === 'near_limit' (both low-tier 96% and headroom-tier 50%);
      // a scheduled Claude rule MUST still select it.
      const claudeRule: HelperAutoRule = { id: 'r-claude', provider: 'claude-code', startMs: NOW, endMs: NOW + HOUR, createdAtMs: NOW, zone: 'UTC' };
      const nearLimitAdmitted = decide(
        [mkBudget(A, 96, 1000, 120), mkBudget(B, 10, 1000, 120)],
        { now: NOW, options: { budget: zeroReserve, providerRules: [claudeRule] } },
      );
      expect(nearLimitAdmitted).toMatchObject({ ok: true, key: A, reason: 'scheduled_provider', appliedRule: claudeRule });

      const headroomNearLimit: AutoCandidate = { ...mkBudget(A, 50, 1000, 120), quotaState: 'near_limit' };
      expect(decide(
        [headroomNearLimit, mkBudget(B, 10, 1000, 120)],
        { now: NOW, options: { budget: zeroReserve, providerRules: [claudeRule] } },
      )).toMatchObject({ ok: true, key: A, reason: 'scheduled_provider', appliedRule: claudeRule });

      // Within two antigravity-cli pools: GEMINI is urgent (10h left, weekly=50%) while PARTNER is non-urgent (120h left, weekly=20%).
      // Scheduled rule must disable usePacing internally so PARTNER (lower pressure) wins, and attach PARTNER's own pacing with promoted=false.
      const poolRes = decide([
        mkBudget(B, 5, 1000, 120),
        mkBudget(AGY_GEMINI, 50, 1000, 10),
        mkBudget(AGY_PARTNER, 20, 1000, 120),
      ], { now: NOW, options: { budget: zeroReserve, usePacing: true, providerRules: [agyRule] } });
      expect(poolRes).toMatchObject({
        ok: true,
        key: AGY_PARTNER,
        reason: 'scheduled_provider',
        appliedRule: agyRule,
        pacing: { usableWeeklyBp: 8000, promoted: false },
      });
      expect(poolRes.ok && poolRes.burnPacing).toBeUndefined();

      // Low-tier pool (due to 5h=85%) ranks behind headroom pool under the scheduled rule.
      const tierPoolRes = decide([
        mkBudget(B, 5, 1000, 120),
        mkBudget(AGY_GEMINI, 20, 8500, 120),
        mkBudget(AGY_PARTNER, 50, 1000, 120),
      ], { now: NOW, options: { budget: zeroReserve, usePacing: true, providerRules: [agyRule] } });
      expect(tierPoolRes).toMatchObject({
        ok: true,
        key: AGY_PARTNER,
        reason: 'scheduled_provider',
        appliedRule: agyRule,
        pacing: { usableWeeklyBp: 5000, promoted: false },
      });
    });
  });
});

describe('non-Antigravity (claude-code / codex-cli) burn-projection verification', () => {
    const HOUR = 3_600_000;
    const budget = {
      mode: 'reset_aware' as const,
      reserves: { 'claude-code': 10, 'codex-cli': 10, 'antigravity-cli': 10 },
    };
    const peerA = Array(32).fill('aa').join(':');

    function candidateFromBurn(
      provider: 'claude-code' | 'codex-cli',
      usedPercent: number,
      hoursLeft: number,
      burnForecast: AutoCandidate['burnForecast'],
    ): AutoCandidate {
      const resetsAtMs = NOW + hoursLeft * HOUR;
      return {
        key: `${provider}:default`,
        provider,
        quotaState: usedPercent >= 80 ? 'low' : 'known',
        weekly: { usedPercent, resetsAtMs },
        verified: true,
        load: 0,
        budgetQuota: {
          complete: true,
          asOfMs: NOW,
          windows: [{ name: 'weekly', usedBp: Math.round(usedPercent * 100), resetsAtMs }],
        },
        burnForecast,
      };
    }

    it('1. mid-week steady heavy fixed burn on claude-code (40% used, 120h left) projects high fixed burn and demotes when steerable headroom runs out', () => {
      const resetMs = NOW + 120 * HOUR;
      const claudeLocal = computeBurnDecomposition({
        provider: 'claude-code',
        pool: 'default',
        windowKey: 'weekly',
        now: NOW,
        usedBp: 4000,
        ceilingBp: 9000,
        resetsAtMs: resetMs,
        samples: [
          { at: NOW - 4 * HOUR, usedPercent: 36, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
          { at: NOW - 3 * HOUR, usedPercent: 37, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
          { at: NOW - 2 * HOUR, usedPercent: 38, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
          { at: NOW - 1 * HOUR, usedPercent: 39, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
          { at: NOW, usedPercent: 40, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
        ],
        activeFixedCount: 1,
        activeHelperCount: 0,
      });
      const claudeAgg = aggregateLocalAndPeerForecasts({ local: claudeLocal, localCalibrationPlan: 'pro', configuredPeers: [], now: NOW });
      expect(claudeLocal.fixedDutyCycle).toBe(1);
      expect(claudeAgg.combinedFixedRateBpPerHr).toBe(100);

      const codexLocal = computeBurnDecomposition({
        provider: 'codex-cli',
        pool: 'default',
        windowKey: 'weekly',
        now: NOW,
        usedBp: 4500,
        ceilingBp: 9000,
        resetsAtMs: resetMs,
        samples: [
          { at: NOW - 3 * HOUR, usedPercent: 44.4, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 1 } },
          { at: NOW - 2 * HOUR, usedPercent: 44.6, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 1 } },
          { at: NOW - 1 * HOUR, usedPercent: 44.8, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 1 } },
          { at: NOW, usedPercent: 45, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 1 } },
        ],
        activeFixedCount: 0,
        activeHelperCount: 1,
      });
      const codexAgg = aggregateLocalAndPeerForecasts({ local: codexLocal, localCalibrationPlan: 'pro', configuredPeers: [], now: NOW });

      const decision = decideAutoProvider({
        now: NOW,
        candidates: [
          candidateFromBurn('claude-code', 40, 120, claudeAgg),
          candidateFromBurn('codex-cli', 45, 120, codexAgg),
        ],
        cursors: {},
        options: { usePacing: true, budget },
      });
      expect(decision.ok).toBe(true);
      if (!decision.ok) return;
      const claudeEval = decision.evaluations.find((e) => e.provider === 'claude-code')!;
      expect(claudeEval.burnPacing).toMatchObject({
        usableWeeklyBp: 5000,
        projectedFixedToResetBp: 5000,
        steerableHeadroomBp: 0,
        demotedNoSteerableHeadroom: true,
      });
      expect(decision.provider).toBe('codex-cli');
    });

    it('2. near-reset high fixed burn on codex-cli (60% used, 20h left) still demotes with demotedNoSteerableHeadroom', () => {
      const resetMs = NOW + 20 * HOUR;
      const codexLocal = computeBurnDecomposition({
        provider: 'codex-cli',
        pool: 'default',
        windowKey: 'weekly',
        now: NOW,
        usedBp: 6000,
        ceilingBp: 9000,
        resetsAtMs: resetMs,
        samples: [
          { at: NOW - 3 * HOUR, usedPercent: 54, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
          { at: NOW - 2 * HOUR, usedPercent: 56, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
          { at: NOW - 1 * HOUR, usedPercent: 58, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
          { at: NOW, usedPercent: 60, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
        ],
        activeFixedCount: 1,
        activeHelperCount: 0,
      });
      const codexAgg = aggregateLocalAndPeerForecasts({ local: codexLocal, localCalibrationPlan: 'pro', configuredPeers: [], now: NOW });
      expect(codexAgg.combinedFixedRateBpPerHr).toBe(200);

      const claudeLocal = computeBurnDecomposition({
        provider: 'claude-code',
        pool: 'default',
        windowKey: 'weekly',
        now: NOW,
        usedBp: 6500,
        ceilingBp: 9000,
        resetsAtMs: resetMs,
        samples: [
          { at: NOW - 3 * HOUR, usedPercent: 64.4, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 1 } },
          { at: NOW - 2 * HOUR, usedPercent: 64.6, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 1 } },
          { at: NOW - 1 * HOUR, usedPercent: 64.8, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 1 } },
          { at: NOW, usedPercent: 65, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 1 } },
        ],
        activeFixedCount: 0,
        activeHelperCount: 1,
      });
      const claudeAgg = aggregateLocalAndPeerForecasts({ local: claudeLocal, localCalibrationPlan: 'pro', configuredPeers: [], now: NOW });

      const decision = decideAutoProvider({
        now: NOW,
        candidates: [
          candidateFromBurn('codex-cli', 60, 20, codexAgg),
          candidateFromBurn('claude-code', 65, 20, claudeAgg),
        ],
        cursors: {},
        options: { usePacing: true, budget },
      });
      expect(decision.ok).toBe(true);
      if (!decision.ok) return;
      const codexEval = decision.evaluations.find((e) => e.provider === 'codex-cli')!;
      expect(codexEval.burnPacing).toMatchObject({
        usableWeeklyBp: 3000,
        projectedFixedToResetBp: 3000,
        steerableHeadroomBp: 0,
        demotedNoSteerableHeadroom: true,
      });
      expect(decision.provider).toBe('claude-code');
    });

    it('3. early-week brief fixed burst on claude-code (2% used, 144h left) is not falsely demoted', () => {
      const resetMs = NOW + 144 * HOUR;
      const claudeLocal = computeBurnDecomposition({
        provider: 'claude-code',
        pool: 'default',
        windowKey: 'weekly',
        now: NOW,
        usedBp: 200,
        ceilingBp: 9000,
        resetsAtMs: resetMs,
        samples: [
          { at: NOW - 3 * HOUR, usedPercent: 0, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 0 } },
          { at: NOW - 2 * HOUR, usedPercent: 0, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
          { at: NOW - 1 * HOUR, usedPercent: 1, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
          { at: NOW, usedPercent: 2, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
        ],
        activeFixedCount: 1,
        activeHelperCount: 0,
      });
      const claudeAgg = aggregateLocalAndPeerForecasts({ local: claudeLocal, localCalibrationPlan: 'pro', configuredPeers: [], now: NOW });
      expect(claudeAgg.combinedFixedRateBpPerHr).toBe(67);

      const codexLocal = computeBurnDecomposition({
        provider: 'codex-cli',
        pool: 'default',
        windowKey: 'weekly',
        now: NOW,
        usedBp: 5500,
        ceilingBp: 9000,
        resetsAtMs: resetMs,
        samples: [
          { at: NOW - 3 * HOUR, usedPercent: 53.5, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 1 } },
          { at: NOW - 2 * HOUR, usedPercent: 54, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 1 } },
          { at: NOW - 1 * HOUR, usedPercent: 54.5, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 1 } },
          { at: NOW, usedPercent: 55, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 1 } },
        ],
        activeFixedCount: 0,
        activeHelperCount: 1,
      });
      const codexAgg = aggregateLocalAndPeerForecasts({ local: codexLocal, localCalibrationPlan: 'pro', configuredPeers: [], now: NOW });

      const decision = decideAutoProvider({
        now: NOW,
        candidates: [
          candidateFromBurn('claude-code', 2, 144, claudeAgg),
          candidateFromBurn('codex-cli', 55, 144, codexAgg),
        ],
        cursors: {},
        options: { usePacing: true, budget },
      });
      expect(decision.ok).toBe(true);
      if (!decision.ok) return;
      const claudeEval = decision.evaluations.find((e) => e.provider === 'claude-code')!;
      expect(claudeEval.burnPacing?.demotedNoSteerableHeadroom).toBeUndefined();
      expect(claudeEval.burnPacing?.projectedFixedToResetBp).toBe(2251);
      expect(claudeEval.burnPacing?.steerableHeadroomBp).toBe(6549);
      expect(decision.provider).toBe('claude-code');
    });

    it('4. sleeping fixed agents (activeFixedCount: 0) with prior fixed burn history project 0 active fixed burn', () => {
      const resetMs = NOW + 72 * HOUR;
      const claudeLocal = computeBurnDecomposition({
        provider: 'claude-code',
        pool: 'default',
        windowKey: 'weekly',
        now: NOW,
        usedBp: 3000,
        ceilingBp: 9000,
        resetsAtMs: resetMs,
        samples: [
          { at: NOW - 4 * HOUR, usedPercent: 25.5, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
          { at: NOW - 3 * HOUR, usedPercent: 27, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
          { at: NOW - 2 * HOUR, usedPercent: 28.5, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
          { at: NOW - 1 * HOUR, usedPercent: 30, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
          { at: NOW, usedPercent: 30, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 0 } },
        ],
        activeFixedCount: 0,
        activeHelperCount: 0,
      });
      const claudeAgg = aggregateLocalAndPeerForecasts({ local: claudeLocal, localCalibrationPlan: 'pro', configuredPeers: [], now: NOW });
      expect(claudeAgg.combinedFixedRateBpPerHr).toBe(111);
      expect(claudeAgg.activeFixedCount).toBe(0);

      const decision = decideAutoProvider({
        now: NOW,
        candidates: [candidateFromBurn('claude-code', 30, 72, claudeAgg)],
        cursors: {},
        options: { usePacing: true, budget },
      });
      expect(decision.ok).toBe(true);
      if (!decision.ok) return;
      const claudeEval = decision.evaluations.find((e) => e.provider === 'claude-code')!;
      expect(claudeEval.burnPacing).toMatchObject({
        usableWeeklyBp: 6000,
        projectedFixedToResetBp: 0,
        steerableHeadroomBp: 6000,
      });
      expect(claudeEval.burnPacing?.demotedNoSteerableHeadroom).toBeUndefined();
    });

    it('5. multi-peer Annex forecast (matchedPeerCount > 0) keeps fixedDutyCycle undefined (conservative dutyCycle = 1)', () => {
      const resetMs = NOW + 120 * HOUR;
      // Local has low duty cycle (2h idle, 1h fixed -> fixedDutyCycle < 0.6)
      const local = computeBurnDecomposition({
        provider: 'claude-code',
        pool: 'default',
        windowKey: 'weekly',
        now: NOW,
        usedBp: 4000,
        ceilingBp: 9000,
        resetsAtMs: resetMs,
        samples: [
          { at: NOW - 4 * HOUR, usedPercent: 39, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
          { at: NOW - 3 * HOUR, usedPercent: 40, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 0 } },
          { at: NOW - 2 * HOUR, usedPercent: 40, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 0 } },
          { at: NOW - 1 * HOUR, usedPercent: 40, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 0 } },
          { at: NOW, usedPercent: 40, resetsAt: resetMs, activity: { fixedActive: 0, helperActive: 0 } },
        ],
        activeFixedCount: 1,
        activeHelperCount: 0,
      });
      expect(local.fixedDutyCycle).toBeDefined();
      expect(local.fixedDutyCycle!).toBeLessThan(0.6);

      const multiPeerAgg = aggregateLocalAndPeerForecasts({
        local,
        localCalibrationPlan: 'pro',
        configuredPeers: [{
          machine: peerA,
          status: 'fresh',
          snapshot: {
            version: 1,
            machine: peerA,
            generatedAtMs: NOW - 30_000,
            pools: [{
              provider: 'claude-code',
              pool: 'default',
              calibrationPlan: 'pro',
              windowKey: 'weekly',
              asOfMs: NOW - 30_000,
              usedBp: 4000,
              resetsAtMs: resetMs,
              activeFixedCount: 1,
              activeHelperCount: 0,
              fixedRateBpPerHr: 100,
              helperRateBpPerHr: 0,
              totalRateBpPerHr: 100,
              confidence: 'qualified',
            }],
          },
        }],
        now: NOW,
      });
      expect(multiPeerAgg.matchedPeerCount).toBe(1);
      expect(multiPeerAgg.fixedDutyCycle).toBeUndefined();
      // Combined fixed rate = local (100) + peer (100) = 200 bp/hr with conservative dutyCycle = 1 -> combinedTotalRate >= 200
      expect(multiPeerAgg.combinedFixedRateBpPerHr).toBe(200);
      expect(multiPeerAgg.combinedTotalRateBpPerHr).toBe(200);

      const decision = decideAutoProvider({
        now: NOW,
        candidates: [candidateFromBurn('claude-code', 40, 120, multiPeerAgg)],
        cursors: {},
        options: { usePacing: true, budget },
      });
      expect(decision.ok).toBe(true);
      if (!decision.ok) return;
      const claudeEval = decision.evaluations.find((e) => e.provider === 'claude-code')!;
      // Conservative dutyCycle = 1 projects 200*24 + 83.33*96 = 12,800 bp -> capped to usableWeeklyBp 5000 -> steerableHeadroomBp = 0
      expect(claudeEval.burnPacing).toMatchObject({
        usableWeeklyBp: 5000,
        projectedFixedToResetBp: 5000,
        steerableHeadroomBp: 0,
        demotedNoSteerableHeadroom: true,
        matchedPeerCount: 1,
      });
    });
  });
