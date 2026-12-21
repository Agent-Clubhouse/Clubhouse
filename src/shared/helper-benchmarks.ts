import bundledCatalog from './data/helper-benchmark-catalog.json';
import { AUTO_LEVEL_FOLLOWS, AUTO_LEVELS, isAutoBoundLevel, type AutoLevel, type HelperDifficulty, type PresetCell, type PresetCellView } from './helper-routing';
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

type ValidationResult = { ok: true; catalog: BenchmarkCatalog } | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isList(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isIsoDate(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isHttpsUrl(value: unknown): boolean {
  if (typeof value !== 'string' || !/^https:\/\/[^/\s\\]/.test(value) || /[\s\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password;
  } catch {
    // Invalid URL syntax is a catalog validation error.
    return false;
  }
}

function nullableNumberInRange(value: unknown, max = Infinity): boolean {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max);
}

function requireText(record: Record<string, unknown>, fields: readonly string[], path: string, errors: string[]): void {
  for (const field of fields) {
    if (!isText(record[field])) errors.push(`${path}.${field} must be non-empty text`);
  }
}

function validateEntries(entries: unknown[], path: string, errors: string[]): void {
  const tuples = new Set<string>();
  const aliases = new Map<string, string>();
  entries.forEach((entry, index) => {
    const at = `${path}.entries[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${at} must be an object`);
      return;
    }
    requireText(entry, ['modelFamily', 'modelVersion', 'canonicalModelId', 'effort', 'harness'], at, errors);
    const { provider, canonicalModelId, modelFamily, modelVersion, effort, harness, costBasis, costUsdPerTask } = entry;
    if (typeof provider !== 'string' || !providerDescriptor(provider)) errors.push(`${at}.provider is unknown`);
    if (typeof entry.isDefaultEffort !== 'boolean') errors.push(`${at}.isDefaultEffort must be a boolean`);
    if (typeof entry.notes !== 'string') errors.push(`${at}.notes must be text`);
    if (!isHttpsUrl(entry.sourceUrl)) errors.push(`${at}.sourceUrl must be an HTTPS URL`);
    if (!nullableNumberInRange(entry.successRatePct, 100)) errors.push(`${at}.successRatePct must be null or a finite percentage in [0, 100]`);
    if (!nullableNumberInRange(entry.uncertaintyPct)) errors.push(`${at}.uncertaintyPct must be null or a finite non-negative number`);
    if (!nullableNumberInRange(costUsdPerTask)) errors.push(`${at}.costUsdPerTask must be null or a finite non-negative number`);
    if (costUsdPerTask === null ? costBasis !== 'unavailable' : costBasis !== 'measured-api-equivalent' && costBasis !== 'estimated-api-equivalent') {
      errors.push(`${at}.costBasis must agree with the availability of costUsdPerTask`);
    }

    const canonical = typeof canonicalModelId === 'string' ? parseStructuredModelIdentity(canonicalModelId) : null;
    if (!canonical || canonical.embeddedEffort || BARE_CLAUDE_ALIAS.test(canonical.modelBase)
      || canonical.family !== modelFamily || [canonical.version, canonical.qualifier].filter(Boolean).join('-') !== modelVersion) {
      errors.push(`${at}.canonicalModelId must agree with modelFamily and modelVersion`);
    }

    const tuple = JSON.stringify([provider, canonical?.modelBase, effort, harness]);
    if (tuples.has(tuple)) errors.push(`${at} duplicates a provider/model/effort/harness tuple`);
    tuples.add(tuple);

    if (!isList(entry.aliases)) {
      errors.push(`${at}.aliases must be an array`);
      return;
    }
    const seen = new Set<string>();
    for (const alias of entry.aliases) {
      const identity = typeof alias === 'string' ? parseStructuredModelIdentity(alias) : null;
      if (!identity || BARE_CLAUDE_ALIAS.test(identity.modelBase) || (identity.embeddedEffort && identity.embeddedEffort !== effort)) {
        errors.push(`${at}.aliases contains an invalid model alias`);
      }
      if (typeof alias === 'string') {
        const spelling = alias.toLowerCase();
        if (seen.has(spelling)) errors.push(`${at}.aliases contains a duplicate alias`);
        seen.add(spelling);
      }
    }
    if (!canonical || typeof canonicalModelId !== 'string') return;
    for (const alias of [canonicalModelId, ...entry.aliases]) {
      const identity = typeof alias === 'string' ? parseStructuredModelIdentity(alias) : null;
      if (!identity) continue;
      const key = JSON.stringify([provider, effort, identity.modelBase]);
      const previous = aliases.get(key);
      if (previous !== undefined && previous !== canonical.modelBase) errors.push(`${at} has a conflicting alias: ${alias}`);
      aliases.set(key, canonical.modelBase);
    }
  });
}

/** The offline maintainer CLI checks the same schema before writing canonical JSON. */
export function validateBenchmarkCatalog(raw: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(raw)) return { ok: false, errors: ['Catalog must be an object'] };
  if (raw.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  requireText(raw, ['catalogRevision'], 'catalog', errors);
  if (!isIsoDate(raw.asOf)) errors.push('asOf must be an ISO date (YYYY-MM-DD)');
  if (!isList(raw.benchmarks) || !raw.benchmarks.length) {
    return { ok: false, errors: [...errors, 'benchmarks must be a non-empty array'] };
  }
  const ids = new Set<unknown>();
  raw.benchmarks.forEach((benchmark, index) => {
    const path = `benchmarks[${index}]`;
    if (!isRecord(benchmark)) {
      errors.push(`${path} must be an object`);
      return;
    }
    requireText(benchmark, ['id', 'name', 'version', 'metric', 'metricLabel', 'harnessSummary', 'costDenominator', 'costMethodology', 'attribution'], path, errors);
    if (ids.has(benchmark.id)) errors.push(`${path}.id must be unique`);
    ids.add(benchmark.id);
    if (benchmark.metricUnit !== 'percent') errors.push(`${path}.metricUnit must be percent`);
    if (benchmark.costCurrency !== 'USD') errors.push(`${path}.costCurrency must be USD`);
    if (typeof benchmark.taskCount !== 'number' || !Number.isSafeInteger(benchmark.taskCount) || benchmark.taskCount < 1) {
      errors.push(`${path}.taskCount must be a positive integer`);
    }
    if (!isIsoDate(benchmark.snapshotDate)) errors.push(`${path}.snapshotDate must be an ISO date (YYYY-MM-DD)`);
    if (!isList(benchmark.sources) || !benchmark.sources.length) {
      errors.push(`${path}.sources must be a non-empty array`);
    } else {
      benchmark.sources.forEach((source, index) => {
        if (!isRecord(source) || !isText(source.label) || !isHttpsUrl(source.url)) {
          errors.push(`${path}.sources[${index}] must have a label and an HTTPS URL`);
        }
      });
    }
    if (isList(benchmark.entries)) validateEntries(benchmark.entries, path, errors);
    else errors.push(`${path}.entries must be an array`);
  });
  return errors.length ? { ok: false, errors } : { ok: true, catalog: raw as unknown as BenchmarkCatalog };
}

const bundled = validateBenchmarkCatalog(bundledCatalog);
if (bundled.ok === false) throw new Error(`Invalid bundled helper benchmark catalog: ${bundled.errors.join('; ')}`);
export const BUNDLED_BENCHMARK_CATALOG: BenchmarkCatalog = bundled.catalog;

export interface BenchmarkMatchInput {
  provider: string;
  model: string | null;
  resolvedId?: string | null;
  effort: string | null;
}

type UnbenchmarkedReason = 'no_effective_model' | 'unknown_provider' | 'model_not_in_benchmark' | 'effort_not_benchmarked' | 'ambiguous_match';
type MissingObservation = 'missing_metric' | 'missing_cost';
type MatchKind = 'exact' | 'alias' | 'effort-default';
type PlottableEntry = BenchmarkEntry & { readonly costUsdPerTask: number; readonly successRatePct: number };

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
