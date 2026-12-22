import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import {
  AUTO_LEVEL_FOLLOWS, AUTO_LEVELS, isAutoBoundLevel, isLastResortProvider,
  type AutoLevel, type PresetCell, type PresetCellView, type PresetChoice, type ProviderRoutingView,
} from '../../../shared/helper-routing';
import {
  BUNDLED_BENCHMARK_CATALOG, buildParetoView, tierComparisons,
  type BenchmarkCatalog, type BenchmarkDataset, type BenchmarkMatchResult,
  type ParetoCellInput, type ParetoPoint, type ParetoProviderInput, type ParetoView,
} from '../../../shared/helper-benchmarks';
import { BUILTIN_PROVIDER_IDS, providerDescriptor } from '../../../shared/providers/descriptors';
import { Button } from '../../components/Button';
import { providerName, type Eligible } from './helper-auto-pick';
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

function ProviderMarker({ shape }: { shape: MarkerShape }) {
  switch (shape) {
    case 'circle': return <circle r="4.5" fill="currentColor" />;
    case 'square': return <rect x="-4.5" y="-4.5" width="9" height="9" fill="currentColor" />;
    case 'triangle': return <path d="M0 -6 L5.6 4 L-5.6 4Z" fill="currentColor" />;
    case 'diamond': return <path d="M0 -6 L6 0 L0 6 L-6 0Z" fill="currentColor" />;
  }
}

const LEFT = 62;
const RIGHT = 565;
const TOP = 16;
const BOTTOM = 211;

function pointCoordinates(point: ParetoPoint, x: (cost: number) => number) {
  if (!point.match.plottable) return null;
  const { costUsdPerTask, successRatePct } = point.match.entry;
  return { x: x(costUsdPerTask), y: BOTTOM - successRatePct / 100 * (BOTTOM - TOP) };
}

function Plot({ view, metricLabel, logarithmic, activeTier, inspected, onPointFocus, onInspect, onDismiss }: {
  view: ParetoView;
  metricLabel: string;
  logarithmic: boolean;
  activeTier: AutoLevel;
  inspected?: ParetoPoint;
  onPointFocus: (tier: AutoLevel) => void;
  onInspect: (point: ParetoPoint) => void;
  onDismiss: () => void;
}) {
  const [rovingKey, setRovingKey] = useState<string>();
  const controls = useRef(new Map<string, SVGGElement>());
  const seriesPoints = view.providers.map(({ points }) => points.filter(({ plottable }) => plottable));
  const points = seriesPoints.flat();
  if (!points.length) return (
    <div role="region" aria-label="Helper preset Pareto plot" className={settingsHelp}>
      No visible tiers have both a measured {metricLabel.toLowerCase()} and a known cost. Show data to review individual tiers.
    </div>
  );

  const tabStop = points.find((point) => pointKey(point) === rovingKey) ?? points[0];
  const { min, max } = view.costDomain;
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

  return (
    <div role="region" aria-label="Helper preset Pareto plot" className="rounded-md bg-surface-0/40">
      <p className="sr-only">Use Left and Right to move through tiers, Up and Down to change provider, Enter or Space to inspect, and Escape to dismiss.</p>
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
        {view.providers.flatMap(({ provider, segments }) => segments.map(({ from, to, regression, regressionReason }) => {
          const start = pointCoordinates(from, x);
          const end = pointCoordinates(to, x);
          if (!start || !end) return null;
          return (
            <line
              key={pointKey(to)} data-testid="helper-pareto-segment" data-provider={provider}
              data-from={from.tier} data-to={to.tier} data-regression={regressionReason ?? undefined}
              x1={start.x} y1={start.y} x2={end.x} y2={end.y}
              className={regression ? 'text-ctp-yellow' : providerStyle(provider).color}
              stroke="currentColor" strokeWidth={regression ? 2.5 : 1.8} strokeDasharray={regression ? '5 3' : undefined}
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
            const active = (coincident?.tiers ?? [point.tier]).includes(activeTier);
            const selected = inspected && pointKey(inspected) === key;
            const dominated = view.dominations.some(({ dominated }) => pointKey(dominated) === key);
            // Only the final group member draws the shared marker. Every tier owns a focusable hit area.
            const drawMarker = !coincident || coincident.tiers[count - 1] === point.tier;
            return (
              <g
                key={key} ref={(element) => { if (element) controls.current.set(key, element); else controls.current.delete(key); }}
                role="button" tabIndex={key === pointKey(tabStop) ? 0 : -1}
                aria-label={`${pointName(point)}, ${metricLabel.toLowerCase()} ${formatSuccess(point.match.entry)}, ${formatCost(costUsdPerTask)} per task${coincident ? `, shared by ${coincident.tiers.map((tier) => TIERS[tier]).join(', ')}` : ''}`}
                aria-pressed={!!selected}
                transform={`translate(${coordinates.x} ${coordinates.y})`}
                className={`group cursor-pointer focus:outline-none ${style.color}`}
                onFocus={() => { setRovingKey(key); onPointFocus(point.tier); }}
                onClick={() => { controls.current.get(key)?.focus(); onInspect(point); }}
                onKeyDown={(event) => handleKey(event, point, providerIndex)}
                data-shape={style.shape}
              >
                <circle r="12" fill="transparent" aria-hidden="true" />
                <g aria-hidden="true" pointerEvents="none">
                  {drawMarker && (
                    <>
                      {(active || count > 1) && <circle r="8" fill="none" stroke="currentColor" strokeWidth={active ? 2.5 : 1} />}
                      <ProviderMarker shape={style.shape} />
                      {count > 1 && <text x="10" y="-8" fill="currentColor" fontSize="10" fontWeight="bold">×{count}</text>}
                    </>
                  )}
                  {dominated && <circle r="10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2 2" className="text-ctp-red" />}
                  <circle r="12" fill="none" stroke="currentColor" strokeWidth="2"
                    className={`text-ctp-text ${selected ? 'opacity-100' : 'opacity-0 group-focus-visible:opacity-100'}`} />
                </g>
              </g>
            );
          });
        })}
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

export function HelperParetoChart({
  providers, catalog = BUNDLED_BENCHMARK_CATALOG, preview, pendingLabel, remoteHostName,
  canJumpToPreset = true, onJumpToPreset, copilotAuto = true,
}: HelperParetoChartProps) {
  const headingId = useId();
  const tableId = useId();
  const axisHelpId = useId();
  const inspectionId = useId();
  const panel = useRef<HTMLElement>(null);
  const inspectionTrigger = useRef<Element | null>(null);
  const dataToggle = useRef<HTMLButtonElement>(null);
  const [benchmarkId, setBenchmarkId] = useState(catalog.benchmarks[0]?.id);
  const [preferLog, setPreferLog] = useState(true);
  const [hiddenProviders, setHiddenProviders] = useState<ReadonlySet<string>>(new Set());
  const [tier, setTier] = useState<AutoLevel>('medium');
  const [hoverTier, setHoverTier] = useState<AutoLevel>();
  const [focusTier, setFocusTier] = useState<AutoLevel>();
  const [selection, setSelection] = useState<PointReference>();
  const [showTable, setShowTable] = useState(false);

  const benchmark = catalog.benchmarks.find(({ id }) => id === benchmarkId) ?? catalog.benchmarks[0];
  // Keep preset rows and previews readable with an empty catalog. An empty entry list cannot produce observations.
  const emptyBenchmark: BenchmarkDataset = { ...BUNDLED_BENCHMARK_CATALOG.benchmarks[0], entries: [] };
  const metricLabel = benchmark?.metricLabel ?? 'Score';
  const providerViews = new Map(providers);
  const inputs = providers.map(([provider, view]) => benchmarkInput(provider, view));
  const view = buildParetoView({ providers: inputs.filter(({ provider }) => !hiddenProviders.has(provider)), benchmark: benchmark ?? emptyBenchmark, preview });
  const activeTier = hoverTier ?? focusTier ?? tier;
  const tierIndex = AUTO_LEVELS.indexOf(activeTier);
  const baseline = view.providers.find(({ points }) => points[tierIndex].match.entry !== null) ?? view.providers[0];
  const comparisons = baseline ? tierComparisons(view, activeTier, baseline.provider) : [];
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
    setTier(point.tier);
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
    setHiddenProviders((previous) => {
      const next = new Set(previous);
      if (!next.delete(provider)) next.add(provider);
      return next;
    });
    if (selection?.provider === provider) setSelection(undefined);
  };
  const logarithmic = preferLog && !view.costDomain.hasZeroCost;
  const pending = pendingLabel ?? (rows.some(({ point }) => point.pending) ? 'Previewing unsaved change…' : null);
  const benchmarkName = benchmark ? `${benchmark.name} ${benchmark.version}` : 'Helper benchmarks';

  return (
    <section data-testid="helper-pareto-chart" aria-labelledby={headingId} className="space-y-3 text-xs text-ctp-text">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <h4 id={headingId} className="self-center text-[13px] font-semibold">Helper preset Pareto curves</h4>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2">
            Benchmark
            <select className={settingsInput} value={benchmark?.id ?? ''} disabled={!benchmark}
              onChange={(event) => { setBenchmarkId(event.currentTarget.value); setSelection(undefined); }}>
              {catalog.benchmarks.map((item) => <option key={item.id} value={item.id}>{item.name} {item.version}</option>)}
            </select>
          </label>
          <div role="group" aria-label="Cost axis scale" className="flex gap-1">
            <Button kind={logarithmic ? 'primary' : 'ghost'} aria-pressed={logarithmic} disabled={view.costDomain.hasZeroCost}
              aria-describedby={view.costDomain.hasZeroCost ? axisHelpId : undefined} onClick={() => setPreferLog(true)}>Log</Button>
            <Button kind={logarithmic ? 'ghost' : 'primary'} aria-pressed={!logarithmic} onClick={() => setPreferLog(false)}>Linear</Button>
          </div>
        </div>
      </div>
      {view.costDomain.hasZeroCost && <p id={axisHelpId} className={settingsHelp}>A visible tier costs $0.00 per task. Zero cannot be shown on a log scale.</p>}
      <div className="space-y-1 rounded-md border border-surface-1 bg-surface-0/40 p-2.5 text-ctp-subtext0">
        {remoteHostName && <p>Comparing presets for {remoteHostName} against viewer-bundled benchmarks ({catalog.asOf})</p>}
        {benchmark ? (
          <>
            <p className="text-ctp-text">{benchmarkName} · {benchmark.metric} · {benchmark.taskCount} tasks · Snapshot {benchmark.snapshotDate}</p>
            <p>Harness: {benchmark.harnessSummary}</p>
            <p>Cost methodology: {benchmark.costMethodology} · Denominator: {benchmark.costDenominator}</p>
            <p className="flex flex-wrap gap-x-3">
              {benchmark.sources.map(({ label, url }) => <a key={`${label}/${url}`} href={url} target="_blank" rel="noreferrer" className="text-ctp-blue underline">{label}</a>)}
            </p>
          </>
        ) : <p>No benchmark dataset is available.</p>}
        <p>Public benchmarks are advisory. They do not affect Auto selection or use local quota and runtime telemetry.</p>
      </div>
      <div role="group" aria-label="Provider visibility" className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        {providers.map(([provider, providerView]) => {
          const visibleSeries = view.providers.find((item) => item.provider === provider);
          const coverage = visibleSeries?.coverage ?? buildParetoView({
            providers: inputs.filter((input) => input.provider === provider), benchmark: benchmark ?? emptyBenchmark, preview,
          }).providers[0].coverage;
          const style = providerStyle(provider);
          const status = [
            providerView.autoEligible && providerView.enabled === false && 'Disabled',
            providerView.autoEligible && providerView.available === false && 'Unavailable',
            !providerView.autoEligible || providerView.autoCandidate === false || (providerDescriptor(provider)?.helperRouting.allowSetting === 'copilotAuto' && !copilotAuto)
              ? 'Excluded from Auto' : isLastResortProvider(provider) && 'Last resort',
          ].filter(Boolean).join(' · ');
          return (
            <button key={provider} type="button" aria-pressed={!!visibleSeries}
              onClick={() => toggleProvider(provider)} data-shape={style.shape}
              className={`focus-ring flex items-start gap-2 rounded-md border border-surface-1 p-2 text-left ${visibleSeries ? 'bg-surface-0' : 'text-ctp-subtext0'}`}>
              <svg viewBox="-9 -9 18 18" aria-hidden="true" className={`h-4 w-4 shrink-0 ${style.color}`}><ProviderMarker shape={style.shape} /></svg>
              <span>
                <span className="font-medium">{providerName(provider)}</span>{status && <span> · {status}</span>}
                <span className="block text-ctp-subtext0">{coverageText(coverage)}</span>
              </span>
            </button>
          );
        })}
      </div>
      <div role="group" aria-label="Compare difficulty tiers" className="flex flex-wrap gap-1.5">
        {AUTO_LEVELS.map((level) => (
          <Button key={level} kind={activeTier === level ? 'primary' : 'ghost'} aria-pressed={tier === level}
            onMouseEnter={() => setHoverTier(level)} onMouseLeave={() => setHoverTier(undefined)}
            onFocus={() => setFocusTier(level)} onBlur={() => setFocusTier(undefined)} onClick={() => setTier(level)}>
            {TIERS[level]}
          </Button>
        ))}
      </div>
      {baseline && (
        <div className="rounded-md border border-surface-1 px-2.5 py-2" data-testid="helper-pareto-comparison">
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
      )}
      <Plot view={view} metricLabel={metricLabel} logarithmic={logarithmic} activeTier={activeTier} inspected={inspected?.point}
        onPointFocus={setTier}
        onInspect={(point) => { inspectionTrigger.current = document.activeElement; inspect(point); }} onDismiss={() => setSelection(undefined)} />
      {view.providers.some(({ segments }) => segments.some(({ regression }) => regression)) && (
        <p className="text-ctp-yellow">Dashed segments: {regressionWarning(metricLabel)}.</p>
      )}
      {view.dominations.length > 0 && (
        <p className="text-ctp-red">Dotted rings mark strictly dominated tiers. A comparable tier costs less or has a higher {metricLabel.toLowerCase()}, without a trade-off.</p>
      )}
      <div aria-live="polite" aria-atomic="true" role="status" className="text-ctp-subtext0">
        {pending && <p>{pending}</p>}
        {inspected && <p>Inspecting {pointName(inspected.point)}.</p>}
      </div>
      <section ref={panel} tabIndex={-1} aria-labelledby={inspectionId} hidden={!inspected}
        className="space-y-2 rounded-md border border-surface-1 bg-surface-0 p-2.5"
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
      <Button ref={dataToggle} onClick={() => setShowTable((visible) => !visible)} aria-expanded={showTable} aria-controls={showTable ? tableId : undefined}>
        {showTable ? 'Hide data' : 'Show data'}
      </Button>
      {showTable && <BenchmarkTable id={tableId} rows={rows} metricLabel={metricLabel} jump={jump}
        onInspect={(point, trigger) => {
          inspectionTrigger.current = trigger;
          flushSync(() => inspect(point));
          panel.current?.focus();
        }}
        caption={benchmark ? `${benchmarkName} · ${benchmark.snapshotDate} · ${benchmark.harnessSummary}` : 'Helper presets · No benchmark dataset available'} />}
    </section>
  );
}
