/** How the helper chart puts a benchmark point into words: its name, cost, success, where the numbers come from and what to be careful about. */
import type { BenchmarkEntry, BenchmarkMatchResult, LandscapePoint, ParetoPoint, ParetoView } from '../../../shared/helper-benchmarks';
import type { AutoLevel } from '../../../shared/helper-routing';
import { providerName } from './helper-auto-pick';

export type PointReference = Pick<ParetoPoint, 'provider' | 'tier'>;

export const TIERS: Record<AutoLevel, string> = {
  minimum: 'Minimum', easy: 'Easy', medium: 'Medium', hard: 'Hard', maximum: 'Maximum',
};

export const UNAVAILABLE = 'Unavailable';
export const regressionWarning = (metricLabel: string) => `Higher cost; no measured ${metricLabel.toLowerCase()} gain`;
export const number = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 5 });
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 5 });

export function formatCost(value: number | null | undefined): string {
  if (value == null) return UNAVAILABLE;
  return value > 0 && value < 0.00001 ? `$${value.toExponential(2)}` : dollars.format(value);
}

/**
 * A cost on the chart's axis. A log axis puts ticks at arbitrary values, so they
 * are rounded: cents from $0.10 up, two significant digits below it.
 */
export function formatAxisCost(value: number): string {
  if (value <= 0) return '$0';
  if (value < 0.00001) return `$${value.toExponential(1)}`;
  if (value >= 100) return `$${Math.round(value).toLocaleString('en-US')}`;
  return value >= 0.1 ? `$${value.toFixed(2)}` : `$${Number(value.toPrecision(2))}`;
}

export function formatSuccess(entry: BenchmarkMatchResult['entry']): string {
  if (entry?.successRatePct == null) return UNAVAILABLE;
  const uncertainty = entry.uncertaintyPct == null ? '' : ` ± ${number.format(entry.uncertaintyPct)} pp`;
  return `${number.format(entry.successRatePct)}%${uncertainty}`;
}

const MATCH_KIND = { exact: 'Exact', alias: 'Alias', 'effort-default': 'Documented effort default' };
const MISSING_REASON = {
  no_effective_model: 'No effective model is available for this tier',
  unknown_provider: 'This provider has no supported benchmark identity',
  model_not_in_benchmark: 'The effective model has no match in this benchmark',
  effort_not_benchmarked: 'The effective effort has no match in this benchmark',
  ambiguous_match: 'The model or effort matches more than one possible observation',
  missing_cost: 'Approximate cost is unavailable',
};
export const COST_BASIS = {
  'measured-api-equivalent': 'Measured API-equivalent cost',
  'estimated-api-equivalent': 'Estimated API-equivalent cost',
  unavailable: UNAVAILABLE,
};

function missingObservation(reason: 'missing_metric' | 'missing_cost', metricLabel: string): string {
  return reason === 'missing_metric' ? `Measured ${metricLabel.toLowerCase()} is unavailable` : MISSING_REASON[reason];
}

export function provenance(match: BenchmarkMatchResult, metricLabel: string, reason?: string): string {
  if (reason) return `Unbenchmarked · ${reason}`;
  if (match.kind === 'unbenchmarked') return `Unbenchmarked · ${MISSING_REASON[match.reason]}`;
  const kind = MATCH_KIND[match.kind];
  return 'unplottableReason' in match ? `${kind} · ${missingObservation(match.unplottableReason, metricLabel)}` : kind;
}

export function coverageText({ plottable, total, exact, alias, effortDefault, unbenchmarked }: ParetoView['providers'][number]['coverage']): string {
  return `Coverage: ${plottable}/${total} tiers · ${exact} exact · ${alias} alias · ${effortDefault} documented default · ${unbenchmarked} unbenchmarked`;
}

export function pointKey({ provider, tier }: PointReference): string {
  return `${provider}/${tier}`;
}

export function pointName({ provider, tier }: PointReference): string {
  return `${providerName(provider)} ${TIERS[tier]}`;
}

export function pointWarnings(point: ParetoPoint, view: ParetoView, metricLabel: string): string[] {
  const series = view.providers.find(({ provider }) => provider === point.provider);
  const regressions = (series?.segments ?? []).filter(({ to, regression }) => regression && to.tier === point.tier)
    .map(({ from, to }) => `${regressionWarning(metricLabel)} (${TIERS[from.tier]} → ${TIERS[to.tier]}).`);
  const dominations = view.dominations.filter(({ dominated }) => pointKey(dominated) === pointKey(point))
    .map(({ dominating, sameProvider }) =>
      `Strictly dominated on ${metricLabel.toLowerCase()} and cost by ${pointName(dominating)} (${sameProvider ? 'same provider' : 'cross-provider'}).`);
  return [...regressions, ...dominations];
}

export const choiceName = (model: string, effort: string | null) => `${model} · ${effort ?? 'CLI default effort'}`;
export const entryName = ({ canonicalModelId, effort }: BenchmarkEntry) => choiceName(canonicalModelId, effort);

export function standingText({ standing, betterOption }: LandscapePoint, metricLabel: string): string {
  const metric = metricLabel.toLowerCase();
  const better = betterOption ? entryName(betterOption) : 'another result';
  switch (standing) {
    case 'frontier': return 'On the Pareto frontier';
    case 'dominated': return `Dominated by ${better}`;
    case 'flat': return `Costs more than ${better} for the same ${metric}`;
    case 'backward-bending': return `Costs more than ${better} for a lower ${metric}`;
    case 'incomplete': return `No known ${metric} or cost`;
  }
}

export function availabilityText({ available }: LandscapePoint): string {
  return available === null ? 'Model list not checked' : available ? 'In the CLI’s model list' : 'Not in the CLI’s model list';
}
