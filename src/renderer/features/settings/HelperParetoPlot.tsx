/** The helper chart's plot: cost against success, one marker per benchmark point, with labels kept apart. */
import { type KeyboardEvent, useRef, useState } from 'react';
import { benchmarkEntryKey, isPlottableEntry, type LandscapePoint, type ParetoPoint, type ParetoView, type ProviderLandscape } from '../../../shared/helper-benchmarks';
import { AUTO_LEVELS, type AutoLevel } from '../../../shared/helper-routing';
import { BUILTIN_PROVIDER_IDS } from '../../../shared/providers/descriptors';
import { glyphText, textRole } from '../../components/typography';
import { settingsHelp } from './SettingsLayout';
import { providerName } from './helper-auto-pick';
import { formatCost, formatSuccess, pointKey, pointName, standingText, TIERS } from './helper-chart-text';

const PROVIDER_STYLES = [
  { shape: 'circle', color: 'text-ctp-peach' },
  { shape: 'square', color: 'text-ctp-green' },
  { shape: 'triangle', color: 'text-ctp-mauve' },
  { shape: 'diamond', color: 'text-ctp-blue' },
] as const;
const FALLBACK_PROVIDER_STYLE = { shape: 'circle', color: 'text-ctp-overlay1' } as const;
type MarkerShape = (typeof PROVIDER_STYLES)[number]['shape'];

export function providerStyle(provider: string) {
  const index = BUILTIN_PROVIDER_IDS.findIndex((id) => id === provider);
  return PROVIDER_STYLES[index] ?? FALLBACK_PROVIDER_STYLE;
}

export function ProviderMarker({ shape, hollow = false }: { shape: MarkerShape; hollow?: boolean }) {
  const paint = hollow ? { fill: 'none', stroke: 'currentColor', strokeWidth: 1.6 } : { fill: 'currentColor' };
  switch (shape) {
    case 'circle': return <circle r="4.5" {...paint} />;
    case 'square': return <rect x="-4.5" y="-4.5" width="9" height="9" {...paint} />;
    case 'triangle': return <path d="M0 -6 L5.6 4 L-5.6 4Z" {...paint} />;
    case 'diamond': return <path d="M0 -6 L6 0 L0 6 L-6 0Z" {...paint} />;
  }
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

const y = (pct: number) => BOTTOM - pct / 100 * (BOTTOM - TOP);

function pointCoordinates(point: ParetoPoint, x: (cost: number) => number) {
  if (!point.match.plottable) return null;
  const { costUsdPerTask, successRatePct } = point.match.entry;
  return { x: x(costUsdPerTask), y: y(successRatePct) };
}

export function Plot({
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
  const ticks = Array.from({ length: 5 }, (_, index) => {
    const scaled = low + (high - low) * index / 4;
    return { x: LEFT + (RIGHT - LEFT) * index / 4, cost: logarithmic ? 10 ** scaled : scaled };
  });

  /** Left and Right move along a series, Up and Down go to the nearest mark of the next series that has one. */
  const handleKey = <T,>(event: KeyboardEvent<SVGGElement>, point: T, marks: {
    series: readonly T[][];
    index: number;
    distance: (a: T, b: T) => number;
    focus: (point: T) => void;
    onSelect: (point: T) => void;
    onEscape: () => void;
  }) => {
    const { series, index, distance } = marks;
    let next: T | undefined;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight':
        next = series[index][series[index].indexOf(point) + (event.key === 'ArrowLeft' ? -1 : 1)];
        break;
      case 'ArrowUp':
      case 'ArrowDown': {
        const direction = event.key === 'ArrowUp' ? -1 : 1;
        for (let other = index + direction; other >= 0 && other < series.length; other += direction) {
          next = [...series[other]].sort((a, b) => distance(a, point) - distance(b, point))[0];
          if (next) break;
        }
        break;
      }
      case 'Enter':
      case ' ':
        marks.onSelect(point);
        break;
      case 'Escape':
        marks.onEscape();
        break;
      default: return;
    }
    event.preventDefault();
    if (next) marks.focus(next);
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
        <g aria-hidden="true" className={`${textRole.meta} text-ctp-subtext0`} fill="currentColor">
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
              onKeyDown={(event) => handleKey(event, point, {
                series: landscapeSeries, index: seriesIndex, onSelect: onLandscapeActivate, onEscape: onLandscapeDismiss,
                distance: (a, b) => Math.abs(x(a.entry.costUsdPerTask ?? 0) - x(b.entry.costUsdPerTask ?? 0)),
                focus: (next) => landscapeControls.current.get(next.key)?.focus(),
              })}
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
                    {count > 1 && !detailed && <text x="10" y="-8" fill="currentColor" className={glyphText.chartCount}>×{count}</text>}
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
                onKeyDown={(event) => handleKey(event, point, {
                  series: seriesPoints, index: providerIndex, onSelect: onInspect, onEscape: onDismiss,
                  distance: (a, b) => Math.abs(AUTO_LEVELS.indexOf(a.tier) - AUTO_LEVELS.indexOf(b.tier)),
                  focus: (next) => controls.current.get(pointKey(next))?.focus(),
                })}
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
            className={glyphText.chartLabel} fill="currentColor" stroke="rgb(var(--ctp-base))" strokeWidth="3" paintOrder="stroke">
            {text}
          </text>
        ))}
      </svg>
    </div>
  );
}
