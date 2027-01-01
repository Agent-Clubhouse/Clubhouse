/** The helper chart's plot: cost against success, one marker per benchmark point, with labels kept apart. */
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { benchmarkEntryKey, isPlottableEntry, type LandscapePoint, type ParetoPoint, type ParetoView, type ProviderLandscape } from '../../../shared/helper-benchmarks';
import { AUTO_LEVELS, type AutoLevel } from '../../../shared/helper-routing';
import { BUILTIN_PROVIDER_IDS } from '../../../shared/providers/descriptors';
import { glyphText, textRole } from '../../components/typography';
import { settingsHelp } from './SettingsLayout';
import { providerName } from './helper-auto-pick';
import { formatAxisCost, formatCost, formatSuccess, pointKey, pointName, standingText, TIERS } from './helper-chart-text';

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
const TOP = 16;
const HEIGHT = 340;
const BOTTOM = HEIGHT - 49;
/** The viewBox width until the plot is measured, and the least it draws at. */
const DEFAULT_WIDTH = 600;
const MIN_WIDTH = 320;

/** The plot draws one unit per CSS pixel, so its text keeps its size however narrow the page is. */
function useMeasuredWidth() {
  const [node, ref] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  useEffect(() => {
    if (!node || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => {
      const measured = Math.round(entry?.contentRect.width ?? 0);
      if (measured > 0) setWidth(Math.max(MIN_WIDTH, measured));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return { ref, width };
}

interface Mark { x: number; y: number }
interface LabelRequest extends Mark {
  key: string;
  /** The difficulties using this mark, while tuning one CLI. */
  tiers?: string;
  model: string;
  /** How far from its mark the label may move. Unset, as far as the search goes. */
  reach?: number;
}
interface Box { left: number; top: number; right: number; bottom: number }
interface PlacedLabel extends LabelRequest { box: Box; leader: boolean }

const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const markBox = ({ x, y }: Mark): Box => ({ left: x - 7, top: y - 7, right: x + 7, bottom: y + 7 });

/**
 * Puts each label beside its mark, moving further out until it covers no mark
 * or other label. Earlier requests place first. One with no free place is left
 * out rather than drawn over another: its mark still names it on hover or focus.
 */
function placeLabels(requests: readonly LabelRequest[], marks: readonly Mark[], width: number): PlacedLabel[] {
  const taken = marks.map(markBox);
  return requests.flatMap((request) => {
    const { x, y, tiers, model, reach = 84 } = request;
    const w = Math.max((tiers?.length ?? 0) * 6.6, model.length * 6) + 4;
    const h = tiers ? 25 : 13;
    const centred = clamp(x - w / 2, LEFT, width - w - 2);
    for (let gap = 0; gap <= reach; gap += 14) {
      // 12 clears the ring a selected or dominated mark draws around itself.
      const above = y - 12 - h - gap;
      const below = y + 12 + gap;
      const right = x + 12 + gap;
      const left = x - 12 - gap - w;
      const level = y - h / 2;
      const places = [[centred, above], [centred, below], [right, level], [left, level], [x + 6, above], [x - 6 - w, above], [x + 6, below], [x - 6 - w, below]];
      for (const [l, t] of places) {
        const box = { left: l, top: t, right: l + w, bottom: t + h };
        if (l < LEFT || box.right > width - 2 || t < 1 || box.bottom > BOTTOM - 2 || taken.some((other) => overlaps(box, other))) continue;
        taken.push(box);
        return [{ ...request, box, leader: gap > 0 }];
      }
    }
    return [];
  });
}

const modelLabel = ({ canonicalModelId, effort }: { canonicalModelId: string; effort: string }) => `${canonicalModelId.replace(/^claude-/, '')} ${effort}`;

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
  const { ref: measured, width } = useMeasuredWidth();
  const plotRight = width - 35;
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
  const x = (cost: number) => LEFT + ((logarithmic ? Math.log10(cost) : cost) - low) / (high - low) * (plotRight - LEFT);
  const ticks = Array.from({ length: 5 }, (_, index) => {
    const scaled = low + (high - low) * index / 4;
    return { x: LEFT + (plotRight - LEFT) * index / 4, cost: logarithmic ? 10 ** scaled : scaled };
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

  // Difficulties that share a result share its label. What is selected places first, then the rest of the frontier.
  const used = view.providers.flatMap(({ coincidentGroups }, index) => seriesPoints[index].flatMap((point) => {
    const coordinates = pointCoordinates(point, x);
    const tiers = coincidentGroups.find((group) => group.tiers.includes(point.tier))?.tiers ?? [point.tier];
    if (!coordinates || !point.match.plottable || tiers[0] !== point.tier) return [];
    return [{
      ...coordinates, key: pointKey(point), entryKey: benchmarkEntryKey(point.match.entry), model: modelLabel(point.match.entry),
      tiers: detailed ? tiers.map((level) => TIERS[level]).join(', ') : undefined,
    }];
  }));
  const labelled = new Set(used.map(({ entryKey }) => entryKey));
  const frontier = landscapePoints.flatMap(({ key, entry, standing }) => (standing === 'frontier' && isPlottableEntry(entry) && !labelled.has(key)
    ? [{ key, x: x(entry.costUsdPerTask), y: y(entry.successRatePct), model: modelLabel(entry), reach: 14 }] : []));
  const marks = [
    ...used,
    // Keep clear of the ×N beside a shared mark.
    ...(detailed ? [] : view.providers.flatMap(({ coincidentGroups }) => coincidentGroups.map((group) => (
      { x: x(group.costUsdPerTask) + 16, y: y(group.successRatePct) - 12 })))),
    ...landscapePoints.flatMap(({ entry }) => (isPlottableEntry(entry) ? [{ x: x(entry.costUsdPerTask), y: y(entry.successRatePct) }] : [])),
  ];
  const labels = placeLabels([...used, ...frontier], marks, width);

  return (
    <div role="region" aria-label="Helper preset Pareto plot" className="rounded-md border border-surface-1 bg-surface-0/30 p-2">
      {noTiers}
      <p className="sr-only">
        {detailed ? 'Each mark is a benchmarked model and effort. Use Left and Right to move by cost, Enter or Space to select, and Escape to dismiss.'
          : 'Each mark is a selected difficulty. Use Left and Right to move along a provider, Up and Down to change provider, Enter or Space to inspect, and Escape to dismiss.'}
      </p>
      <div ref={measured}>
        <svg viewBox={`0 0 ${width} ${HEIGHT}`} className="block w-full h-auto select-none">
          <g aria-hidden="true" className={`${textRole.meta} text-ctp-subtext0`} fill="currentColor">
            {[0, 25, 50, 75, 100].map((pct) => (
              <g key={pct}>
                <line x1={LEFT} y1={y(pct)} x2={plotRight} y2={y(pct)} stroke="currentColor" strokeOpacity={pct === 0 ? 0.55 : 0.24} />
                <text x={LEFT - 8} y={y(pct) + 4} textAnchor="end">{pct}%</text>
              </g>
            ))}
            {ticks.map((tick) => (
              <g key={tick.x}>
                <line x1={tick.x} y1={TOP} x2={tick.x} y2={BOTTOM + 4} stroke="currentColor" strokeOpacity={0.24} />
                <text x={tick.x} y={BOTTOM + 19} textAnchor="middle">{formatAxisCost(tick.cost)}</text>
              </g>
            ))}
            <text x="14" y={(TOP + BOTTOM) / 2} textAnchor="middle" transform={`rotate(-90 14 ${(TOP + BOTTOM) / 2})`}>{metricLabel}</text>
            <text x={(LEFT + plotRight) / 2} y={HEIGHT - 9} textAnchor="middle">Approximate USD / task ({logarithmic ? 'log' : 'linear'})</text>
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
          {/* Every leader first, so each label's halo covers the ones that cross it. */}
          {labels.map(({ key, x: markX, y: markY, box, leader }) => leader && (
            <line key={key} x1={markX} y1={markY} x2={clamp(markX, box.left, box.right)} y2={clamp(markY, box.top, box.bottom)}
              className="text-ctp-subtext0" stroke="currentColor" strokeWidth="1" strokeOpacity="0.7" aria-hidden="true" pointerEvents="none" />
          ))}
          {labels.map(({ key, tiers, model, box }) => {
            const centre = (box.left + box.right) / 2;
            return (
              <text key={key} data-testid="helper-pareto-label" x={centre} y={box.top + 10} textAnchor="middle" aria-hidden="true" pointerEvents="none"
                className={textRole.meta} fill="currentColor" stroke="rgb(var(--ctp-base))" strokeWidth="3" paintOrder="stroke">
                {tiers && <tspan data-testid="helper-pareto-tier-label" x={centre} className={glyphText.chartLabel}>{tiers}</tspan>}
                <tspan data-testid="helper-pareto-model-label" x={centre} dy={tiers ? 12 : 0}>{model}</tspan>
              </text>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
