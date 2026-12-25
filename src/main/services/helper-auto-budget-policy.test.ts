import { describe, expect, it } from 'vitest';
import { defaultAutoBudgetPolicy, type AutoBudgetRules } from '../../shared/helper-auto-budget';
import { classifyQuota, QUOTA_STALE_MS } from '../../shared/helper-routing';
import { decideAutoProvider, tieSetKey, type AutoCandidate, type AutoPolicyInput } from './helper-auto-policy';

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
    expect(decide([candidate(), copilot()], { budget: { mode: 'invalid' } }).ok).toBe(false);
    expect(decide([candidate(), candidate(B, 20, 144)], { budget: { mode: 'reserve_only', reserves: defaultAutoBudgetPolicy().reserves } }))
      .toMatchObject({ ok: true, key: B });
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
