import { describe, expect, it } from 'vitest';
import type {
  BenchmarkEntry,
  BenchmarkMatchResult,
  LandscapePoint,
  ParetoPoint,
  ParetoView,
  PlottableEntry,
} from '../../../shared/helper-benchmarks';
import {
  availabilityText,
  choiceName,
  COST_BASIS,
  coverageText,
  entryName,
  formatAxisCost,
  formatCost,
  formatSuccess,
  number,
  pointKey,
  pointName,
  pointWarnings,
  provenance,
  regressionWarning,
  standingText,
  TIERS,
  UNAVAILABLE,
} from './helper-chart-text';

function makeEntry(overrides: Partial<BenchmarkEntry> = {}): BenchmarkEntry {
  return {
    provider: 'claude-code',
    modelFamily: 'claude-opus',
    modelVersion: '5.6',
    canonicalModelId: 'claude-opus-5.6',
    aliases: [],
    effort: 'high',
    isDefaultEffort: false,
    harness: 'Shared harness',
    successRatePct: 57.6,
    uncertaintyPct: null,
    costUsdPerTask: 3.12,
    costBasis: 'measured-api-equivalent',
    sourceUrl: 'https://example.test/bench',
    notes: '',
    ...overrides,
  };
}

function makePlottable(overrides: Partial<PlottableEntry> = {}): PlottableEntry {
  return {
    ...makeEntry(),
    successRatePct: 57.6,
    costUsdPerTask: 3.12,
    ...overrides,
  };
}

function makePoint(provider: string, tier: ParetoPoint['tier']): ParetoPoint {
  return {
    provider,
    tier,
    follows: null,
    stale: false,
    effectiveModel: 'claude-opus-5.6',
    effectiveEffort: 'high',
    savedModel: 'claude-opus-5.6',
    savedEffort: 'high',
    pending: false,
    match: { kind: 'exact', entry: makePlottable(), plottable: true },
    plottable: true,
  };
}

describe('constants and simple labels', () => {
  it('defines labels for all five helper tiers, UNAVAILABLE, and COST_BASIS', () => {
    expect(TIERS).toEqual({
      minimum: 'Minimum',
      easy: 'Easy',
      medium: 'Medium',
      hard: 'Hard',
      maximum: 'Maximum',
    });
    expect(UNAVAILABLE).toBe('Unavailable');
    expect(COST_BASIS).toEqual({
      'measured-api-equivalent': 'Measured API-equivalent cost',
      'estimated-api-equivalent': 'Estimated API-equivalent cost',
      unavailable: 'Unavailable',
    });
    expect(number.format(12.345678)).toBe('12.346');
  });

  it('lowercases metric labels in regressionWarning', () => {
    expect(regressionWarning('Rubric score')).toBe('Higher cost; no measured rubric score gain');
    expect(regressionWarning('Resolution Rate')).toBe('Higher cost; no measured resolution rate gain');
    expect(regressionWarning('')).toBe('Higher cost; no measured  gain');
  });
});

describe('formatCost', () => {
  it('returns Unavailable for null or undefined', () => {
    expect(formatCost(null)).toBe('Unavailable');
    expect(formatCost(undefined)).toBe('Unavailable');
  });

  it('uses scientific notation only for tiny positive costs below 0.00001', () => {
    expect(formatCost(1e-6)).toBe('$1.00e-6');
    expect(formatCost(9.99e-6)).toBe('$9.99e-6');
    // Boundary at 0.00001 uses currency formatting.
    expect(formatCost(0.00001)).toBe('$0.00001');
  });

  it('formats zero, sub-cent, standard, large, and negative dollar amounts', () => {
    expect(formatCost(0)).toBe('$0.00');
    expect(formatCost(0.00125)).toBe('$0.00125');
    expect(formatCost(0.69)).toBe('$0.69');
    expect(formatCost(12.68)).toBe('$12.68');
    expect(formatCost(1234.5)).toBe('$1,234.50');
    expect(formatCost(-0.05)).toBe('-$0.05');
  });
});

describe('formatAxisCost', () => {
  it('formats zero and negative values as $0', () => {
    expect(formatAxisCost(0)).toBe('$0');
    expect(formatAxisCost(-0.01)).toBe('$0');
    expect(formatAxisCost(-100)).toBe('$0');
  });

  it('formats tiny, sub-dime, sub-hundred, and hundred-plus tick values across boundaries', () => {
    expect(formatAxisCost(2.5e-6)).toBe('$2.5e-6');
    expect(formatAxisCost(0.00001)).toBe('$0.00001');
    expect(formatAxisCost(0.00126)).toBe('$0.0013');
    expect(formatAxisCost(0.05)).toBe('$0.05');
    expect(formatAxisCost(0.099)).toBe('$0.099');
    expect(formatAxisCost(0.1)).toBe('$0.10');
    expect(formatAxisCost(1.234)).toBe('$1.23');
    expect(formatAxisCost(99.99)).toBe('$99.99');
    expect(formatAxisCost(100)).toBe('$100');
    expect(formatAxisCost(149.6)).toBe('$150');
    expect(formatAxisCost(1234.4)).toBe('$1,234');
  });
});

describe('formatSuccess', () => {
  it('returns Unavailable when entry or successRatePct is null', () => {
    expect(formatSuccess(null)).toBe('Unavailable');
    expect(formatSuccess(makeEntry({ successRatePct: null }))).toBe('Unavailable');
  });

  it('formats percentage with and without uncertainty', () => {
    expect(formatSuccess(makeEntry({ successRatePct: 0, uncertaintyPct: null }))).toBe('0%');
    expect(formatSuccess(makeEntry({ successRatePct: 57.6, uncertaintyPct: null }))).toBe('57.6%');
    expect(formatSuccess(makeEntry({ successRatePct: 100, uncertaintyPct: 0 }))).toBe('100% ± 0 pp');
    expect(formatSuccess(makeEntry({ successRatePct: 72.8, uncertaintyPct: 2.35 }))).toBe('72.8% ± 2.35 pp');
  });
});

describe('provenance', () => {
  it('prefers an explicit reason override over match details', () => {
    const match: BenchmarkMatchResult = { kind: 'exact', entry: makePlottable(), plottable: true };
    expect(provenance(match, 'Rubric score', 'Custom override reason')).toBe(
      'Unbenchmarked · Custom override reason',
    );
  });

  it.each([
    ['no_effective_model', 'Unbenchmarked · No effective model is available for this tier'],
    ['unknown_provider', 'Unbenchmarked · This provider has no supported benchmark identity'],
    ['model_not_in_benchmark', 'Unbenchmarked · The effective model has no match in this benchmark'],
    ['effort_not_benchmarked', 'Unbenchmarked · The effective effort has no match in this benchmark'],
    ['ambiguous_match', 'Unbenchmarked · The model or effort matches more than one possible observation'],
  ] as const)('describes unbenchmarked reason %s', (reason, expected) => {
    const match: BenchmarkMatchResult = { kind: 'unbenchmarked', reason, entry: null, plottable: false };
    expect(provenance(match, 'Rubric score')).toBe(expected);
  });

  it('describes plottable and unplottable exact, alias, and effort-default matches', () => {
    const entry = makePlottable();
    expect(provenance({ kind: 'exact', entry, plottable: true }, 'Rubric score')).toBe('Exact');
    expect(provenance({ kind: 'alias', entry, plottable: true }, 'Rubric score')).toBe('Alias');
    expect(provenance({ kind: 'effort-default', entry, plottable: true }, 'Rubric score')).toBe(
      'Documented effort default',
    );

    expect(
      provenance(
        { kind: 'exact', entry: makeEntry({ successRatePct: null }), plottable: false, unplottableReason: 'missing_metric' },
        'Rubric Score',
      ),
    ).toBe('Exact · Measured rubric score is unavailable');

    expect(
      provenance(
        { kind: 'alias', entry: makeEntry({ costUsdPerTask: null }), plottable: false, unplottableReason: 'missing_cost' },
        'Rubric Score',
      ),
    ).toBe('Alias · Approximate cost is unavailable');
  });
});

describe('coverageText, pointKey, pointName, and pointWarnings', () => {
  it('formats coverage counts and point identifiers', () => {
    expect(
      coverageText({ plottable: 3, total: 5, exact: 1, alias: 1, effortDefault: 1, unbenchmarked: 2 }),
    ).toBe('Coverage: 3/5 tiers · 1 exact · 1 alias · 1 documented default · 2 unbenchmarked');

    expect(pointKey({ provider: 'claude-code', tier: 'medium' })).toBe('claude-code/medium');
    expect(pointName({ provider: 'claude-code', tier: 'medium' })).toBe('Claude Code Medium');
    expect(pointName({ provider: 'codex-cli', tier: 'hard' })).toBe('Codex Hard');
    expect(pointName({ provider: 'unknown-cli', tier: 'easy' })).toBe('unknown-cli Easy');
  });

  it('collects matching regression and domination warnings and ignores unrelated entries', () => {
    const medium = makePoint('claude-code', 'medium');
    const hard = makePoint('claude-code', 'hard');
    const codexEasy = makePoint('codex-cli', 'easy');

    const view: ParetoView = {
      providers: [
        {
          provider: 'claude-code',
          points: [medium, hard],
          coverage: { plottable: 2, total: 5, exact: 2, alias: 0, effortDefault: 0, unbenchmarked: 3 },
          segments: [
            { from: medium, to: hard, comparable: true, regression: true, regressionReason: 'downward' },
            { from: hard, to: medium, comparable: true, regression: false, regressionReason: null },
          ],
          coincidentGroups: [],
        },
      ],
      dominations: [
        {
          dominated: { provider: 'claude-code', tier: 'hard' },
          dominating: { provider: 'claude-code', tier: 'medium' },
          sameProvider: true,
          sameHarness: true,
        },
        {
          dominated: { provider: 'claude-code', tier: 'hard' },
          dominating: { provider: 'codex-cli', tier: 'easy' },
          sameProvider: false,
          sameHarness: false,
        },
        {
          dominated: { provider: 'codex-cli', tier: 'easy' },
          dominating: { provider: 'claude-code', tier: 'medium' },
          sameProvider: false,
          sameHarness: false,
        },
      ],
      costDomain: { min: 0.5, max: 5, hasZeroCost: false },
      scoreDomain: { min: 0, max: 100 },
    };

    expect(pointWarnings(hard, view, 'Rubric score')).toEqual([
      'Higher cost; no measured rubric score gain (Medium → Hard).',
      'Strictly dominated on rubric score and cost by Claude Code Medium (same provider).',
      'Strictly dominated on rubric score and cost by Codex Easy (cross-provider).',
    ]);
    expect(pointWarnings(medium, view, 'Rubric score')).toEqual([]);
    expect(pointWarnings(codexEasy, view, 'Rubric score')).toEqual([
      'Strictly dominated on rubric score and cost by Claude Code Medium (cross-provider).',
    ]);
  });
});

describe('choiceName, entryName, standingText, and availabilityText', () => {
  it('formats choice and entry names including null effort, empty strings, and special characters', () => {
    expect(choiceName('gpt-6.2-sol', 'xhigh')).toBe('gpt-6.2-sol · xhigh');
    expect(choiceName('gpt-6.2-sol', null)).toBe('gpt-6.2-sol · CLI default effort');
    expect(choiceName('', '')).toBe(' · ');
    expect(choiceName('model/v2:beta[1m]', 'max')).toBe('model/v2:beta[1m] · max');
    expect(entryName(makeEntry({ canonicalModelId: 'claude-sonnet-5.6', effort: 'medium' }))).toBe(
      'claude-sonnet-5.6 · medium',
    );
  });

  it('describes every landscape standing with and without a named betterOption', () => {
    const entry = makeEntry();
    const better = makePlottable({ canonicalModelId: 'gpt-6-luna', effort: 'medium' });
    const point = (standing: LandscapePoint['standing'], betterOption: PlottableEntry | null): LandscapePoint => ({
      key: 'k',
      provider: 'claude-code',
      entry,
      standing,
      betterOption,
      available: true,
    });

    expect(standingText(point('frontier', null), 'Rubric score')).toBe('On the Pareto frontier');
    expect(standingText(point('dominated', better), 'Rubric score')).toBe('Dominated by gpt-6-luna · medium');
    expect(standingText(point('dominated', null), 'Rubric score')).toBe('Dominated by another result');
    expect(standingText(point('flat', better), 'Resolution Rate')).toBe(
      'Costs more than gpt-6-luna · medium for the same resolution rate',
    );
    expect(standingText(point('backward-bending', better), 'Resolution Rate')).toBe(
      'Costs more than gpt-6-luna · medium for a lower resolution rate',
    );
    expect(standingText(point('incomplete', null), 'Resolved Rate')).toBe('No known resolved rate or cost');
  });

  it('describes availability for null, true, and false', () => {
    const makeLandscape = (available: boolean | null): LandscapePoint => ({
      key: 'k',
      provider: 'claude-code',
      entry: makeEntry(),
      standing: 'frontier',
      betterOption: null,
      available,
    });

    expect(availabilityText(makeLandscape(null))).toBe('Model list not checked');
    expect(availabilityText(makeLandscape(true))).toBe('In the CLI’s model list');
    expect(availabilityText(makeLandscape(false))).toBe('Not in the CLI’s model list');
  });
});
