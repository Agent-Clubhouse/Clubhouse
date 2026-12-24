import bundledCatalog from './data/helper-benchmark-catalog.json';
import { isEffortValue } from './agent-helpers';
import {
  AUTO_LEVEL_FOLLOWS, AUTO_LEVELS, isAutoBoundLevel, isPresetModel,
  type AutoLevel, type HelperDifficulty, type PresetCell, type PresetCellView, type ProviderRoutingView,
} from './helper-routing';
import { providerDescriptor, type BuiltinProviderId } from './providers/descriptors';

export type BenchmarkCostBasis = 'measured-api-equivalent' | 'estimated-api-equivalent' | 'unavailable';

export interface BenchmarkEntry {
  readonly provider: BuiltinProviderId;
  readonly modelFamily: string;
  readonly modelVersion: string;
  readonly canonicalModelId: string;
  readonly aliases: readonly string[];
  readonly effort: string;
  readonly isDefaultEffort: boolean;
  readonly harness: string;
  readonly successRatePct: number | null;
  readonly uncertaintyPct: number | null;
  readonly costUsdPerTask: number | null;
  readonly costBasis: BenchmarkCostBasis;
  readonly sourceUrl: string;
  readonly notes: string;
}

export interface BenchmarkSource {
  readonly label: string;
  readonly url: string;
}

export interface BenchmarkDataset {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly metric: string;
  /** Short name of the score, for axis, column and warning text. */
  readonly metricLabel: string;
  readonly metricUnit: 'percent';
  readonly taskCount: number;
  readonly harnessSummary: string;
  readonly costCurrency: 'USD';
  readonly costDenominator: string;
  readonly costMethodology: string;
  readonly snapshotDate: string;
  readonly sources: readonly BenchmarkSource[];
  readonly attribution: string;
  readonly entries: readonly BenchmarkEntry[];
}

export interface BenchmarkCatalog {
  readonly schemaVersion: 1;
  readonly catalogRevision: string;
  readonly asOf: string;
  readonly benchmarks: readonly BenchmarkDataset[];
}

export interface StructuredModelIdentity {
  modelBase: string;
  family: string;
  /** Numeric part, if present. */
  version: string | null;
  qualifier: string | null;
  embeddedEffort: string | null;
}

const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max|minimal|fast)$/;
const CLAUDE_FAMILY = /^claude-(opus|sonnet|haiku|fable)(?=-|$)/;
const BARE_CLAUDE_ALIAS = /^(?:claude-)?(opus|sonnet|haiku|fable)$/;

export function parseStructuredModelIdentity(modelId: string): StructuredModelIdentity | null {
  const id = modelId.trim().toLowerCase().replace(/\[\d+[km]\]$/, '').replace(/_/g, '-');
  if (!/^[a-z][a-z0-9]*(?:[-.][a-z0-9]+)*$/.test(id)) return null;

  const suffix = id.match(EFFORT_SUFFIX);
  const base = suffix ? id.slice(0, -suffix[0].length) : id;
  const family = base.match(CLAUDE_FAMILY)?.[0] ?? base.split(/[-.]/, 1)[0];
  const remainder = base.slice(family.length + 1);
  const numeric = remainder.match(/^(\d+(?:[-.]\d+)*)(?:-(.+))?$/);
  const version = numeric?.[1].replace(/-/g, '.') ?? null;
  const qualifier = numeric ? numeric[2] ?? null : remainder || null;
  const modelBase = [family, version, qualifier].filter((part) => part !== null).join('-');

  return { modelBase, family, version, qualifier, embeddedEffort: suffix?.[1] ?? null };
}

/** The data file ships with the app. `scripts/validate-helper-benchmarks.mjs` checks it, also from the tests. */
export const BUNDLED_BENCHMARK_CATALOG = bundledCatalog as BenchmarkCatalog;

export interface BenchmarkMatchInput {
  provider: string;
  model: string | null;
  resolvedId?: string | null;
  effort: string | null;
}

type UnbenchmarkedReason = 'no_effective_model' | 'unknown_provider' | 'model_not_in_benchmark' | 'effort_not_benchmarked' | 'ambiguous_match';
type MissingObservation = 'missing_metric' | 'missing_cost';
type MatchKind = 'exact' | 'alias' | 'effort-default';
export type PlottableEntry = BenchmarkEntry & { readonly costUsdPerTask: number; readonly successRatePct: number };

export type BenchmarkMatchResult =
  | { kind: 'unbenchmarked'; reason: UnbenchmarkedReason; entry: null; plottable: false }
  | { kind: MatchKind; entry: BenchmarkEntry; plottable: false; unplottableReason: MissingObservation }
  | { kind: MatchKind; entry: PlottableEntry; plottable: true };

export function matchPresetBenchmark(input: BenchmarkMatchInput, benchmark: BenchmarkDataset): BenchmarkMatchResult {
  const unmatched = (reason: UnbenchmarkedReason): BenchmarkMatchResult => ({ kind: 'unbenchmarked', reason, entry: null, plottable: false });
  const provider = providerDescriptor(input.provider);
  if (!provider) return unmatched('unknown_provider');

  const live = input.resolvedId ? parseStructuredModelIdentity(input.resolvedId) : null;
  const model = input.model ? parseStructuredModelIdentity(input.model) : null;
  const identity = live ?? model;
  if (!identity) return unmatched('no_effective_model');
  const selection = live ? input.resolvedId : input.model;
  const effort = input.effort ?? identity.embeddedEffort ?? model?.embeddedEffort ?? null;
  const entries = benchmark.entries.filter((entry) => entry.provider === provider.id);

  const bare = identity.modelBase.match(BARE_CLAUDE_ALIAS);
  if (bare) {
    const versions = new Set(entries.filter((entry) => entry.modelFamily === `claude-${bare[1]}`).map((entry) => entry.modelVersion));
    return unmatched(versions.size > 1 ? 'ambiguous_match' : 'model_not_in_benchmark');
  }

  const modelMatches = entries.filter((entry) =>
    parseStructuredModelIdentity(entry.canonicalModelId)?.modelBase === identity.modelBase
    || entry.aliases.some((alias) => parseStructuredModelIdentity(alias)?.modelBase === identity.modelBase));
  if (!modelMatches.length) return unmatched('model_not_in_benchmark');

  const effortMatches = modelMatches.filter((entry) => effort === null ? entry.isDefaultEffort : entry.effort === effort);
  if (!effortMatches.length) return unmatched('effort_not_benchmarked');
  if (effortMatches.length > 1) return unmatched('ambiguous_match');

  const entry = effortMatches[0];
  const kind = effort === null ? 'effort-default' : selection === entry.canonicalModelId ? 'exact' : 'alias';
  const { successRatePct, costUsdPerTask } = entry;
  if (successRatePct !== null && costUsdPerTask !== null) {
    return { kind, entry: { ...entry, successRatePct, costUsdPerTask }, plottable: true };
  }
  return { kind, entry, plottable: false, unplottableReason: successRatePct === null ? 'missing_metric' : 'missing_cost' };
}

type ParetoPresetCell = PresetCell & { readonly resolvedId?: string | null };

export interface ParetoCellInput extends Pick<PresetCellView, 'state' | 'follows'> {
  readonly effective: ParetoPresetCell | null;
  readonly custom: PresetCell | null;
  readonly builtin: ParetoPresetCell;
  readonly builtinAvailable?: boolean;
}

export interface ParetoProviderInput {
  readonly provider: string;
  readonly cells: Readonly<Record<AutoLevel, ParetoCellInput>>;
  /** Resolutions from the live model catalog, keyed by selectable model ID. */
  readonly resolvedIds?: Readonly<Record<string, string | null>>;
}

export interface BuildParetoViewOptions {
  providers: ReadonlyArray<ParetoProviderInput>;
  benchmark: BenchmarkDataset;
  /** A cell saves a new custom choice; null previews resetting the choice. */
  preview?: Readonly<Record<string, Partial<Record<AutoLevel, PresetCell | null>>>>;
}

export interface ParetoPoint {
  provider: string;
  tier: AutoLevel;
  follows: HelperDifficulty | null;
  stale: boolean;
  effectiveModel: string | null;
  effectiveEffort: string | null;
  savedModel: string | null;
  savedEffort: string | null;
  pending: boolean;
  match: BenchmarkMatchResult;
  plottable: boolean;
}

interface TierReference {
  provider: string;
  tier: AutoLevel;
}

export interface ParetoSegment {
  from: ParetoPoint;
  to: ParetoPoint;
  comparable: boolean;
  regression: boolean;
  regressionReason: 'flat' | 'downward' | null;
}

export interface ParetoCoincidentGroup {
  costUsdPerTask: number;
  successRatePct: number;
  tiers: AutoLevel[];
}

export interface ParetoCoverage {
  plottable: number;
  total: 5;
  exact: number;
  alias: number;
  effortDefault: number;
  unbenchmarked: number;
}

export interface ParetoProviderView {
  provider: string;
  points: ParetoPoint[];
  coverage: ParetoCoverage;
  segments: ParetoSegment[];
  coincidentGroups: ParetoCoincidentGroup[];
}

export interface ParetoDomination {
  dominated: TierReference;
  dominating: TierReference;
  sameProvider: boolean;
  sameHarness: boolean;
}

export interface ParetoView {
  providers: ParetoProviderView[];
  dominations: ParetoDomination[];
  costDomain: { min: number; max: number; hasZeroCost: boolean };
  scoreDomain: { min: 0; max: 100 };
}

interface PreviewCell {
  effective: ParetoPresetCell | null;
  follows: HelperDifficulty | null;
  pending: boolean;
  stale: boolean;
}

function previewCell(
  cells: ParetoProviderInput['cells'],
  tier: AutoLevel,
  preview: Partial<Record<AutoLevel, PresetCell | null>> | undefined,
): PreviewCell {
  const saved = cells[tier];
  const edit = preview?.[tier];
  if (edit) return { effective: edit, follows: null, pending: true, stale: false };

  const follows = isAutoBoundLevel(tier) ? (edit === null ? AUTO_LEVEL_FOLLOWS[tier] : saved.follows ?? null) : null;
  const followed = follows ? previewCell(cells, follows, preview) : null;
  if (followed && (edit === null || followed.pending)) {
    return {
      effective: followed.effective,
      follows,
      pending: true,
      stale: followed.stale || (edit !== null && saved.custom !== null && saved.state === 'stale'),
    };
  }

  if (edit === null && saved.custom) {
    const stale = saved.builtinAvailable === false;
    return { effective: stale ? null : saved.builtin, follows, pending: true, stale };
  }
  return { effective: saved.effective, follows, pending: edit === null, stale: saved.state === 'stale' };
}

function areComparable(a: BenchmarkEntry, b: BenchmarkEntry): boolean {
  return a.harness === b.harness && a.costBasis === b.costBasis;
}

function providerView(
  input: ParetoProviderInput,
  benchmark: BenchmarkDataset,
  preview: Partial<Record<AutoLevel, PresetCell | null>> | undefined,
): ParetoProviderView {
  const { provider } = input;
  const coverage: ParetoCoverage = { plottable: 0, total: 5, exact: 0, alias: 0, effortDefault: 0, unbenchmarked: 0 };
  const points = AUTO_LEVELS.map((tier): ParetoPoint => {
    const { effective, follows, pending, stale } = previewCell(input.cells, tier, preview);
    const model = effective?.model ?? null;
    const effort = effective?.effort ?? null;
    const resolvedId = effective?.resolvedId ?? (model && Object.prototype.hasOwnProperty.call(input.resolvedIds ?? {}, model)
      ? input.resolvedIds?.[model] : null);
    const match = matchPresetBenchmark({ provider, model, effort, resolvedId }, benchmark);
    const saved = input.cells[tier].custom;
    if (match.plottable) coverage.plottable++;
    if (match.kind === 'effort-default') coverage.effortDefault++;
    else coverage[match.kind]++;
    return {
      provider, tier, follows, stale, pending, match, plottable: match.plottable,
      effectiveModel: model,
      effectiveEffort: effort ?? (resolvedId ? parseStructuredModelIdentity(resolvedId)?.embeddedEffort : null)
        ?? (model ? parseStructuredModelIdentity(model)?.embeddedEffort : null) ?? null,
      savedModel: saved?.model ?? null,
      savedEffort: saved?.effort ?? null,
    };
  });

  const segments: ParetoSegment[] = [];
  const groups = new Map<string, ParetoCoincidentGroup>();
  points.forEach((point, index) => {
    if (!point.match.plottable) return;
    const { costUsdPerTask, successRatePct } = point.match.entry;
    const key = JSON.stringify([costUsdPerTask, successRatePct]);
    const group = groups.get(key);
    if (group) group.tiers.push(point.tier);
    else groups.set(key, { costUsdPerTask, successRatePct, tiers: [point.tier] });

    const from = points[index - 1];
    if (!from?.match.plottable) return;
    const previous = from.match.entry;
    const comparable = areComparable(previous, point.match.entry);
    const regression = comparable && costUsdPerTask > previous.costUsdPerTask && successRatePct <= previous.successRatePct;
    const regressionReason = regression ? (successRatePct === previous.successRatePct ? 'flat' : 'downward') : null;
    segments.push({ from, to: point, comparable, regression, regressionReason });
  });

  return { provider, points, coverage, segments, coincidentGroups: [...groups.values()].filter((group) => group.tiers.length > 1) };
}

export function buildParetoView({ providers, benchmark, preview }: BuildParetoViewOptions): ParetoView {
  const views = providers.map((input) => providerView(input, benchmark, preview?.[input.provider]));
  const observations = views.flatMap(({ points }) => points.flatMap(({ provider, tier, match }) =>
    match.plottable ? [{ ref: { provider, tier }, entry: match.entry }] : []));
  const costs = observations.map(({ entry }) => entry.costUsdPerTask);
  const dominations: ParetoDomination[] = [];
  for (const { ref: dominated, entry } of observations) {
    for (const { ref: dominating, entry: other } of observations) {
      if (areComparable(other, entry)
        && other.costUsdPerTask <= entry.costUsdPerTask && other.successRatePct >= entry.successRatePct
        && (other.costUsdPerTask < entry.costUsdPerTask || other.successRatePct > entry.successRatePct)) {
        dominations.push({
          dominated, dominating,
          sameProvider: dominated.provider === dominating.provider,
          sameHarness: true,
        });
      }
    }
  }

  return {
    providers: views,
    dominations,
    costDomain: costs.length
      ? { min: Math.min(...costs), max: Math.max(...costs), hasZeroCost: costs.includes(0) }
      : { min: 0, max: 1, hasZeroCost: false },
    scoreDomain: { min: 0, max: 100 },
  };
}

export interface ParetoTierComparison {
  provider: string;
  costRatio: number | null;
  successDeltaPp: number | null;
  sameHarness: boolean;
  sameCostBasis: boolean;
}

export function tierComparisons(view: ParetoView, tier: AutoLevel, baselineProvider: string): ParetoTierComparison[] {
  const index = AUTO_LEVELS.indexOf(tier);
  const baseline = view.providers.find(({ provider }) => provider === baselineProvider)?.points[index]?.match.entry;
  return view.providers.map(({ provider, points }) => {
    const entry = points[index]?.match.entry;
    const baseCost = baseline?.costUsdPerTask ?? null;
    const cost = entry?.costUsdPerTask ?? null;
    const baseScore = baseline?.successRatePct ?? null;
    const score = entry?.successRatePct ?? null;
    return {
      provider,
      costRatio: baseCost !== null && baseCost > 0 && cost !== null ? cost / baseCost : null,
      successDeltaPp: baseScore !== null && score !== null ? score - baseScore : null,
      sameHarness: !!baseline && !!entry && baseline.harness === entry.harness,
      sameCostBasis: !!baseline && !!entry && baseline.costBasis === entry.costBasis,
    };
  });
}

// ── The benchmarked landscape ────────────────────────────────────────────

/** A provider's id and its loaded presets and model list, as Settings and a paired host have them. */
export type ProviderRoutingEntry = readonly [string, ProviderRoutingView];

/**
 * Where an observation stands among its provider's others. `flat` and
 * `backward-bending` are dominated by a cheaper effort of the same model, for
 * the same and a higher score. `incomplete` has no known score or cost.
 */
export type LandscapeStanding = 'frontier' | 'dominated' | 'flat' | 'backward-bending' | 'incomplete';

export interface LandscapePoint {
  key: string;
  provider: string;
  entry: BenchmarkEntry;
  standing: LandscapeStanding;
  /** The observation that dominates this one: the same model's when there is one, then the highest score. */
  betterOption: PlottableEntry | null;
  /** Whether the CLI's live list offers it. Null when there is no live list to check. */
  available: boolean | null;
}

export interface ProviderLandscape {
  provider: string;
  /** By ascending cost, unknown costs last. */
  points: LandscapePoint[];
  /** Ascending cost and strictly increasing score. */
  frontier: PlottableEntry[];
}

/** Names one observation within a dataset. Validation keeps this tuple unique. */
export function benchmarkEntryKey({ provider, canonicalModelId, effort, harness }: BenchmarkEntry): string {
  return JSON.stringify([provider, canonicalModelId, effort, harness]);
}

export function isPlottableEntry(entry: BenchmarkEntry): entry is PlottableEntry {
  return entry.costUsdPerTask !== null && entry.successRatePct !== null;
}

/** Cheapest first, then highest score, then by key, so equal observations always sort the same way. */
function byCost(a: PlottableEntry, b: PlottableEntry): number {
  return a.costUsdPerTask - b.costUsdPerTask || b.successRatePct - a.successRatePct
    || (benchmarkEntryKey(a) < benchmarkEntryKey(b) ? -1 : 1);
}

/**
 * The observations no other one beats: each costs more than the one before and
 * scores strictly higher. Pass one provider's entries. Of observations with
 * equal cost and score, one is kept.
 */
export function paretoFrontier(entries: readonly BenchmarkEntry[]): PlottableEntry[] {
  let best = -Infinity;
  return entries.filter(isPlottableEntry).sort(byCost).filter(({ successRatePct }) => {
    if (successRatePct <= best) return false;
    best = successRatePct;
    return true;
  });
}

function assessStanding(entry: BenchmarkEntry, others: readonly PlottableEntry[]): Pick<LandscapePoint, 'standing' | 'betterOption'> {
  if (!isPlottableEntry(entry)) return { standing: 'incomplete', betterOption: null };
  const sameModel = (other: BenchmarkEntry) => Number(other.canonicalModelId === entry.canonicalModelId);
  const [betterOption] = others.filter((other) =>
    other.costUsdPerTask <= entry.costUsdPerTask && other.successRatePct >= entry.successRatePct
    && (other.costUsdPerTask < entry.costUsdPerTask || other.successRatePct > entry.successRatePct))
    .sort((a, b) => sameModel(b) - sameModel(a) || b.successRatePct - a.successRatePct || byCost(a, b));
  if (!betterOption) return { standing: 'frontier', betterOption: null };
  if (!sameModel(betterOption) || betterOption.costUsdPerTask === entry.costUsdPerTask) return { standing: 'dominated', betterOption };
  return { standing: betterOption.successRatePct > entry.successRatePct ? 'backward-bending' : 'flat', betterOption };
}

function providerEntries(benchmark: BenchmarkDataset, provider: string): BenchmarkEntry[] {
  const id = providerDescriptor(provider)?.id;
  return id ? benchmark.entries.filter((entry) => entry.provider === id) : [];
}

/** The id that means "pass no --model". Only some providers take it as a preset. */
const CLI_DEFAULT_MODEL = 'default';

/** Lower is preferred when several listed ids run the same benchmarked model. */
function choiceRank(provider: string, id: string, effort: string | null, benchmark: BenchmarkDataset): number {
  if (id === CLI_DEFAULT_MODEL) return 3;
  if (/\[[^\]]*\]$/.test(id)) return 2;
  // An id that names its version keeps running what was measured. An alias can move on.
  return matchPresetBenchmark({ provider, model: id, effort }, benchmark).entry ? 0 : 1;
}

/** The preset that runs each benchmarked result, by result key, from whatever list the CLI has, live or fallback. */
export function assignableCells(provider: string, view: ProviderRoutingView, benchmark: BenchmarkDataset): Map<string, PresetCell> {
  const routing = providerDescriptor(provider)?.helperRouting;
  const ranked = new Map<string, { cell: PresetCell; rank: number }>();
  for (const { id, resolvedId, efforts } of view.autoEligible ? view.choices.models : []) {
    if (!isPresetModel(id) || id === routing?.cliAutoModelAlias || (id === CLI_DEFAULT_MODEL && !routing?.allowsDefaultModelPreset)) continue;
    const embedded = parseStructuredModelIdentity(id)?.embeddedEffort ?? null;
    // An id that names its effort runs at that one. A model with no listed levels takes none.
    const levels: Array<string | null> = embedded ? [efforts.includes(embedded) ? embedded : null] : efforts.length ? efforts : [null];
    for (const effort of levels) {
      if (effort !== null && !isEffortValue(effort)) continue;
      const { entry } = matchPresetBenchmark({ provider, model: id, effort, resolvedId: typeof resolvedId === 'string' ? resolvedId : null }, benchmark);
      if (!entry) continue;
      const key = benchmarkEntryKey(entry);
      const rank = choiceRank(provider, id, effort, benchmark);
      const previous = ranked.get(key);
      if (!previous || rank < previous.rank) ranked.set(key, { cell: { model: id, effort }, rank });
    }
  }
  return new Map([...ranked].map(([key, { cell }]): [string, PresetCell] => [key, cell]));
}

/** {@link assignableCells} from the CLI's live list only. Null when there is none, so nothing in it can be called available. */
function liveChoices(provider: string, view: ProviderRoutingView, benchmark: BenchmarkDataset): Map<string, PresetCell> | null {
  const live = view.autoEligible && view.choices.source === 'live' && view.choices.models.length > 0;
  return live ? assignableCells(provider, view, benchmark) : null;
}

/** Every benchmarked model and effort for each provider. A provider the dataset doesn't cover has no points. */
export function buildBenchmarkLandscape(benchmark: BenchmarkDataset, providers: readonly ProviderRoutingEntry[]): ProviderLandscape[] {
  return providers.map(([provider, view]) => {
    const entries = providerEntries(benchmark, provider);
    const measured = entries.filter(isPlottableEntry).sort(byCost);
    const choices = liveChoices(provider, view, benchmark);
    const points = [...measured, ...entries.filter((entry) => !isPlottableEntry(entry))].map((entry): LandscapePoint => {
      const key = benchmarkEntryKey(entry);
      return { key, provider, entry, ...assessStanding(entry, measured), available: choices ? choices.has(key) : null };
    });
    return { provider, points, frontier: paretoFrontier(measured) };
  });
}

// ── Auto-optimize ────────────────────────────────────────────────────────

export interface AutoOptimizeChange {
  tier: AutoLevel;
  /** What a start uses now, or null when nothing valid is left. */
  before: PresetCell | null;
  after: PresetCell;
  beforeEntry: BenchmarkEntry | null;
  afterEntry: PlottableEntry;
  /** After minus before. Null when either is unknown or they weren't measured the same way. */
  costDeltaUsd: number | null;
  scoreDeltaPp: number | null;
  /** The tier keeps following this difficulty, so it changes without a saved choice of its own. */
  follows: HelperDifficulty | null;
  /** The tier keeps what it uses now, saved as its own choice because the difficulty it followed changes. */
  keepsCurrent: boolean;
}

export interface AutoOptimizeSkippedChoice extends PresetCell {
  standing: LandscapeStanding;
  betterOption: PlottableEntry | null;
}

export interface AutoOptimizeProviderProposal {
  provider: string;
  /** Exactly what to save. A tier that follows its difficulty isn't in it. */
  cells: Partial<Record<AutoLevel, PresetCell>>;
  changes: AutoOptimizeChange[];
  /** Offered and benchmarked, but left out because something else on this CLI beats it. */
  skipped: AutoOptimizeSkippedChoice[];
}

export type AutoOptimizeIneligibleReason = 'inactive' | 'not_editable' | 'no_live_models';

export interface AutoOptimizeProposal {
  benchmarkId: string;
  /** Every provider with a frontier to choose from, changed or not. */
  providers: AutoOptimizeProviderProposal[];
  unchangedProviders: string[];
  /** The dataset has no usable result for any model these offer. Their presets are left alone. */
  unbenchmarkedProviders: string[];
  ineligibleProviders: Array<{ provider: string; reason: AutoOptimizeIneligibleReason }>;
  hasChanges: boolean;
}

/**
 * Even steps along the frontier, so a tier means the same relative position on
 * every provider: the cheapest point for minimum, the highest score for
 * maximum. With fewer than five points, the difficulties are spread first and
 * the outer tiers share easy's and hard's. A fourth point goes to maximum.
 */
function tierTargets(frontier: readonly PlottableEntry[]): Record<AutoLevel, PlottableEntry> {
  const last = frontier.length - 1;
  const at = (fraction: number) => frontier[Math.round(fraction * last)];
  if (last >= 4) return { minimum: at(0), easy: at(0.25), medium: at(0.5), hard: at(0.75), maximum: at(1) };
  if (last === 3) return { minimum: frontier[0], easy: frontier[0], medium: frontier[1], hard: frontier[2], maximum: frontier[3] };
  return { minimum: at(0), easy: at(0), medium: at(0.5), hard: at(1), maximum: at(1) };
}

/** The same place on the chart. Moving between such models gains nothing measured, so it is never proposed. */
function samePlace(a: BenchmarkEntry | null, b: BenchmarkEntry): boolean {
  return a !== null && a.costUsdPerTask === b.costUsdPerTask && a.successRatePct === b.successRatePct;
}

function proposeProvider(
  provider: string,
  view: Extract<ProviderRoutingView, { autoEligible: true }>,
  tiers: readonly AutoLevel[],
  offered: readonly BenchmarkEntry[],
  choices: ReadonlyMap<string, PresetCell>,
  benchmark: BenchmarkDataset,
): AutoOptimizeProviderProposal {
  const targets = tierTargets(paretoFrontier(offered));
  const cells: AutoOptimizeProviderProposal['cells'] = {};
  const changes: AutoOptimizeChange[] = [];
  for (const tier of tiers) {
    const saved = view.cells[tier];
    const before = saved.effective ? { model: saved.effective.model, effort: saved.effective.effort } : null;
    const resolvedId = before ? view.choices.models.find(({ id }) => id === before.model)?.resolvedId : null;
    const beforeEntry = before
      ? matchPresetBenchmark({ provider, ...before, resolvedId: typeof resolvedId === 'string' ? resolvedId : null }, benchmark).entry
      : null;
    const afterEntry = targets[tier];
    const keepsCurrent = samePlace(beforeEntry, afterEntry);
    const followed = isAutoBoundLevel(tier) && saved.follows === AUTO_LEVEL_FOLLOWS[tier] ? AUTO_LEVEL_FOLLOWS[tier] : null;
    const follows = followed && samePlace(targets[followed], afterEntry) ? followed : null;
    // A follower whose difficulty lands elsewhere needs its own choice, even to stay where it is.
    if (keepsCurrent && (!followed || follows)) continue;
    const after = keepsCurrent ? before : choices.get(benchmarkEntryKey(afterEntry));
    if (!after) continue;
    if (!follows) cells[tier] = after;
    const comparable = beforeEntry !== null && isPlottableEntry(beforeEntry) && areComparable(beforeEntry, afterEntry);
    changes.push({
      tier, before, after, beforeEntry, afterEntry, follows, keepsCurrent,
      costDeltaUsd: comparable ? afterEntry.costUsdPerTask - beforeEntry.costUsdPerTask : null,
      scoreDeltaPp: comparable ? afterEntry.successRatePct - beforeEntry.successRatePct : null,
    });
  }
  const measured = offered.filter(isPlottableEntry);
  const skipped = offered.flatMap((entry): AutoOptimizeSkippedChoice[] => {
    const assessed = assessStanding(entry, measured);
    const choice = choices.get(benchmarkEntryKey(entry));
    return choice && assessed.standing !== 'frontier' ? [{ ...choice, ...assessed }] : [];
  });
  return { provider, cells, changes, skipped };
}

/**
 * Presets that follow each provider's own Pareto frontier in one dataset, using
 * only models and efforts its CLI's live list offers. It saves nothing: the
 * caller shows the proposal, and a person applies it. The same input always
 * gives the same proposal, and applying one leaves nothing further to change.
 */
export function computeAutoOptimizeProposal(benchmark: BenchmarkDataset, providers: readonly ProviderRoutingEntry[]): AutoOptimizeProposal {
  const proposal: AutoOptimizeProposal = {
    benchmarkId: benchmark.id, providers: [], unchangedProviders: [], unbenchmarkedProviders: [], ineligibleProviders: [], hasChanges: false,
  };
  for (const [provider, view] of providers) {
    // A provider with no presets has nothing to optimize.
    if (!view.autoEligible) continue;
    const entries = providerEntries(benchmark, provider);
    if (!entries.some(isPlottableEntry)) {
      proposal.unbenchmarkedProviders.push(provider);
      continue;
    }
    const tiers = AUTO_LEVELS.filter((tier) => view.cells?.[tier]);
    const choices = liveChoices(provider, view, benchmark);
    const reason: AutoOptimizeIneligibleReason | null = view.enabled === false || view.available === false ? 'inactive'
      : !tiers.length || tiers.some((tier) => !view.cells[tier].editable) ? 'not_editable'
        : !choices ? 'no_live_models' : null;
    if (reason) {
      proposal.ineligibleProviders.push({ provider, reason });
      continue;
    }
    const offered = entries.filter((entry) => choices.has(benchmarkEntryKey(entry)));
    if (!offered.some(isPlottableEntry)) {
      proposal.unbenchmarkedProviders.push(provider);
      continue;
    }
    const proposed = proposeProvider(provider, view, tiers, offered, choices, benchmark);
    proposal.providers.push(proposed);
    if (proposed.changes.length) proposal.hasChanges = true;
    else proposal.unchangedProviders.push(provider);
  }
  return proposal;
}

/** The proposal as the chart's preview. Undefined when there is nothing to preview. */
export function autoOptimizePreview(proposal: AutoOptimizeProposal): Record<string, Partial<Record<AutoLevel, PresetCell>>> | undefined {
  if (!proposal.hasChanges) return undefined;
  const preview: Record<string, Partial<Record<AutoLevel, PresetCell>>> = Object.create(null);
  for (const { provider, cells, changes } of proposal.providers) if (changes.length) preview[provider] = cells;
  return preview;
}

/** The proposal as one write, so every provider's changes are saved together or not at all. */
export function autoOptimizeCells(proposal: AutoOptimizeProposal): Array<PresetCell & { provider: string; difficulty: AutoLevel }> {
  return proposal.providers.flatMap(({ provider, cells }) => AUTO_LEVELS.flatMap((difficulty) => {
    const cell = cells[difficulty];
    return cell ? [{ provider, difficulty, model: cell.model, effort: cell.effort }] : [];
  }));
}
