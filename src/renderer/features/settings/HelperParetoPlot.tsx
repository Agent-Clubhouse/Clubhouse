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
/** A narrow plot is taller, and more so with every result on it, so that crowded marks still have room for their labels. */
const plotHeight = (width: number, detailed: boolean) => (width >= 600 ? 400 : detailed ? 560 : 460);
/** Below the plot area, for the cost ticks and the axis title. */
const FOOT = 49;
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
  /** One line each: more than one where marks overlap. */
  models: string[];
  /** How far from its mark the label may move. Unset, as far as the search goes. */
  reach?: number;
}
interface Box { left: number; top: number; right: number; bottom: number }
interface PlacedLabel extends LabelRequest { box: Box; leader?: { from: Mark; to: Mark } }

const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const markBox = ({ x, y }: Mark): Box => ({ left: x - 7, top: y - 7, right: x + 7, bottom: y + 7 });
/** Marks this close overlap, so no label could sit beside just one: they share one. */
const sameSpot = (a: Mark, b: Mark) => Math.hypot(a.x - b.x, a.y - b.y) <= 8;
const distanceTo = ({ x, y }: Mark, box: Box) => Math.hypot(Math.max(box.left - x, 0, x - box.right), Math.max(box.top - y, 0, y - box.bottom));

/** Whether the straight line from `a` to `b` passes through the box. */
function crossesBox(a: Mark, b: Mark, box: Box): boolean {
  let enter = 0;
  let leave = 1;
  for (const [start, delta, min, max] of [[a.x, b.x - a.x, box.left, box.right], [a.y, b.y - a.y, box.top, box.bottom]]) {
    if (delta === 0) {
      if (start <= min || start >= max) return false;
      continue;
    }
    const first = (min - start) / delta;
    const second = (max - start) / delta;
    enter = Math.max(enter, Math.min(first, second));
    leave = Math.min(leave, Math.max(first, second));
  }
  return enter < leave;
}

const side = (a: Mark, b: Mark, c: Mark) => Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
const crossesLine = (a: Mark, b: Mark, c: Mark, d: Mark) => side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;

function distanceToLine(point: Mark, a: Mark, b: Mark): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const along = clamp(((point.x - a.x) * dx + (point.y - a.y) * dy) / (dx * dx + dy * dy || 1), 0, 1);
  return Math.hypot(point.x - a.x - along * dx, point.y - a.y - along * dy);
}

/**
 * Places for a `w` by `h` label around a mark: square on above, below and beside
 * it, then ever further out. Near the right edge of a `width` plot, above and
 * below also slide left to fit, before beside, where the line to the mark runs.
 * At the y axis a label reads better beside its mark, under a rising line.
 */
function candidates(x: number, y: number, w: number, h: number, reach: number, width: number): Array<{ box: Box; squareOn: boolean }> {
  const at = (left: number, top: number) => ({ left, top, right: left + w, bottom: top + h });
  // 12 clears the ring a selected or dominated mark draws around itself.
  const centred = x - w / 2;
  const fitted = Math.min(centred, width - 2 - w);
  const square = [...new Set([centred, fitted])].flatMap((left) => [at(left, y - 12 - h), at(left, y + 12)]);
  square.push(at(x + 12, y - h / 2), at(x - 12 - w, y - h / 2));
  const further: Array<{ box: Box; cost: number }> = [];
  for (let left = x - w - reach; left <= x + reach; left += 5) {
    for (let top = y - h - reach; top <= y + reach; top += 5) {
      const box = at(left, top);
      const own = distanceTo({ x, y }, box);
      // Of two as near, the one more nearly centred on the mark reads better.
      if (own >= 8 && own <= reach) further.push({ box, cost: own + Math.abs(left + w / 2 - x) * 0.1 });
    }
  }
  return [...square.map((box) => ({ box, squareOn: true })), ...further.sort((a, b) => a.cost - b.cost).map(({ box }) => ({ box, squareOn: false }))];
}

/**
 * Puts each label where it reads as its own mark's: nearer that mark than any
 * other, moving further out until it covers no mark, label or leader. Unless it
 * sits squarely and clearly beside its mark, a leader joins them, and the leader
 * may not pass through a mark, label or leader. Earlier requests place first.
 * Where one doesn't fit, it is tried narrower, with the effort on its own line,
 * and a difficulty's then as its name alone. With no place at all it is left
 * out: its mark still names it on hover or focus.
 */
function placeLabels(requests: readonly LabelRequest[], marks: readonly Mark[], obstacles: readonly Box[], width: number, bottom: number): PlacedLabel[] {
  const taken = [...marks.map(markBox), ...obstacles];
  const placed: PlacedLabel[] = [];
  /** Places the request's label as worded, and says whether it could. */
  const place = (request: LabelRequest): boolean => {
    const { x, y, tiers, models, reach = 120 } = request;
    const w = Math.max((tiers?.length ?? 0) * 6.6, ...models.map((model) => model.length * 6)) + 4;
    const h = 13 + 12 * (models.length - (tiers ? 0 : 1));
    // Marks at the same spot are this label's too.
    const others = marks.filter((mark) => !sameSpot(mark, request));
    for (const { box, squareOn } of candidates(x, y, w, h, reach, width)) {
      // A label square on a mark at the y axis may straddle it; one that needs a leader stays inside the plot.
      if (box.left < (squareOn ? 24 : LEFT + 2) || box.right > width - 2 || box.top < 1 || box.bottom > bottom - 2 || taken.some((other) => overlaps(box, other))) continue;
      const own = distanceTo({ x, y }, box);
      const nearest = Math.min(Infinity, ...others.map((mark) => distanceTo(mark, box)));
      if (nearest < own + 3) continue;
      if (placed.some(({ leader }) => leader && crossesBox(leader.from, leader.to, box))) continue;
      let leader: PlacedLabel['leader'];
      if (!squareOn || nearest < own + 12) {
        if (box.left < LEFT + 2) continue;
        // Ending inside the label's edge keeps a leader off the y axis, which a mark can sit on.
        const to = { x: clamp(x, box.left + 6, box.right - 6), y: clamp(y, box.top, box.bottom) };
        const length = Math.hypot(to.x - x, to.y - y);
        // Starts at the edge of the marker rather than over it.
        const from = { x: x + (to.x - x) * Math.min(6 / length, 0.5), y: y + (to.y - y) * Math.min(6 / length, 0.5) };
        if (others.some((mark) => distanceToLine(mark, from, to) < 6)
          || placed.some((label) => crossesBox(from, to, label.box) || (label.leader && crossesLine(from, to, label.leader.from, label.leader.to)))) continue;
        leader = { from, to };
      }
      taken.push(box);
      placed.push({ ...request, box, leader });
      return true;
    }
    return false;
  };
  for (const request of requests) {
    if (place(request) || place({ ...request, models: request.models.flatMap((model) => model.split(' ')) })) continue;
    if (request.tiers) place({ ...request, models: [] });
  }
  return placed;
}

const modelLabel = ({ canonicalModelId, effort }: { canonicalModelId: string; effort: string }) => `${canonicalModelId.replace(/^claude-/, '')} ${effort}`;

function pointCoordinates(point: ParetoPoint, x: (cost: number) => number, y: (pct: number) => number) {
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
  const height = plotHeight(width, detailed);
  const bottom = height - FOOT;
  const y = (pct: number) => bottom - pct / 100 * (bottom - TOP);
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

  // Difficulties that share a result share its label. Labels place in order of importance, so that a lesser one never
  // crowds out the inspected point's or the active difficulty's: those two, the other selections, then the frontier.
  const used = view.providers.flatMap(({ coincidentGroups }, index) => seriesPoints[index].flatMap((point) => {
    const coordinates = pointCoordinates(point, x, y);
    const tiers = coincidentGroups.find((group) => group.tiers.includes(point.tier))?.tiers ?? [point.tier];
    if (!coordinates || !point.match.plottable || tiers[0] !== point.tier) return [];
    return [{
      ...coordinates, key: pointKey(point), entryKey: benchmarkEntryKey(point.match.entry), model: modelLabel(point.match.entry),
      rank: inspected?.provider === point.provider && tiers.includes(inspected.tier) ? 0 : activeTier && tiers.includes(activeTier) ? 1 : 2,
      tiers: detailed ? tiers.map((level) => TIERS[level]).join(', ') : undefined,
    }];
  })).sort((a, b) => a.rank - b.rank);
  const labelled = new Set(used.map(({ entryKey }) => entryKey));
  const shared: LabelRequest[] = [];
  for (const { model, ...item } of used) {
    const group = shared.find((other) => sameSpot(other, item));
    if (!group) {
      shared.push({ ...item, models: [model] });
      continue;
    }
    if (!group.models.includes(model)) group.models.push(model);
    if (item.tiers) group.tiers = `${group.tiers}, ${item.tiers}`;
  }
  const frontier = landscapePoints.flatMap(({ key, entry, standing }) => {
    if (standing !== 'frontier' || !isPlottableEntry(entry) || labelled.has(key)) return [];
    const mark = { x: x(entry.costUsdPerTask), y: y(entry.successRatePct) };
    // Beside a selected mark, its label would read as that one's.
    return shared.some((other) => sameSpot(other, mark)) ? [] : [{ ...mark, key, models: [modelLabel(entry)], reach: 24 }];
  });
  const marks = [
    ...used,
    ...landscapePoints.flatMap(({ entry }) => (isPlottableEntry(entry) ? [{ x: x(entry.costUsdPerTask), y: y(entry.successRatePct) }] : [])),
  ];
  // Keep clear of the percentages left of the axis, and of the ×N beside a shared mark.
  const text: Box[] = [0, 25, 50, 75, 100].map((pct) => ({ left: LEFT - 36, right: LEFT - 6, top: y(pct) - 7, bottom: y(pct) + 7 }));
  if (!detailed) {
    text.push(...view.providers.flatMap(({ coincidentGroups }) => coincidentGroups.map((group) => (
      markBox({ x: x(group.costUsdPerTask) + 16, y: y(group.successRatePct) - 12 })))));
  }
  const labels = placeLabels([...shared, ...frontier], marks, text, width, bottom);

  return (
    <div role="region" aria-label="Helper preset Pareto plot" className="rounded-md border border-surface-1 bg-surface-0/30 p-2">
      {noTiers}
      <p className="sr-only">
        {detailed ? 'Each mark is a benchmarked model and effort. Use Left and Right to move by cost, Enter or Space to select, and Escape to dismiss.'
          : 'Each mark is a selected difficulty. Use Left and Right to move along a provider, Up and Down to change provider, Enter or Space to inspect, and Escape to dismiss.'}
      </p>
      <div ref={measured}>
        <svg viewBox={`0 0 ${width} ${height}`} className="block w-full h-auto select-none">
          <g aria-hidden="true" className={`${textRole.meta} text-ctp-subtext0`} fill="currentColor">
            {[0, 25, 50, 75, 100].map((pct) => (
              <g key={pct}>
                <line x1={LEFT} y1={y(pct)} x2={plotRight} y2={y(pct)} stroke="currentColor" strokeOpacity={pct === 0 ? 0.55 : 0.24} />
                <text x={LEFT - 8} y={y(pct) + 4} textAnchor="end">{pct}%</text>
              </g>
            ))}
            {ticks.map((tick) => (
              <g key={tick.x}>
                <line x1={tick.x} y1={TOP} x2={tick.x} y2={bottom + 4} stroke="currentColor" strokeOpacity={0.24} />
                <text x={tick.x} y={bottom + 19} textAnchor="middle">{formatAxisCost(tick.cost)}</text>
              </g>
            ))}
            <text x="14" y={(TOP + bottom) / 2} textAnchor="middle" transform={`rotate(-90 14 ${(TOP + bottom) / 2})`}>{metricLabel}</text>
            <text x={(LEFT + plotRight) / 2} y={height - 9} textAnchor="middle">Approximate USD / task ({logarithmic ? 'log' : 'linear'})</text>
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
                const start = pointCoordinates(from, x, y);
                const end = pointCoordinates(to, x, y);
                return start && end && (
                  <line key={to.tier} x1={start.x} y1={start.y} x2={end.x} y2={end.y} stroke="currentColor" strokeWidth="1.8" strokeDasharray="1 4" strokeLinecap="round" />
                );
              })}
              {current.map((point) => {
                const coordinates = pointCoordinates(point, x, y);
                return coordinates && (
                  <g key={point.tier} transform={`translate(${coordinates.x} ${coordinates.y})`}><ProviderMarker shape={providerStyle(provider).shape} hollow /></g>
                );
              })}
            </g>
          ))}
          {view.providers.flatMap(({ provider, segments }) => segments.map(({ from, to, regression, regressionReason }) => {
            const start = pointCoordinates(from, x, y);
            const end = pointCoordinates(to, x, y);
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
              const coordinates = pointCoordinates(point, x, y);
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
          {labels.map(({ key, leader }) => leader && (
            <line key={key} data-testid="helper-pareto-leader" data-label-for={key} x1={leader.from.x} y1={leader.from.y} x2={leader.to.x} y2={leader.to.y}
              className="text-ctp-subtext0" stroke="currentColor" strokeWidth="1" aria-hidden="true" pointerEvents="none" />
          ))}
          {labels.map(({ key, tiers, models, box }) => {
            const centre = (box.left + box.right) / 2;
            return (
              <text key={key} data-testid="helper-pareto-label" data-label-for={key} x={centre} y={box.top + 10} textAnchor="middle" aria-hidden="true" pointerEvents="none"
                className={textRole.meta} fill="currentColor" stroke="rgb(var(--ctp-base))" strokeWidth="3" paintOrder="stroke">
                {tiers && <tspan data-testid="helper-pareto-tier-label" x={centre} className={glyphText.chartLabel}>{tiers}</tspan>}
                {models.map((model, line) => (
                  <tspan key={line} data-testid="helper-pareto-model-label" x={centre} dy={line || tiers ? 12 : 0}>{model}</tspan>
                ))}
              </text>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
