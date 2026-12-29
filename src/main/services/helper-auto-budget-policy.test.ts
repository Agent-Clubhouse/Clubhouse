import { describe, expect, it } from 'vitest';
import { defaultAutoBudgetPolicy, type AutoBudgetRules } from '../../shared/helper-auto-budget';
import { classifyQuota, QUOTA_STALE_MS } from '../../shared/helper-routing';
import { AUTO_WEEK_MS, decideAutoProvider, tieSetKey, type AutoCandidate, type AutoPolicyInput } from './helper-auto-policy';

const NOW = 1_800_000_000_000, HOUR = 3_600_000;
const A = 'claude-code', B = 'codex-cli';
const rules = (): AutoBudgetRules => ({ mode: 'reset_aware', reserves: defaultAutoBudgetPolicy().reserves });
function candidate(provider = A, used = 82, hours: number | null = 24): AutoCandidate {
  return { key: provider, provider, verified: true, load: 0,
    quotaState: used >= 95 ? 'near_limit' : used >= 80 ? 'low' : 'known',
    weekly: { usedPercent: used, resetsAtMs: hours === null ? null : NOW + hours * HOUR },
    budgetQuota: { complete: true, asOfMs: NOW, windows: [
      { name: 'weekly', usedBp: Math.round(used * 100), ...(hours !== null && { resetsAtMs: NOW + hours * HOUR }) },
      { name: 'fiveHour', usedBp: 1000, resetsAtMs: NOW + 5 * HOUR },
    ] } };
}
const copilot = (): AutoCandidate => ({ key: 'copilot-cli', provider: 'copilot-cli', verified: true, load: 0,
  quotaState: 'unknown', quotaUnknownReason: 'not_supported' });
const decide = (candidates: AutoCandidate[], options: AutoPolicyInput['options'] = {}, cursors = {}) =>
  decideAutoProvider({ now: NOW, candidates, cursors, options: { budget: rules(), ...options } });

describe('opt-in reset-aware Auto admission and selection', () => {
  it('promotes usable near-reset budget above the old low tier without requiring burn history', () => {
    const candidates = [candidate(), candidate(B, 20, 144)];
    expect(decide(candidates)).toMatchObject({ ok: true, key: A, reason: 'reset_urgency', tier: 'low' });
    expect(decide(candidates).evaluations[0].budget).toMatchObject({ retainedPercent: 10, ceilingBp: 9000,
      usableBp: 800, urgency: 'within_24h', forecast: 'unavailable' });
    expect(decide(candidates, { budget: undefined })).toMatchObject({ ok: true, key: B, reason: 'better_quota_tier' });
  });

  it.each([[24 - 1 / HOUR, 'within_24h'], [24, 'within_24h'], [24 + 1 / HOUR, 'within_48h'],
    [48 - 1 / HOUR, 'within_48h'], [48, 'within_48h'], [48 + 1 / HOUR, 'none']])(
    'uses the authoritative inclusive boundary at %s hours', (hours, urgency) => {
      const result = decide([candidate(A, 82, Number(hours)), candidate(B, 20, 144)]);
      expect(result.evaluations[0].budget?.urgency).toBe(urgency);
      expect(result).toMatchObject({ ok: true, key: urgency === 'none' ? B : A });
    });

  it('AR1: equal urgency/reset compares observed weekly use, then load and rotation, across original quota tiers', () => {
    const weekly = decide([candidate(), candidate(B, 20, 24)]);
    expect(weekly).toMatchObject({ ok: true, key: B });
    expect(weekly.evaluations.map((e) => [e.tier, e.score.pressureBp])).toEqual([['low', 8200], ['headroom', 2000]]);
    // Equal weekly use, but A's five-hour window puts it in the low tier.
    const a = candidate(A, 50, 24), b = candidate(B, 50, 24);
    a.budgetQuota!.windows[1].usedBp = 8500;
    expect(decide([a, b])).toMatchObject({ ok: true, key: A, tier: 'low' });
    expect(decide([{ ...a, load: 1 }, b])).toMatchObject({ ok: true, key: B, tie: { byLoad: true } });
    expect(decide([a, b], {}, { [tieSetKey([A, B])]: A })).toMatchObject({ ok: true, key: B });
  });

  it('enforces each configurable provider reserve at equality without automatic relaxation', () => {
    const budget: AutoBudgetRules = { mode: 'reset_aware', reserves: { [A]: 12, [B]: 20 } };
    expect(decide([candidate(A, 88, 1), candidate(B, 79.99)], { budget })).toMatchObject({ ok: true, key: B });
    const stopped = decide([candidate(A, 88, 1), candidate(B, 80)], { budget });
    expect(stopped.ok).toBe(false);
    expect(stopped.evaluations.map((e) => [e.excluded, e.budget?.block])).toEqual([
      ['auto_reserve', 'observed_reserve'], ['auto_reserve', 'observed_reserve'],
    ]);
    expect(decide([candidate(A, 87.99, 1)], { budget })).toMatchObject({ ok: true, key: A });
    // Zero and 100 are deliberate user settings; 95% is legacy policy reserve, not provider exhaustion.
    expect(decide([candidate(A, 96)], { budget: { mode: 'reset_aware', reserves: { [A]: 0, [B]: 10 } } })).toMatchObject({ ok: true });
    expect(decide([candidate(A, 0)], { budget: { mode: 'reset_aware', reserves: { [A]: 100, [B]: 10 } } }).ok).toBe(false);
  });

  it('checks every short/model/other window and provider-reported hard limits before urgency', () => {
    for (const name of ['fiveHour', 'model', 'other'] as const) {
      const a = candidate();
      a.budgetQuota!.windows.push({ name, usedBp: 9000 });
      expect(decide([a, candidate(B, 20, 144)])).toMatchObject({ ok: true, key: B });
    }
    const a = candidate(); a.budgetQuota!.windows[0].limitReached = true;
    expect(decide([a, copilot()])).toMatchObject({ ok: true, key: 'copilot-cli' });
    expect(decide([a]).evaluations[0].excluded).toBe('quota_exhausted');
    expect(decide([candidate(A, 100)]).evaluations[0].excluded).toBe('auto_reserve');
  });

  it('requires fresh complete usage, but missing weekly reset disables only urgency', () => {
    expect(decide([candidate(A, 82, null), candidate(B, 20, 144)])).toMatchObject({ ok: true, key: B });
    expect(decide([candidate(A, 82, null)]).evaluations[0].budget?.urgency).toBe('none');
    for (const patch of [{ asOfMs: NOW - QUOTA_STALE_MS - 1 }, { asOfMs: NOW + 1 }, { complete: false }]) {
      const a = candidate(); Object.assign(a.budgetQuota!, patch);
      expect(decide([a]).evaluations[0].excluded).toBe('quota_incomplete');
    }
    const missing = candidate(); missing.budgetQuota!.windows[0].usedBp = undefined;
    expect(decide([missing]).evaluations[0].excluded).toBe('quota_incomplete');
  });

  it('invalidates expired windows, rather than inventing reset capacity', () => {
    const expired = classifyQuota([{ name: 'week', usedPercent: 40, resetsAt: NOW, asOf: NOW - 1 },
      { name: '5h', usedPercent: 10, resetsAt: NOW + HOUR, asOf: NOW }], NOW);
    expect(expired.incompleteWindows).toEqual(['weekly']);
    const a = candidate(); a.weekly = undefined;
    a.budgetQuota = { asOfMs: NOW, complete: !expired.incompleteWindows?.length,
      windows: [{ name: 'fiveHour', usedBp: 1000, resetsAtMs: NOW + HOUR }] };
    expect(decide([a]).evaluations[0].excluded).toBe('quota_incomplete');
  });

  it('keeps unverified urgency and unknown Copilot unscored, and refuses when every candidate is out', () => {
    expect(decide([{ ...candidate(), verified: false }, candidate(B, 20, 144)])).toMatchObject({ ok: true, key: B });
    expect(decide([candidate(A, 89), copilot()])).toMatchObject({ ok: true, key: A });
    const fallback = decide([candidate(A, 90), copilot()]);
    expect(fallback).toMatchObject({ ok: true, key: 'copilot-cli', reason: 'last_resort_unmeasured' });
    expect(fallback.evaluations[1]).toMatchObject({ score: { basis: 'unmeasured' } });
    expect(fallback.evaluations[1].budget).toBeUndefined();
    expect(decide([candidate(A, 90)]).ok).toBe(false);
    const invalidAll = decide([candidate(), copilot()], { budget: { mode: 'invalid' } });
    expect(invalidAll.ok).toBe(false);
    expect(invalidAll.evaluations.map((e) => e.excluded)).toEqual(['auto_budget_invalid', 'auto_budget_invalid']);
    // Ordering independence: copilot or incomplete candidate before a valid candidate must NOT stop admission of later candidates.
    expect(decide([copilot(), candidate(A, 50, 144)])).toMatchObject({ ok: true, key: A });
    const badFirst = candidate(A, 50, 144);
    badFirst.budgetQuota!.complete = false;
    expect(decide([badFirst, candidate(B, 50, 144)])).toMatchObject({ ok: true, key: B });
    expect(decide([candidate(), candidate(B, 20, 144)], { budget: { mode: 'reserve_only', reserves: defaultAutoBudgetPolicy().reserves } }))
      .toMatchObject({ ok: true, key: B });
  });

  it('admits untried pools as unmeasured, enforces exact validation boundaries, and picks the tightest blocking window', () => {
    // Untried pool is admitted as unmeasured (behind headroom, ahead of low/last_resort) without budgetQuota.
    const untried: AutoCandidate = {
      key: 'antigravity-cli:untried',
      provider: 'antigravity-cli',
      verified: true,
      load: 0,
      quotaState: 'known',
      weekly: { usedPercent: 0, resetsAtMs: NOW + 72 * HOUR },
      untried: true,
    };
    const behindHeadroom = decide([untried, candidate(B, 30, 144)]);
    expect(behindHeadroom).toMatchObject({ ok: true, key: B });
    expect(behindHeadroom.evaluations[0]).toMatchObject({ tier: 'unmeasured', score: { basis: 'unmeasured' } });
    const aheadOfLow = decide([untried, candidate(B, 85, 144)]);
    expect(aheadOfLow).toMatchObject({ ok: true, key: 'antigravity-cli:untried', tier: 'unmeasured' });

    // Unknown provider and non-not_supported copilot are rejected as quota_incomplete:
    const unknownProvider = candidate('mystery-cli', 20, 144);
    expect(decide([unknownProvider]).evaluations[0].excluded).toBe('quota_incomplete');
    const copilotReadFailed: AutoCandidate = {
      key: 'copilot-cli', provider: 'copilot-cli', verified: true, load: 0,
      quotaState: 'unknown', quotaUnknownReason: 'read_failed',
    };
    expect(decide([copilotReadFailed]).evaluations[0].excluded).toBe('quota_incomplete');

    // Validation boundaries: usedBp = 0 (valid), fractional/negative/>10000 (invalid), exact staleness boundary (valid),
    // resetsAtMs === NOW (invalid), resetsAtMs === NOW + AUTO_WEEK_MS (valid) vs +1 (omits resetsAtMs & urgency).
    expect(decide([candidate(A, 0, 144)]).ok).toBe(true);
    for (const badBp of [-1, 10_001, 500.5]) {
      const bad = candidate(A, 20, 144);
      bad.budgetQuota!.windows[0].usedBp = badBp;
      expect(decide([bad]).evaluations[0].excluded).toBe('quota_incomplete');
    }
    const exactStale = candidate(A, 20, 144);
    exactStale.budgetQuota!.asOfMs = NOW - QUOTA_STALE_MS;
    expect(decide([exactStale]).ok).toBe(true);
    const expiredWin = candidate(A, 20, 144);
    expiredWin.budgetQuota!.windows[0].resetsAtMs = NOW;
    expect(decide([expiredWin]).evaluations[0].excluded).toBe('quota_incomplete');
    const exactWeek = candidate(A, 20, 168);
    expect(decide([exactWeek]).evaluations[0].budget?.resetsAtMs).toBe(NOW + AUTO_WEEK_MS);
    const overWeek = candidate(A, 20, 168);
    overWeek.weekly!.resetsAtMs = NOW + AUTO_WEEK_MS + 1;
    overWeek.budgetQuota!.windows[0].resetsAtMs = NOW + AUTO_WEEK_MS + 1;
    expect(decide([overWeek]).evaluations[0].budget?.resetsAtMs).toBeUndefined();

    // Exact 80% low boundary (7999 -> headroom, 8000 -> low) and tieBandBp in budget mode:
    expect(decide([candidate(A, 79.99, 144)]).evaluations[0].tier).toBe('headroom');
    expect(decide([candidate(A, 80, 144)]).evaluations[0].tier).toBe('low');
    expect(decide([candidate(A, 30, 144), candidate(B, 33, 144)], { tieBandBp: 500 }))
      .toMatchObject({ ok: true, reason: 'fair_rotation', tie: { bandBp: 500 } });
    expect(decide([candidate(A, 30, 144), candidate(B, 30, 144)], { tieBandBp: -100 }))
      .toMatchObject({ ok: true, tie: { bandBp: 0 } });

    // Tightest blocking window selection: higher pressure wins; equal pressure prefers later resetsAtMs;
    // model window preserves 'model:*' quotaLimitingWindow or falls back to 'other'.
    const multiBlock = candidate(A, 92, 120);
    multiBlock.budgetQuota!.windows.push({ name: 'fiveHour', usedBp: 9500, resetsAtMs: NOW + 2 * HOUR });
    expect(decide([multiBlock]).evaluations[0]).toMatchObject({ excluded: 'auto_reserve', blockingWindow: 'fiveHour' });

    const equalPressureBlock = candidate(A, 92, 120);
    equalPressureBlock.budgetQuota!.windows = [
      { name: 'fiveHour', usedBp: 9200, resetsAtMs: NOW + 2 * HOUR },
      { name: 'weekly', usedBp: 9200, resetsAtMs: NOW + 120 * HOUR },
    ];
    expect(decide([equalPressureBlock]).evaluations[0]).toMatchObject({ excluded: 'auto_reserve', blockingWindow: 'weekly' });
    const equalPressureReverse = candidate(A, 92, 120);
    equalPressureReverse.budgetQuota!.windows = [
      { name: 'weekly', usedBp: 9200, resetsAtMs: NOW + 120 * HOUR },
      { name: 'fiveHour', usedBp: 9200, resetsAtMs: undefined },
    ];
    expect(decide([equalPressureReverse]).evaluations[0]).toMatchObject({ excluded: 'auto_reserve', blockingWindow: 'weekly' });

    // quotaState='exhausted' with no limitReached window falls back to quotaLimitingWindow as blockingWindow:
    const exhaustedFallback: AutoCandidate = {
      ...candidate(A, 50, 120),
      quotaState: 'exhausted',
      quotaLimitingWindow: 'fiveHour',
    };
    expect(decide([exhaustedFallback]).evaluations[0]).toMatchObject({ excluded: 'quota_exhausted', blockingWindow: 'fiveHour' });

    // Multiple limitReached windows pick the higher usedBp (with missing usedBp treated as 0):
    const multiLimit = candidate(A, 50, 120);
    multiLimit.budgetQuota!.windows = [
      { name: 'fiveHour', usedBp: undefined, limitReached: true },
      { name: 'weekly', usedBp: 5000, limitReached: true },
    ];
    expect(decide([multiLimit]).evaluations[0]).toMatchObject({ excluded: 'quota_exhausted', blockingWindow: 'weekly' });

    // Budget candidate with only a fiveHour window (no weekly window) is unmeasured, with undefined usableBp & no burnPacing:
    const noWeeklyBudget = candidate(A, 20, 120);
    noWeeklyBudget.budgetQuota!.windows = [{ name: 'fiveHour', usedBp: 1000, resetsAtMs: NOW + 4 * HOUR }];
    noWeeklyBudget.burnForecast = {
      pool: 'default', confidence: 'qualified', effectiveUsedBp: 2000, effectiveFiveHourUsedBp: 1000,
      localFixedRateBpPerHr: 0, localHelperRateBpPerHr: 50, localResidualRateBpPerHr: null, localTotalRateBpPerHr: 50,
      combinedFixedRateBpPerHr: 0, combinedTotalRateBpPerHr: 50, combinedActiveHelperLoad: 0, peerCoverage: 'local_only', matchedPeerCount: 0,
    };
    const noWeeklyRes = decide([noWeeklyBudget]);
    expect(noWeeklyRes.evaluations[0]).toMatchObject({ tier: 'unmeasured' });
    expect(noWeeklyRes.evaluations[0].budget?.usableBp).toBeUndefined();
    expect(noWeeklyRes.evaluations[0].burnPacing).toBeUndefined();

    const modelNamed = { ...candidate(A, 20, 120), quotaLimitingWindow: 'model:opus' as const };
    modelNamed.budgetQuota!.windows.push({ name: 'model', usedBp: 9100, limitReached: true });
    expect(decide([modelNamed]).evaluations[0]).toMatchObject({ excluded: 'quota_exhausted', blockingWindow: 'model:opus' });

    const modelOther = { ...candidate(A, 20, 120), quotaLimitingWindow: 'weekly' as const };
    modelOther.budgetQuota!.windows.push({ name: 'model', usedBp: 9100 });
    expect(decide([modelOther]).evaluations[0]).toMatchObject({ excluded: 'auto_reserve', blockingWindow: 'other' });

    // Peer-merged effectiveFiveHourUsedBp triggers reserve exclusion even when local budgetQuota omits fiveHour:
    const weeklyOnlyPeer5h = candidate(A, 20, 120);
    weeklyOnlyPeer5h.budgetQuota!.windows = [{ name: 'weekly', usedBp: 2000, resetsAtMs: NOW + 120 * HOUR }];
    weeklyOnlyPeer5h.burnForecast = {
      pool: 'default', confidence: 'insufficient', effectiveUsedBp: 2000, effectiveFiveHourUsedBp: 9100,
      localFixedRateBpPerHr: null, localHelperRateBpPerHr: null, localResidualRateBpPerHr: null, localTotalRateBpPerHr: null,
      combinedFixedRateBpPerHr: null, combinedTotalRateBpPerHr: null, combinedActiveHelperLoad: 0, peerCoverage: 'complete', matchedPeerCount: 1,
    };
    expect(decide([weeklyOnlyPeer5h]).evaluations[0]).toMatchObject({ excluded: 'auto_reserve', blockingWindow: 'fiveHour' });

    // peerLimitReached excludes candidate as quota_exhausted even when local quota is low:
    const peerLimited = candidate(A, 20, 120);
    peerLimited.burnForecast = { ...weeklyOnlyPeer5h.burnForecast, effectiveFiveHourUsedBp: 1000, peerLimitReached: true };
    expect(decide([peerLimited]).evaluations[0]).toMatchObject({ excluded: 'quota_exhausted' });
  });

  it('breaks reset_urgency ties by earliest weekly reset, marks pacing.promoted when pacing narrows, and disables pacing in reserve_only mode', () => {
    // Two within_24h candidates (10h vs 20h): earlier reset (10h) wins even with higher usage, and high pacing urgency sets pacing.promoted=true.
    const a10 = candidate(A, 20, 10);
    const b20 = candidate(B, 10, 20);
    const urgentPick = decide([a10, b20], { usePacing: true });
    expect(urgentPick).toMatchObject({
      ok: true,
      key: A,
      reason: 'reset_urgency',
      pacing: { promoted: true },
    });
    expect(urgentPick.evaluations.find((e) => e.key === A)?.rank).toBe(0);
    expect(urgentPick.evaluations.find((e) => e.key === A)?.pacing?.promoted).toBe(true);

    // When all urgent candidates share the exact same reset, narrowedByUrgency is false (pacing.promoted is NOT set):
    const sameResetUrgent = decide([candidate(A, 20, 10), candidate(B, 10, 10)], { usePacing: true });
    expect(sameResetUrgent).toMatchObject({ ok: true, key: B, reason: 'reset_urgency' });
    expect(sameResetUrgent.ok && sameResetUrgent.pacing?.promoted).toBeUndefined();
    expect(sameResetUrgent.ok && sameResetUrgent.burnPacing).toBeUndefined();

    // reserve_only mode with usePacing: true must NOT attach pacing or reset_urgency.
    const reserveOnly = decide([a10, b20], {
      budget: { mode: 'reserve_only', reserves: defaultAutoBudgetPolicy().reserves },
      usePacing: true,
    });
    expect(reserveOnly).toMatchObject({ ok: true, key: B, reason: 'lower_pressure' });
    expect(reserveOnly.evaluations[0].pacing).toBeUndefined();
  });
});

it('reports which window held a provider back at its reserve (#4769)', () => {
  const obs = candidate(A, 40, 120);
  obs.budgetQuota!.windows[1] = { name: 'fiveHour', usedBp: 9200, resetsAtMs: NOW + 2 * HOUR };
  const obsDecision = decide([obs, candidate(B, 50, 144)]);
  expect(obsDecision).toMatchObject({ ok: true, provider: B });
  expect(obsDecision.evaluations[0]).toMatchObject({
    excluded: 'auto_reserve',
    blockingWindow: 'fiveHour',
    budget: { block: 'observed_reserve', blockingWindow: 'fiveHour' },
  });
});

describe('burn-rate-aware coast-to-reset pacing (#5935 Phase 2)', () => {
  function withBurn(
    c: AutoCandidate,
    overrides: Partial<NonNullable<AutoCandidate['burnForecast']>> = {},
  ): AutoCandidate {
    const weeklyBp = c.budgetQuota?.windows.find((w) => w.name === 'weekly')?.usedBp ?? 0;
    const fiveHourBp = c.budgetQuota?.windows.find((w) => w.name === 'fiveHour')?.usedBp;
    return {
      ...c,
      burnForecast: {
        pool: 'default',
        confidence: 'qualified',
        effectiveUsedBp: weeklyBp,
        ...(fiveHourBp !== undefined && { effectiveFiveHourUsedBp: fiveHourBp }),
        localFixedRateBpPerHr: 0,
        localHelperRateBpPerHr: 50,
        localResidualRateBpPerHr: null,
        localTotalRateBpPerHr: 50,
        combinedFixedRateBpPerHr: 0,
        combinedTotalRateBpPerHr: 50,
        combinedActiveHelperLoad: c.load,
        peerCoverage: 'local_only',
        matchedPeerCount: 0,
        ...overrides,
      },
    };
  }

  it('demotes a provider whose fixed orchestrator/Dispatcher load consumes all steerable headroom, without hard-excluding single-provider setups', () => {
    // Provider A resets sooner (20h) with 60% used (3000 bp usable under 90% ceiling),
    // BUT its pinned orchestrator burns 200 bp/hr -> 4000 bp fixed to reset -> steerableHeadroomBp = 0!
    // Provider B resets in 5 days (120h) with 50% used (4000 bp usable) and 0 fixed burn -> steerableHeadroomBp = 4000!
    const a = withBurn(candidate(A, 60, 20), {
      localFixedRateBpPerHr: 200,
      combinedFixedRateBpPerHr: 200,
      localTotalRateBpPerHr: 200,
      combinedTotalRateBpPerHr: 200,
    });
    const b = withBurn(candidate(B, 50, 120), {
      localFixedRateBpPerHr: 0,
      combinedFixedRateBpPerHr: 0,
      localTotalRateBpPerHr: 10,
      combinedTotalRateBpPerHr: 10,
    });

    const multi = decide([a, b], { usePacing: true });
    expect(multi).toMatchObject({ ok: true, key: B, reason: 'better_quota_tier' });
    expect(multi.evaluations[0].burnPacing).toMatchObject({
      confidence: 'qualified',
      usedForRanking: true,
      steerableHeadroomBp: 0,
      demotedNoSteerableHeadroom: true,
    });
    expect(multi.evaluations[1].burnPacing).toMatchObject({
      confidence: 'qualified',
      usedForRanking: true,
      steerableHeadroomBp: 4000,
    });

    // Single-provider setup: A is still admitted while below its reserve ceiling.
    const single = decide([a], { usePacing: true });
    expect(single).toMatchObject({
      ok: true,
      key: A,
      reason: 'only_candidate',
      burnPacing: { steerableHeadroomBp: 0, demotedNoSteerableHeadroom: true },
    });
  });

  it('ranks qualified candidates by coast-to-reset pressure, favoring surplus over overshoot across staggered resets', () => {
    // A: 50% used, 36h left, totalRate 50 bp/hr -> projectedUsed = 6800, surplus = 2200 bp.
    // B: 30% used, 144h left, totalRate 50 bp/hr -> projectedUsed = 10200, overshoot = 1200 bp.
    const a = withBurn(candidate(A, 50, 36), { localTotalRateBpPerHr: 50, combinedTotalRateBpPerHr: 50 });
    const b = withBurn(candidate(B, 30, 144), { localTotalRateBpPerHr: 50, combinedTotalRateBpPerHr: 50 });
    const result = decide([a, b], { usePacing: true });
    expect(result).toMatchObject({
      ok: true,
      key: A,
      reason: 'pacing_end_of_week',
      burnPacing: {
        projectedSurplusBp: 2200,
        projectedOvershootBp: 0,
        usedForRanking: true,
      },
    });
    expect(result.evaluations[1].burnPacing).toMatchObject({
      projectedSurplusBp: 0,
      projectedOvershootBp: 1200,
    });
  });

  it('never promotes a provider whose 5-hour window is >= 80% for spend-down, and enforces peer-merged reserves first', () => {
    // A has large weekly surplus and resets soon, but its 5-hour window is at 82% (>= 80% protection).
    const a = withBurn(candidate(A, 40, 24), {
      effectiveFiveHourUsedBp: 8200,
      localTotalRateBpPerHr: 40,
      combinedTotalRateBpPerHr: 40,
    });
    const b = withBurn(candidate(B, 40, 120), {
      effectiveFiveHourUsedBp: 2000,
      localTotalRateBpPerHr: 40,
      combinedTotalRateBpPerHr: 40,
    });
    const fiveHourProtected = decide([a, b], { usePacing: true });
    expect(fiveHourProtected).toMatchObject({ ok: true, key: B });

    // Peer-merged effectiveUsedBp >= ceilingBp trips hard reserve exclusion immediately.
    const peerBreached = withBurn(candidate(A, 70, 24), {
      effectiveUsedBp: 9100,
      peerCoverage: 'complete',
      matchedPeerCount: 1,
    });
    const gated = decide([peerBreached, b], { usePacing: true });
    expect(gated).toMatchObject({ ok: true, key: B });
    expect(gated.evaluations[0]).toMatchObject({
      excluded: 'auto_reserve',
      budget: { block: 'observed_reserve', blockingWindow: 'weekly' },
    });
  });

  it('falls back deterministically on cold start when any measured candidate is unqualified, and preserves HelperAutoRule precedence', () => {
    const aQualified = withBurn(candidate(A, 60, 48), { confidence: 'qualified', localTotalRateBpPerHr: 20, combinedTotalRateBpPerHr: 20 });
    const bCold = withBurn(candidate(B, 20, 120), {
      confidence: 'insufficient',
      localFixedRateBpPerHr: null,
      localHelperRateBpPerHr: null,
      localTotalRateBpPerHr: null,
      combinedFixedRateBpPerHr: null,
      combinedTotalRateBpPerHr: null,
    });
    // Cold start falls back to existing budget urgency (A is within_48h, B is none) without fabricating zero rates for B.
    const fallback = decide([aQualified, bCold], { usePacing: true });
    expect(fallback).toMatchObject({ ok: true, key: A, reason: 'reset_urgency' });
    expect(fallback.evaluations[0].burnPacing?.usedForRanking).toBe(false);
    expect(fallback.evaluations[1].burnPacing).toMatchObject({
      confidence: 'insufficient',
      usedForRanking: false,
      projectedSurplusBp: null,
      steerableHeadroomBp: null,
    });

    // Explicit HelperAutoRule overrides qualified burn pacing while preserving hard reserve checks.
    const bQualified = withBurn(candidate(B, 60, 120), { localTotalRateBpPerHr: 60, combinedTotalRateBpPerHr: 60 });
    const ruled = decide([aQualified, bQualified], {
      usePacing: true,
      providerRules: [{ id: 'r1', provider: B, startMs: NOW - HOUR, endMs: NOW + HOUR, createdAtMs: NOW - 2 * HOUR, zone: 'UTC' }],
    });
    expect(ruled).toMatchObject({
      ok: true,
      key: B,
      reason: 'scheduled_provider',
      burnPacing: { usedForRanking: false },
    });
  });

  it('uses combinedActiveHelperLoad across matched Annex peers to break coast-to-reset ties', () => {
    const a = withBurn(candidate(A, 40, 72), {
      localTotalRateBpPerHr: 50,
      combinedTotalRateBpPerHr: 50,
      combinedActiveHelperLoad: 3, // 0 local + 3 on paired peer
      peerCoverage: 'complete',
      matchedPeerCount: 1,
    });
    const b = withBurn(candidate(B, 40, 72), {
      localTotalRateBpPerHr: 50,
      combinedTotalRateBpPerHr: 50,
      combinedActiveHelperLoad: 0,
      peerCoverage: 'local_only',
      matchedPeerCount: 0,
    });
    const result = decide([a, b], { usePacing: true });
    expect(result).toMatchObject({ ok: true, key: B, reason: 'lower_load', tie: { byLoad: true } });
  });

  it('never substitutes 0 for an unknown fixed baseline when active fixed consumers lack fixed-only history', () => {
    const aUnknownFixed = withBurn(candidate(A, 60, 48), {
      confidence: 'qualified',
      activeFixedCount: 1,
      unknownFixedBaseline: true,
      localFixedRateBpPerHr: null,
      combinedFixedRateBpPerHr: null,
      localTotalRateBpPerHr: 120,
      combinedTotalRateBpPerHr: 120,
    });
    const bKnown = withBurn(candidate(B, 20, 120), {
      confidence: 'qualified',
      activeFixedCount: 0,
      localFixedRateBpPerHr: null,
      combinedFixedRateBpPerHr: null,
      localTotalRateBpPerHr: 30,
      combinedTotalRateBpPerHr: 30,
    });
    // A has unknown fixed baseline -> steerableHeadroomBp stays null (not 0-substituted!) and ranking falls back cleanly.
    const result = decide([aUnknownFixed, bKnown], { usePacing: true });
    expect(result.evaluations[0].burnPacing).toMatchObject({
      confidence: 'insufficient',
      usedForRanking: false,
      projectedFixedToResetBp: null,
      steerableHeadroomBp: null,
    });
    // B explicitly has activeFixedCount: 0 -> known zero fixed overhead, steerableHeadroomBp === usableWeeklyBp.
    expect(result.evaluations[1].burnPacing).toMatchObject({
      confidence: 'qualified',
      projectedFixedToResetBp: 0,
      steerableHeadroomBp: 7000,
    });
  });

  it('orders burn-rate sub-tiers (verified > unverified, normal > fiveHourLow > demoted) and scores time urgency, 5h saturation, rotation, and pressure', () => {
    // 1. Sub-tier ordering: normal (0) > fiveHourLow at exact 8000 bp (1) > demoted (2) > unverified (3+).
    const normal = withBurn(candidate(A, 60, 120), {
      effectiveFiveHourUsedBp: 7999,
      localTotalRateBpPerHr: 50,
      combinedTotalRateBpPerHr: 50,
    });
    const fiveLow = withBurn(candidate(B, 20, 24), {
      effectiveFiveHourUsedBp: 8000,
      localTotalRateBpPerHr: 10,
      combinedTotalRateBpPerHr: 10,
    });
    const demoted = withBurn(candidate('antigravity-cli', 50, 20), {
      effectiveFiveHourUsedBp: 1000,
      localFixedRateBpPerHr: 250,
      combinedFixedRateBpPerHr: 250,
      localTotalRateBpPerHr: 250,
      combinedTotalRateBpPerHr: 250,
    });
    // Normal beats fiveLow even though fiveLow has much more surplus and sooner reset:
    const normalVsFiveLow = decide([fiveLow, normal], { usePacing: true });
    expect(normalVsFiveLow).toMatchObject({ ok: true, key: A, reason: 'better_quota_tier', pacing: { promoted: true } });
    expect(normalVsFiveLow.evaluations.find((e) => e.key === A)?.pacing?.promoted).toBe(true);
    expect(normalVsFiveLow.evaluations.find((e) => e.key === A)?.score.cyclePhaseBp).toBe(Math.round(10_000 * (1 - 120 / 168)));

    // Merged effectiveWeeklyUsedBp & effectiveFiveHourUsedBp in assessCandidatePacing (higher peer value overrides local):
    const peerMergedPacing = withBurn(candidate(A, 30, 10), {
      effectiveUsedBp: 6000, // higher than local 30% -> usableWeeklyBp = 9000 - 6000 = 3000
      effectiveFiveHourUsedBp: 5000, // higher than local 20% -> current 5h usable = 4000/9000
      localTotalRateBpPerHr: 10,
      combinedTotalRateBpPerHr: 10,
    });
    peerMergedPacing.fiveHour = { usedPercent: 20, resetsAtMs: NOW + 4 * HOUR };
    const peerMergedRes = decide([peerMergedPacing], { usePacing: true });
    expect(peerMergedRes.evaluations[0].pacing).toMatchObject({
      usableWeeklyBp: 3000,
      remainingFiveHourWindows: 1.64, // 4000/9000 + 6/5 = 1.644 -> 1.64
    });

    // Local fiveHour > peer effectiveFiveHourUsedBp keeps local (60% > 20%):
    const localFiveHigher = withBurn(candidate(A, 30, 10), {
      effectiveUsedBp: 3000,
      effectiveFiveHourUsedBp: 2000,
      localTotalRateBpPerHr: 10,
      combinedTotalRateBpPerHr: 10,
    });
    localFiveHigher.fiveHour = { usedPercent: 60, resetsAtMs: NOW + 4 * HOUR };
    expect(decide([localFiveHigher], { usePacing: true }).evaluations[0].pacing?.remainingFiveHourWindows).toBe(1.53); // 3000/9000 + 6/5

    // Candidate with no fiveHour in budgetQuota still picks up burnForecast.effectiveFiveHourUsedBp (>= 8000 -> fiveHourLow):
    const peerOnly5hLow = withBurn(candidate(B, 20, 24), {
      effectiveFiveHourUsedBp: 8200,
      localTotalRateBpPerHr: 10,
      combinedTotalRateBpPerHr: 10,
    });
    peerOnly5hLow.budgetQuota!.windows = [{ name: 'weekly', usedBp: 2000, resetsAtMs: NOW + 24 * HOUR }];
    expect(decide([peerOnly5hLow, normal], { usePacing: true })).toMatchObject({ ok: true, key: A, reason: 'better_quota_tier' });
    // fiveLow beats demoted, and fiveLow uses coastScoreBp = projectedOvershootBp + effectiveWeeklyUsedBp (0 + 2000 = 2000):
    const fiveLowVsDemoted = decide([demoted, fiveLow], { usePacing: true });
    expect(fiveLowVsDemoted).toMatchObject({ ok: true, key: B, reason: 'better_quota_tier' });
    expect(fiveLowVsDemoted.evaluations.find((e) => e.key === B)?.burnPacing?.coastScoreBp).toBe(2000);
    // Verified demoted beats unverified normal (subTier 2 < subTier 3):
    const unverifiedNormal = { ...normal, verified: false };
    expect(decide([unverifiedNormal, demoted], { usePacing: true })).toMatchObject({ ok: true, key: 'antigravity-cli', reason: 'better_quota_tier' });

    // 2. Exact coastScoreBp math: timeUrgency, fiveHourSaturation boost, atRiskWeeklyBp, and lower_pressure vs pacing_end_of_week.
    // A: 50% used, 42h left (1/4 of week -> timeUrgency = 1.75), totalRate=20 -> projectedUsed=5840, surplus=3160.
    // fiveHour=10% (resets in 4h): remaining5h = 8000/9000 + 38/5 = 8.49; needed5h = 4000*3/9000 = 1.33 -> sat = 1.33/8.49 = 0.15665
    // B: 60% used, 126h left (3/4 of week -> timeUrgency = 1.25), totalRate=10 -> projectedUsed=7260, surplus=1740.
    // A has lower effectiveUsedBp AND better coastScoreBp -> reason is 'lower_pressure' (NOT 'pacing_end_of_week').
    const aSooner = withBurn(candidate(A, 50, 42), {
      effectiveFiveHourUsedBp: 1000,
      localTotalRateBpPerHr: 20,
      combinedTotalRateBpPerHr: 20,
      mismatchedPeerCount: 1,
    });
    aSooner.fiveHour = { usedPercent: 10, resetsAtMs: NOW + 4 * HOUR };
    const bLater = withBurn(candidate(B, 60, 126), {
      effectiveFiveHourUsedBp: 1000,
      localTotalRateBpPerHr: 10,
      combinedTotalRateBpPerHr: 10,
    });
    bLater.fiveHour = { usedPercent: 10, resetsAtMs: NOW + 4 * HOUR };
    const soonerRes = decide([aSooner, bLater], { usePacing: true });
    expect(soonerRes).toMatchObject({
      ok: true,
      key: A,
      reason: 'lower_pressure',
      burnPacing: { mismatchedPeerCount: 1, projectedSurplusBp: 3160 },
      pacing: { promoted: true },
    });
    // Exact coastScoreBp check: surplusCredit=round(3160*1.75)=5530; fiveHourBoost=round(3160*(1.33/8.49)*0.5)=248 -> -5778.
    expect(soonerRes.evaluations[0].burnPacing?.coastScoreBp).toBe(-5778);
    expect(soonerRes.evaluations[1].burnPacing?.mismatchedPeerCount).toBeUndefined();

    // High 5-hour saturation (remaining5h rounds to 0 -> saturation clamped to 2, min(1, sat)=1, plus atRiskWeeklyBp)
    // boosts candidate A even at identical weekly usage and identical projected surplus:
    const highSatA = withBurn(candidate(A, 25, 4), {
      effectiveFiveHourUsedBp: 6999,
      localTotalRateBpPerHr: 0,
      combinedTotalRateBpPerHr: 0,
    });
    highSatA.budgetQuota!.windows[1] = { name: 'fiveHour', usedBp: 6999, resetsAtMs: NOW + 4 * HOUR };
    highSatA.fiveHour = { usedPercent: 69.99, resetsAtMs: NOW + 4 * HOUR };
    const lowSatB = withBurn(candidate(B, 25, 4), {
      effectiveFiveHourUsedBp: 0,
      localTotalRateBpPerHr: 0,
      combinedTotalRateBpPerHr: 0,
    });
    lowSatB.budgetQuota!.windows[1] = { name: 'fiveHour', usedBp: 0, resetsAtMs: NOW + 4 * HOUR };
    lowSatB.fiveHour = { usedPercent: 0, resetsAtMs: NOW + 4 * HOUR };
    const satRes = decide([highSatA, lowSatB], {
      budget: { mode: 'reset_aware', reserves: { [A]: 30, [B]: 30 } }, // ceiling 7000 -> A has remaining5h=0.00, B has remaining5h=1
      usePacing: true,
    });
    expect(satRes).toMatchObject({ ok: true, key: A });
    expect(satRes.evaluations[0].burnPacing!.coastScoreBp!).toBeLessThan(satRes.evaluations[1].burnPacing!.coastScoreBp!);

    // Equal coastScoreBp and equal combinedActiveHelperLoad -> fair_rotation (and pacing.promoted is NOT set),
    // and passing [B, A] still ranks A=0, B=1 by key tie-breaker:
    const tieA = withBurn(candidate(A, 40, 72), { localTotalRateBpPerHr: 50, combinedTotalRateBpPerHr: 50 });
    const tieB = withBurn(candidate(B, 40, 72), { localTotalRateBpPerHr: 50, combinedTotalRateBpPerHr: 50 });
    const rot1 = decide([tieB, tieA], { usePacing: true });
    expect(rot1).toMatchObject({ ok: true, key: A, reason: 'fair_rotation' });
    expect(rot1.evaluations.find((e) => e.key === A)?.rank).toBe(0);
    expect(rot1.evaluations.find((e) => e.key === B)?.rank).toBe(1);
    expect(rot1.ok && rot1.pacing?.promoted).toBeUndefined();
    const rot2 = decide([tieA, tieB], { usePacing: true }, { [tieSetKey([A, B])]: A });
    expect(rot2).toMatchObject({ ok: true, key: B, reason: 'fair_rotation' });
    expect(rot2.evaluations.find((e) => e.key === A)?.rank).toBe(0);
    expect(rot2.evaluations.find((e) => e.key === B)?.rank).toBe(1);

    // tieBandBp widens ties in qualified burn-rate mode (negative clamps to 0):
    const closeA = withBurn(candidate(A, 40, 72), { localTotalRateBpPerHr: 50, combinedTotalRateBpPerHr: 50 });
    const closeB = withBurn(candidate(B, 41, 72), { localTotalRateBpPerHr: 50, combinedTotalRateBpPerHr: 50 });
    expect(decide([closeA, closeB], { usePacing: true, tieBandBp: 500 }))
      .toMatchObject({ ok: true, reason: 'fair_rotation', tie: { bandBp: 500 } });
    expect(decide([closeA, closeB], { usePacing: true, tieBandBp: -50 }))
      .toMatchObject({ ok: true, key: A, reason: 'lower_pressure', tie: { bandBp: 0 } });

    // Equal effectiveUsedBp with different resets (A wins on surplus, NOT beating a strictly lower usedBp) -> lower_pressure:
    const eqUsedA = withBurn(candidate(A, 50, 24), { localTotalRateBpPerHr: 10, combinedTotalRateBpPerHr: 10 });
    const eqUsedB = withBurn(candidate(B, 50, 120), { localTotalRateBpPerHr: 10, combinedTotalRateBpPerHr: 10 });
    expect(decide([eqUsedA, eqUsedB], { usePacing: true })).toMatchObject({ ok: true, key: A, reason: 'lower_pressure' });

    // Both overshooting (projectedSurplusBp === 0) where higher-used A has smaller overshoot -> lower_pressure (not pacing_end_of_week):
    const overA = withBurn(candidate(A, 60, 24), { localTotalRateBpPerHr: 200, combinedTotalRateBpPerHr: 200 }); // proj=10800, over=1800
    const overB = withBurn(candidate(B, 40, 100), { localTotalRateBpPerHr: 100, combinedTotalRateBpPerHr: 100 }); // proj=14000, over=5000
    expect(decide([overA, overB], { usePacing: true })).toMatchObject({ ok: true, key: A, reason: 'lower_pressure' });

    // Exact AUTO_WEEK_MS window qualifies for burn pacing; <= 0 or > AUTO_WEEK_MS falls back to insufficient;
    // activeFixedCount > 0 with null fixedRate (even without explicit unknownFixedBaseline) or NaN fixedRate -> insufficient:
    const exactWeekBurn = withBurn(candidate(A, 40, 168), { localTotalRateBpPerHr: 20, combinedTotalRateBpPerHr: 20 });
    expect(decide([exactWeekBurn], { usePacing: true }).evaluations[0].burnPacing?.confidence).toBe('qualified');
    const overWeekBurn = withBurn(candidate(A, 40, 168), { localTotalRateBpPerHr: 20, combinedTotalRateBpPerHr: 20 });
    overWeekBurn.weekly!.resetsAtMs = NOW + AUTO_WEEK_MS + 1;
    expect(decide([overWeekBurn], { usePacing: true }).evaluations[0].burnPacing?.confidence).toBe('insufficient');
    const zeroLeftBurn = withBurn(candidate(A, 40, 10), { localTotalRateBpPerHr: 20, combinedTotalRateBpPerHr: 20 });
    zeroLeftBurn.weekly!.resetsAtMs = NOW;
    expect(decide([zeroLeftBurn], { usePacing: true }).evaluations[0].burnPacing?.confidence).toBe('insufficient');
    const implicitUnknownFixed = withBurn(candidate(A, 40, 48), {
      activeFixedCount: 1,
      combinedFixedRateBpPerHr: null,
      localTotalRateBpPerHr: 50,
      combinedTotalRateBpPerHr: 50,
    });
    expect(decide([implicitUnknownFixed], { usePacing: true }).evaluations[0].burnPacing?.confidence).toBe('insufficient');
    const nanFixedRate = withBurn(candidate(A, 40, 48), {
      activeFixedCount: 1,
      combinedFixedRateBpPerHr: Number.NaN,
      localTotalRateBpPerHr: 50,
      combinedTotalRateBpPerHr: 50,
    });
    expect(decide([nanFixedRate], { usePacing: true }).evaluations[0].burnPacing?.confidence).toBe('insufficient');
  });

  it('does not project historical fixed burn when activeFixedCount is 0 and does not falsely demote a low-usage pool with days left', () => {
    // 1. activeFixedCount === 0 with historical fixedRate=110 bp/hr -> 0 projected fixed burn, full steerable headroom.
    const noActiveFixed = withBurn(candidate('antigravity-cli', 1, 120), {
      activeFixedCount: 0,
      localFixedRateBpPerHr: 110,
      combinedFixedRateBpPerHr: 110,
      localTotalRateBpPerHr: 10,
      combinedTotalRateBpPerHr: 10,
    });
    const noFixedDecision = decide([noActiveFixed], { usePacing: true });
    expect(noFixedDecision.evaluations[0].burnPacing).toMatchObject({
      confidence: 'qualified',
      projectedFixedToResetBp: 0,
      steerableHeadroomBp: 8900,
    });
    expect(noFixedDecision.evaluations[0].burnPacing?.demotedNoSteerableHeadroom).toBeUndefined();

    // 2. Low-usage pool (0% or 1% used) with 5 days (120h) left and activeFixedCount=1 with brief 110-500 bp/hr burst
    // must NOT be falsely demoted to steerableHeadroomBp=0 / demotedNoSteerableHeadroom=true.
    for (const [used, rate] of [[0, 110], [1, 110], [1, 500]] as const) {
      const lowUsagePool = withBurn(candidate('antigravity-cli', used, 120), {
        activeFixedCount: 1,
        localFixedRateBpPerHr: rate,
        combinedFixedRateBpPerHr: rate,
        localTotalRateBpPerHr: 20,
        combinedTotalRateBpPerHr: 20,
      });
      const busyPeer = withBurn(candidate(B, 55, 120), {
        activeFixedCount: 0,
        localFixedRateBpPerHr: 0,
        combinedFixedRateBpPerHr: 0,
        localTotalRateBpPerHr: 50,
        combinedTotalRateBpPerHr: 50,
      });
      const result = decide([lowUsagePool, busyPeer], { usePacing: true });
      expect(result).toMatchObject({ ok: true, key: 'antigravity-cli' });
      expect(result.evaluations[0].burnPacing?.demotedNoSteerableHeadroom).toBeUndefined();
      expect(result.evaluations[0].burnPacing?.steerableHeadroomBp).toBeGreaterThan(7000);
    }
  });
});

it('provider rules cannot bypass reserves', () => {
  const preference = { id: 'reserve', provider: 'claude-code' as const, startMs: NOW, endMs: NOW + HOUR, createdAtMs: NOW, zone: 'UTC' };
  for (const a of [candidate(A, 95), candidate(A, 90)]) {
    const result = decideAutoProvider({ now: NOW, candidates: [a, candidate(B, 20, 144)], cursors: {},
      options: { budget: rules(), providerRules: [preference] } });
    expect(result).toMatchObject({ ok: true, provider: B });
    expect(result).not.toHaveProperty('appliedRule');
  }
});

it('handles multi-pool antigravity-cli rules with per-pool reserve exclusion and fallback', () => {
  const agyPool = (pool: string, used: number, hours = 144): AutoCandidate => ({
    ...candidate('antigravity-cli', used, hours),
    key: `antigravity-cli:${pool}`,
  });
  const agyRule = { id: 'agy-pref', provider: 'antigravity-cli' as const, startMs: NOW, endMs: NOW + HOUR, createdAtMs: NOW, zone: 'UTC' };

  // Reserve is 10% (ceiling 90%): Gemini pool at 92% is reserve-blocked, Partner pool at 60% is eligible.
  const partial = decide([
    candidate(B, 20, 24),
    agyPool('Gemini Models', 92),
    agyPool('Claude and GPT models', 60),
  ], { providerRules: [agyRule] });
  expect(partial).toMatchObject({
    ok: true,
    key: 'antigravity-cli:Claude and GPT models',
    provider: 'antigravity-cli',
    reason: 'scheduled_provider',
    appliedRule: agyRule,
  });
  expect(partial.evaluations.find((e) => e.key === 'antigravity-cli:Gemini Models')?.excluded).toBe('auto_reserve');

  // When every antigravity-cli pool is reserve-blocked, fall back to the ordinary winner without appliedRule.
  const fallback = decide([
    candidate(B, 20, 24),
    agyPool('Gemini Models', 92),
    agyPool('Claude and GPT models', 90),
  ], { providerRules: [agyRule] });
  expect(fallback).toMatchObject({ ok: true, key: B, provider: B });
  expect(fallback).not.toHaveProperty('appliedRule');
});
