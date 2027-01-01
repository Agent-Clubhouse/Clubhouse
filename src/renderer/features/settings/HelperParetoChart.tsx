import { useId, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  AUTO_LEVEL_FOLLOWS, AUTO_LEVELS, isAutoBoundLevel, isLastResortProvider, type AutoLevel, type PresetCell, type PresetCellView, type PresetChoice,
  type ProviderRoutingView,
} from '../../../shared/helper-routing';
import {
  assignableCells, benchmarkEntryKey, buildBenchmarkLandscape, buildParetoView, BUNDLED_BENCHMARK_CATALOG, isPlottableEntry, tierComparisons,
  type BenchmarkCatalog, type LandscapePoint, type ParetoCellInput, type ParetoPoint, type ParetoProviderInput, type ParetoView,
} from '../../../shared/helper-benchmarks';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { TabList, tabPanelProps } from '../../components/TabList';
import { providerName, type Eligible } from './helper-auto-pick';
import { suboptimalChoices, type SuboptimalChoice } from './helper-chart-tuning';
import { settingsHelp, settingsInput } from './SettingsLayout';
import {
  availabilityText, choiceName, COST_BASIS, entryName, formatCost, formatSuccess, number, pointKey, pointName, type PointReference, pointWarnings,
  provenance, regressionWarning, standingText, TIERS, UNAVAILABLE,
} from './helper-chart-text';
import { Plot, ProviderMarker, providerStyle } from './HelperParetoPlot';
import { ALL_PROVIDERS, BenchmarkTable, type DataRow, LandscapeTable, PointModel, PointWarnings } from './HelperBenchmarkTables';

export { AUTO_OPTIMIZE_PENDING, AutoOptimizeControls, useAutoOptimize } from './HelperAutoOptimize';

interface HelperParetoChartProps {
  providers: ReadonlyArray<[string, ProviderRoutingView]>;
  catalog?: BenchmarkCatalog;
  preview?: Readonly<Record<string, Partial<Record<AutoLevel, PresetCell | null>>>>;
  pendingLabel?: string | null;
  remoteHostName?: string;
  canJumpToPreset?: boolean;
  onJumpToPreset?: (provider: string, tier: AutoLevel) => void;
  copilotAuto?: boolean;
  /** The selected dataset. */
  benchmarkId: string;
  onBenchmarkChange: (id: string) => void;
  /** The CLI being tuned. */
  focusProvider?: string;
  onFocusProviderChange: (provider: string | undefined) => void;
  /** Saves one preset picked on the chart, and says whether it was saved. Unset, the chart only shows results. */
  onAssignPreset?: (provider: string, tier: AutoLevel, cell: PresetCell) => Promise<boolean>;
  /** Something is being saved, so picking on the chart waits. */
  assignDisabled?: boolean;
  /** Opens the Auto-optimize review. Unset when it has nothing to suggest. */
  onPreviewOptimize?: () => void;
}

export type JumpToPreset = NonNullable<HelperParetoChartProps['onJumpToPreset']>;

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

/** Shared by the two preset editors. Called only by their jump actions. */
export function focusHelperPreset(control: HTMLElement | null, row = control): void {
  if (!control) return;
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  row?.scrollIntoView?.({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' });
  control.focus({ preventScroll: true });
}

/** Scrolls only as far as needed, so the chart and its benchmark stay in view where they fit. Focus stays put. */
function bringIntoView(element: HTMLElement | null): void {
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  element?.scrollIntoView?.({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'nearest' });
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
        <h5 id={headingId} className={`min-w-0 flex-1 ${textRole.subheading}`}>
          {count === 1 ? '1 difficulty has a better option on this benchmark' : `${count} difficulties have a better option on this benchmark`}
        </h5>
        {onPreviewOptimize && <Button onClick={onPreviewOptimize}>Preview Auto-optimize</Button>}
      </div>
      <ul className="space-y-1.5 text-ctp-subtext0">
        {tuning ? choices.map((choice) => (
          <li key={benchmarkEntryKey(choice.entry)} className="break-words">
            <span className={`${textRole.emphasis} text-ctp-text`}>{tierList(choice.tiers)}</span>: {suboptimalText(choice)}
          </li>
        )) : byProvider.map((group) => {
          const [first] = group;
          const tiers = AUTO_LEVELS.filter((level) => group.some((choice) => choice.tiers.includes(level)));
          return (
            <li key={first.provider} className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1"><span className={`${textRole.emphasis} text-ctp-text`}>{providerName(first.provider)}</span> · {tierList(tiers)}</span>
              <Button onClick={() => onTune(first)}>Tune {providerName(first.provider)}</Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** A view choice, not an action: the same neutral segments as the app's other two-way switches. */
const segmentClass = (selected: boolean) =>
  `h-6 px-2 rounded-[5px] ${textRole.compact} cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-ring ${selected ? 'bg-surface-1 text-ctp-text' : 'text-ctp-subtext1 hover:text-ctp-text'}`;
const tabClass = (selected: boolean) =>
  `focus-ring rounded-md border px-2.5 py-1 ${textRole.compact} ${textRole.emphasis} ${selected ? 'border-ctp-overlay1 bg-surface-0 text-ctp-text' : 'border-surface-1 text-ctp-subtext1 hover:bg-surface-0/60 hover:text-ctp-text'}`;

const plottedCosts = (view: ParetoView | undefined) =>
  view?.providers.flatMap(({ points }) => points.flatMap(({ match }) => (match.plottable ? [match.entry.costUsdPerTask] : []))) ?? [];

/**
 * Smart routing's benchmark chart (#6101, #6238). The overview shows only what
 * each CLI's difficulties use now. A CLI's own tab shows every result it has,
 * and where the page can save, picking one assigns it to the chosen difficulty.
 */
export function HelperParetoChart({
  providers, catalog = BUNDLED_BENCHMARK_CATALOG, preview, pendingLabel, remoteHostName,
  canJumpToPreset = true, onJumpToPreset, copilotAuto = true, benchmarkId, onBenchmarkChange,
  focusProvider, onFocusProviderChange, onAssignPreset, assignDisabled = false, onPreviewOptimize,
}: HelperParetoChartProps) {
  const headingId = useId();
  const tabsId = useId();
  const tableId = useId();
  const axisHelpId = useId();
  const inspectionId = useId();
  const panel = useRef<HTMLElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const inspectionTrigger = useRef<Element | null>(null);
  const dataToggle = useRef<HTMLButtonElement>(null);
  const landscapeTableId = useId();
  const comparisonId = useId();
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
  const { metricLabel } = benchmark;
  const benchmarkName = `${benchmark.name} ${benchmark.version}`;
  const providerViews = new Map(providers);
  const tunable = providers.filter(([, view]) => view.autoEligible).map(([provider]) => provider);
  // A CLI that is gone since shows the overview.
  const tuned = focusProvider !== undefined && tunable.includes(focusProvider) ? focusProvider : undefined;
  const isVisible = (provider: string) => {
    const item = providerViews.get(provider);
    return visibility.get(provider) ?? !(item?.autoEligible && item.enabled === false);
  };
  const isShown = (provider: string) => (tuned === undefined ? isVisible(provider) : provider === tuned);
  const inputs = providers.map(([provider, view]) => benchmarkInput(provider, view));
  const shownInputs = inputs.filter(({ provider }) => isShown(provider));
  const view = buildParetoView({ providers: shownInputs, benchmark, preview });
  const currentView = preview ? buildParetoView({ providers: shownInputs, benchmark }) : undefined;
  const fullLandscape = useMemo(() => buildBenchmarkLandscape(benchmark, providers), [benchmark, providers]);
  const offered = useMemo(() => new Map(
    providers.map(([provider, item]): [string, Map<string, PresetCell>] => [provider, assignableCells(provider, item, benchmark)])), [benchmark, providers]);
  const landscape = fullLandscape.filter(({ provider }) => isShown(provider));
  const candidates = tuned === undefined ? [] : landscape;
  const costs = [
    ...candidates.flatMap(({ points }) => points.flatMap(({ entry }) => (isPlottableEntry(entry) ? [entry.costUsdPerTask] : []))),
    ...plottedCosts(view), ...plottedCosts(currentView),
  ];
  const costDomain = costs.length ? { min: Math.min(...costs), max: Math.max(...costs), hasZeroCost: costs.includes(0) } : view.costDomain;
  // The alert is about what is saved, so a preview doesn't clear it.
  const suboptimal = suboptimalChoices(currentView ?? view, benchmark, providers, offered);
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
    onFocusProviderChange(next);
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
    flushSync(() => setPinnedKey(point.key));
    assign(point);
    bringIntoView(detail.current);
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
      : !providerView.cells[point.tier] ? 'The host did not provide this tier' : undefined;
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
    <section data-testid="helper-pareto-chart" aria-labelledby={headingId} className={`space-y-4 ${textRole.control}`}>
      <div className="space-y-1">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h4 id={headingId} className={`self-center ${textRole.sectionTitle}`}>Helper preset Pareto curves</h4>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2">
              Benchmark
              <select className={settingsInput} value={benchmark.id}
                onChange={(event) => {
                  onBenchmarkChange(event.currentTarget.value);
                  setSelection(undefined);
                  setSaveNotice(undefined);
                  clearLandscape();
                }}>
                {catalog.benchmarks.map((item) => <option key={item.id} value={item.id}>{item.name} {item.version}</option>)}
              </select>
            </label>
            <span className={settingsHelp} aria-hidden="true">Cost axis</span>
            <div role="group" aria-label="Cost axis scale" className="inline-flex gap-0.5 p-0.5 rounded-[7px] bg-ctp-crust">
              <button type="button" className={segmentClass(logarithmic)} aria-pressed={logarithmic} disabled={costDomain.hasZeroCost}
                aria-describedby={costDomain.hasZeroCost ? axisHelpId : undefined} onClick={() => setPreferLog(true)}>Log</button>
              <button type="button" className={segmentClass(!logarithmic)} aria-pressed={!logarithmic} onClick={() => setPreferLog(false)}>Linear</button>
            </div>
          </div>
        </div>
        <p className={settingsHelp}>
          {benchmarkName} · {benchmark.metric} · {benchmark.taskCount} tasks · Snapshot {benchmark.snapshotDate}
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
            <svg viewBox="-8 -8 16 16" aria-hidden="true" className={`h-5 w-5 shrink-0 ${providerStyle(tuned).color}`}><ProviderMarker shape={providerStyle(tuned).shape} /></svg>
            <p className="min-w-0 flex-1">
              <span className={textRole.emphasis}>{providerName(tuned)}</span>
              <span className="text-ctp-subtext0">{tunedStatus && ` · ${tunedStatus}`} · {coverageSummary(tunedSeries.coverage, benchmarkName)}</span>
            </p>
            <Button kind="quiet" onClick={() => openProviderFromPanel(undefined)}>Back to all providers</Button>
          </div>
        )}
        <SuboptimalAlert choices={suboptimal} tuning={tuned !== undefined} onPreviewOptimize={onPreviewOptimize}
          onTune={({ provider, tiers }) => openProviderFromPanel(provider, tiers[0])} />
        {tuned === undefined ? (
          <div role="group" aria-label="Provider visibility" className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,230px),1fr))] gap-2">
            {providers.map(([provider, providerView]) => {
              const visibleSeries = view.providers.find((item) => item.provider === provider);
              const coverage = visibleSeries?.coverage ?? buildParetoView({
                providers: inputs.filter((input) => input.provider === provider), benchmark, preview,
              }).providers[0].coverage;
              const style = providerStyle(provider);
              const status = providerStatus(provider, providerView, copilotAuto);
              return (
                <button key={provider} type="button" aria-pressed={!!visibleSeries}
                  onClick={() => toggleProvider(provider)} data-shape={style.shape}
                  className={`focus-ring flex min-w-0 items-start gap-2.5 rounded-md border p-2.5 text-left cursor-pointer hover:bg-surface-0 ${visibleSeries ? 'border-ctp-overlay1 bg-surface-0/50' : 'border-dashed border-ctp-overlay1 text-ctp-subtext1'}`}>
                  <svg viewBox="-8 -8 16 16" aria-hidden="true" className={`h-5 w-5 shrink-0 ${style.color}`}><ProviderMarker shape={style.shape} hollow={!visibleSeries} /></svg>
                  <span className="min-w-0">
                    <span className={`${textRole.label} ${textRole.emphasis}`}>{providerName(provider)}</span>{status && <span className="text-ctp-subtext1"> · {status}</span>}
                    <span className="block text-ctp-subtext1">{coverageSummary(coverage, benchmarkName)}</span>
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
                    <span className={`block ${textRole.emphasis}`}>{TIERS[level]}</span>{' '}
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
          onInspect={(point) => {
            inspectionTrigger.current = document.activeElement;
            flushSync(() => inspect(point));
            bringIntoView(panel.current);
          }} onDismiss={() => setSelection(undefined)} />
        {costs.length > 0 && (
          <div ref={detail} className="min-h-[52px] space-y-0.5 text-ctp-subtext0" data-testid="helper-pareto-landscape-detail">
            {landscapePoint ? (
              <>
                <p className={`${textRole.emphasis} text-ctp-text`}>{entryName(landscapePoint.entry)} · {providerName(landscapePoint.provider)}</p>
                <p>{metricLabel}: {formatSuccess(landscapePoint.entry)} · Approx. cost/task: {formatCost(landscapePoint.entry.costUsdPerTask)} · {standingText(landscapePoint, metricLabel)}</p>
                <p>{landscapeUse(landscapePoint) ?? 'Not selected for a tier'} · {availabilityText(landscapePoint)}</p>
                {landscapeAssignment && <p>{landscapeAssignment.text}</p>}
              </>
            ) : tuned === undefined ? (
              <p>Marks are the models your difficulties use. Point or select for score and cost; open a provider for its other models.</p>
            ) : (
              <p>
                Marks labeled with a difficulty are your choices. Small filled marks are on this CLI’s Pareto frontier, and hollow ones are beaten by a cheaper or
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
            <h5 id={inspectionId} className={textRole.subheading}>Preset inspection{inspected ? ` · ${pointName(inspected.point)}` : ''}</h5>
            <Button kind="quiet" onClick={dismiss}>Dismiss inspection</Button>
          </div>
          {/* The panel can be scrolled to on its own, so it says what its numbers are measured by. */}
          <p className={textRole.caption}>
            {benchmarkName} · {benchmark.metric} · Snapshot {benchmark.snapshotDate}. Advisory only. Press Escape or Dismiss inspection to return to the chart.
          </p>
          {related.map(({ point, warnings, provenance: source, resolvedModel }) => {
            const entry = point.match.entry;
            const goTo = jump(point);
            return (
              <div key={pointKey(point)} className="space-y-1 border-t border-surface-1 pt-2">
                {related.length > 1 && <h6 className={textRole.subheading}>{TIERS[point.tier]}</h6>}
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
          <Button onClick={() => setShowLandscape((visible) => !visible)} aria-expanded={showLandscape} aria-controls={showLandscape ? landscapeTableId : undefined}>
            {showLandscape ? 'Hide all benchmarked models' : 'Show all benchmarked models'}
          </Button>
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
              <p className={textRole.emphasis}>{TIERS[activeTier]} comparison · Baseline: {providerName(baseline.provider)}</p>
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
            panel.current?.focus({ preventScroll: true });
            bringIntoView(panel.current);
          }}
          caption={`${benchmarkName} · ${benchmark.snapshotDate} · ${benchmark.harnessSummary}`} />}
        {showLandscape && (
          <LandscapeTable id={landscapeTableId} landscape={landscape} metricLabel={metricLabel} benchmarkName={benchmarkName} use={landscapeUse}
            assign={assigning ? {
              tier, disabled: assignDisabled, onAssign: assign,
              state: (point) => (assignment(point)?.cell ? 'assignable' : usesNow(point) ? 'current' : 'unavailable'),
            } : undefined} />
        )}
      </div>
      <div className="space-y-1.5 text-ctp-subtext0">
        <p>Public benchmarks are advisory. They do not affect Auto selection or use local quota and runtime telemetry.</p>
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
      </div>
    </section>
  );
}
