/**
 * What the benchmark chart needs to tune presets (#6238): which preset runs
 * each benchmarked result, and which selected difficulties have a better option
 * the person could pick. Pure: it only reads the loaded presets and catalog.
 */

import { isEffortValue } from '../../../shared/agent-helpers';
import {
  benchmarkEntryKey, isPlottableEntry, matchPresetBenchmark, parseStructuredModelIdentity,
  type BenchmarkDataset, type BenchmarkEntry, type ParetoView, type PlottableEntry,
} from '../../../shared/helper-benchmarks';
import { isPresetModel, type AutoLevel, type PresetCell, type ProviderRoutingView } from '../../../shared/helper-routing';
import { providerDescriptor } from '../../../shared/providers/descriptors';

const CLI_DEFAULT_MODEL = 'default';

/** Lower is preferred when several listed ids run the same result. An id that names its version keeps running what was measured. */
function idRank(provider: string, model: string, effort: string | null, benchmark: BenchmarkDataset): number {
  if (model === CLI_DEFAULT_MODEL) return 3;
  if (/\[[^\]]*\]$/.test(model)) return 2;
  return matchPresetBenchmark({ provider, model, effort }, benchmark).entry ? 0 : 1;
}

/**
 * The preset that runs each benchmarked result, by result key. It follows
 * Auto-optimize's rules for choosing an id (`liveChoices` in
 * helper-benchmarks.ts), but also takes a fallback list, as the preset selects do.
 */
export function assignableCells(provider: string, view: ProviderRoutingView, benchmark: BenchmarkDataset): Map<string, PresetCell> {
  const ranked = new Map<string, { cell: PresetCell; rank: number }>();
  const routing = providerDescriptor(provider)?.helperRouting;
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
      const rank = idRank(provider, id, effort, benchmark);
      const previous = ranked.get(key);
      if (!previous || rank < previous.rank) ranked.set(key, { cell: { model: id, effort }, rank });
    }
  }
  return new Map([...ranked].map(([key, { cell }]): [string, PresetCell] => [key, cell]));
}

export interface SuboptimalChoice {
  provider: string;
  /** The difficulties that use `entry`, in order. */
  tiers: AutoLevel[];
  entry: PlottableEntry;
  /** `dominated`: `better` costs no more and scores no less. `out-of-order`: an easier difficulty scores higher. */
  kind: 'dominated' | 'out-of-order';
  better: PlottableEntry;
  /** For `out-of-order`, the easier difficulty that uses `better`. */
  betterTier?: AutoLevel;
}

/** Results measured differently can't be ranked against each other. */
const measureKey = ({ harness, costBasis }: BenchmarkEntry) => JSON.stringify([harness, costBasis]);

/**
 * Selected difficulties with a better option on the same CLI. An option counts
 * only when another difficulty uses it or its CLI's live list has it. A
 * fallback list may be out of date, so it can't back a claim that something
 * better is available. `offered` is each provider's {@link assignableCells}.
 */
export function suboptimalChoices(
  view: ParetoView, benchmark: BenchmarkDataset,
  providers: ReadonlyArray<readonly [string, ProviderRoutingView]>, offered: ReadonlyMap<string, ReadonlyMap<string, PresetCell>>,
): SuboptimalChoice[] {
  const live = new Set(providers.filter(([, item]) => item.autoEligible && item.choices.source === 'live').map(([provider]) => provider));
  return view.providers.flatMap(({ provider, points }) => {
    const selected = points.flatMap(({ tier, match }) => (match.plottable ? [{ tier, entry: match.entry }] : []));
    const pickable = new Set([...(live.has(provider) ? offered.get(provider)?.keys() ?? [] : []), ...selected.map(({ entry }) => benchmarkEntryKey(entry))]);
    const options = benchmark.entries.filter(isPlottableEntry).filter((entry) => pickable.has(benchmarkEntryKey(entry)));
    const found = new Map<string, SuboptimalChoice>();
    const add = (tier: AutoLevel, choice: Omit<SuboptimalChoice, 'provider' | 'tiers'>) => {
      const key = benchmarkEntryKey(choice.entry);
      const known = found.get(key);
      if (known) known.tiers.push(tier);
      else found.set(key, { provider, tiers: [tier], ...choice });
    };
    /** The highest score so far among results measured the same way. */
    const bestBy = new Map<string, (typeof selected)[number]>();
    for (const point of selected) {
      const { tier, entry } = point;
      const measure = measureKey(entry);
      const best = bestBy.get(measure);
      const [better] = options.filter((other) => measureKey(other) === measure
        && other.costUsdPerTask <= entry.costUsdPerTask && other.successRatePct >= entry.successRatePct
        && (other.costUsdPerTask < entry.costUsdPerTask || other.successRatePct > entry.successRatePct))
        .sort((a, b) => b.successRatePct - a.successRatePct || a.costUsdPerTask - b.costUsdPerTask);
      if (better) add(tier, { entry, kind: 'dominated', better });
      else if (best && best.entry.successRatePct > entry.successRatePct) {
        add(tier, { entry, kind: 'out-of-order', better: best.entry, betterTier: best.tier });
      }
      if (!best || entry.successRatePct > best.entry.successRatePct) bestBy.set(measure, point);
    }
    return [...found.values()];
  });
}
