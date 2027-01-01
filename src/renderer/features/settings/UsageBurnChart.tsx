/**
 * Accessible zero-dependency SVG burn history chart for Settings > Usage (#5936 Phase 3).
 * Plots count-up `% used` (0% -> 100%) from the 15-day quota-history v2 series,
 * with reset boundary markers and optional Auto reserve ceiling reference line.
 */
import { useState, type KeyboardEvent, type PointerEvent } from 'react';
import { textRole } from '../../components/typography';
import { sameReset, type QuotaHistorySampleV2 } from '../../../shared/quota-pace';
import type { ProviderQuotaHistorySeries } from '../../../shared/usage-summary';
import { settingsHelp } from './SettingsLayout';
import { useElementWidth } from './usage-element-width';

/** Drawn 1:1 with the pane so text stays readable; this is the width before it can be measured. */
const DEFAULT_W = 560;
const SVG_H = 160;
const PAD_LEFT = 36;
const PAD_RIGHT = 12;
const PAD_TOP = 12;
const PAD_BOTTOM = 24;
const PLOT_H = SVG_H - PAD_TOP - PAD_BOTTOM;

const clampPercent = (v: number): number => Math.min(100, Math.max(0, v));

function formatAxisDate(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function seriesDisplayName(s: ProviderQuotaHistorySeries): string {
  return s.group ? `${s.group} · ${s.label}` : s.label;
}

interface ChartGeometry {
  segments: string[];
  singleDots: Array<{ x: number; y: number }>;
  latestDot: { x: number; y: number };
  resetLines: Array<{ x: number; at: number }>;
  startLabel: string;
  endLabel: string;
  minUsed: number;
  maxUsed: number;
  latestUsed: number;
  points: Array<{ x: number; y: number; at: number; used: number }>;
}

function buildGeometry(samples: readonly QuotaHistorySampleV2[], width: number): ChartGeometry {
  const ordered = samples.slice().sort((a, b) => a.at - b.at);
  const firstAt = ordered[0].at;
  const lastAt = ordered[ordered.length - 1].at;
  const span = Math.max(1, lastAt - firstAt);

  const xOf = (at: number): number => PAD_LEFT + ((at - firstAt) / span) * (width - PAD_LEFT - PAD_RIGHT);
  const yOf = (used: number): number => PAD_TOP + ((100 - clampPercent(used)) / 100) * PLOT_H;

  const groups: Array<Array<{ x: number; y: number }>> = [];
  const resetLines: Array<{ x: number; at: number }> = [];
  let current: Array<{ x: number; y: number }> = [];
  let minUsed = 100;
  let maxUsed = 0;

  for (let i = 0; i < ordered.length; i++) {
    const s = ordered[i];
    const used = clampPercent(s.usedPercent);
    if (used < minUsed) minUsed = used;
    if (used > maxUsed) maxUsed = used;

    const pt = { x: xOf(s.at), y: yOf(used) };
    if (i > 0 && !sameReset(s.resetsAt, ordered[i - 1].resetsAt)) {
      if (current.length > 0) groups.push(current);
      current = [pt];
      resetLines.push({ x: pt.x, at: s.at });
    } else {
      current.push(pt);
    }
  }
  if (current.length > 0) groups.push(current);

  const segments: string[] = [];
  const singleDots: Array<{ x: number; y: number }> = [];
  for (const group of groups) {
    if (group.length >= 2) {
      segments.push(group.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '));
    } else if (group.length === 1) {
      singleDots.push(group[0]);
    }
  }

  const latest = ordered[ordered.length - 1];
  return {
    segments,
    singleDots,
    latestDot: { x: xOf(latest.at), y: yOf(latest.usedPercent) },
    resetLines,
    startLabel: formatAxisDate(firstAt),
    endLabel: formatAxisDate(lastAt),
    minUsed: Math.round(minUsed),
    maxUsed: Math.round(maxUsed),
    latestUsed: Math.round(clampPercent(latest.usedPercent)),
    points: ordered.map((s) => ({ x: xOf(s.at), y: yOf(s.usedPercent), at: s.at, used: Math.round(clampPercent(s.usedPercent)) })),
  };
}

export function validSamples(samples: readonly QuotaHistorySampleV2[] | undefined): QuotaHistorySampleV2[] {
  if (!Array.isArray(samples)) return [];
  return samples.filter(
    (s) => !!s && typeof s.at === 'number' && Number.isFinite(s.at) && s.at >= 0
      && typeof s.usedPercent === 'number' && Number.isFinite(s.usedPercent),
  );
}

export interface UsageBurnChartProps {
  providerName: string;
  quotaKind: 'reader' | 'unknown';
  series?: readonly ProviderQuotaHistorySeries[];
  ceiling?: number;
}

export function UsageBurnChart({ providerName, quotaKind, series, ceiling }: UsageBurnChartProps) {
  const list = series ?? [];
  const defaultIndex = Math.max(0, list.findIndex((s) => validSamples(s.samples).length >= 2));
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [plotRef, plotWidth] = useElementWidth();
  const [active, setActive] = useState<number>();

  if (quotaKind === 'unknown') {
    return (
      <p className={`${settingsHelp} py-2`} data-testid="usage-burn-chart-unavailable">
        Plan-limit burn history is unavailable because {providerName} does not report plan limits.
      </p>
    );
  }

  const activeSeries = list.find((s) => s.windowKey === selectedKey) ?? list[defaultIndex];
  if (!activeSeries) {
    return (
      <p className={`${settingsHelp} py-2`} data-testid="usage-burn-chart-empty">
        Not enough quota history yet. At least 2 readings are needed to plot a 15-day burn chart.
      </p>
    );
  }

  const samples = validSamples(activeSeries.samples);
  const windowName = seriesDisplayName(activeSeries);
  const validCeiling = ceiling !== undefined && Number.isFinite(ceiling) && ceiling >= 0 && ceiling <= 100 ? Math.round(ceiling) : undefined;

  const header = list.length > 1 ? (
    <div className="flex flex-wrap gap-1.5 mb-2" role="group" aria-label="Burn history window">
      {list.map((item) => {
        const selected = item.windowKey === activeSeries.windowKey;
        return (
          <button
            key={item.windowKey}
            type="button"
            aria-pressed={selected}
            onClick={() => { setSelectedKey(item.windowKey); setActive(undefined); }}
            className={`px-2 py-0.5 ${textRole.compact} rounded border ${selected ? 'bg-surface-1 border-surface-2 text-ctp-text' : 'border-surface-1 text-ctp-subtext0'}`}
          >
            {seriesDisplayName(item)}
          </button>
        );
      })}
    </div>
  ) : (
    <div className={`${textRole.caption} mb-1.5`}>{windowName}</div>
  );

  if (samples.length < 2) {
    return (
      <div className="py-2">
        {list.length > 1 && header}
        <p className={`${settingsHelp} py-2`} data-testid="usage-burn-chart-empty">
          Not enough quota history yet. At least 2 readings are needed to plot a 15-day burn chart.
        </p>
      </div>
    );
  }

  const width = Math.max(200, plotWidth || DEFAULT_W);
  const geo = buildGeometry(samples, width);
  const point = active === undefined ? undefined : geo.points[active];
  const reading = point && `${new Date(point.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} · ${point.used}% used`;
  const hover = (event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - box.left) * (box.width ? width / box.width : 1);
    setActive(geo.points.reduce((best, p, index) => Math.abs(p.x - x) < Math.abs(geo.points[best].x - x) ? index : best, 0));
  };
  const move = (event: KeyboardEvent) => {
    const last = geo.points.length - 1;
    const from = active ?? last;
    const to = { ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: last }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    setActive(Math.min(last, Math.max(0, to)));
  };
  const ceilingY = validCeiling !== undefined ? PAD_TOP + ((100 - validCeiling) / 100) * PLOT_H : undefined;
  const resetSummary = geo.resetLines.length > 0
    ? `, ${geo.resetLines.length} ${geo.resetLines.length === 1 ? 'reset' : 'resets'}`
    : '';
  const ceilingSummary = validCeiling !== undefined ? `, reserve ceiling at ${validCeiling}% used` : '';
  const ariaLabel = `${providerName} ${windowName} 15-day burn history: ${samples.length} readings, latest ${geo.latestUsed}% used, range ${geo.minUsed}% to ${geo.maxUsed}% used${resetSummary}${ceilingSummary}.`;

  return (
    <div className="py-2" data-testid="usage-burn-chart">
      {header}

      <div ref={plotRef} className="min-w-0 focus-ring rounded-sm" tabIndex={0} role="group" aria-label={`${windowName} readings. Arrow keys move between them.`} onKeyDown={move}>
      <svg
        role="img"
        aria-label={ariaLabel}
        viewBox={`0 0 ${width} ${SVG_H}`}
        className="w-full h-40 overflow-visible select-none"
        onPointerMove={hover}
        onPointerLeave={() => setActive(undefined)}
      >
        {[0, 25, 50, 75, 100].map((pct) => {
          const y = PAD_TOP + ((100 - pct) / 100) * PLOT_H;
          return (
            <g key={pct}>
              <line
                x1={PAD_LEFT}
                y1={y}
                x2={width - PAD_RIGHT}
                y2={y}
                stroke="currentColor"
                strokeOpacity={pct === 0 ? 0.25 : 0.12}
                strokeWidth={1}
                className="text-ctp-overlay1"
              />
              <text
                x={PAD_LEFT - 6}
                y={y + 3}
                textAnchor="end"
                fill="currentColor"
                className={textRole.caption}
              >
                {pct}%
              </text>
            </g>
          );
        })}

        {geo.resetLines.map((marker, idx) => (
          <line
            key={`${marker.at}-${idx}`}
            x1={marker.x}
            y1={PAD_TOP}
            x2={marker.x}
            y2={PAD_TOP + PLOT_H}
            stroke="currentColor"
            strokeDasharray="3 3"
            strokeWidth={1}
            className="text-ctp-overlay1"
            data-testid="usage-burn-reset-marker"
          >
            <title>Quota reset boundary ({formatAxisDate(marker.at)})</title>
          </line>
        ))}

        {ceilingY !== undefined && (
          <line
            x1={PAD_LEFT}
            y1={ceilingY}
            x2={width - PAD_RIGHT}
            y2={ceilingY}
            stroke="currentColor"
            strokeDasharray="4 3"
            strokeWidth={1.25}
            className="text-ctp-yellow"
            data-testid="usage-burn-reserve-line"
          >
            <title>Auto reserve ceiling ({validCeiling}% used)</title>
          </line>
        )}

        {geo.segments.map((points, idx) => (
          <polyline
            key={idx}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
            points={points}
            className="text-ctp-blue"
            data-testid="usage-burn-line"
          />
        ))}

        {geo.singleDots.map((dot, idx) => (
          <circle key={idx} cx={dot.x} cy={dot.y} r={2.5} fill="currentColor" className="text-ctp-blue" />
        ))}

        <circle cx={geo.latestDot.x} cy={geo.latestDot.y} r={3} fill="currentColor" className="text-ctp-blue" />
        {point && (
          <g data-testid="usage-burn-cursor" className="text-ctp-text">
            <line x1={point.x} x2={point.x} y1={PAD_TOP} y2={PAD_TOP + PLOT_H} stroke="currentColor" strokeOpacity={0.4} strokeWidth={1} />
            <circle cx={point.x} cy={point.y} r={4} fill="currentColor" />
          </g>
        )}

        <text x={PAD_LEFT} y={SVG_H - 6} textAnchor="start" fill="currentColor" className={textRole.caption}>
          {geo.startLabel}
        </text>
        <text x={width - PAD_RIGHT} y={SVG_H - 6} textAnchor="end" fill="currentColor" className={textRole.caption}>
          {geo.endLabel}
        </text>
      </svg>
      </div>
      <p className={`${textRole.caption} tabular-nums`} aria-live="polite" data-testid="usage-burn-readout">
        {reading ?? 'Hover the chart or use arrow keys for one reading.'}
      </p>

      <p className={`${textRole.caption} mt-1`} data-testid="usage-burn-summary">
        Latest: {geo.latestUsed}% used · Peak: {geo.maxUsed}% used · {samples.length} readings
        {geo.resetLines.length > 0 ? ` · ${geo.resetLines.length} ${geo.resetLines.length === 1 ? 'reset' : 'resets'}` : ''}
        {validCeiling !== undefined ? ` · Reserve ceiling: ${validCeiling}% used` : ''}
      </p>
    </div>
  );
}
