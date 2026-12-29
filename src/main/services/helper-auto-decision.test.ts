import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_PRESETS, QUOTA_STALE_MS, type HelperRouting, type QuotaView } from '../../shared/helper-routing';
import { decideAutoPlan, untriedTrials } from './helper-auto-decision';
import { peekReservedLoadByKey, reserveAutoDecision, rotationCursors } from './helper-auto-state';
import { _resetQuotaPacingForTesting } from './helper-quota-pacing';
import type { AutoOption, StartPlan, StartPlanResult } from './helper-start-request';
import * as forecast from './quota-burn-forecast';
import { quotaHistoryV2 } from './quota-history';
import * as settings from './orchestration-settings';
import { isProviderCoolingDownNow, peekProviderQuota } from './provider-quota';

const config = vi.hoisted(() => ({ enabled: [] as string[] }));
vi.mock('../orchestrators', () => ({
  getAllProviders: () => ['claude-code', 'codex-cli', 'antigravity-cli', 'copilot-cli'].map(id => ({ id })),
}));
vi.mock('./orchestrator-settings', () => ({ getSettings: () => config }));
vi.mock('./orchestration-settings', () => ({
  getPresets: vi.fn(() => ({})), getCopilotAuto: vi.fn(() => true),
  getAutoBudgetRules: vi.fn(), getHelperAutoRules: vi.fn(() => []),
}));
vi.mock('./helper-auto-state', () => ({ peekReservedLoadByKey: vi.fn(() => ({})), reserveAutoDecision: vi.fn(), rotationCursors: vi.fn(() => ({})) }));
vi.mock('./provider-quota', () => ({
  peekProviderQuota: vi.fn(), isProviderCoolingDownNow: vi.fn(() => false),
  peekQuotaCalibrationPlan: () => ({ plan: 'pro' }),
}));
vi.mock('./quota-history', () => ({ quotaHistoryV2: vi.fn(() => ({})) }));
vi.mock('./helper-routing-settings', () => ({ helperRoutingRevision: () => 1 }));
vi.mock('./helper-model-catalog', () => ({ peekHelperRoutingModel: () => ({}) }));
vi.mock('./auto-routing-candidates', () => ({}));
vi.mock('./model-check', () => ({}));
vi.mock('./log-service', () => ({}));

const now = Date.parse('2026-08-10T12:00:00Z');
const asOf = new Date(now).toISOString();
const reset = new Date(now + 3 * 86_400_000).toISOString();
const agy = 'antigravity-cli';
const codex = 'codex-cli';
const claude = 'claude-code';
const copilot = 'copilot-cli';
const known: QuotaView = { state: 'known', source: 'cli_query', asOf, weekly: { usedPercent: 20, resetsAt: reset } };

function option(provider: AutoOption['provider'], pool?: string): AutoOption {
  const cell = BUILTIN_PRESETS[provider].medium;
  return {
    provider, configuredCell: cell, cell: { cell, source: 'builtin_mapping', fallback: 'none' }, quota: known,
    key: provider + ':default', pool,
  };
}

function pending(...options: AutoOption[]): StartPlan {
  return {
    routing: {} as HelperRouting,
    pendingAuto: { difficulty: 'medium', orchestratorCli: codex, taskProfile: 'review', options, skipped: {} },
  };
}

function chosen(result: StartPlanResult) {
  if (!result.ok || !result.plan) throw new Error(JSON.stringify(result));
  return result.plan;
}

function bucket(group: string, usedPercent: number) {
  return { group, window: 'weekly', bucket: 'Weekly limit', usedPercent, resetsAt: usedPercent ? reset : null };
}

beforeEach(() => {
  vi.mocked(peekProviderQuota).mockReturnValue(known);
  vi.mocked(peekReservedLoadByKey).mockReturnValue({});
});

afterEach(() => {
  config.enabled = [];
  untriedTrials.clear();
  _resetQuotaPacingForTesting();
  vi.restoreAllMocks();
});

describe('rechecking eligibility under the start lock', () => {
  it('passes through an already resolved plan without reading or reserving another option', () => {
    const plan = chosen(decideAutoPlan(pending(option(codex)), {}, now));
    vi.clearAllMocks();
    expect(decideAutoPlan(plan, {}, now)).toEqual({ ok: true, plan });
    expect(peekProviderQuota).not.toHaveBeenCalled();
    expect(reserveAutoDecision).not.toHaveBeenCalled();
  });

  it('records only the highest priority refusal per option and never reserves on refusal', () => {
    config.enabled = [copilot, codex, agy];
    vi.mocked(settings.getCopilotAuto).mockReturnValue(false);
    vi.mocked(isProviderCoolingDownNow).mockImplementation(provider => provider !== agy);
    vi.mocked(peekProviderQuota).mockReturnValue({ ...known, weekly: null });
    const plan = pending(option(claude), option(copilot), option(codex), option(agy));
    const result = decideAutoPlan(plan, {}, now);
    expect(result).toMatchObject({ ok: false, code: 'no_candidate', decision: {
      outcome: 'refused', decidedAtMs: now, orchestratorProvider: codex,
      candidates: expect.arrayContaining([
        expect.objectContaining({ provider: claude, excluded: 'cli_disabled' }),
        expect.objectContaining({ provider: copilot, excluded: 'auto_disabled' }),
        expect.objectContaining({ provider: codex, excluded: 'cooling_down' }),
        expect.objectContaining({ provider: agy, excluded: 'quota_incomplete' }),
      ]),
    } });
    expect(plan.pendingAuto?.skipped).toEqual({});
    expect(reserveAutoDecision).not.toHaveBeenCalled();
  });

  it('replaces stale prepared quota, reports the blocking window and reserves only the winner', () => {
    vi.mocked(peekProviderQuota).mockImplementation(provider => provider === claude
      ? { ...known, state: 'exhausted', limitingWindow: 'fiveHour' } : known);
    const plan = pending(option(claude), option(codex));
    plan.pendingAuto!.cooldownCleared = { [codex]: 'later_reset' };
    const winner = chosen(decideAutoPlan(plan, { [codex]: { live: 2, reserved: 3 } }, now));
    const { model, effort } = BUILTIN_PRESETS[codex].medium;
    expect(peekProviderQuota).toHaveBeenCalledWith(codex, { model, now });
    expect(winner).toMatchObject({
      provider: codex, model, effort,
      routing: {
        taskProfile: 'review', decidedAt: asOf, fallback: 'candidate_skipped', quotaBasis: 'known',
        skipped: { [claude]: 'quota_exhausted' }, skippedWindow: { [claude]: 'fiveHour' },
        load: { [codex]: 5, [claude]: 0 }, cooldownCleared: { [codex]: 'later_reset' },
        resolved: { provider: codex, model, effort, difficulty: 'medium' },
      },
      decision: { decisionId: winner.routing.decisionId, outcome: 'chosen', taskProfile: 'review' },
    });
    expect(reserveAutoDecision).toHaveBeenCalledExactlyOnceWith(winner.routing.decisionId, { provider: codex, key: codex + ':default' }, now);
  });

  it('refuses an effort-only preset change even if the old model remains available', () => {
    const candidate = option(claude);
    vi.mocked(settings.getPresets).mockReturnValue({ [claude]: { medium: { ...candidate.configuredCell, effort: null } } });
    expect(decideAutoPlan(pending(candidate), {}, now)).toMatchObject({
      ok: false, decision: { candidates: expect.arrayContaining([expect.objectContaining({ provider: claude, excluded: 'mapping_changed' })]) },
    });
  });
});

it('allows one trial per stale window and never passes the default sentinel to the CLI', () => {
  vi.mocked(peekProviderQuota).mockReturnValue({ ...known, buckets: [bucket('Gemini', 0)] });
  const candidate = option(agy, 'Gemini');
  const plan = pending(candidate);
  const first = chosen(decideAutoPlan(plan, {}, now));
  expect(first).not.toHaveProperty('model');
  expect(first).not.toHaveProperty('effort');
  expect(first.routing).toMatchObject({
    resolved: { model: 'default', effort: null }, source: { effort: 'cli_default' },
    pool: 'Gemini', quotaBasis: 'unknown_fallback',
  });
  expect(decideAutoPlan(plan, {}, now + QUOTA_STALE_MS - 1)).toMatchObject({ ok: false, code: 'no_candidate' });
  expect(decideAutoPlan(plan, {}, now + QUOTA_STALE_MS)).toMatchObject({ ok: true });
  expect(reserveAutoDecision).toHaveBeenCalledTimes(2);
});

it('rechecks scheduled preference against cooldown and only records an applied rule', () => {
  const rule = { id: 'prefer-codex', provider: codex, startMs: now, endMs: now + 60_000, createdAtMs: now, zone: 'UTC' } as const;
  vi.mocked(settings.getHelperAutoRules).mockReturnValue([rule]);
  const plan = pending(option(claude), option(codex));
  const first = chosen(decideAutoPlan(plan, { [codex]: { live: 1, reserved: 0 } }, now));
  expect(first).toMatchObject({ provider: codex, routing: { reason: 'scheduled_provider', appliedRule: rule } });
  vi.mocked(isProviderCoolingDownNow).mockImplementation(provider => provider === codex);
  const second = chosen(decideAutoPlan(plan, {}, now + 1));
  expect(second).toMatchObject({ provider: claude, routing: { skipped: { [codex]: 'cooling_down' } } });
  expect(second.routing.appliedRule).toBeUndefined();
});

it('honors the previous tie cursor and reserves the next rotation under the recorded id', () => {
  const left = option(claude);
  const right = option(codex);
  const cursorKey = JSON.stringify([left.key, right.key]);
  vi.mocked(rotationCursors).mockReturnValue({ [cursorKey]: left.key });
  const plan = pending(left, right);
  plan.pendingAuto!.skipped = { other: 'auto_not_supported' };
  const winner = chosen(decideAutoPlan(plan, {}, now));
  expect(winner.routing).toMatchObject({ fallback: 'none', reason: 'fair_rotation' });
  expect(reserveAutoDecision).toHaveBeenCalledExactlyOnceWith(winner.decision?.decisionId, {
    provider: codex, key: right.key, rotation: { cursorKey, key: right.key },
  }, now);
});

it('reports the provider with no reader as a last resort and never forecasts stale weekly data', () => {
  const burn = vi.spyOn(forecast, 'computeBurnDecomposition');
  vi.mocked(peekProviderQuota).mockReturnValue({ state: 'unknown', source: 'cli_query', asOf: null, unknownReason: 'not_supported' });
  const winner = chosen(decideAutoPlan(pending(option(copilot)), {}, now));
  expect(winner.routing).toMatchObject({ quotaBasis: 'unknown_fallback', reason: 'last_resort_unmeasured' });
  vi.mocked(peekProviderQuota).mockReturnValue({ ...known, state: 'unknown', unknownReason: 'stale' });
  const stale = chosen(decideAutoPlan(pending(option(codex)), {}, now));
  expect(stale.routing.quotaBasis).toBe('unknown_fallback');
  expect(burn).not.toHaveBeenCalled();
});

it('keeps an unverified mapping warning ahead of skipped-provider fallback and withholds pacing', () => {
  const candidate = option(codex);
  candidate.cell.fallback = 'model_unverified';
  candidate.cell.warning = 'Cannot verify the model';
  const plan = pending(candidate);
  plan.pendingAuto!.skipped = { [claude]: 'cli_unavailable' };
  const winner = chosen(decideAutoPlan(plan, {}, now));
  expect(winner.warning).toBe(candidate.cell.warning);
  expect(winner.routing.fallback).toBe('model_unverified');
  expect(winner.routing.pacing).toBeUndefined();
});

it('does not interpret a missing five-hour reading as a weekly-only plan', () => {
  vi.mocked(peekProviderQuota).mockReturnValue({ ...known, incompleteWindows: ['fiveHour'] });
  const winner = chosen(decideAutoPlan(pending(option(codex)), {}, now));
  expect(winner.routing.pacing).toBeUndefined();
});

describe('pool projections and pacing', () => {
  it('rechecks every pool, clears a stale trial flag and reports only the selected pool as provider quota', () => {
    const preset = option(agy, 'Full');
    const available = option(agy, 'Gemini');
    available.key = agy + ':pool:Gemini';
    available.cell.cell = { model: 'gemini-fast', effort: null };
    available.untried = true;
    untriedTrials.set(available.key, now - 1);
    const missing = { ...option(agy, 'Missing'), key: agy + ':pool:Missing' };
    const short = { ...bucket('Gemini', 34), window: '5h', bucket: 'Short', resetsAt: new Date(now + 3_600_000).toISOString() };
    vi.mocked(peekProviderQuota).mockReturnValue({ ...known, buckets: [bucket('Full', 100), short, bucket('Gemini', 24.25)] });

    const key = 'bucket:Gemini|weekly|Weekly limit';
    const samples = [{ at: now - 1000, usedPercent: 22, resetsAt: Date.parse(reset) }];
    vi.mocked(quotaHistoryV2).mockReturnValue({ [key]: samples });
    vi.spyOn(forecast, 'peekLocalActivePoolCounts').mockReturnValue({ fixedActive: 2, helperActive: 1 });
    vi.mocked(peekReservedLoadByKey).mockReturnValue({ [available.key]: 3 });
    const burn = vi.spyOn(forecast, 'computeBurnDecomposition');
    const aggregate = vi.spyOn(forecast, 'aggregateLocalAndPeerForecasts');
    const plan = pending(preset, available, missing);
    const winner = chosen(decideAutoPlan(plan, { [agy]: { live: 1, reserved: 3 } }, now));
    expect(winner.model).toBe('gemini-fast');
    expect(winner.routing.skipped).toBeUndefined();
    expect(winner.routing).toMatchObject({
      pool: 'Gemini', quota: { [agy]: { state: 'known' } }, fallback: 'none',
      pacing: { mode: 'five_hour_ratio', plan: 'pro', modelGroup: 'Gemini' },
      burnPacing: { pool: 'Gemini', effectiveUsedBp: 2425, effectiveFiveHourUsedBp: 3400 },
    });
    expect(winner.decision?.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ pool: 'Full', excluded: 'quota_near_limit' }),
      expect.objectContaining({ pool: 'Gemini', chosen: true }),
      expect.objectContaining({ pool: 'Missing', excluded: 'quota_incomplete' }),
    ]));
    expect(burn).toHaveBeenCalledWith(expect.objectContaining({
      pool: 'Gemini', windowKey: key, samples, usedBp: 2425, resetsAtMs: Date.parse(reset),
      activeFixedCount: 2, activeHelperCount: 4,
    }));
    expect(aggregate).toHaveBeenCalledWith(expect.objectContaining({
      localCalibrationPlan: 'pro', localFiveHour: { usedBp: 3400, resetsAtMs: now + 3_600_000 },
    }));
  });

  it('uses the policy blocking window and the chosen provider’s own reserve for the forecast and receipt', () => {
    vi.mocked(settings.getAutoBudgetRules).mockReturnValue({ mode: 'reset_aware', reserves: { [codex]: 25, [claude]: 15 } });
    vi.mocked(peekProviderQuota).mockImplementation(provider => provider === claude
      ? { ...known, fiveHour: { usedPercent: 85, resetsAt: new Date(now + 60_000).toISOString() } }
      : known);
    const burn = vi.spyOn(forecast, 'computeBurnDecomposition');
    const winner = chosen(decideAutoPlan(pending(option(claude), option(codex)), {}, now));
    expect(winner.routing).toMatchObject({
      skipped: { [claude]: 'auto_reserve' }, skippedWindow: { [claude]: 'fiveHour' },
      autoBudget: { retainedPercent: 25, ceilingBp: 7500, usableBp: 5500 },
      pacing: { mode: 'weekly_only', usableWeeklyBp: 5500 },
    });
    expect(burn).toHaveBeenCalledWith(expect.objectContaining({ provider: codex, ceilingBp: 7500 }));
  });

  it('refuses incomplete budget evidence even when weekly usage looks low', () => {
    vi.mocked(settings.getAutoBudgetRules).mockReturnValue({ mode: 'reserve_only', reserves: { [codex]: 10, [claude]: 10 } });
    vi.mocked(peekProviderQuota).mockReturnValue({ ...known, unreadableWindows: ['fiveHour'] });
    expect(decideAutoPlan(pending(option(codex)), {}, now)).toMatchObject({
      ok: false, decision: { candidates: expect.arrayContaining([expect.objectContaining({
        provider: codex, excluded: 'quota_incomplete', autoBudget: expect.objectContaining({ block: 'incomplete_quota' }),
      })]) },
    });
    expect(reserveAutoDecision).not.toHaveBeenCalled();
  });

  it('isolates live and reserved load per pool so sibling pool load does not penalize a free pool', () => {
    const gemini = { ...option(agy, 'Gemini'), key: agy + ':pool:Gemini' };
    gemini.cell = { cell: { model: 'gemini-3-pro', effort: null }, source: 'auto', fallback: 'none' };
    const partner = { ...option(agy, 'Claude and GPT models'), key: agy + ':pool:Claude and GPT models' };
    partner.cell = { cell: { model: 'claude-sonnet-4-6', effort: null }, source: 'auto', fallback: 'none' };
    const codexOpt = option(codex);
    vi.mocked(peekProviderQuota).mockImplementation((provider) => provider === agy
      ? { ...known, buckets: [bucket('Gemini', 20), bucket('Claude and GPT models', 20)] }
      : { ...known, weekly: { usedPercent: 20, resetsAt: reset } });
    vi.spyOn(forecast, 'peekLocalActivePoolCounts').mockImplementation((_provider, pool) =>
      pool === 'Claude and GPT models' ? { fixedActive: 0, helperActive: 4 } : { fixedActive: 0, helperActive: 0 });
    vi.mocked(peekReservedLoadByKey).mockReturnValue({ [partner.key]: 2 });
    const burn = vi.spyOn(forecast, 'computeBurnDecomposition');

    // Provider-wide load on antigravity-cli is 4 (all on Claude/GPT), codex has load 1, Gemini has 0!
    const winner = chosen(decideAutoPlan(pending(gemini, partner, codexOpt), {
      [agy]: { live: 4, reserved: 0 },
      [codex]: { live: 1, reserved: 0 },
    }, now));
    expect(winner.provider).toBe(agy);
    expect(winner.routing.pool).toBe('Gemini');
    expect(winner.routing.reason).toBe('lower_load');
    expect(burn).toHaveBeenCalledWith(expect.objectContaining({
      pool: 'Gemini',
      activeHelperCount: 0,
    }));
  });

  it('does not mark a multi-pool provider skipped when one pool is exhausted and another pool is eligible but loses on score', () => {
    const gemini = { ...option(agy, 'Gemini'), key: agy + ':pool:Gemini' };
    gemini.cell = { cell: { model: 'gemini-3-pro', effort: null }, source: 'auto', fallback: 'none' };
    const partner = { ...option(agy, 'Claude and GPT models'), key: agy + ':pool:Claude and GPT models' };
    partner.cell = { cell: { model: 'claude-sonnet-4-6', effort: null }, source: 'auto', fallback: 'none' };
    const codexOpt = option(codex);
    vi.mocked(peekProviderQuota).mockImplementation((provider) => provider === agy
      ? {
        ...known,
        state: 'exhausted',
        unscopedLimitReached: false,
        buckets: [
          bucket('Gemini', 40),
          { ...bucket('Claude and GPT models', 100), limitReached: true },
        ],
      }
      : { ...known, weekly: { usedPercent: 10, resetsAt: reset } });

    const winner = chosen(decideAutoPlan(pending(gemini, partner, codexOpt), {}, now));
    expect(winner.provider).toBe(codex);
    expect(winner.routing.skipped).toBeUndefined();
    expect(winner.routing.fallback).toBe('none');
  });

  it('reflects conservative unknown-model pool counts for pooled candidates in load comparison and burn forecasting', () => {
    const gemini = { ...option(agy, 'Gemini'), key: agy + ':pool:Gemini' };
    gemini.cell = { cell: { model: 'gemini-3-pro', effort: null }, source: 'auto', fallback: 'none' };
    const partner = { ...option(agy, 'Claude and GPT models'), key: agy + ':pool:Claude and GPT models' };
    partner.cell = { cell: { model: 'claude-sonnet-4-6', effort: null }, source: 'auto', fallback: 'none' };
    const codexOpt = option(codex);
    vi.mocked(peekProviderQuota).mockImplementation((provider) => provider === agy
      ? { ...known, buckets: [bucket('Gemini', 20), bucket('Claude and GPT models', 20)] }
      : { ...known, weekly: { usedPercent: 20, resetsAt: reset } });
    // Conservative host count: 1 unknown-model helper + 1 unknown-model fixed agent counted in both pools,
    // plus 1 known partner helper isolated to Claude and GPT models.
    vi.spyOn(forecast, 'peekLocalActivePoolCounts').mockImplementation((_provider, pool) =>
      pool === 'Claude and GPT models' ? { fixedActive: 1, helperActive: 2 } : { fixedActive: 1, helperActive: 1 });
    const burn = vi.spyOn(forecast, 'computeBurnDecomposition');

    // Codex has 0 live helpers while Gemini conservatively sees 1 unknown-model helper -> Codex wins on lower load.
    const winner = chosen(decideAutoPlan(pending(gemini, partner, codexOpt), {
      [agy]: { live: 2, reserved: 0 },
      [codex]: { live: 0, reserved: 0 },
    }, now));
    expect(winner.provider).toBe(codex);
    expect(winner.routing.reason).toBe('lower_load');
    expect(burn).toHaveBeenCalledWith(expect.objectContaining({
      pool: 'Gemini',
      activeFixedCount: 1,
      activeHelperCount: 1,
    }));
    expect(burn).toHaveBeenCalledWith(expect.objectContaining({
      pool: 'Claude and GPT models',
      activeFixedCount: 1,
      activeHelperCount: 2,
    }));
  });

  it('catches a pool-only cooldown under the start lock for an unresolved multi-pool default fallback candidate via anyPool: true', () => {
    vi.mocked(peekProviderQuota).mockReturnValue({
      ...known,
      buckets: [bucket('Gemini', 20), bucket('Claude and GPT models', 20)],
    });
    vi.mocked(isProviderCoolingDownNow).mockImplementation((provider, _now, opts) =>
      provider === agy && opts?.anyPool === true);

    const result = decideAutoPlan(pending(option(agy)), {}, now);
    expect(result).toMatchObject({
      ok: false,
      code: 'no_candidate',
      decision: {
        candidates: expect.arrayContaining([
          expect.objectContaining({ provider: agy, excluded: 'cooling_down' }),
        ]),
      },
    });
    expect(isProviderCoolingDownNow).toHaveBeenCalledWith(agy, now, { anyPool: true });
  });
});
