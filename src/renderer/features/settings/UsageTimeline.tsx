/** The ledger's tokens-over-time bars, with a scale and a reading for each bar. */
import { useState, type KeyboardEvent } from 'react';
import type { UsageTimelinePoint } from '../../../shared/usage-ledger';
import { textRole } from '../../components/typography';
import { settingsHelp } from './SettingsLayout';
import { useElementWidth } from './usage-element-width';
import { plural } from './usage-format';

/** A 6px bar and its 2px gap: any narrower and neighbors read as one block. */
const BAR_SLOT_PX = 8;
const HOUR_MS = 60 * 60_000;
const timeOfDay: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
const dayOfYear: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

/**
 * Labels in this computer's time. A timeline within one day (25 hours across a
 * DST change) is labelled by time of day; a longer one by date.
 */
function timelineLabels(points: UsageTimelinePoint[]) {
  const first = new Date(points[0].start);
  const last = new Date(points[points.length - 1].end);
  const format = (at: Date, options: Intl.DateTimeFormatOptions) => at.toLocaleString(undefined, options);
  if (last.getTime() - first.getTime() <= 25 * HOUR_MS) {
    const label = (iso: string) => format(new Date(iso), { ...dayOfYear, ...timeOfDay });
    // The end names its day only when it differs from the start's.
    const end = format(last, first.toDateString() === last.toDateString() ? timeOfDay : { ...dayOfYear, ...timeOfDay });
    return { label, start: label(points[0].start), end };
  }
  const options: Intl.DateTimeFormatOptions = first.getFullYear() === last.getFullYear() ? dayOfYear : { ...dayOfYear, year: 'numeric' };
  const label = (iso: string) => format(new Date(iso), options);
  return { label, start: format(first, options), end: format(last, options) };
}

/** Joins neighboring intervals until no more than `max` are left. */
function mergeTimeline(points: UsageTimelinePoint[], max: number): { bars: UsageTimelinePoint[]; size: number } {
  const size = Math.max(1, Math.ceil(points.length / Math.max(1, max)));
  if (size === 1) return { bars: points, size };
  const bars: UsageTimelinePoint[] = [];
  // Counted from the newest end, so a short group is the oldest one.
  for (let end = points.length; end > 0; end -= size) {
    const group = points.slice(Math.max(0, end - size), end);
    const known = group.filter((point) => point.tokens !== null);
    bars.unshift({
      start: group[0].start,
      end: group[group.length - 1].end,
      turns: group.reduce((sum, point) => sum + point.turns, 0),
      tokens: known.length ? known.reduce((sum, point) => sum + point.tokens!, 0) : null,
    });
  }
  return { bars, size };
}

export function TokenTimeline({ points }: { points: UsageTimelinePoint[] }) {
  const [plotRef, width] = useElementWidth();
  const [active, setActive] = useState<number>();
  if (!points.some((point) => point.tokens !== null)) return <p className={settingsHelp}>No token counts reported for this selection.</p>;
  const { bars, size } = mergeTimeline(points, width ? Math.floor(width / BAR_SLOT_PX) : points.length);
  const { label, start, end } = timelineLabels(points);
  const max = Math.max(1, ...bars.map((point) => point.tokens ?? 0));
  const current = active === undefined || active >= bars.length ? undefined : active;
  const reading = (point: UsageTimelinePoint) =>
    `${label(point.start)} · ${point.tokens === null ? 'No token counts' : point.tokens.toLocaleString() + ' tokens'}`;

  function move(event: KeyboardEvent<HTMLDivElement>): void {
    const from = current ?? bars.length - 1;
    const to = { ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: bars.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = Math.min(bars.length - 1, Math.max(0, to));
    (event.currentTarget.children[next] as HTMLElement).focus();
  }

  return (
    <div className="min-w-0 rounded-md border border-surface-1 bg-ctp-mantle p-3">
      <div className="flex flex-wrap justify-between gap-x-2 mb-2">
        <span className={textRole.label}>Tokens over time</span>
        <span className={textRole.caption}>
          {compact.format(max)} peak · local time{size > 1 ? ` · each bar joins ${size} intervals` : ''}
        </span>
      </div>
      <div className="flex gap-1.5">
        <div aria-hidden="true" className={`h-24 shrink-0 flex flex-col justify-between items-end tabular-nums ${textRole.caption}`} data-testid="usage-timeline-scale">
          <span className="leading-none">{compact.format(max)}</span>
          <span className="leading-none">{compact.format(max / 2)}</span>
          <span className="leading-none">0</span>
        </div>
        <div className="relative min-w-0 flex-1" ref={plotRef}>
          <div aria-hidden="true" className="absolute inset-x-0 top-0 border-t border-surface-1" />
          <div aria-hidden="true" className="absolute inset-x-0 top-12 border-t border-surface-1" />
          <div role="group" aria-label={`Reported input and output tokens from ${start} to ${end}. Gaps indicate missing counts. Arrow keys move between bars.`}
            className="relative h-24 flex items-end gap-0.5 border-b border-surface-2" onKeyDown={move}>
            {bars.map((point, index) => (
              <button
                type="button"
                className={`min-w-0 flex-1 h-full flex items-end focus-ring rounded-t-sm ${current === index ? 'bg-surface-1' : ''}`}
                key={point.start}
                tabIndex={index === (current ?? bars.length - 1) ? 0 : -1}
                aria-label={`${reading(point)} · ${plural(point.turns, 'turn')}`}
                title={reading(point)}
                onFocus={() => setActive(index)}
                onMouseEnter={() => setActive(index)}
              >
                <span
                  aria-hidden="true"
                  className={`block w-full rounded-t-sm ${point.tokens === null ? 'bg-surface-2' : 'bg-ctp-blue'}`}
                  style={{ height: point.tokens === null ? 2 : `${Math.max(2, 100 * point.tokens / max)}%` }}
                />
              </button>
            ))}
          </div>
          <div className={`flex justify-between gap-2 mt-1 ${textRole.caption}`}>
            <span>{start}</span>
            <span>{end}</span>
          </div>
        </div>
      </div>
      <p className={`${textRole.caption} mt-1 min-h-8 tabular-nums`} data-testid="usage-timeline-reading">
        {current === undefined ? 'Hover or focus a bar for its value.' : `${reading(bars[current])} · ${plural(bars[current].turns, 'turn')}`}
      </p>
    </div>
  );
}
