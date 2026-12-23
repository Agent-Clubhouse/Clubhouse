import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import {
  AUTO_LEVEL_FOLLOWS, AUTO_LEVELS, isAutoBoundLevel, isLastResortProvider,
  type AutoLevel, type PresetCell, type PresetCellView, type PresetChoice, type ProviderRoutingView,
} from '../../../shared/helper-routing';
import {
  assignableCells, autoOptimizePreview, benchmarkEntryKey, buildBenchmarkLandscape, buildParetoView, BUNDLED_BENCHMARK_CATALOG,
  computeAutoOptimizeProposal, isPlottableEntry, tierComparisons,
  type AutoOptimizeChange, type AutoOptimizeIneligibleReason, type AutoOptimizeProposal,
  type BenchmarkCatalog, type BenchmarkDataset, type BenchmarkEntry, type BenchmarkMatchResult,
  type LandscapePoint, type ParetoCellInput, type ParetoPoint, type ParetoProviderInput, type ParetoView, type ProviderLandscape,
} from '../../../shared/helper-benchmarks';
import { BUILTIN_PROVIDER_IDS, providerDescriptor } from '../../../shared/providers/descriptors';
import { Button } from '../../components/Button';
import { TabList, tabPanelProps } from '../../components/TabList';
import { orderedProviders, providerName, type Eligible } from './helper-auto-pick';
import { suboptimalChoices, type SuboptimalChoice } from './helper-chart-tuning';
import { settingsHelp, settingsInput } from './SettingsLayout';

interface HelperParetoChartProps {
  providers: ReadonlyArray<[string, ProviderRoutingView]>;
  catalog?: BenchmarkCatalog;
  preview?: Readonly<Record<string, Partial<Record<AutoLevel, PresetCell | null>>>>;
  pendingLabel?: string | null;
  remoteHostName?: string;
  canJumpToPreset?: boolean;
  onJumpToPreset?: (provider: string, tier: AutoLevel) => void;
  copilotAuto?: boolean;
  /** The selected dataset, for a page that needs it too. Unset, the chart keeps its own selection. */
  benchmarkId?: string;
  onBenchmarkChange?: (id: string) => void;
  /** The CLI being tuned, for a page that needs it too. Used with `onFocusProviderChange`; without that the chart keeps its own. */
  focusProvider?: string;
  onFocusProviderChange?: (provider: string | undefined) => void;
  /** Saves one preset picked on the chart, and says whether it was saved. Unset, the chart only shows results. */
  onAssignPreset?: (provider: string, tier: AutoLevel, cell: PresetCell) => Promise<boolean>;
  /** Something is being saved, so picking on the chart waits. */
  assignDisabled?: boolean;
  /** Opens the Auto-optimize review. Unset when it has nothing to suggest. */
  onPreviewOptimize?: () => void;
}

type JumpToPreset = NonNullable<HelperParetoChartProps['onJumpToPreset']>;
type PointReference = Pick<ParetoPoint, 'provider' | 'tier'>;

const TIERS: Record<AutoLevel, string> = {
  minimum: 'Minimum', easy: 'Easy', medium: 'Medium', hard: 'Hard', maximum: 'Maximum',
};
const PROVIDER_STYLES = [
  { shape: 'circle', color: 'text-ctp-peach' },
  { shape: 'square', color: 'text-ctp-green' },
  { shape: 'triangle', color: 'text-ctp-mauve' },
  { shape: 'diamond', color: 'text-ctp-blue' },
] as const;
const FALLBACK_PROVIDER_STYLE = { shape: 'circle', color: 'text-ctp-overlay1' } as const;
type MarkerShape = (typeof PROVIDER_STYLES)[number]['shape'];

function providerStyle(provider: string) {
  const index = BUILTIN_PROVIDER_IDS.findIndex((id) => id === provider);
  return PROVIDER_STYLES[index] ?? FALLBACK_PROVIDER_STYLE;
}

const MISSING_BUILTIN: PresetCell = { model: '', effort: null };

function projectPreset(cell: PresetCell | null | undefined): PresetCell | null {
  if (typeof cell?.model !== 'string' || (cell.effort !== null && typeof cell.effort !== 'string')) return null;
  return { model: cell.model, effort: cell.effort };
}

function isBuiltinAvailable(provider: string, builtin: PresetCell | null, choices?: Eligible['choices']): boolean {
  if (!builtin) return false;
  if (choices?.source !== 'live') return true;
  const { models } = choices;
  const hasEffortMetadata = models.some(({ efforts }) => efforts.length > 0);
  const permitsEffort = ({ efforts }: PresetChoice) => builtin.effort === null || !hasEffortMetadata || efforts.includes(builtin.effort);
  const listed = models.find(({ id }) => id === builtin.model);
  if (listed || !providerDescriptor(provider)?.acceptsModelFamilyAliases) return !!listed && permitsEffort(listed);

  const base = builtin.model.replace(/\[1m\]$/i, '').toLowerCase();
  // Claude accepts its family aliases even when the catalog has no entry to verify their effort.
  if (/^(opus|sonnet|haiku|fable)$/.test(base)) return true;
  const resolved = models.find(({ id, resolvedId }) => id.toLowerCase() === base
    || (typeof resolvedId === 'string' && resolvedId.toLowerCase() === base));
  return !!resolved && permitsEffort(resolved);
}

function benchmarkInput(provider: string, view: ProviderRoutingView): ParetoProviderInput {
  const choices = view.autoEligible ? view.choices : undefined;
  const projectCell = (tier: AutoLevel): ParetoCellInput => {
    const cell: PresetCellView | undefined = view.cells?.[tier];
    const follows = isAutoBoundLevel(tier) && cell?.follows === AUTO_LEVEL_FOLLOWS[tier] ? cell.follows : undefined;
    const builtin = projectPreset(cell?.builtin);
    return {
      effective: projectPreset(cell?.effective), custom: projectPreset(cell?.custom), builtin: builtin ?? MISSING_BUILTIN,
      state: cell?.state ?? 'valid', follows, builtinAvailable: isBuiltinAvailable(provider, builtin, choices),
    };
  };
  const cells: Record<AutoLevel, ParetoCellInput> = {
    minimum: projectCell('minimum'), easy: projectCell('easy'), medium: projectCell('medium'),
    hard: projectCell('hard'), maximum: projectCell('maximum'),
  };
  const resolvedIds = Object.fromEntries((choices?.models ?? [])
    .filter(({ resolvedId }) => typeof resolvedId === 'string').map(({ id, resolvedId }) => [id, resolvedId]));
  return { provider, cells, resolvedIds };
}

const UNAVAILABLE = 'Unavailable';
const regressionWarning = (metricLabel: string) => `Higher cost; no measured ${metricLabel.toLowerCase()} gain`;
const number = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 5 });
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 5 });

function formatCost(value: number | null | undefined): string {
  if (value == null) return UNAVAILABLE;
  return value > 0 && value < 0.00001 ? `$${value.toExponential(2)}` : dollars.format(value);
}

function formatSuccess(entry: BenchmarkMatchResult['entry']): string {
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
const COST_BASIS = {
  'measured-api-equivalent': 'Measured API-equivalent cost',
  'estimated-api-equivalent': 'Estimated API-equivalent cost',
  unavailable: UNAVAILABLE,
};

function missingObservation(reason: 'missing_metric' | 'missing_cost', metricLabel: string): string {
  return reason === 'missing_metric' ? `Measured ${metricLabel.toLowerCase()} is unavailable` : MISSING_REASON[reason];
}

function provenance(match: BenchmarkMatchResult, metricLabel: string, reason?: string): string {
  if (reason) return `Unbenchmarked · ${reason}`;
  if (match.kind === 'unbenchmarked') return `Unbenchmarked · ${MISSING_REASON[match.reason]}`;
  const kind = MATCH_KIND[match.kind];
  return 'unplottableReason' in match ? `${kind} · ${missingObservation(match.unplottableReason, metricLabel)}` : kind;
}

function coverageText({ plottable, total, exact, alias, effortDefault, unbenchmarked }: ParetoView['providers'][number]['coverage']): string {
  return `Coverage: ${plottable}/${total} tiers · ${exact} exact · ${alias} alias · ${effortDefault} documented default · ${unbenchmarked} unbenchmarked`;
}

function pointKey({ provider, tier }: PointReference): string {
  return `${provider}/${tier}`;
}

function pointName({ provider, tier }: PointReference): string {
  return `${providerName(provider)} ${TIERS[tier]}`;
}

function pointWarnings(point: ParetoPoint, view: ParetoView, metricLabel: string): string[] {
  const series = view.providers.find(({ provider }) => provider === point.provider);
  const regressions = (series?.segments ?? []).filter(({ to, regression }) => regression && to.tier === point.tier)
    .map(({ from, to }) => `${regressionWarning(metricLabel)} (${TIERS[from.tier]} → ${TIERS[to.tier]}).`);
  const dominations = view.dominations.filter(({ dominated }) => pointKey(dominated) === pointKey(point))
    .map(({ dominating, sameProvider }) =>
      `Strictly dominated on ${metricLabel.toLowerCase()} and cost by ${pointName(dominating)} (${sameProvider ? 'same provider' : 'cross-provider'}).`);
  return [...regressions, ...dominations];
}

/** Shared by the two preset editors. Called only by their jump actions. */
export function focusHelperPreset(control: HTMLElement | null, row = control): void {
  if (!control) return;
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  row?.scrollIntoView?.({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' });
  control.focus({ preventScroll: true });
}

function ProviderMarker({ shape, hollow = false }: { shape: MarkerShape; hollow?: boolean }) {
  const paint = hollow ? { fill: 'none', stroke: 'currentColor', strokeWidth: 1.6 } : { fill: 'currentColor' };
  switch (shape) {
    case 'circle': return <circle r="4.5" {...paint} />;
    case 'square': return <rect x="-4.5" y="-4.5" width="9" height="9" {...paint} />;
    case 'triangle': return <path d="M0 -6 L5.6 4 L-5.6 4Z" {...paint} />;
    case 'diamond': return <path d="M0 -6 L6 0 L0 6 L-6 0Z" {...paint} />;
  }
}

const choiceName = (model: string, effort: string | null) => `${model} · ${effort ?? 'CLI default effort'}`;
const entryName = ({ canonicalModelId, effort }: BenchmarkEntry) => choiceName(canonicalModelId, effort);

function standingText({ standing, betterOption }: LandscapePoint, metricLabel: string): string {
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

function availabilityText({ available }: LandscapePoint): string {
  return available === null ? 'Model list not checked' : available ? 'In the CLI’s model list' : 'Not in the CLI’s model list';
}

/** Which tiers run each observation, by observation key. */
function tierUses(view: ParetoView, include: (point: ParetoPoint) => boolean = () => true): Map<string, AutoLevel[]> {
  const uses = new Map<string, AutoLevel[]>();
  for (const { points } of view.providers) {
    for (const point of points) {
      if (!point.match.entry || !include(point)) continue;
      const key = benchmarkEntryKey(point.match.entry);
      uses.set(key, [...(uses.get(key) ?? []), point.tier]);
    }
  }
  return uses;
}

const LEFT = 62;
const RIGHT = 565;
const TOP = 16;
const BOTTOM = 211;

interface PlacedLabel { x: number; y: number; anchor: 'start' | 'middle' | 'end'; text: string }

/** Puts each label above its mark, or in the nearest free row when that would cover another label. */
function placeLabels(items: ReadonlyArray<{ x: number; y: number; text: string }>): PlacedLabel[] {
  const boxes: Array<{ left: number; right: number; y: number }> = [];
  return items.map(({ x, y, text }) => {
    const width = text.length * 5.8;
    const anchor = x + width / 2 > RIGHT + 30 ? 'end' : x - width / 2 < LEFT ? 'start' : 'middle';
    const left = anchor === 'end' ? x - width : anchor === 'start' ? x : x - width / 2;
    const rows = [y - 13, y + 21, y - 25, y + 33, y - 37, y + 45].filter((row) => row > 8 && row < BOTTOM);
    const free = rows.find((row) => boxes.every((box) => Math.abs(box.y - row) >= 11 || left > box.right + 4 || left + width < box.left - 4));
    const row = free ?? rows[0] ?? y - 13;
    boxes.push({ left, right: left + width, y: row });
    return { x, y: row, anchor, text };
  });
}

function pointCoordinates(point: ParetoPoint, x: (cost: number) => number) {
  if (!point.match.plottable) return null;
  const { costUsdPerTask, successRatePct } = point.match.entry;
  return { x: x(costUsdPerTask), y: BOTTOM - successRatePct / 100 * (BOTTOM - TOP) };
}

function Plot({
  view, currentView, detailed, landscape, landscapeKey, landscapePressed, landscapeAction, landscapeUse, costDomain, metricLabel, logarithmic, activeTier, inspected,
  onPointFocus, onInspect, onDismiss, onLandscapeHover, onLandscapeFocus, onLandscapeActivate, onLandscapeDismiss,
}: {
  view: ParetoView;
  /** What presets use now, while `view` shows a preview. */
  currentView?: ParetoView;
  /** One CLI's results, with its difficulties as labels. Every result is a control, so the difficulties aren't. */
  detailed: boolean;
  landscape: readonly ProviderLandscape[];
  landscapeKey?: string;
  landscapePressed: (point: LandscapePoint) => boolean;
  /** What activating a result does. Null when it only shows details. */
  landscapeAction: (point: LandscapePoint) => { text: string; disabled: boolean } | null;
  landscapeUse: (point: LandscapePoint) => string | null;
  costDomain: { min: number; max: number };
  metricLabel: string;
  logarithmic: boolean;
  activeTier?: AutoLevel;
  inspected?: ParetoPoint;
  onPointFocus: (tier: AutoLevel) => void;
  onInspect: (point: ParetoPoint) => void;
  onDismiss: () => void;
  onLandscapeHover: (key: string | undefined) => void;
  onLandscapeFocus: (key: string | undefined) => void;
  onLandscapeActivate: (point: LandscapePoint) => void;
  onLandscapeDismiss: () => void;
}) {
  const [rovingKey, setRovingKey] = useState<string>();
  const [landscapeRovingKey, setLandscapeRovingKey] = useState<string>();
  const controls = useRef(new Map<string, SVGGElement>());
  const landscapeControls = useRef(new Map<string, SVGGElement>());
  const seriesPoints = view.providers.map(({ points }) => points.filter(({ plottable }) => plottable));
  const points = seriesPoints.flat();
  const landscapeSeries = landscape.map((series) => series.points.filter(({ entry }) => isPlottableEntry(entry)));
  const landscapePoints = landscapeSeries.flat();
  const noTiers = !points.length && (
    <p className={settingsHelp}>
      No visible tiers have both a measured {metricLabel.toLowerCase()} and a known cost. Show data to review individual tiers.
    </p>
  );
  if (!points.length && !landscapePoints.length) {
    return <div role="region" aria-label="Helper preset Pareto plot" className="rounded-md border border-surface-1 bg-surface-0/30 px-3 py-6 text-center">{noTiers}</div>;
  }

  const tabStop = points.find((point) => pointKey(point) === rovingKey) ?? points[0];
  const landscapeTabStop = landscapePoints.find(({ key }) => key === landscapeRovingKey) ?? landscapePoints[0];
  const { min, max } = costDomain;
  const low = logarithmic ? Math.log10(min) - (min === max ? 0.5 : 0) : 0;
  const high = logarithmic ? Math.log10(max) + (min === max ? 0.5 : 0) : max || 1;
  const x = (cost: number) => LEFT + ((logarithmic ? Math.log10(cost) : cost) - low) / (high - low) * (RIGHT - LEFT);
  const y = (pct: number) => BOTTOM - pct / 100 * (BOTTOM - TOP);
  const ticks = Array.from({ length: 5 }, (_, index) => {
    const scaled = low + (high - low) * index / 4;
    return { x: LEFT + (RIGHT - LEFT) * index / 4, cost: logarithmic ? 10 ** scaled : scaled };
  });

  const handleKey = (event: KeyboardEvent<SVGGElement>, point: ParetoPoint, providerIndex: number) => {
    let next: ParetoPoint | undefined;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight': {
        const series = seriesPoints[providerIndex];
        next = series[series.indexOf(point) + (event.key === 'ArrowLeft' ? -1 : 1)];
        break;
      }
      case 'ArrowUp':
      case 'ArrowDown': {
        const direction = event.key === 'ArrowUp' ? -1 : 1;
        const tierIndex = AUTO_LEVELS.indexOf(point.tier);
        for (let index = providerIndex + direction; index >= 0 && index < seriesPoints.length; index += direction) {
          const distance = (other: ParetoPoint) => Math.abs(AUTO_LEVELS.indexOf(other.tier) - tierIndex);
          next = [...seriesPoints[index]].sort((a, b) => distance(a) - distance(b))[0];
          if (next) break;
        }
        break;
      }
      case 'Enter':
      case ' ':
        onInspect(point);
        break;
      case 'Escape':
        onDismiss();
        break;
      default: return;
    }
    event.preventDefault();
    if (next) controls.current.get(pointKey(next))?.focus();
  };

  const handleLandscapeKey = (event: KeyboardEvent<SVGGElement>, point: LandscapePoint, seriesIndex: number) => {
    let next: LandscapePoint | undefined;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight': {
        const series = landscapeSeries[seriesIndex];
        next = series[series.indexOf(point) + (event.key === 'ArrowLeft' ? -1 : 1)];
        break;
      }
      case 'ArrowUp':
      case 'ArrowDown': {
        const direction = event.key === 'ArrowUp' ? -1 : 1;
        const distance = (other: LandscapePoint) => Math.abs(x(other.entry.costUsdPerTask ?? 0) - x(point.entry.costUsdPerTask ?? 0));
        for (let index = seriesIndex + direction; index >= 0 && index < landscapeSeries.length; index += direction) {
          next = [...landscapeSeries[index]].sort((a, b) => distance(a) - distance(b))[0];
          if (next) break;
        }
        break;
      }
      case 'Enter':
      case ' ':
        onLandscapeActivate(point);
        break;
      case 'Escape':
        onLandscapeDismiss();
        break;
      default: return;
    }
    event.preventDefault();
    if (next) landscapeControls.current.get(next.key)?.focus();
  };
  const previewed = new Set<string>(currentView ? view.providers.filter((series) => series.points.some(({ pending }) => pending)).map(({ provider }) => provider) : []);

  // Difficulties that share a result share its label.
  const labels = !detailed ? [] : placeLabels(view.providers.flatMap(({ coincidentGroups }, index) => seriesPoints[index].flatMap((point) => {
    const coordinates = pointCoordinates(point, x);
    const tiers = coincidentGroups.find((group) => group.tiers.includes(point.tier))?.tiers ?? [point.tier];
    return coordinates && tiers[0] === point.tier ? [{ ...coordinates, text: tiers.map((level) => TIERS[level]).join(', ') }] : [];
  })));

  return (
    <div role="region" aria-label="Helper preset Pareto plot" className="rounded-md border border-surface-1 bg-surface-0/30 p-2">
      {noTiers}
      <p className="sr-only">
        {detailed ? 'Each mark is a benchmarked model and effort. Use Left and Right to move by cost, Enter or Space to select, and Escape to dismiss.'
          : 'Each mark is a selected difficulty. Use Left and Right to move along a provider, Up and Down to change provider, Enter or Space to inspect, and Escape to dismiss.'}
      </p>
      <svg viewBox="0 0 600 260" className="w-full h-auto select-none">
        <g aria-hidden="true" className="text-ctp-subtext0" fill="currentColor" fontSize="11">
          {[0, 25, 50, 75, 100].map((pct) => (
            <g key={pct}>
              <line x1={LEFT} y1={y(pct)} x2={RIGHT} y2={y(pct)} stroke="currentColor" strokeOpacity={pct === 0 ? 0.55 : 0.24} />
              <text x={LEFT - 8} y={y(pct) + 4} textAnchor="end">{pct}%</text>
            </g>
          ))}
          {ticks.map((tick) => (
            <g key={tick.x}>
              <line x1={tick.x} y1={TOP} x2={tick.x} y2={BOTTOM + 4} stroke="currentColor" strokeOpacity={0.24} />
              <text x={tick.x} y={BOTTOM + 19} textAnchor="middle">{formatCost(tick.cost)}</text>
            </g>
          ))}
          <text x="14" y={(TOP + BOTTOM) / 2} textAnchor="middle" transform={`rotate(-90 14 ${(TOP + BOTTOM) / 2})`}>{metricLabel}</text>
          <text x={(LEFT + RIGHT) / 2} y="251" textAnchor="middle">Approximate USD / task ({logarithmic ? 'log' : 'linear'})</text>
        </g>
        {landscape.map(({ provider, frontier }) => frontier.length > 1 && (
          <polyline
            key={provider} data-testid="helper-pareto-frontier" data-provider={provider} aria-hidden="true"
            points={frontier.map(({ costUsdPerTask, successRatePct }) => `${x(costUsdPerTask)},${y(successRatePct)}`).join(' ')}
            className={providerStyle(provider).color} fill="none" stroke="currentColor" strokeOpacity="0.45" strokeWidth="1" strokeDasharray="3 4"
          />
        ))}
        {landscapeSeries.flatMap((series, seriesIndex) => series.map((point) => {
          const { key, provider, entry, standing, available } = point;
          const action = landscapeAction(point);
          const style = providerStyle(provider);
          const onFrontier = standing === 'frontier';
          const use = landscapeUse(point);
          return (
            <g
              key={key} ref={(element) => { if (element) landscapeControls.current.set(key, element); else landscapeControls.current.delete(key); }}
              role="button" tabIndex={key === landscapeTabStop?.key ? 0 : -1} aria-pressed={landscapePressed(point)}
              aria-disabled={action?.disabled || undefined}
              aria-label={`Benchmark result: ${entry.canonicalModelId}, ${entry.effort} effort, ${providerName(provider)}, ${metricLabel.toLowerCase()} ${formatSuccess(entry)}, ${formatCost(entry.costUsdPerTask)} per task. ${standingText(point, metricLabel)}.${use ? ` ${use}.` : ''}${action ? ` ${action.text}` : ''}`}
              transform={`translate(${x(entry.costUsdPerTask ?? 0)} ${y(entry.successRatePct ?? 0)})`}
              className={`group cursor-pointer focus:outline-none ${style.color}`}
              onMouseEnter={() => onLandscapeHover(key)} onMouseLeave={() => onLandscapeHover(undefined)}
              onFocus={() => { setLandscapeRovingKey(key); onLandscapeFocus(key); }} onBlur={() => onLandscapeFocus(undefined)}
              onClick={() => { landscapeControls.current.get(key)?.focus(); onLandscapeActivate(point); }}
              onKeyDown={(event) => handleLandscapeKey(event, point, seriesIndex)}
              data-testid="helper-pareto-landscape-point" data-provider={provider} data-standing={standing}
            >
              <circle r="8" fill="transparent" aria-hidden="true" />
              <g aria-hidden="true" pointerEvents="none">
                <g transform="scale(0.7)" opacity={available === false ? 0.3 : onFrontier ? 0.8 : 0.5}><ProviderMarker shape={style.shape} hollow={!onFrontier} /></g>
                <circle r={use ? 12 : 7} fill="none" stroke="currentColor" strokeWidth="1.5"
                  className={`text-ctp-text ${landscapeKey === key ? 'opacity-100' : 'opacity-0 group-focus-visible:opacity-100'}`} />
              </g>
            </g>
          );
        }))}
        {currentView?.providers.filter(({ provider }) => previewed.has(provider)).map(({ provider, points: current, segments }) => (
          <g key={provider} data-testid="helper-pareto-current-path" data-provider={provider} aria-hidden="true" pointerEvents="none"
            className={providerStyle(provider).color} opacity="0.6">
            {segments.map(({ from, to }) => {
              const start = pointCoordinates(from, x);
              const end = pointCoordinates(to, x);
              return start && end && (
                <line key={to.tier} x1={start.x} y1={start.y} x2={end.x} y2={end.y} stroke="currentColor" strokeWidth="1.8" strokeDasharray="1 4" strokeLinecap="round" />
              );
            })}
            {current.map((point) => {
              const coordinates = pointCoordinates(point, x);
              return coordinates && (
                <g key={point.tier} transform={`translate(${coordinates.x} ${coordinates.y})`}><ProviderMarker shape={providerStyle(provider).shape} hollow /></g>
              );
            })}
          </g>
        ))}
        {view.providers.flatMap(({ provider, segments }) => segments.map(({ from, to, regression, regressionReason }) => {
          const start = pointCoordinates(from, x);
          const end = pointCoordinates(to, x);
          if (!start || !end) return null;
          return (
            <line
              key={pointKey(to)} data-testid="helper-pareto-segment" data-provider={provider}
              data-from={from.tier} data-to={to.tier} data-regression={regressionReason ?? undefined}
              data-preview={previewed.has(provider) || undefined}
              x1={start.x} y1={start.y} x2={end.x} y2={end.y}
              className={regression ? 'text-ctp-yellow' : providerStyle(provider).color}
              stroke="currentColor" strokeWidth={regression || previewed.has(provider) ? 2.5 : 1.8} strokeDasharray={regression ? '5 3' : undefined}
              aria-hidden="true"
            />
          );
        }))}
        {view.providers.flatMap(({ provider, coincidentGroups }, providerIndex) => {
          const style = providerStyle(provider);
          return seriesPoints[providerIndex].map((point) => {
            const key = pointKey(point);
            const coordinates = pointCoordinates(point, x);
            if (!coordinates || !point.match.plottable) return null;
            const { costUsdPerTask, successRatePct } = point.match.entry;
            const coincident = coincidentGroups.find((group) => group.costUsdPerTask === costUsdPerTask && group.successRatePct === successRatePct);
            const count = coincident?.tiers.length ?? 1;
            const tiers = coincident?.tiers ?? [point.tier];
            const active = !!activeTier && tiers.includes(activeTier);
            const selected = inspected && pointKey(inspected) === key;
            const dominated = view.dominations.some(({ dominated }) => pointKey(dominated) === key);
            // Only the final group member draws the shared marker. Every tier owns a focusable hit area.
            const drawMarker = !coincident || coincident.tiers[count - 1] === point.tier;
            const marks = (
              <g aria-hidden="true" pointerEvents="none">
                {drawMarker && (
                  <>
                    {(active || count > 1) && <circle r="8" fill="none" stroke="currentColor" strokeWidth={active ? 2.5 : 1} />}
                    <ProviderMarker shape={style.shape} />
                    {count > 1 && !detailed && <text x="10" y="-8" fill="currentColor" fontSize="10" fontWeight="bold">×{count}</text>}
                  </>
                )}
                {dominated && <circle r="10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2 2" className="text-ctp-red" />}
                {!detailed && (
                  <circle r="12" fill="none" stroke="currentColor" strokeWidth="2"
                    className={`text-ctp-text ${selected ? 'opacity-100' : 'opacity-0 group-focus-visible:opacity-100'}`} />
                )}
              </g>
            );
            if (detailed) {
              return <g key={key} transform={`translate(${coordinates.x} ${coordinates.y})`} className={style.color} pointerEvents="none">{marks}</g>;
            }
            return (
              <g
                key={key} ref={(element) => { if (element) controls.current.set(key, element); else controls.current.delete(key); }}
                role="button" tabIndex={key === pointKey(tabStop) ? 0 : -1}
                aria-label={`${pointName(point)}, ${metricLabel.toLowerCase()} ${formatSuccess(point.match.entry)}, ${formatCost(costUsdPerTask)} per task${coincident ? `, shared by ${coincident.tiers.map((tier) => TIERS[tier]).join(', ')}` : ''}`}
                aria-pressed={!!selected}
                transform={`translate(${coordinates.x} ${coordinates.y})`}
                className={`group cursor-pointer focus:outline-none ${style.color}`}
                onMouseEnter={() => onLandscapeHover(benchmarkEntryKey(point.match.entry!))} onMouseLeave={() => onLandscapeHover(undefined)}
                onFocus={() => { setRovingKey(key); onPointFocus(point.tier); }}
                onClick={() => { controls.current.get(key)?.focus(); onInspect(point); }}
                onKeyDown={(event) => handleKey(event, point, providerIndex)}
                data-shape={style.shape}
              >
                <circle r="12" fill="transparent" aria-hidden="true" />
                {marks}
              </g>
            );
          });
        })}
        {labels.map(({ x: labelX, y: labelY, anchor, text }) => (
          <text key={text} data-testid="helper-pareto-tier-label" x={labelX} y={labelY} textAnchor={anchor} aria-hidden="true" pointerEvents="none"
            className="text-ctp-text" fill="currentColor" fontSize="10.5" fontWeight="600" stroke="rgb(var(--ctp-base))" strokeWidth="3" paintOrder="stroke">
            {text}
          </text>
        ))}
      </svg>
    </div>
  );
}

function PointModel({ point, resolvedModel }: { point: ParetoPoint; resolvedModel?: string }) {
  const show = (model: string | null, effort: string | null) => model ? `${model} · ${effort ?? 'CLI default effort'}` : UNAVAILABLE;
  return (
    <div className="break-words">
      <div>Saved: {point.savedModel ? show(point.savedModel, point.savedEffort) : 'No override'}</div>
      <div>Effective: {show(resolvedModel ? `${point.effectiveModel} (${resolvedModel})` : point.effectiveModel, point.effectiveEffort)}</div>
      {point.follows && <div>Follows {TIERS[point.follows]}</div>}
      {point.pending && <div className="text-ctp-blue">Pending preview</div>}
      {point.stale && <div className="text-ctp-yellow">Stale fallback</div>}
    </div>
  );
}

function PointWarnings({ warnings }: { warnings: readonly string[] }) {
  if (!warnings.length) return null;
  return <ul className="text-ctp-yellow">{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>;
}

type DataRow = {
  point: ParetoPoint;
  coverage: ParetoView['providers'][number]['coverage'];
  provenance: string;
  warnings: string[];
  resolvedModel?: string;
};
type SortValue = string | number | null;
const dataColumns = (metricLabel: string): ReadonlyArray<{ label: string; value: (row: DataRow) => SortValue }> => [
  { label: 'Provider', value: ({ point }) => providerName(point.provider) },
  { label: 'Tier', value: ({ point }) => AUTO_LEVELS.indexOf(point.tier) },
  { label: 'Model & Effort', value: ({ point }) => point.effectiveModel === null ? null : `${point.effectiveModel} ${point.effectiveEffort ?? ''}` },
  { label: metricLabel, value: ({ point }) => point.match.entry?.successRatePct ?? null },
  { label: 'Approx. Cost/Task', value: ({ point }) => point.match.entry?.costUsdPerTask ?? null },
  { label: 'Provenance', value: (row) => row.provenance },
  { label: 'Coverage & Warnings', value: ({ coverage }) => coverage.plottable },
];

function BenchmarkTable({ id, rows, metricLabel, caption, onInspect, jump }: {
  id: string;
  metricLabel: string;
  rows: DataRow[];
  caption: string;
  onInspect: (point: ParetoPoint, trigger: HTMLButtonElement) => void;
  jump: (point: ParetoPoint) => JumpToPreset | undefined;
}) {
  const [sort, setSort] = useState<{ column: number; descending: boolean }>();
  const columns = dataColumns(metricLabel);
  const sorted = sort ? [...rows].sort((a, b) => {
    const value = columns[sort.column].value;
    const left = value(a);
    const right = value(b);
    if (left === null || right === null) return Number(left === null) - Number(right === null);
    const comparison = typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right));
    return sort.descending ? -comparison : comparison;
  }) : rows;
  return (
    <div className="overflow-x-auto">
      <table id={id} className="w-full min-w-[720px] border-collapse text-left text-xs">
        <caption className="py-2 text-left text-ctp-subtext0">{caption}</caption>
        <thead className="bg-surface-0">
          <tr>
            {columns.map(({ label }, column) => (
              <th key={label} scope="col" aria-sort={sort?.column === column ? sort.descending ? 'descending' : 'ascending' : 'none'}>
                <button
                  type="button" className="focus-ring px-2 py-1.5 text-left"
                  onClick={() => setSort((previous) => ({ column, descending: previous?.column === column && !previous.descending }))}
                >
                  {label}{sort?.column === column && <span aria-hidden="true"> {sort.descending ? '↓' : '↑'}</span>}
                </button>
              </th>
            ))}
            <th scope="col" className="px-2">Actions</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map(({ point, coverage, provenance: source, warnings, resolvedModel }) => {
            const goTo = jump(point);
            return (
              <tr key={pointKey(point)} data-testid={`helper-pareto-row-${point.provider}-${point.tier}`}
                className="border-t border-surface-1 align-top [&>td]:px-2 [&>td]:py-1.5 [&>th]:px-2 [&>th]:py-1.5">
                <td>{providerName(point.provider)}</td>
                <th scope="row">{TIERS[point.tier]}</th>
                <td><PointModel point={point} resolvedModel={resolvedModel} /></td>
                <td>{formatSuccess(point.match.entry)}</td>
                <td>{formatCost(point.match.entry?.costUsdPerTask)}</td>
                <td>{source}</td>
                <td><div>{coverageText(coverage)}</div><PointWarnings warnings={warnings} /></td>
                <td>
                  <Button kind="quiet" aria-label={`Inspect ${pointName(point)}`} onClick={(event) => onInspect(point, event.currentTarget)}>Inspect</Button>
                  {goTo && <Button kind="quiet" aria-label={`Go to preset: ${pointName(point)}`} onClick={() => goTo(point.provider, point.tier)}>Go to preset</Button>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const LANDSCAPE_COLUMNS = (metricLabel: string) => ['Provider', 'Model', 'Effort', metricLabel, 'Approx. Cost/Task', 'Standing', 'Presets', 'Availability'];
const ALL_PROVIDERS = '';

/** Lets each table row be saved for `tier`. It covers results the plot can't place, too. */
interface RowAssignment {
  tier: AutoLevel;
  state: (point: LandscapePoint) => 'assignable' | 'current' | 'unavailable';
  disabled: boolean;
  onAssign: (point: LandscapePoint) => void;
}

/** One button before and after saving, never natively disabled, so keyboard focus stays on the row. */
function AssignButton({ point, assign: { tier, state, disabled, onAssign } }: {
  point: LandscapePoint;
  assign: RowAssignment;
}) {
  const status = state(point);
  if (status === 'unavailable') return <span className="text-ctp-subtext0">Can’t be assigned</span>;
  const current = status === 'current';
  const inert = current || disabled;
  return (
    <Button aria-disabled={inert || undefined} className={inert ? 'opacity-50' : ''}
      aria-label={current ? `${TIERS[tier]} uses ${entryName(point.entry)} now` : `Use ${entryName(point.entry)} for ${TIERS[tier]}`}
      onClick={() => { if (!inert) onAssign(point); }}>
      {current ? 'In use' : `Use for ${TIERS[tier]}`}
    </Button>
  );
}

/** Every benchmarked model and effort as text, for anyone not using the plot. */
function LandscapeTable({ id, landscape, metricLabel, benchmarkName, use, assign }: {
  id: string;
  landscape: readonly ProviderLandscape[];
  metricLabel: string;
  benchmarkName: string;
  use: (point: LandscapePoint) => string | null;
  assign?: RowAssignment;
}) {
  const [filter, setFilter] = useState(ALL_PROVIDERS);
  // A filter for a CLI that was hidden since shows every visible one.
  const chosen = landscape.some(({ provider }) => provider === filter) ? filter : ALL_PROVIDERS;
  const shown = landscape.filter(({ provider }) => chosen === ALL_PROVIDERS || provider === chosen);
  const rows = shown.flatMap(({ points }) => points);
  const missing = shown.filter(({ points }) => !points.length).map(({ provider }) => providerName(provider));
  return (
    <div id={id} className="space-y-2">
      {landscape.length > 1 && <label className="flex items-center gap-2">
        Show results for
        <select className={settingsInput} value={chosen} onChange={(event) => setFilter(event.currentTarget.value)}>
          <option value={ALL_PROVIDERS}>All visible CLIs</option>
          {landscape.map(({ provider }) => <option key={provider} value={provider}>{providerName(provider)}</option>)}
        </select>
      </label>}
      {missing.length > 0 && <p className={settingsHelp}>No results in this benchmark: {missing.join(', ')}.</p>}
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] border-collapse text-left text-xs">
            <caption className="py-2 text-left text-ctp-subtext0">All benchmarked models · {benchmarkName} · Cheapest first for each CLI</caption>
            <thead className="bg-surface-0">
              <tr>{LANDSCAPE_COLUMNS(metricLabel).map((label) => <th key={label} scope="col" className="px-2 py-1.5">{label}</th>)}
                {assign && <th scope="col" className="px-2 py-1.5">Assign</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((point) => (
                <tr key={point.key} data-testid="helper-pareto-landscape-row" data-provider={point.provider} data-standing={point.standing}
                  className="border-t border-surface-1 align-top [&>td]:px-2 [&>td]:py-1.5 [&>th]:px-2 [&>th]:py-1.5">
                  <td>{providerName(point.provider)}</td>
                  <th scope="row">{point.entry.canonicalModelId}</th>
                  <td>{point.entry.effort}</td>
                  <td>{formatSuccess(point.entry)}</td>
                  <td>{formatCost(point.entry.costUsdPerTask)}</td>
                  <td>{standingText(point, metricLabel)}</td>
                  <td>{use(point) ?? 'Not used'}</td>
                  <td>{availabilityText(point)}</td>
                  {assign && <td><AssignButton point={point} assign={assign} /></td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const INELIGIBLE_REASON: Record<AutoOptimizeIneligibleReason, string> = {
  inactive: 'it’s turned off or not available',
  not_editable: 'its presets can’t be edited here',
  no_live_models: 'its live model list isn’t available',
};
export const AUTO_OPTIMIZE_PENDING = 'Previewing Auto-optimize. Nothing is saved yet.';
const signed = (value: number, text: string) => `${value > 0 ? '+' : value < 0 ? '−' : '±'}${text}`;

/**
 * Auto-optimize for a page that edits presets. It only computes from what the
 * page already loaded. While `open`, the proposal follows the selected
 * benchmark and the presets, so what is shown is always what would be saved.
 * `scope` limits it to one CLI, while the page tunes only that one.
 */
export function useAutoOptimize(providers: Readonly<Record<string, ProviderRoutingView>> | undefined, scope?: string) {
  const { benchmarks } = BUNDLED_BENCHMARK_CATALOG;
  const [open, setOpen] = useState(false);
  const [benchmarkId, setBenchmarkId] = useState(benchmarks[0]?.id);
  const proposals = useMemo(() => {
    const all = providers ? orderedProviders(providers) : [];
    const scoped = all.filter(([provider]) => provider === scope);
    const entries = scoped.length ? scoped : all;
    return new Map(benchmarks.map((item): [string, AutoOptimizeProposal] => [item.id, computeAutoOptimizeProposal(item, entries)]));
  }, [benchmarks, providers, scope]);
  const benchmark = benchmarks.find(({ id }) => id === benchmarkId) ?? benchmarks[0];
  const proposal = open && benchmark ? proposals.get(benchmark.id) : undefined;
  const preview = useMemo(() => (proposal ? autoOptimizePreview(proposal) : undefined), [proposal]);
  return {
    open, setOpen, benchmark, benchmarkId, setBenchmarkId, proposal, preview,
    canOptimize: [...proposals.values()].some((item) => item.providers.length > 0),
    /** The selected benchmark suggests at least one change. */
    hasSuggestion: !!benchmark && !!proposals.get(benchmark.id)?.hasChanges,
  };
}

function ChangeRow({ provider, change, metricLabel }: { provider: string; change: AutoOptimizeChange; metricLabel: string }) {
  const { tier, before, after, beforeEntry, afterEntry, costDeltaUsd, scoreDeltaPp, follows, keepsCurrent } = change;
  return (
    <li data-testid={`helper-optimize-${provider}-${tier}`} className="border-t border-surface-1 py-1.5">
      <p className="break-words text-ctp-text">
        <span className="font-medium">{TIERS[tier]}</span>: {before ? choiceName(before.model, before.effort) : UNAVAILABLE}
        <span aria-hidden="true"> → </span><span className="sr-only"> changes to </span>
        {choiceName(after.model, after.effort)}
      </p>
      <p className="text-ctp-subtext0">
        {metricLabel}: {formatSuccess(beforeEntry)} → {formatSuccess(afterEntry)}
        {scoreDeltaPp !== null && ` (${signed(scoreDeltaPp, `${number.format(Math.abs(scoreDeltaPp))} pp`)})`}
        {' · Approx. cost/task: '}{formatCost(beforeEntry?.costUsdPerTask)} → {formatCost(afterEntry.costUsdPerTask)}
        {costDeltaUsd !== null && ` (${signed(costDeltaUsd, formatCost(Math.abs(costDeltaUsd)))})`}
      </p>
      {follows && <p className="text-ctp-subtext0">Still follows {TIERS[follows]}.</p>}
      {keepsCurrent && <p className="text-ctp-subtext0">Keeps this model, saved as its own choice instead of following another tier.</p>}
    </li>
  );
}

/** The Auto-optimize button and its before and after review. Only Apply saves. */
export function AutoOptimizeControls({ optimize, disabled, busy, error, onApply }: {
  optimize: ReturnType<typeof useAutoOptimize>;
  /** Opening is off, because something else is being edited. */
  disabled?: boolean;
  busy: boolean;
  error?: string | null;
  onApply: () => void;
}) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const { open, setOpen, benchmark, proposal, canOptimize } = optimize;
  const shown = !!proposal;
  useEffect(() => {
    if (shown) heading.current?.focus();
    else if (wasOpen.current) trigger.current?.focus();
    wasOpen.current = shown;
  }, [shown]);
  const changed = proposal?.providers.filter(({ changes }) => changes.length > 0) ?? [];
  const names = (ids: readonly string[]) => ids.map(providerName).join(', ');
  return (
    <div className="mb-3 space-y-2 text-xs">
      <div className="flex items-center gap-2.5">
        <p className={`${settingsHelp} min-w-0 flex-1`}>
          {canOptimize ? 'Suggests presets from the selected benchmark, using only models your CLIs offer. You review the changes before anything is saved.'
            : 'Auto-optimize needs a CLI that is turned on, with a live model list that includes benchmarked models.'}
        </p>
        <Button ref={trigger} disabled={disabled || busy || open || !canOptimize} aria-expanded={shown} onClick={() => setOpen(true)} data-testid="helper-optimize">
          Auto-optimize
        </Button>
      </div>
      {proposal && benchmark && (
        <section role="region" aria-labelledby={headingId} data-testid="helper-optimize-preview" className="space-y-2 rounded-md border border-surface-1 bg-surface-0 p-2.5"
          onKeyDown={(event) => { if (event.key === 'Escape' && !busy) setOpen(false); }}>
          <h4 id={headingId} ref={heading} tabIndex={-1} className="text-[13px] font-semibold text-ctp-text focus:outline-none">Review Auto-optimize changes</h4>
          <p className={settingsHelp}>
            {benchmark.name} {benchmark.version}.
            {proposal.hasChanges ? ' Nothing is saved until you apply. The chart shows the proposed presets over the current ones.'
              : proposal.providers.length ? ' These presets already match the suggestion, so there is nothing to change.'
                : ' It has no results for the models your CLIs offer, so there is nothing to suggest. Try another benchmark.'}
          </p>
          {changed.map(({ provider, changes }) => (
            <div key={provider}>
              <h5 className="font-medium text-ctp-text">{providerName(provider)}</h5>
              <ul aria-label={`${providerName(provider)} changes`}>
                {changes.map((change) => <ChangeRow key={change.tier} provider={provider} change={change} metricLabel={benchmark.metricLabel} />)}
              </ul>
            </div>
          ))}
          <ul className="text-ctp-subtext0" data-testid="helper-optimize-notes">
            {proposal.unchangedProviders.length > 0 && <li>Already optimal: {names(proposal.unchangedProviders)}.</li>}
            {proposal.unbenchmarkedProviders.length > 0 && <li>Not benchmarked here, so left unchanged: {names(proposal.unbenchmarkedProviders)}.</li>}
            {proposal.ineligibleProviders.map(({ provider, reason }) => (
              <li key={provider}>Left unchanged: {providerName(provider)}, because {INELIGIBLE_REASON[reason]}.</li>
            ))}
          </ul>
          {error && <p className="text-ctp-error" role="alert" data-testid="helper-presets-error">{error}</p>}
          <div className="flex gap-2">
            <Button kind="primary" disabled={busy || !proposal.hasChanges} onClick={onApply} data-testid="helper-optimize-apply">Apply</Button>
            <Button disabled={busy} onClick={() => setOpen(false)} data-testid="helper-optimize-cancel">Cancel</Button>
          </div>
        </section>
      )}
    </div>
  );
}

/** Whether a CLI is on and what Smart routing does with it, in a few words. Empty when there is nothing to add. */
function providerStatus(provider: string, view: ProviderRoutingView, copilotAuto: boolean): string {
  const excluded = !view.autoEligible || view.autoCandidate === false
    || (providerDescriptor(provider)?.helperRouting.allowSetting === 'copilotAuto' && !copilotAuto);
  return [
    view.autoEligible && view.enabled === false && 'Disabled',
    view.autoEligible && view.available === false && 'Unavailable',
    excluded ? 'Excluded from Auto' : isLastResortProvider(provider) && 'Last resort',
  ].filter(Boolean).join(' · ');
}

/** Coverage in one short line. A CLI with nothing to plot says why. */
function coverageSummary({ plottable, total, unbenchmarked }: ParetoView['providers'][number]['coverage'], benchmarkName: string): string {
  const base = `Coverage: ${plottable}/${total} tiers`;
  if (plottable) return base;
  return `${base} · ${unbenchmarked === total ? `Unbenchmarked in ${benchmarkName}` : `No score and cost in ${benchmarkName}`}`;
}

const tierList = (tiers: readonly AutoLevel[]) => tiers.map((level) => TIERS[level]).join(', ');

function suboptimalText({ entry, kind, better, betterTier }: SuboptimalChoice): string {
  const selected = `${entryName(entry)} scores ${formatSuccess(entry)} for ${formatCost(entry.costUsdPerTask)}.`;
  const other = `${entryName(better)} scores ${formatSuccess(better)} for ${formatCost(better.costUsdPerTask)}`;
  return kind === 'out-of-order' && betterTier ? `${selected} ${TIERS[betterTier]} already scores higher: ${other}.` : `${selected} ${other}.`;
}

/** Selected difficulties with a better option on the same CLI. One line for each CLI, or each choice while tuning one. */
function SuboptimalAlert({ choices, tuning, onTune, onPreviewOptimize }: {
  choices: readonly SuboptimalChoice[];
  tuning: boolean;
  onTune: (choice: SuboptimalChoice) => void;
  onPreviewOptimize?: () => void;
}) {
  const headingId = useId();
  if (!choices.length) return null;
  const byProvider = [...new Set(choices.map(({ provider }) => provider))].map((provider) => choices.filter((choice) => choice.provider === provider));
  const count = choices.reduce((sum, { tiers }) => sum + tiers.length, 0);
  return (
    <section aria-labelledby={headingId} data-testid="helper-pareto-alert" className="space-y-2 rounded-md border border-surface-1 bg-surface-0/30 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-ctp-yellow" />
        <h5 id={headingId} className="min-w-0 flex-1 font-medium">
          {count === 1 ? '1 difficulty has a better option on this benchmark' : `${count} difficulties have a better option on this benchmark`}
        </h5>
        {onPreviewOptimize && <Button onClick={onPreviewOptimize}>Preview Auto-optimize</Button>}
      </div>
      <ul className="space-y-1.5 text-ctp-subtext0">
        {tuning ? choices.map((choice) => (
          <li key={benchmarkEntryKey(choice.entry)} className="break-words">
            <span className="font-medium text-ctp-text">{tierList(choice.tiers)}</span>: {suboptimalText(choice)}
          </li>
        )) : byProvider.map((group) => {
          const [first] = group;
          const tiers = AUTO_LEVELS.filter((level) => group.some((choice) => choice.tiers.includes(level)));
          return (
            <li key={first.provider} className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1"><span className="font-medium text-ctp-text">{providerName(first.provider)}</span> · {tierList(tiers)}</span>
              <Button kind="quiet" onClick={() => onTune(first)}>Tune {providerName(first.provider)}</Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

const tabClass = (selected: boolean) =>
  `focus-ring rounded-md border px-2.5 py-1 text-xs font-medium ${selected ? 'border-surface-1 bg-surface-0 text-ctp-text' : 'border-transparent text-ctp-subtext0 hover:bg-surface-0/60'}`;

const plottedCosts = (view: ParetoView | undefined) =>
  view?.providers.flatMap(({ points }) => points.flatMap(({ match }) => (match.plottable ? [match.entry.costUsdPerTask] : []))) ?? [];

/**
 * Smart routing's benchmark chart (#6101, #6238). The overview shows only what
 * each CLI's difficulties use now. A CLI's own tab shows every result it has,
 * and where the page can save, picking one assigns it to the chosen difficulty.
 */
export function HelperParetoChart({
  providers, catalog = BUNDLED_BENCHMARK_CATALOG, preview, pendingLabel, remoteHostName,
  canJumpToPreset = true, onJumpToPreset, copilotAuto = true, benchmarkId: controlledBenchmarkId, onBenchmarkChange,
  focusProvider, onFocusProviderChange, onAssignPreset, assignDisabled = false, onPreviewOptimize,
}: HelperParetoChartProps) {
  const headingId = useId();
  const tabsId = useId();
  const tableId = useId();
  const axisHelpId = useId();
  const inspectionId = useId();
  const panel = useRef<HTMLElement>(null);
  const inspectionTrigger = useRef<Element | null>(null);
  const dataToggle = useRef<HTMLButtonElement>(null);
  const landscapeTableId = useId();
  const comparisonId = useId();
  const [ownBenchmarkId, setOwnBenchmarkId] = useState(catalog.benchmarks[0]?.id);
  const benchmarkId = controlledBenchmarkId ?? ownBenchmarkId;
  const [ownFocus, setOwnFocus] = useState<string>();
  const [preferLog, setPreferLog] = useState(true);
  /** Only what the person changed: a CLI that is turned off starts hidden, and any other starts shown. */
  const [visibility, setVisibility] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [tier, setTier] = useState<AutoLevel>('medium');
  const [hoverTier, setHoverTier] = useState<AutoLevel>();
  const [focusTier, setFocusTier] = useState<AutoLevel>();
  const [selection, setSelection] = useState<PointReference>();
  const [showTable, setShowTable] = useState(false);
  const [showLandscape, setShowLandscape] = useState(false);
  const [showComparison, setShowComparison] = useState(false);
  const [hoverKey, setHoverKey] = useState<string>();
  const [focusKey, setFocusKey] = useState<string>();
  const [pinnedKey, setPinnedKey] = useState<string>();
  const [saveNotice, setSaveNotice] = useState<string>();

  const benchmark = catalog.benchmarks.find(({ id }) => id === benchmarkId) ?? catalog.benchmarks[0];
  // Keep preset rows and previews readable with an empty catalog. An empty entry list cannot produce observations.
  const emptyBenchmark: BenchmarkDataset = { ...BUNDLED_BENCHMARK_CATALOG.benchmarks[0], entries: [] };
  const metricLabel = benchmark?.metricLabel ?? 'Score';
  const benchmarkName = benchmark ? `${benchmark.name} ${benchmark.version}` : 'Helper benchmarks';
  const providerViews = new Map(providers);
  const tunable = providers.filter(([, view]) => view.autoEligible).map(([provider]) => provider);
  const requested = onFocusProviderChange ? focusProvider : ownFocus;
  // A CLI that is gone since shows the overview.
  const tuned = requested !== undefined && tunable.includes(requested) ? requested : undefined;
  const isVisible = (provider: string) => {
    const item = providerViews.get(provider);
    return visibility.get(provider) ?? !(item?.autoEligible && item.enabled === false);
  };
  const isShown = (provider: string) => (tuned === undefined ? isVisible(provider) : provider === tuned);
  const inputs = providers.map(([provider, view]) => benchmarkInput(provider, view));
  const shownInputs = inputs.filter(({ provider }) => isShown(provider));
  const view = buildParetoView({ providers: shownInputs, benchmark: benchmark ?? emptyBenchmark, preview });
  const currentView = preview ? buildParetoView({ providers: shownInputs, benchmark: benchmark ?? emptyBenchmark }) : undefined;
  const fullLandscape = useMemo((): ProviderLandscape[] => (benchmark ? buildBenchmarkLandscape(benchmark, providers) : []), [benchmark, providers]);
  const offered = useMemo(() => new Map(benchmark
    ? providers.map(([provider, item]): [string, Map<string, PresetCell>] => [provider, assignableCells(provider, item, benchmark)]) : []), [benchmark, providers]);
  const landscape = fullLandscape.filter(({ provider }) => isShown(provider));
  const candidates = tuned === undefined ? [] : landscape;
  const costs = [
    ...candidates.flatMap(({ points }) => points.flatMap(({ entry }) => (isPlottableEntry(entry) ? [entry.costUsdPerTask] : []))),
    ...plottedCosts(view), ...plottedCosts(currentView),
  ];
  const costDomain = costs.length ? { min: Math.min(...costs), max: Math.max(...costs), hasZeroCost: costs.includes(0) } : view.costDomain;
  // The alert is about what is saved, so a preview doesn't clear it.
  const suboptimal = benchmark ? suboptimalChoices(currentView ?? view, benchmark, providers, offered) : [];
  const currentUses = tierUses(currentView ?? view);
  const previewUses = tierUses(view, ({ pending }) => pending);
  const landscapeUse = ({ key }: LandscapePoint): string | null => {
    const describe = (label: string, tiers: AutoLevel[] | undefined) => (tiers ? `${label} ${tierList(tiers)}` : null);
    return [describe('Selected for', currentUses.get(key)), describe('Previewed for', previewUses.get(key))].filter(Boolean).join('. ') || null;
  };
  const landscapeKey = hoverKey ?? focusKey ?? pinnedKey;
  const landscapePoint = landscape.flatMap(({ points }) => points).find(({ key }) => key === landscapeKey);
  const clearLandscape = () => {
    setHoverKey(undefined);
    setFocusKey(undefined);
    setPinnedKey(undefined);
  };

  const openProvider = (next: string | undefined, nextTier?: AutoLevel) => {
    setOwnFocus(next);
    onFocusProviderChange?.(next);
    if (nextTier) setTier(nextTier);
    setSelection(undefined);
    setSaveNotice(undefined);
    clearLandscape();
  };
  /** For a control that goes away with the view it is in: its tab stays, so focus moves there. */
  const openProviderFromPanel = (next: string | undefined, nextTier?: AutoLevel) => {
    openProvider(next, nextTier);
    document.getElementById(tabPanelProps(tabsId, next ?? ALL_PROVIDERS)['aria-labelledby'])?.focus();
  };

  const tunedView = tuned === undefined ? undefined : providerViews.get(tuned);
  const tunedCells = tunedView?.autoEligible ? tunedView.cells : undefined;
  const assigning = !!onAssignPreset && AUTO_LEVELS.some((level) => tunedCells?.[level]?.editable);
  const usesNow = ({ key }: LandscapePoint) => !!currentUses.get(key)?.includes(tier);
  const assignment = (point: LandscapePoint): { cell: PresetCell | null; text: string } | null => {
    if (!assigning || tuned === undefined) return null;
    const target = tunedCells?.[tier];
    if (!target?.editable) return { cell: null, text: `${TIERS[tier]} can’t be changed here.` };
    // A stale choice runs something else for now. Picking what it runs saves that instead.
    if (usesNow(point) && target.state !== 'stale') return { cell: null, text: `${TIERS[tier]} uses this now.` };
    const cell = offered.get(tuned)?.get(point.key) ?? null;
    return { cell, text: cell ? `Select to use for ${TIERS[tier]}.` : 'Not in the CLI’s model list, so it can’t be assigned.' };
  };
  const assign = (point: LandscapePoint) => {
    const cell = assignment(point)?.cell;
    if (!cell || !onAssignPreset || tuned === undefined || assignDisabled) return;
    const name = `${providerName(tuned)} ${TIERS[tier]}`;
    setSaveNotice(undefined);
    void onAssignPreset(tuned, tier, cell).then((saved) => {
      setSaveNotice(saved ? `${name} now uses ${choiceName(cell.model, cell.effort)}.` : `${name} wasn’t saved.`);
    });
  };
  const activate = (point: LandscapePoint) => {
    setPinnedKey(point.key);
    assign(point);
  };
  const unplotted = candidates.flatMap(({ points }) => points.filter(({ entry }) => !isPlottableEntry(entry))).length;

  const comparing = tuned === undefined && showComparison;
  const activeTier = hoverTier ?? focusTier ?? tier;
  const tierIndex = AUTO_LEVELS.indexOf(activeTier);
  const baseline = view.providers.find(({ points }) => points[tierIndex].match.entry !== null) ?? view.providers[0];
  const comparisons = comparing && baseline ? tierComparisons(view, activeTier, baseline.provider) : [];
  const rows = view.providers.flatMap(({ coverage, points }) => points.map((point): DataRow => {
    const providerView = providerViews.get(point.provider);
    const resolution = providerView?.autoEligible ? providerView.choices.models.find(({ id }) => id === point.effectiveModel)?.resolvedId : undefined;
    const resolvedModel = typeof resolution === 'string' && resolution !== point.effectiveModel ? resolution : undefined;
    const missing = !providerView?.autoEligible ? 'This provider has no difficulty presets'
      : !providerView.cells[point.tier] ? 'The host did not provide this tier'
        : !benchmark ? 'No benchmark dataset is available' : undefined;
    return { point, coverage, provenance: provenance(point.match, metricLabel, missing), warnings: pointWarnings(point, view, metricLabel), resolvedModel };
  }));
  const inspected = selection ? rows.find(({ point }) => pointKey(point) === pointKey(selection)) : undefined;
  const group = inspected && view.providers.find(({ provider }) => provider === inspected.point.provider)?.coincidentGroups
    .find(({ tiers }) => tiers.includes(inspected.point.tier));
  const related = group && inspected ? rows.filter(({ point }) => point.provider === inspected.point.provider && group.tiers.includes(point.tier)) : inspected ? [inspected] : [];
  const jump = (point: ParetoPoint) => {
    const providerView = providerViews.get(point.provider);
    return canJumpToPreset && providerView?.cells?.[point.tier]?.editable ? onJumpToPreset : undefined;
  };
  const inspect = (point: ParetoPoint) => {
    setSelection(point);
    // While tuning, the difficulty is what a pick is saved to, so only its own buttons change it.
    if (tuned === undefined) setTier(point.tier);
  };
  const dismiss = () => {
    setSelection(undefined);
    const trigger = inspectionTrigger.current;
    if (trigger?.isConnected && (trigger instanceof HTMLElement || trigger instanceof SVGElement)) {
      trigger.focus({ preventScroll: true });
    } else {
      dataToggle.current?.focus({ preventScroll: true });
    }
  };
  const toggleProvider = (provider: string) => {
    const next = !isVisible(provider);
    setVisibility((previous) => new Map(previous).set(provider, next));
    if (selection?.provider === provider) setSelection(undefined);
  };
  const logarithmic = preferLog && !costDomain.hasZeroCost;
  const pending = pendingLabel ?? (rows.some(({ point }) => point.pending) ? 'Previewing unsaved change…' : null);
  const landscapeAssignment = landscapePoint && assignment(landscapePoint);
  const tunedSeries = tuned === undefined ? undefined : view.providers[0];
  const tunedStatus = tuned !== undefined && tunedView ? providerStatus(tuned, tunedView, copilotAuto) : '';

  return (
    <section data-testid="helper-pareto-chart" aria-labelledby={headingId} className="space-y-4 text-xs text-ctp-text">
      <div className="space-y-1">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h4 id={headingId} className="self-center text-[13px] font-semibold">Helper preset Pareto curves</h4>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2">
              Benchmark
              <select className={settingsInput} value={benchmark?.id ?? ''} disabled={!benchmark}
                onChange={(event) => {
                  setOwnBenchmarkId(event.currentTarget.value);
                  onBenchmarkChange?.(event.currentTarget.value);
                  setSelection(undefined);
                  setSaveNotice(undefined);
                  clearLandscape();
                }}>
                {catalog.benchmarks.map((item) => <option key={item.id} value={item.id}>{item.name} {item.version}</option>)}
              </select>
            </label>
            <div role="group" aria-label="Cost axis scale" className="flex gap-1">
              <Button kind={logarithmic ? 'primary' : 'ghost'} aria-pressed={logarithmic} disabled={costDomain.hasZeroCost}
                aria-describedby={costDomain.hasZeroCost ? axisHelpId : undefined} onClick={() => setPreferLog(true)}>Log</Button>
              <Button kind={logarithmic ? 'ghost' : 'primary'} aria-pressed={!logarithmic} onClick={() => setPreferLog(false)}>Linear</Button>
            </div>
          </div>
        </div>
        <p className={settingsHelp}>
          {benchmark ? `${benchmarkName} · ${benchmark.metric} · ${benchmark.taskCount} tasks · Snapshot ${benchmark.snapshotDate}` : 'No benchmark dataset is available.'}
        </p>
        {remoteHostName && <p className={settingsHelp}>Comparing presets for {remoteHostName} against viewer-bundled benchmarks ({catalog.asOf})</p>}
        {costDomain.hasZeroCost && <p id={axisHelpId} className={settingsHelp}>A visible result costs $0.00 per task. Zero cannot be shown on a log scale.</p>}
      </div>
      {tunable.length > 0 && (
        <TabList label="Providers to chart" idPrefix={tabsId} value={tuned ?? ALL_PROVIDERS} className="flex flex-wrap gap-1" tabClassName={tabClass}
          options={[{ id: ALL_PROVIDERS, label: 'All providers' }, ...tunable.map((provider) => ({ id: provider, label: providerName(provider) }))]}
          onChange={(next) => openProvider(next === ALL_PROVIDERS ? undefined : next)} />
      )}
      <div {...(tunable.length ? tabPanelProps(tabsId, tuned ?? ALL_PROVIDERS) : {})} className="space-y-4">
        {tuned !== undefined && tunedSeries && (
          <div className="flex flex-wrap items-center gap-2" data-testid="helper-pareto-tuning">
            <svg viewBox="-9 -9 18 18" aria-hidden="true" className={`h-4 w-4 shrink-0 ${providerStyle(tuned).color}`}><ProviderMarker shape={providerStyle(tuned).shape} /></svg>
            <p className="min-w-0 flex-1">
              <span className="font-medium">{providerName(tuned)}</span>
              <span className="text-ctp-subtext0">{tunedStatus && ` · ${tunedStatus}`} · {coverageSummary(tunedSeries.coverage, benchmarkName)}</span>
            </p>
            <Button kind="quiet" onClick={() => openProviderFromPanel(undefined)}>Back to all providers</Button>
          </div>
        )}
        <SuboptimalAlert choices={suboptimal} tuning={tuned !== undefined} onPreviewOptimize={onPreviewOptimize}
          onTune={({ provider, tiers }) => openProviderFromPanel(provider, tiers[0])} />
        {tuned === undefined ? (
          <div role="group" aria-label="Provider visibility" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {providers.map(([provider, providerView]) => {
              const visibleSeries = view.providers.find((item) => item.provider === provider);
              const coverage = visibleSeries?.coverage ?? buildParetoView({
                providers: inputs.filter((input) => input.provider === provider), benchmark: benchmark ?? emptyBenchmark, preview,
              }).providers[0].coverage;
              const style = providerStyle(provider);
              const status = providerStatus(provider, providerView, copilotAuto);
              return (
                <button key={provider} type="button" aria-pressed={!!visibleSeries}
                  onClick={() => toggleProvider(provider)} data-shape={style.shape}
                  className={`focus-ring flex items-start gap-2 rounded-md border border-surface-1 p-2 text-left ${visibleSeries ? 'bg-surface-0/30' : 'text-ctp-subtext0 opacity-70'}`}>
                  <svg viewBox="-9 -9 18 18" aria-hidden="true" className={`h-4 w-4 shrink-0 ${style.color}`}><ProviderMarker shape={style.shape} hollow={!visibleSeries} /></svg>
                  <span>
                    <span className="font-medium">{providerName(provider)}</span>{status && <span className="text-ctp-subtext0"> · {status}</span>}
                    <span className="block text-ctp-subtext0">{coverageSummary(coverage, benchmarkName)}</span>
                  </span>
                </button>
              );
            })}
          </div>
        ) : assigning ? (
          <div className="space-y-1.5">
            <div role="group" aria-label="Difficulty to assign" className="grid grid-cols-2 gap-1.5 sm:grid-cols-5">
              {AUTO_LEVELS.filter((level) => tunedCells?.[level]).map((level) => {
                const effective = tunedCells?.[level].effective;
                return (
                  <button key={level} type="button" aria-pressed={tier === level} disabled={!tunedCells?.[level].editable}
                    onClick={() => { setTier(level); setSaveNotice(undefined); }}
                    className={`focus-ring min-w-0 rounded-md border px-2.5 py-1.5 text-left disabled:opacity-50 ${tier === level ? 'border-ctp-accent bg-surface-0' : 'border-surface-1 hover:bg-surface-0/60'}`}>
                    <span className="block font-medium">{TIERS[level]}</span>{' '}
                    <span className="block break-words text-ctp-subtext0">{effective ? choiceName(effective.model, effective.effort) : UNAVAILABLE}</span>
                  </button>
                );
              })}
            </div>
            <p className={settingsHelp}>Choose a difficulty, then select a mark on the chart to use that model and effort for it. It’s saved right away.</p>
          </div>
        ) : (
          <p className={settingsHelp}>This chart only shows results here. To change a preset, use the preset controls on this page.</p>
        )}
        <Plot view={view} currentView={currentView} detailed={tuned !== undefined} landscape={candidates} landscapeKey={landscapePoint?.key}
          landscapePressed={(point) => (assigning ? usesNow(point) : pinnedKey === point.key)}
          landscapeAction={(point) => {
            const action = assignment(point);
            return action && { text: action.text, disabled: !action.cell || assignDisabled };
          }}
          landscapeUse={landscapeUse} costDomain={costDomain}
          onLandscapeHover={setHoverKey} onLandscapeFocus={setFocusKey} onLandscapeActivate={activate} onLandscapeDismiss={clearLandscape}
          metricLabel={metricLabel} logarithmic={logarithmic} activeTier={comparing ? activeTier : assigning ? tier : undefined} inspected={inspected?.point}
          onPointFocus={setTier}
          onInspect={(point) => { inspectionTrigger.current = document.activeElement; inspect(point); }} onDismiss={() => setSelection(undefined)} />
        {costs.length > 0 && (
          <div className="min-h-[52px] space-y-0.5 text-ctp-subtext0" data-testid="helper-pareto-landscape-detail">
            {landscapePoint ? (
              <>
                <p className="font-medium text-ctp-text">{entryName(landscapePoint.entry)} · {providerName(landscapePoint.provider)}</p>
                <p>{metricLabel}: {formatSuccess(landscapePoint.entry)} · Approx. cost/task: {formatCost(landscapePoint.entry.costUsdPerTask)} · {standingText(landscapePoint, metricLabel)}</p>
                <p>{landscapeUse(landscapePoint) ?? 'Not selected for a tier'} · {availabilityText(landscapePoint)}</p>
                {landscapeAssignment && <p>{landscapeAssignment.text}</p>}
              </>
            ) : tuned === undefined ? (
              <p>Each mark is a model your difficulties use now. Point at one for its score and cost, or select it to inspect. Open a provider to see its other models.</p>
            ) : (
              <p>
                Labeled marks are your difficulties. Small filled marks are on this CLI’s Pareto frontier, and hollow ones are beaten by a cheaper or
                higher-scoring result. The faintest aren’t in its model list.
              </p>
            )}
          </div>
        )}
        <div className="space-y-1 text-ctp-subtext0 empty:hidden">
          {unplotted > 0 && (
            <p>{unplotted === 1 ? '1 result has' : `${unplotted} results have`} no known score or cost, so the chart leaves {unplotted === 1 ? 'it' : 'them'} out. Show all benchmarked models to see {unplotted === 1 ? 'it' : 'them'}.</p>
          )}
          {currentView && view.providers.some(({ points }) => points.some(({ pending: isPending }) => isPending)) && (
            <p>The dotted path with hollow marks is what presets use now. The solid path is the preview.</p>
          )}
          {view.providers.some(({ segments }) => segments.some(({ regression }) => regression)) && <p>Dashed segments: {regressionWarning(metricLabel)}.</p>}
          {view.dominations.length > 0 && (
            <p>Dotted rings mark strictly dominated tiers. A comparable tier costs less or has a higher {metricLabel.toLowerCase()}, without a trade-off.</p>
          )}
        </div>
        <div aria-live="polite" aria-atomic="true" role="status" className="text-ctp-subtext0">
          {pending && <p>{pending}</p>}
          {!pending && saveNotice && <p>{saveNotice}</p>}
          {inspected && <p>Inspecting {pointName(inspected.point)}.</p>}
        </div>
        <section ref={panel} tabIndex={-1} aria-labelledby={inspectionId} hidden={!inspected}
          className="space-y-2 rounded-md border border-surface-1 bg-surface-0/30 p-3"
          onKeyDown={(event) => { if (event.key === 'Escape') dismiss(); }}>
          <div className="flex items-center justify-between gap-2">
            <h5 id={inspectionId} className="font-semibold">Preset inspection{inspected ? ` · ${pointName(inspected.point)}` : ''}</h5>
            <Button kind="quiet" onClick={dismiss}>Dismiss inspection</Button>
          </div>
          {related.map(({ point, warnings, provenance: source, resolvedModel }) => {
            const entry = point.match.entry;
            const goTo = jump(point);
            return (
              <div key={pointKey(point)} className="space-y-1 border-t border-surface-1 pt-2">
                {related.length > 1 && <h6 className="font-medium">{TIERS[point.tier]}</h6>}
                <PointModel point={point} resolvedModel={resolvedModel} />
                <p>{metricLabel}: {formatSuccess(entry)} · Approx. cost/task: {formatCost(entry?.costUsdPerTask)} · Cost basis: {entry ? COST_BASIS[entry.costBasis] : UNAVAILABLE}</p>
                <p>Harness: {entry?.harness ?? UNAVAILABLE} · {source}</p>
                {entry && <p>Benchmark run: {entry.canonicalModelId} · {entry.effort} effort · <a href={entry.sourceUrl} target="_blank" rel="noreferrer" className="text-ctp-blue underline">Benchmark source</a></p>}
                <PointWarnings warnings={warnings} />
                {goTo && <Button kind="quiet" aria-label={`Go to preset: ${pointName(point)}`} onClick={() => goTo(point.provider, point.tier)}>Go to preset</Button>}
              </div>
            );
          })}
        </section>
        <div className="flex flex-wrap gap-2">
          <Button ref={dataToggle} onClick={() => setShowTable((visible) => !visible)} aria-expanded={showTable} aria-controls={showTable ? tableId : undefined}>
            {showTable ? 'Hide data' : 'Show data'}
          </Button>
          {benchmark && (
            <Button onClick={() => setShowLandscape((visible) => !visible)} aria-expanded={showLandscape} aria-controls={showLandscape ? landscapeTableId : undefined}>
              {showLandscape ? 'Hide all benchmarked models' : 'Show all benchmarked models'}
            </Button>
          )}
          {tuned === undefined && baseline && (
            <Button onClick={() => setShowComparison((visible) => !visible)} aria-expanded={showComparison} aria-controls={showComparison ? comparisonId : undefined}>
              {showComparison ? 'Hide comparison' : 'Compare providers'}
            </Button>
          )}
        </div>
        {comparing && baseline && (
          <div id={comparisonId} className="space-y-2">
            <div role="group" aria-label="Compare difficulty tiers" className="flex flex-wrap gap-1.5">
              {AUTO_LEVELS.map((level) => (
                <Button key={level} kind={activeTier === level ? 'primary' : 'ghost'} aria-pressed={tier === level}
                  onMouseEnter={() => setHoverTier(level)} onMouseLeave={() => setHoverTier(undefined)}
                  onFocus={() => setFocusTier(level)} onBlur={() => setFocusTier(undefined)} onClick={() => setTier(level)}>
                  {TIERS[level]}
                </Button>
              ))}
            </div>
            <div className="rounded-md border border-surface-1 bg-surface-0/30 p-3" data-testid="helper-pareto-comparison">
              <p className="font-medium">{TIERS[activeTier]} comparison · Baseline: {providerName(baseline.provider)}</p>
              <ul className="mt-1 space-y-0.5 text-ctp-subtext0">
                {comparisons.map(({ provider, costRatio, successDeltaPp, sameHarness, sameCostBasis }, index) => {
                  const baseEntry = baseline.points[tierIndex].match.entry;
                  const entry = view.providers[index].points[tierIndex].match.entry;
                  const harness = baseEntry && entry ? (sameHarness ? 'Same harness' : 'Different harness') : 'Harness: Unavailable';
                  const basis = baseEntry && entry && baseEntry.costBasis !== 'unavailable' && entry.costBasis !== 'unavailable'
                    ? (sameCostBasis ? 'Same cost basis' : 'Different cost basis') : 'Cost basis: Unavailable';
                  return (
                    <li key={provider}>
                      {providerName(provider)} · Cost ratio: {costRatio === null ? UNAVAILABLE : `${number.format(costRatio)}×`}
                      {` · ${metricLabel} delta: `}{successDeltaPp === null ? UNAVAILABLE : `${successDeltaPp > 0 ? '+' : ''}${number.format(successDeltaPp)} pp`}
                      {' · '}{harness} · {basis}
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        )}
        {showTable && <BenchmarkTable id={tableId} rows={rows} metricLabel={metricLabel} jump={jump}
          onInspect={(point, trigger) => {
            inspectionTrigger.current = trigger;
            flushSync(() => inspect(point));
            panel.current?.focus();
          }}
          caption={benchmark ? `${benchmarkName} · ${benchmark.snapshotDate} · ${benchmark.harnessSummary}` : 'Helper presets · No benchmark dataset available'} />}
        {benchmark && showLandscape && (
          <LandscapeTable id={landscapeTableId} landscape={landscape} metricLabel={metricLabel} benchmarkName={benchmarkName} use={landscapeUse}
            assign={assigning ? {
              tier, disabled: assignDisabled, onAssign: assign,
              state: (point) => (assignment(point)?.cell ? 'assignable' : usesNow(point) ? 'current' : 'unavailable'),
            } : undefined} />
        )}
      </div>
      <div className="space-y-1.5 text-ctp-subtext0">
        <p>Public benchmarks are advisory. They do not affect Auto selection or use local quota and runtime telemetry.</p>
        {benchmark && (
          <details>
            <summary className="focus-ring w-fit cursor-pointer rounded">About this benchmark</summary>
            <div className="mt-1.5 space-y-1">
              <p>Harness: {benchmark.harnessSummary}</p>
              <p>Cost methodology: {benchmark.costMethodology} · Denominator: {benchmark.costDenominator}</p>
              <p className="flex flex-wrap gap-x-3">
                {benchmark.sources.map(({ label, url }) => <a key={`${label}/${url}`} href={url} target="_blank" rel="noreferrer" className="text-ctp-blue underline">{label}</a>)}
              </p>
            </div>
          </details>
        )}
      </div>
    </section>
  );
}
