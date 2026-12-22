import { describe, expect, it } from 'vitest';
import {
  autoOptimizeCells, autoOptimizePreview, buildBenchmarkLandscape, BUNDLED_BENCHMARK_CATALOG, computeAutoOptimizeProposal, paretoFrontier,
  type AutoOptimizeIneligibleReason, type AutoOptimizeProposal, type BenchmarkDataset, type BenchmarkEntry, type ProviderRoutingEntry,
} from './helper-benchmarks';
import { AUTO_LEVELS, type AutoLevel, type PresetCell, type PresetCellView, type PresetChoice, type ProviderRoutingView } from './helper-routing';

type Eligible = Extract<ProviderRoutingView, { autoEligible: true }>;

const [bundled] = BUNDLED_BENCHMARK_CATALOG.benchmarks;
const claude = 'claude-code';
const codex = 'codex-cli';
const copilot = 'copilot-cli';
const gravity = 'antigravity-cli';

function run(model: string, effort: string, cost: number | null, score: number | null, provider: BenchmarkEntry['provider'] = codex): BenchmarkEntry {
  return {
    provider, canonicalModelId: model, aliases: [], modelFamily: 'gpt', modelVersion: '9', effort, isDefaultEffort: false,
    costUsdPerTask: cost, successRatePct: score, uncertaintyPct: null, notes: '', harness: 'Test harness',
    costBasis: cost === null ? 'unavailable' : 'measured-api-equivalent', sourceUrl: 'https://example.test',
  };
}

const dataset = (...entries: BenchmarkEntry[]): BenchmarkDataset => ({ ...bundled, id: 'test', entries });

const alpha = 'gpt-9-alpha';
const beta = 'gpt-9-beta';
const ENTRIES = [
  run(alpha, 'low', 1, 20), run(alpha, 'medium', 2, 30), run(alpha, 'high', 4, 45), run(alpha, 'xhigh', 6, 45), run(alpha, 'max', 9, 40),
  run(beta, 'low', 3, 25), run(beta, 'high', 8, 60), run(beta, 'max', 16, 70),
];
const FULL: PresetChoice[] = [
  { id: alpha, label: 'Alpha', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: beta, label: 'Beta', efforts: ['low', 'high', 'max'] },
];

/** Every tier on one choice, with the outer tiers following, unless `custom` gives a tier its own. */
function view(models: PresetChoice[], custom: Partial<Record<AutoLevel, PresetCell>> = {}, extra: Partial<Eligible> = {}): Eligible {
  const builtin: PresetCell = { model: 'unlisted', effort: null };
  const base = (tier: AutoLevel): PresetCellView => ({
    effective: custom[tier] ?? builtin, custom: custom[tier] ?? null, builtin, source: custom[tier] ? 'custom' : 'builtin', state: 'valid', editable: true,
  });
  const outer = (tier: 'minimum' | 'maximum', follows: 'easy' | 'hard'): PresetCellView =>
    (custom[tier] ? base(tier) : { ...base(tier), effective: base(follows).effective, follows });
  return {
    autoEligible: true, autoCandidate: true, quota: { state: 'unknown', source: 'none', asOf: null },
    choices: { source: 'live', asOf: null, models },
    cells: { minimum: outer('minimum', 'easy'), easy: base('easy'), medium: base('medium'), hard: base('hard'), maximum: outer('maximum', 'hard') },
    ...extra,
  };
}

/** What the presets are once the proposal is saved. */
function applied(proposal: AutoOptimizeProposal, provider: string, models: PresetChoice[], custom: Partial<Record<AutoLevel, PresetCell>> = {}): ProviderRoutingEntry {
  return [provider, view(models, { ...custom, ...proposal.providers.find((item) => item.provider === provider)?.cells })];
}

const only = (proposal: AutoOptimizeProposal) => {
  expect(proposal.providers).toHaveLength(1);
  return proposal.providers[0];
};
const names = (cells: Partial<Record<AutoLevel, PresetCell>>) =>
  Object.fromEntries(Object.entries(cells).map(([tier, { model, effort }]) => [tier, `${model} ${effort}`]));

describe('Pareto frontier', () => {
  it('keeps strictly improving points and skips dominated, flat and backward-bending ones in any input order', () => {
    const expected = [[1, 20], [2, 30], [4, 45], [8, 60], [16, 70]];
    for (const entries of [ENTRIES, [...ENTRIES].reverse()]) {
      expect(paretoFrontier(entries).map(({ costUsdPerTask, successRatePct }) => [costUsdPerTask, successRatePct])).toEqual(expected);
    }
  });

  it('keeps the better score at one cost, one of two equal points, and ignores unknown values', () => {
    const entries = [run(alpha, 'low', 1, 20), run(beta, 'low', 1, 25), run(beta, 'high', 1, 25), run(alpha, 'max', null, 99), run(beta, 'max', 5, null)];
    expect(paretoFrontier(entries)).toEqual([entries[2]]);
    expect(paretoFrontier([...entries].reverse())).toEqual([entries[2]]);
    expect(paretoFrontier([])).toEqual([]);
  });

  it('explains where each observation stands and whether the live list offers it', () => {
    const models = [{ id: alpha, label: 'Alpha', efforts: ['low', 'max'] }];
    const [series] = buildBenchmarkLandscape(dataset(...ENTRIES, run(beta, 'medium', null, 50)), [[codex, view(models)]]);
    expect(series.points.map(({ entry, standing, betterOption, available }) =>
      [`${entry.canonicalModelId} ${entry.effort}`, standing, betterOption && `${betterOption.canonicalModelId} ${betterOption.effort}`, available])).toEqual([
      [`${alpha} low`, 'frontier', null, true],
      [`${alpha} medium`, 'frontier', null, false],
      [`${beta} low`, 'dominated', `${alpha} medium`, false],
      [`${alpha} high`, 'frontier', null, false],
      [`${alpha} xhigh`, 'flat', `${alpha} high`, false],
      [`${beta} high`, 'frontier', null, false],
      [`${alpha} max`, 'backward-bending', `${alpha} high`, true],
      [`${beta} max`, 'frontier', null, false],
      [`${beta} medium`, 'incomplete', null, false],
    ]);
    expect(series.frontier).toHaveLength(5);
  });

  it('leaves availability unknown without a live list and gives an unbenchmarked provider no points', () => {
    const fallback = view(FULL, {}, { choices: { source: 'fallback', asOf: null, models: FULL } });
    const [first, second, third] = buildBenchmarkLandscape(dataset(...ENTRIES), [[codex, fallback], [copilot, view(FULL)], ['unknown-cli', view(FULL)]]);
    expect(new Set(first.points.map(({ available }) => available))).toEqual(new Set([null]));
    expect(second).toEqual({ provider: copilot, points: [], frontier: [] });
    expect(third).toEqual({ provider: 'unknown-cli', points: [], frontier: [] });
  });
});

describe('Auto-optimize proposal', () => {
  it('spreads the five tiers along the frontier and reports what it left out', () => {
    const proposal = computeAutoOptimizeProposal(dataset(...ENTRIES), [[codex, view(FULL, { easy: { model: alpha, effort: 'max' } })]]);
    const result = only(proposal);
    expect(proposal.hasChanges).toBe(true);
    expect(names(result.cells)).toEqual({
      minimum: `${alpha} low`, easy: `${alpha} medium`, medium: `${alpha} high`, hard: `${beta} high`, maximum: `${beta} max`,
    });
    expect(result.changes.map(({ tier }) => tier)).toEqual(AUTO_LEVELS);
    expect(result.changes[1]).toMatchObject({
      before: { model: alpha, effort: 'max' }, after: { model: alpha, effort: 'medium' }, costDeltaUsd: -7, scoreDeltaPp: -10, follows: null, keepsCurrent: false,
    });
    expect(result.changes[2]).toMatchObject({ before: { model: 'unlisted', effort: null }, beforeEntry: null, costDeltaUsd: null, scoreDeltaPp: null });
    expect(result.skipped.map(({ model, effort, standing }) => [model, effort, standing])).toEqual([
      [alpha, 'xhigh', 'flat'], [alpha, 'max', 'backward-bending'], [beta, 'low', 'dominated'],
    ]);
  });

  it('proposes only listed models and efforts, and finds the frontier among those', () => {
    const models = [{ id: alpha, label: 'Alpha', efforts: ['low', 'xhigh', 'max'] }];
    const result = only(computeAutoOptimizeProposal(dataset(...ENTRIES), [[codex, view(models)]]));
    // xhigh is flat against high, but high isn't offered here.
    expect(names(result.cells)).toEqual({ easy: `${alpha} low`, medium: `${alpha} xhigh`, hard: `${alpha} xhigh` });
    expect(result.skipped).toMatchObject([{ model: alpha, effort: 'max', standing: 'backward-bending' }]);
  });

  it.each([
    [1, { easy: 'low', medium: 'low', hard: 'low' }, { minimum: 'easy', maximum: 'hard' }],
    [2, { easy: 'low', medium: 'medium', hard: 'medium' }, { minimum: 'easy', maximum: 'hard' }],
    [3, { easy: 'low', medium: 'medium', hard: 'high' }, { minimum: 'easy', maximum: 'hard' }],
    [4, { easy: 'low', medium: 'medium', hard: 'high', maximum: 'xhigh' }, { minimum: 'easy' }],
  ] as const)('collapses %i frontier points and lets unset outer tiers keep following', (count, cells, followers) => {
    const efforts = ['low', 'medium', 'high', 'xhigh'].slice(0, count);
    const entries = efforts.map((effort, index) => run(alpha, effort, index + 1, (index + 1) * 10));
    const models = [{ id: alpha, label: 'Alpha', efforts }];
    const proposal = computeAutoOptimizeProposal(dataset(...entries), [[codex, view(models)]]);
    const result = only(proposal);
    expect(Object.fromEntries(Object.entries(result.cells).map(([tier, cell]) => [tier, cell.effort]))).toEqual(cells);
    expect(Object.fromEntries(result.changes.flatMap(({ tier, follows }) => (follows ? [[tier, follows]] : [])))).toEqual(followers);
    expect(computeAutoOptimizeProposal(dataset(...entries), [applied(proposal, codex, models)]).hasChanges).toBe(false);
  });

  it('gives an outer tier its own choice when only the difficulty it follows moves', () => {
    const low = { model: alpha, effort: 'low' };
    const proposal = computeAutoOptimizeProposal(dataset(...ENTRIES), [[codex, view(FULL, { easy: low })]]);
    const result = only(proposal);
    expect(result.cells.minimum).toEqual(low);
    expect(result.changes[0]).toMatchObject({ tier: 'minimum', before: low, after: low, keepsCurrent: true, costDeltaUsd: 0, scoreDeltaPp: 0 });
  });

  it('reports no changes once applied, however the same model is spelled', () => {
    const benchmark = dataset(...ENTRIES);
    const first = computeAutoOptimizeProposal(benchmark, [[codex, view(FULL)]]);
    const second = computeAutoOptimizeProposal(benchmark, [applied(first, codex, FULL)]);
    expect(second).toMatchObject({ hasChanges: false, unchangedProviders: [codex] });
    expect(only(second)).toMatchObject({ cells: {}, changes: [] });
    expect(autoOptimizeCells(second)).toEqual([]);
    expect(autoOptimizePreview(second)).toBeUndefined();

    const aliased = [...FULL, { id: 'flagship', label: 'Flagship', efforts: ['max'], resolvedId: beta }];
    const [provider, saved] = applied(first, codex, aliased, {});
    if (!saved.autoEligible) throw new Error('Expected presets');
    saved.cells.maximum = { ...saved.cells.maximum, effective: { model: 'flagship', effort: 'max' }, custom: { model: 'flagship', effort: 'max' } };
    expect(computeAutoOptimizeProposal(benchmark, [[provider, saved]]).hasChanges).toBe(false);
  });

  it('uses the same relative steps on every provider and leaves unbenchmarked ones alone', () => {
    const models = [{ id: 'claude-opus-5-5', label: 'Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }];
    const other = models[0].efforts.map((effort, index) => run('claude-opus-5.5', effort, 10 * (index + 1), 50 + index, claude));
    const providers: ProviderRoutingEntry[] = [
      [claude, view(models)], [codex, view(FULL)], [copilot, view(FULL)], [gravity, view([{ id: 'gemini-0-none', label: 'None', efforts: [] }])],
      ['other-cli', { autoEligible: false, reason: 'auto_not_supported', quota: { state: 'unknown', source: 'none', asOf: null }, cells: null }],
    ];
    const proposal = computeAutoOptimizeProposal(dataset(...ENTRIES, ...other, run('gemini-4-neon', 'high', 1, 1, gravity)), providers);
    expect(proposal.providers.map(({ provider }) => provider)).toEqual([claude, codex]);
    for (const { changes } of proposal.providers) {
      const costs = changes.map(({ afterEntry }) => afterEntry.costUsdPerTask);
      const scores = changes.map(({ afterEntry }) => afterEntry.successRatePct);
      expect(costs).toEqual([...new Set(costs)].sort((a, b) => a - b));
      expect(scores).toEqual([...new Set(scores)].sort((a, b) => a - b));
      expect(changes).toHaveLength(5);
    }
    expect(proposal.unbenchmarkedProviders).toEqual([copilot, gravity]);
    expect(Object.keys(autoOptimizePreview(proposal) ?? {})).toEqual([claude, codex]);
    expect(autoOptimizeCells(proposal)).toHaveLength(10);
  });

  const ineligible: Array<[AutoOptimizeIneligibleReason, Partial<Eligible>]> = [
    ['inactive', { enabled: false }],
    ['inactive', { available: false }],
    ['no_live_models', { choices: { source: 'fallback', asOf: null, models: FULL } }],
    ['no_live_models', { choices: { source: 'live', asOf: null, models: [] } }],
  ];
  it.each(ineligible)('leaves a provider alone when it is %s: %o', (reason, extra) => {
    const proposal = computeAutoOptimizeProposal(dataset(...ENTRIES), [[codex, view(FULL, {}, extra)]]);
    expect(proposal).toMatchObject({ hasChanges: false, providers: [], ineligibleProviders: [{ provider: codex, reason }] });
  });

  it('leaves presets that cannot be edited alone', () => {
    const locked = view(FULL);
    locked.cells.hard = { ...locked.cells.hard, editable: false };
    expect(computeAutoOptimizeProposal(dataset(...ENTRIES), [[codex, locked]]).ineligibleProviders).toEqual([{ provider: codex, reason: 'not_editable' }]);
  });

  it('never proposes an id that leaves the model to the CLI unless the provider takes it', () => {
    const benchmark = dataset(
      run(alpha, 'high', 1, 50), run(alpha, 'high', 1, 50, copilot), run('gemini-4-neon', 'high', 1, 50, gravity),
    );
    const resolved = (id: string, model: string, efforts: string[]): PresetChoice => ({ id, label: id, efforts, resolvedId: model });
    const proposal = computeAutoOptimizeProposal(benchmark, [
      [codex, view([resolved('default', alpha, ['high'])])],
      [copilot, view([resolved('auto', alpha, ['high'])])],
      [gravity, view([resolved('default', 'gemini-4-neon-high', [])])],
    ]);
    expect(proposal.unbenchmarkedProviders).toEqual([codex, copilot]);
    expect(only(proposal).cells.easy).toEqual({ model: 'default', effort: null });
  });

  it('prefers a versioned id over an alias, a context variant and the CLI default', () => {
    const resolved = (id: string): PresetChoice => ({ id, label: id, efforts: [], resolvedId: 'gemini-4-neon-high' });
    const models = [resolved('default'), resolved('gemini-4-neon-high[1m]'), resolved('flagship'), resolved('gemini-4-neon-high')];
    const benchmark = dataset(run('gemini-4-neon', 'high', 1, 50, gravity));
    const pick = (choices: PresetChoice[]) => only(computeAutoOptimizeProposal(benchmark, [[gravity, view(choices)]])).cells.easy?.model;
    expect(pick(models)).toBe('gemini-4-neon-high');
    expect(pick(models.slice(0, 3))).toBe('flagship');
    expect(pick(models.slice(0, 2))).toBe('gemini-4-neon-high[1m]');
  });

  it('leaves out the bundled backward-bending maximum efforts', () => {
    const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
    const models = ['claude-opus-5-6', 'claude-sonnet-5-6'].map((id) => ({ id, label: id, efforts }));
    const result = only(computeAutoOptimizeProposal(bundled, [[claude, view(models)]]));
    expect(names(result.cells)).toEqual({
      minimum: 'claude-sonnet-5-6 low', easy: 'claude-sonnet-5-6 medium', medium: 'claude-sonnet-5-6 high',
      hard: 'claude-opus-5-6 low', maximum: 'claude-opus-5-6 xhigh',
    });
    expect(result.skipped).toContainEqual(expect.objectContaining({ model: 'claude-opus-5-6', effort: 'max', standing: 'backward-bending' }));
  });
});
