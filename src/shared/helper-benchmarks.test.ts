import { describe, expect, it } from 'vitest';
import { validateBenchmarkCatalog } from '../../scripts/validate-helper-benchmarks.mjs';
import rawCatalog from './data/helper-benchmark-catalog.json';
import { AUTO_LEVELS, type AutoLevel } from './helper-routing';
import { providerDescriptor } from './providers/descriptors';
import {
  BUNDLED_BENCHMARK_CATALOG, buildParetoView, matchPresetBenchmark, parseStructuredModelIdentity,
  tierComparisons,
  type BenchmarkDataset, type BenchmarkEntry, type ParetoCellInput, type ParetoProviderInput,
} from './helper-benchmarks';

function dataset(id: string): BenchmarkDataset {
  const benchmark = BUNDLED_BENCHMARK_CATALOG.benchmarks.find((candidate) => candidate.id === id);
  if (!benchmark) throw new Error(`Missing benchmark ${id}`);
  return benchmark;
}

const terminal = dataset('terminal-bench-4.1');
const frontier = dataset('frontiercode-2.0');
const swe = dataset('swe-bench-verified-mini');

describe('benchmark catalog validation', () => {
  it('validates the complete bundled snapshot', () => {
    expect(validateBenchmarkCatalog(rawCatalog)).toEqual({ ok: true, catalog: BUNDLED_BENCHMARK_CATALOG });
    expect(BUNDLED_BENCHMARK_CATALOG.benchmarks.map(({ entries }) => entries.length).sort((a, b) => a - b)).toEqual([23, 42, 70]);
    for (const benchmark of BUNDLED_BENCHMARK_CATALOG.benchmarks) {
      for (const { url } of benchmark.sources) expect(new URL(url).protocol).toBe('https:');
      for (const entry of benchmark.entries) {
        expect(providerDescriptor(entry.provider)).toBeDefined();
        expect(new URL(entry.sourceUrl).protocol).toBe('https:');
        expect(new Set(entry.aliases).size).toBe(entry.aliases.length);
        if (entry.costUsdPerTask === null) expect(entry.costBasis).toBe('unavailable');
        else expect(entry.costUsdPerTask).toBeGreaterThan(0);
      }
    }
  });

  it.each([
    [{ successRatePct: NaN }, 'successRatePct'],
    [{ successRatePct: Infinity }, 'successRatePct'],
    [{ successRatePct: 100.001 }, 'successRatePct'],
    [{ successRatePct: -0.01 }, 'successRatePct'],
    [{ uncertaintyPct: -1 }, 'uncertaintyPct'],
    [{ costUsdPerTask: -1 }, 'costUsdPerTask'],
    [{ costUsdPerTask: Infinity }, 'costUsdPerTask'],
    [{ costUsdPerTask: null, costBasis: 'measured-api-equivalent' }, 'costBasis'],
    [{ sourceUrl: 'http://example.test' }, 'sourceUrl'],
    [{ sourceUrl: 'https:///' }, 'sourceUrl'],
    [{ provider: 'unregistered-cli' }, 'provider'],
    [{ aliases: ['opus'] }, 'aliases'],
    [{ aliases: ['claude-opus-5.5', 'CLAUDE-OPUS-5.5'] }, 'duplicate alias'],
  ] as const)('rejects invalid entry fields %o', (change, field) => {
    const entries = [{ ...terminal.entries[0], ...change }, ...terminal.entries.slice(1)];
    const result = validateBenchmarkCatalog({ ...rawCatalog, benchmarks: [{ ...terminal, entries }] });
    expect(result.ok).toBe(false);
    if (result.ok === false) expect(result.errors.join('\n')).toContain(field);
  });

  it.each([
    { schemaVersion: 2 },
    { catalogRevision: '' },
    { asOf: '2026-02-30' },
    { benchmarks: [] },
    { benchmarks: [terminal, terminal] },
    { benchmarks: [{ ...terminal, taskCount: 0 }] },
    { benchmarks: [{ ...terminal, attribution: '' }] },
    { benchmarks: [{ ...terminal, metricLabel: '' }] },
    { benchmarks: [{ ...terminal, metricLabel: undefined }] },
    { benchmarks: [{ ...terminal, sources: [{ label: 'Insecure', url: 'http://example.test' }] }] },
  ])('rejects invalid catalog metadata %o', (change) => {
    expect(validateBenchmarkCatalog({ ...rawCatalog, ...change }).ok).toBe(false);
  });

  it('rejects duplicate observations and normalized aliases that collide with another canonical ID', () => {
    const entry = terminal.entries.find(({ canonicalModelId }) => canonicalModelId === 'claude-opus-5.5')!;
    const collision = { ...entry, aliases: ['CLAUDE_SONNET_5_5[1m]'] };
    const others = terminal.entries.filter((candidate) => candidate !== entry);
    for (const [entries, error] of [
      [[...terminal.entries, entry], 'duplicates a provider/model/effort/harness tuple'],
      [[...others, collision], 'conflicting alias'],
    ] as const) {
      const result = validateBenchmarkCatalog({ ...rawCatalog, benchmarks: [{ ...terminal, entries }] });
      expect(result.ok).toBe(false);
      if (result.ok === false) expect(result.errors.join('\n')).toContain(error);
    }
  });

  it('rejects equivalent canonical IDs for the same provider, effort, and harness without aliases', () => {
    const entry = { ...terminal.entries.find(({ canonicalModelId }) => canonicalModelId === 'claude-opus-5.5')!, aliases: [] };
    const equivalent = { ...entry, canonicalModelId: 'CLAUDE_OPUS_5_5' };
    const validate = (entries: BenchmarkEntry[]) => validateBenchmarkCatalog({ ...rawCatalog, benchmarks: [{ ...terminal, entries }] });
    const result = validate([entry, equivalent]);
    expect(result.ok).toBe(false);
    if (result.ok === false) expect(result.errors.join('\n')).toContain('duplicates a provider/model/effort/harness tuple');
    expect(validate([entry, { ...equivalent, harness: 'Another harness' }]).ok).toBe(true);
  });
});

describe('bundled score data (#6101)', () => {
  it('names each score after what its benchmark measures', () => {
    expect([frontier, swe, terminal].map(({ metric, metricLabel }) => [metric, metricLabel])).toEqual([
      ['Rubric score (%)', 'Rubric score'],
      ['Issues resolved (%)', 'Resolved rate'],
      ['Task resolution rate (%)', 'Resolution rate'],
    ]);
  });

  it('keeps only native-harness FrontierCode rows', () => {
    expect([...new Set(frontier.entries.map(({ harness }) => harness))].sort()).toEqual(['Antigravity CLI', 'Claude Code', 'OpenAI Codex']);
    expect(JSON.stringify(frontier)).not.toMatch(/devin|argon/i);
    for (const { sourceUrl } of frontier.entries) expect(sourceUrl).toBe('https://cognition.com/frontiercode');
  });

  it.each([
    ['claude-code', 'claude-opus-5.6', 'xhigh', 57.6, 3.12],
    ['claude-code', 'claude-opus-5.6', 'max', 56, 12.68],
    ['claude-code', 'claude-sonnet-5.6', 'xhigh', 52.1, 1.61],
    ['claude-code', 'claude-sonnet-5.6', 'max', 52, 3.79],
    ['codex-cli', 'gpt-6.2-sol', 'medium', 38.3, 0.69],
    ['codex-cli', 'gpt-6.2-sol', 'max', 43.8, 1.29],
  ] as const)('records FrontierCode %s / %s / %s', (provider, model, effort, successRatePct, costUsdPerTask) => {
    expect(matchPresetBenchmark({ provider, model, effort }, frontier))
      .toMatchObject({ kind: 'exact', entry: { successRatePct, costUsdPerTask } });
  });
});

describe('GitHub Copilot coverage (#6239)', () => {
  const inCopilot = (benchmark: BenchmarkDataset) => benchmark.entries.filter(({ provider }) => provider === 'copilot-cli');

  it('claims a Copilot CLI run only for what was run with Copilot CLI', () => {
    expect(inCopilot(frontier)).toEqual([]);
    expect(inCopilot(terminal).map(({ canonicalModelId, harness }) => [canonicalModelId, harness]))
      .toEqual([['copilot-fusion', 'GitHub Copilot']]);
    for (const { harness, notes } of inCopilot(swe)) {
      expect(harness).toBe('mini-SWE-agent bash-only');
      expect(notes).toContain('not a GitHub Copilot CLI result');
    }
  });

  it('copies each Copilot reference row from the same observation as the model\'s own CLI', () => {
    const observed = ({ canonicalModelId, effort, harness, successRatePct, costUsdPerTask }: BenchmarkEntry) =>
      JSON.stringify([canonicalModelId, effort, harness, successRatePct, costUsdPerTask]);
    const others = new Set(swe.entries.filter(({ provider }) => provider !== 'copilot-cli').map(observed));
    expect(inCopilot(swe).filter((entry) => !others.has(observed(entry)))).toEqual([]);
  });

  it.each([
    ['claude-opus-4.5', 'high', 76.8, 0.75],
    ['claude-sonnet-4.5', 'high', 71.4, 0.66],
    ['claude-haiku-4.5', 'high', 66.6, 0.33],
    ['gpt-5.2', 'high', 72.8, 0.47],
    ['gemini-3-pro', 'high', 69.6, 0.96],
  ] as const)('matches the Copilot SWE-bench reference for %s', (model, effort, successRatePct, costUsdPerTask) => {
    expect(matchPresetBenchmark({ provider: 'copilot-cli', model, effort }, swe))
      .toMatchObject({ kind: 'exact', entry: { successRatePct, costUsdPerTask } });
  });

  it.each(['claude-opus-5.5', 'claude-sonnet-5.5', 'claude-haiku-5.5', 'gpt-6.3-astra'])(
    'leaves Copilot %s unbenchmarked rather than borrowing another CLI\'s score', (model) => {
      for (const benchmark of [frontier, swe, terminal]) {
        expect(matchPresetBenchmark({ provider: 'copilot-cli', model, effort: 'max' }, benchmark))
          .toMatchObject({ kind: 'unbenchmarked', reason: 'model_not_in_benchmark' });
      }
    },
  );

  it.each([
    ['claude-code', 'claude-opus-5.6', 'max', 70.3, 11.27],
    ['claude-code', 'claude-sonnet-5.6', 'max', 69.4, 5.06],
    ['claude-code', 'claude-opus-5', 'low', 34.9, 7.25],
    ['codex-cli', 'gpt-6-astra', 'low', 50.9, 4.72],
    ['antigravity-cli', 'gemini-4-argon', 'high', 55.5, 3.36],
  ] as const)('records Terminal-Bench %s / %s / %s', (provider, model, effort, successRatePct, costUsdPerTask) => {
    expect(matchPresetBenchmark({ provider, model, effort }, terminal))
      .toMatchObject({ kind: 'exact', entry: { successRatePct, costUsdPerTask } });
  });
});

describe('structured benchmark matching', () => {
  it.each([
    ['gpt-6-luna', 'gpt-6-luna', 'gpt', '6', 'luna', null],
    ['gpt-6.1-terra', 'gpt-6.1-terra', 'gpt', '6.1', 'terra', null],
    ['gpt-6.1-sol', 'gpt-6.1-sol', 'gpt', '6.1', 'sol', null],
    ['gpt-6.2-sol', 'gpt-6.2-sol', 'gpt', '6.2', 'sol', null],
    ['gpt-6.3-astra', 'gpt-6.3-astra', 'gpt', '6.3', 'astra', null],
    ['claude-haiku-5.5', 'claude-haiku-5.5', 'claude-haiku', '5.5', null, null],
    ['claude-sonnet-5.5', 'claude-sonnet-5.5', 'claude-sonnet', '5.5', null, null],
    ['claude-opus-5.5', 'claude-opus-5.5', 'claude-opus', '5.5', null, null],
    ['claude-sonnet-5.6', 'claude-sonnet-5.6', 'claude-sonnet', '5.6', null, null],
    ['claude-opus-5.6', 'claude-opus-5.6', 'claude-opus', '5.6', null, null],
    ['CLAUDE_OPUS_5_5[1m]', 'claude-opus-5.5', 'claude-opus', '5.5', null, null],
    ['claude-fable-5-2[200k]', 'claude-fable-5.2', 'claude-fable', '5.2', null, null],
    ['gemini-4-neon-xhigh', 'gemini-4-neon', 'gemini', '4', 'neon', 'xhigh'],
    ['gemini-4-carbon-high', 'gemini-4-carbon', 'gemini', '4', 'carbon', 'high'],
    ['gemini-4-hydrogen-high', 'gemini-4-hydrogen', 'gemini', '4', 'hydrogen', 'high'],
    ['gemini-helium-high', 'gemini-helium', 'gemini', null, 'helium', 'high'],
    ['copilot-fusion', 'copilot-fusion', 'copilot', null, 'fusion', null],
    ['other-42-sample-fast', 'other-42-sample', 'other', '42', 'sample', 'fast'],
  ] as const)('parses %s', (id, modelBase, family, version, qualifier, embeddedEffort) => {
    expect(parseStructuredModelIdentity(id)).toEqual({ modelBase, family, version, qualifier, embeddedEffort });
  });

  it.each([
    [terminal, 'codex-cli', 'gpt-6.1-terra', 'max', 'exact', 53.3],
    [terminal, 'codex-cli', 'gpt-6.1-sol', 'max', 'exact', 60.9],
    [terminal, 'codex-cli', 'gpt-6.2-sol', 'max', 'exact', 61.5],
    [terminal, 'codex-cli', 'gpt-6.3-astra', 'max', 'exact', 68.2],
    [terminal, 'claude-code', 'claude-haiku-5.5', 'max', 'exact', 40],
    [terminal, 'claude-code', 'claude-sonnet-5.5', 'max', 'exact', 63.9],
    [terminal, 'claude-code', 'claude-opus-5.5', 'max', 'exact', 65.8],
    [terminal, 'claude-code', 'claude-opus-5-5[1m]', 'max', 'alias', 65.8],
    [frontier, 'claude-code', 'claude-sonnet-5.6', 'xhigh', 'exact', 52.1],
    [frontier, 'claude-code', 'claude-opus-5.6', 'xhigh', 'exact', 57.6],
    [terminal, 'antigravity-cli', 'gemini-4-neon-xhigh', null, 'alias', 61.2],
    [terminal, 'antigravity-cli', 'gemini-4-carbon-high', null, 'alias', 64.5],
    [terminal, 'antigravity-cli', 'gemini-4-hydrogen-high', null, 'alias', 56.4],
  ] as const)('matches %s / %s / %s', (benchmark, provider, model, effort, kind, successRatePct) => {
    expect(matchPresetBenchmark({ provider, model, effort }, benchmark)).toMatchObject({ kind, entry: { successRatePct } });
  });

  it.each(['opus', 'sonnet'])('keeps the SWE-bench Claude %s 4.5 score on the matching version', (family) => {
    const input = { provider: 'claude-code', model: `claude-${family}-4-5`, effort: 'high' };
    expect(matchPresetBenchmark(input, swe)).toMatchObject({ kind: 'alias', entry: { canonicalModelId: `claude-${family}-4.5` } });
    for (const version of ['4.6', '4-6']) {
      expect(matchPresetBenchmark({ ...input, model: `claude-${family}-${version}` }, swe))
        .toMatchObject({ kind: 'unbenchmarked', reason: 'model_not_in_benchmark' });
    }
  });

  it.each(['opus', 'default'])('uses a live versioned resolution for %s', (model) => {
    const input = { provider: 'claude-code', model, resolvedId: 'claude-opus-5-5', effort: 'max' };
    expect(matchPresetBenchmark(input, frontier)).toMatchObject({ kind: 'alias', entry: { canonicalModelId: 'claude-opus-5.5' } });
    expect(matchPresetBenchmark({ ...input, model: 'claude-opus-5.6' }, frontier)).toMatchObject({ entry: { canonicalModelId: 'claude-opus-5.5' } });
    expect(matchPresetBenchmark({ ...input, resolvedId: 'claude-opus-6.0', model: 'claude-opus-5.6' }, frontier))
      .toMatchObject({ reason: 'model_not_in_benchmark' });
    expect(matchPresetBenchmark({ ...input, resolvedId: '?!', model: 'claude-opus-5.6' }, frontier))
      .toMatchObject({ kind: 'exact', entry: { canonicalModelId: 'claude-opus-5.6' } });
  });

  it('rejects ambiguous aliases, unsupported choices, and cross-provider matches', () => {
    const input = { provider: 'claude-code', model: 'opus', effort: 'max' };
    expect(matchPresetBenchmark(input, frontier)).toMatchObject({ kind: 'unbenchmarked', reason: 'ambiguous_match' });
    expect(matchPresetBenchmark(input, terminal)).toMatchObject({ kind: 'unbenchmarked', reason: 'ambiguous_match' });
    expect(matchPresetBenchmark({ ...input, model: 'default' }, terminal)).toMatchObject({ reason: 'model_not_in_benchmark' });
    expect(matchPresetBenchmark({ ...input, provider: 'unregistered-cli' }, terminal)).toMatchObject({ reason: 'unknown_provider' });
    expect(matchPresetBenchmark({ ...input, model: null }, terminal)).toMatchObject({ reason: 'no_effective_model' });
    expect(matchPresetBenchmark({ ...input, model: 'gpt-6.3-astra' }, terminal)).toMatchObject({ reason: 'model_not_in_benchmark' });
    expect(matchPresetBenchmark({ ...input, provider: 'codex-cli', model: 'gpt-5.2' }, terminal)).toMatchObject({ reason: 'model_not_in_benchmark' });
    expect(matchPresetBenchmark({ ...input, provider: 'antigravity-cli', model: 'gemini-helium-high' }, terminal))
      .toMatchObject({ reason: 'effort_not_benchmarked' });
  });

  it('deduces an effort from the selectable ID when its resolved ID omits it, and honors explicit effort', () => {
    const input = { provider: 'antigravity-cli', model: 'gemini-4-neon-xhigh', resolvedId: 'gemini-4-neon', effort: null };
    expect(matchPresetBenchmark(input, terminal)).toMatchObject({ entry: { effort: 'xhigh' } });
    expect(matchPresetBenchmark({ ...input, effort: 'high' }, frontier)).toMatchObject({ entry: { effort: 'high' } });
    expect(matchPresetBenchmark({ ...input, effort: 'max' }, frontier)).toMatchObject({ reason: 'effort_not_benchmarked' });
  });

  it('uses only a documented default effort', () => {
    const input = { provider: 'codex-cli', model: 'gpt-5.2', effort: null };
    expect(matchPresetBenchmark(input, swe)).toMatchObject({ kind: 'effort-default', entry: { effort: 'high' } });
    expect(matchPresetBenchmark({ ...input, effort: 'high' }, swe)).toMatchObject({ kind: 'exact' });
    expect(matchPresetBenchmark({ ...input, model: 'gpt-6.3-astra' }, terminal)).toMatchObject({ reason: 'effort_not_benchmarked' });
  });

  it('returns ambiguity when a model and effort have observations from multiple harnesses', () => {
    const entry = terminal.entries.find(({ canonicalModelId }) => canonicalModelId === 'claude-opus-5.5')!;
    const benchmark = { ...terminal, entries: [entry, { ...entry, harness: 'Another harness' }] };
    expect(matchPresetBenchmark({ provider: entry.provider, model: entry.canonicalModelId, effort: entry.effort }, benchmark))
      .toMatchObject({ kind: 'unbenchmarked', reason: 'ambiguous_match' });
  });

  it('retains the observed score or cost when the other metric is missing', () => {
    const fusion = terminal.entries.find(({ canonicalModelId }) => canonicalModelId === 'copilot-fusion')!;
    expect(matchPresetBenchmark({ provider: 'copilot-cli', model: 'copilot-fusion', effort: 'max' },
      { ...terminal, entries: [{ ...fusion, costUsdPerTask: null, costBasis: 'unavailable' }] }))
      .toMatchObject({ kind: 'exact', plottable: false, unplottableReason: 'missing_cost', entry: { successRatePct: 71.2, costUsdPerTask: null } });
    const [entry] = terminal.entries;
    expect(matchPresetBenchmark({ provider: entry.provider, model: entry.canonicalModelId, effort: entry.effort },
      { ...terminal, entries: [{ ...entry, successRatePct: null }] }))
      .toMatchObject({ plottable: false, unplottableReason: 'missing_metric', entry: { successRatePct: null, costUsdPerTask: entry.costUsdPerTask } });
  });
});

function observation(
  provider: BenchmarkEntry['provider'],
  qualifier: string,
  costUsdPerTask: number | null,
  successRatePct: number | null,
  options: Pick<BenchmarkEntry, 'costBasis' | 'harness'> = {
    costBasis: costUsdPerTask === null ? 'unavailable' : 'measured-api-equivalent',
    harness: 'Reference harness',
  },
): BenchmarkEntry {
  return {
    provider, modelFamily: 'fixture', modelVersion: qualifier, canonicalModelId: `fixture-${qualifier}`, aliases: [],
    effort: 'high', isDefaultEffort: false, costUsdPerTask, successRatePct, uncertaintyPct: null,
    sourceUrl: 'https://example.test', notes: '', ...options,
  };
}

function cell(entry: BenchmarkEntry | null): ParetoCellInput {
  const effective = entry ? { model: entry.canonicalModelId, effort: entry.effort } : null;
  return { effective, builtin: effective ?? { model: 'missing', effort: null }, custom: null, state: 'valid' };
}

function provider(
  id: BenchmarkEntry['provider'],
  easy: BenchmarkEntry | null,
  medium: BenchmarkEntry | null,
  hard: BenchmarkEntry | null,
): ParetoProviderInput {
  return {
    provider: id,
    cells: {
      minimum: { ...cell(easy), follows: 'easy' },
      easy: cell(easy),
      medium: cell(medium),
      hard: cell(hard),
      maximum: { ...cell(hard), follows: 'hard' },
    },
  };
}

const easy = observation('codex-cli', 'easy', 1.001, 60.001);
const medium = observation('codex-cli', 'medium', 1.002, 60.001);
const hard = observation('codex-cli', 'hard', 1.003, 60.0009);
const expensive = observation('claude-code', 'expensive', 13.87, 76.3, {
  costBasis: 'measured-api-equivalent', harness: 'Different harness',
});
const estimated = observation('antigravity-cli', 'estimated', 0.02, 99, {
  costBasis: 'estimated-api-equivalent', harness: 'Reference harness',
});
const higher = observation('codex-cli', 'higher', 5.61, 65);
const benchmark = { ...terminal, entries: [easy, medium, hard, expensive, estimated, higher] };

describe('Pareto preset analytics', () => {
  const codex = provider('codex-cli', easy, medium, hard);
  const claude = provider('claude-code', null, expensive, null);
  const gravity = provider('antigravity-cli', null, estimated, null);

  it('computes the cross-provider Medium gap from exact observations', () => {
    const view = buildParetoView({ providers: [codex, claude, gravity], benchmark });
    expect(tierComparisons(view, 'medium', 'codex-cli')).toEqual([
      { provider: 'codex-cli', costRatio: 1, successDeltaPp: 0, sameHarness: true, sameCostBasis: true },
      { provider: 'claude-code', costRatio: 13.87 / 1.002, successDeltaPp: 76.3 - 60.001, sameHarness: false, sameCostBasis: true },
      { provider: 'antigravity-cli', costRatio: 0.02 / 1.002, successDeltaPp: 99 - 60.001, sameHarness: true, sameCostBasis: false },
    ]);
    expect(tierComparisons(view, 'hard', 'codex-cli')[1]).toEqual({
      provider: 'claude-code', costRatio: null, successDeltaPp: null, sameHarness: false, sameCostBasis: false,
    });
    expect(view.scoreDomain).toEqual({ min: 0, max: 100 });
    expect(view.costDomain).toEqual({ min: 0.02, max: 13.87, hasZeroCost: false });
  });

  it('distinguishes flat and downward expensive steps before display rounding', () => {
    const [view] = buildParetoView({ providers: [codex], benchmark }).providers;
    expect(view.segments.map(({ from, to, comparable, regression, regressionReason }) => [from.tier, to.tier, comparable, regression, regressionReason])).toEqual([
      ['minimum', 'easy', true, false, null],
      ['easy', 'medium', true, true, 'flat'],
      ['medium', 'hard', true, true, 'downward'],
      ['hard', 'maximum', true, false, null],
    ]);
  });

  it('identifies strict domination across compatible providers and within a provider', () => {
    const slow = { ...expensive, harness: hard.harness, successRatePct: 60.0008, costUsdPerTask: 1.004 };
    const view = buildParetoView({ providers: [codex, claude], benchmark: { ...benchmark, entries: [easy, medium, hard, slow] } });
    expect(view.dominations).toContainEqual({
      dominated: { provider: 'codex-cli', tier: 'hard' },
      dominating: { provider: 'codex-cli', tier: 'easy' },
      sameProvider: true,
      sameHarness: true,
    });
    expect(view.dominations.some(({ dominating, dominated }) => dominating.tier === 'easy' && dominated.tier === 'minimum')).toBe(false);

    expect(view.dominations).toContainEqual({
      dominated: { provider: 'claude-code', tier: 'medium' },
      dominating: { provider: 'codex-cli', tier: 'hard' },
      sameProvider: false,
      sameHarness: true,
    });
  });

  it.each([
    ['harness', { harness: 'Different harness' }],
    ['cost basis', { costBasis: 'estimated-api-equivalent' }],
  ] as const)('draws incompatible %s segments without flagging regression or domination', (_dimension, change) => {
    const incompatible = { ...medium, ...change };
    const crossProvider = { ...incompatible, provider: 'claude-code' as const };
    const view = buildParetoView({
      providers: [codex, provider('claude-code', null, crossProvider, null)],
      benchmark: { ...benchmark, entries: [easy, incompatible, crossProvider] },
    });
    expect(view.providers[0].segments).toContainEqual(expect.objectContaining({
      from: expect.objectContaining({ tier: 'easy' }),
      to: expect.objectContaining({ tier: 'medium' }),
      comparable: false, regression: false, regressionReason: null,
    }));
    expect(view.dominations).toEqual([]);
  });

  it('recognizes an undominated step with higher cost and higher success', () => {
    const upgraded = provider('codex-cli', easy, medium, higher);
    const view = buildParetoView({ providers: [upgraded, claude], benchmark });
    expect(view.providers[0].segments.find(({ to }) => to.tier === 'hard')).toMatchObject({ regression: false, regressionReason: null });
    expect(view.dominations.some(({ dominated }) => dominated.provider === 'codex-cli' && dominated.tier === 'hard')).toBe(false);
  });

  it('groups inherited tiers and propagates preview changes in canonical order', () => {
    const initial = buildParetoView({ providers: [codex], benchmark });
    expect(initial.providers[0].coincidentGroups.map(({ tiers }) => tiers)).toEqual([['minimum', 'easy'], ['hard', 'maximum']]);
    const view = buildParetoView({
      providers: [codex], benchmark,
      preview: { 'codex-cli': { easy: { model: higher.canonicalModelId, effort: 'high' }, hard: { model: medium.canonicalModelId, effort: 'high' } } },
    });
    const [{ points }] = view.providers;
    expect(points.map(({ tier }) => tier)).toEqual(AUTO_LEVELS);
    expect(points.map(({ pending }) => pending)).toEqual([true, true, false, true, true]);
    expect(points[0]).toMatchObject({ follows: 'easy', effectiveModel: higher.canonicalModelId, savedModel: null });
    expect(points[4]).toMatchObject({ follows: 'hard', effectiveModel: medium.canonicalModelId });
    expect(initial.providers[0].points[0]).toMatchObject({ pending: false, effectiveModel: easy.canonicalModelId });
  });

  it('keeps stale saved values visible and recomputes inheritance after a preview reset', () => {
    const custom = { model: 'retired', effort: 'high' };
    const cells = {
      ...codex.cells,
      minimum: { ...cell(higher), custom: cell(higher).effective },
      easy: { ...cell(easy), state: 'stale' as const, custom },
    };
    const input = { ...codex, cells };
    const saved = buildParetoView({ providers: [input], benchmark }).providers[0];
    expect(saved.points[1]).toMatchObject({ stale: true, plottable: true, savedModel: 'retired', savedEffort: 'high', effectiveModel: easy.canonicalModelId });
    const preview = { 'codex-cli': { minimum: null, easy: null } };
    const reset = buildParetoView({ providers: [input], benchmark, preview }).providers[0];
    expect(reset.points.slice(0, 2).map(({ effectiveModel, pending, stale }) => [effectiveModel, pending, stale]))
      .toEqual([[easy.canonicalModelId, true, false], [easy.canonicalModelId, true, false]]);
    expect(reset.points[0]).toMatchObject({ follows: 'easy', savedModel: higher.canonicalModelId });
  });

  it('propagates unavailable built-ins to both follow-linked tiers during reset previews', () => {
    const cells = {
      ...codex.cells,
      easy: { ...codex.cells.easy, custom: codex.cells.easy.effective, builtinAvailable: false },
      hard: { ...codex.cells.hard, custom: codex.cells.hard.effective, builtinAvailable: false },
    };
    const view = buildParetoView({
      providers: [{ ...codex, cells }],
      benchmark,
      preview: { 'codex-cli': { easy: null, hard: null } },
    }).providers[0];
    expect(view.points.filter(({ tier }) => tier !== 'medium')).toMatchObject([
      { tier: 'minimum', follows: 'easy', effectiveModel: null, stale: true, pending: true, plottable: false },
      { tier: 'easy', effectiveModel: null, stale: true, pending: true, plottable: false },
      { tier: 'hard', effectiveModel: null, stale: true, pending: true, plottable: false },
      { tier: 'maximum', follows: 'hard', effectiveModel: null, stale: true, pending: true, plottable: false },
    ]);
    expect(view.points[2]).toMatchObject({ tier: 'medium', pending: false, plottable: true });
  });

  it('breaks segments at a missing cell and reports partial and empty coverage', () => {
    const gap = provider('codex-cli', easy, null, hard);
    const options = { providers: [gap], benchmark };
    const view = buildParetoView(options).providers[0];
    expect(view.points[2]).toMatchObject({ effectiveModel: null, plottable: false, match: { reason: 'no_effective_model' } });
    expect(view.coverage).toEqual({ plottable: 4, total: 5, exact: 4, alias: 0, effortDefault: 0, unbenchmarked: 1 });
    expect(view.segments.map(({ from, to }) => [from.tier, to.tier])).toEqual([['minimum', 'easy'], ['hard', 'maximum']]);
    const empty = buildParetoView({ ...options, benchmark: { ...benchmark, entries: [] } });
    expect(empty.providers[0].coverage).toEqual({ plottable: 0, total: 5, exact: 0, alias: 0, effortDefault: 0, unbenchmarked: 5 });
    expect(empty.providers[0].segments).toEqual([]);
    expect(empty.dominations).toEqual([]);
  });

  it('uses live resolved IDs for coverage and keeps missing observations out of the axis domain', () => {
    const levels = (id: string, effort: string | null): Record<AutoLevel, ParetoCellInput> => {
      const effective = { model: id, effort };
      const preset = { effective, builtin: effective, custom: null, state: 'valid' as const };
      return { minimum: preset, easy: preset, medium: preset, hard: preset, maximum: preset };
    };
    const opus = levels('opus', 'high');
    const sonnet = levels('claude-sonnet-4.5', 'high');
    const providers = [
      { provider: 'claude-code', cells: { ...opus, medium: sonnet.medium }, resolvedIds: { opus: 'claude-opus-4-5' } },
      { provider: 'codex-cli', cells: levels('gpt-5.2', null) },
    ];
    const view = buildParetoView({ providers, benchmark: swe });
    expect(view.providers.map(({ coverage }) => coverage)).toEqual([
      { plottable: 5, total: 5, exact: 1, alias: 4, effortDefault: 0, unbenchmarked: 0 },
      { plottable: 5, total: 5, exact: 0, alias: 0, effortDefault: 5, unbenchmarked: 0 },
    ]);
    expect(view.costDomain).toEqual({ min: 0.47, max: 0.75, hasZeroCost: false });
  });

  it('plots zero cost and keeps cost and success comparisons independently available', () => {
    const zero = { ...medium, costUsdPerTask: 0 };
    const noCost = observation('copilot-cli', 'no-cost', null, 61);
    const noScore = observation('claude-code', 'no-score', 4, null);
    const providers = [
      codex, provider('copilot-cli', null, noCost, null), provider('claude-code', null, noScore, null),
    ];
    const view = buildParetoView({ providers, benchmark: { ...benchmark, entries: [easy, zero, hard, noCost, noScore] } });
    expect(view.costDomain).toEqual({ min: 0, max: 1.003, hasZeroCost: true });
    expect(tierComparisons(view, 'medium', 'codex-cli')).toEqual([
      { provider: 'codex-cli', costRatio: null, successDeltaPp: 0, sameHarness: true, sameCostBasis: true },
      { provider: 'copilot-cli', costRatio: null, successDeltaPp: 61 - 60.001, sameHarness: true, sameCostBasis: false },
      { provider: 'claude-code', costRatio: null, successDeltaPp: null, sameHarness: true, sameCostBasis: true },
    ]);
    expect(tierComparisons(view, 'medium', 'claude-code')[0]).toEqual({
      provider: 'codex-cli', costRatio: 0, successDeltaPp: null, sameHarness: true, sameCostBasis: true,
    });
  });
});
