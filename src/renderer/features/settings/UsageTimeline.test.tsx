import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { UsageTimelinePoint } from '../../../shared/usage-ledger';
import { TokenTimeline } from './UsageTimeline';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

function makePoint(start: number, end: number, tokens: number | null, turns = 1): UsageTimelinePoint {
  return {
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    turns,
    tokens,
  };
}

beforeEach(() => {
  vi.stubEnv('TZ', 'America/Chicago');
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('TokenTimeline', () => {
  it('renders an empty message when there are no points or every point has null tokens', () => {
    const { rerender } = render(<TokenTimeline points={[]} />);
    expect(screen.getByText('No token counts reported for this selection.')).toBeVisible();
    expect(screen.queryByRole('group')).toBeNull();

    const base = Date.parse('2026-12-31T00:00:00-06:00');
    rerender(
      <TokenTimeline
        points={[
          makePoint(base, base + HOUR_MS, null, 2),
          makePoint(base + HOUR_MS, base + 2 * HOUR_MS, null, 1),
        ]}
      />,
    );
    expect(screen.getByText('No token counts reported for this selection.')).toBeVisible();
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('renders reported zero tokens with a finite peak of 1 and minimum bar height', () => {
    const base = Date.parse('2026-12-31T09:00:00-06:00');
    render(<TokenTimeline points={[makePoint(base, base + HOUR_MS, 0, 1)]} />);

    expect(screen.getByText('1 peak · local time')).toBeVisible();
    expect(screen.getByTestId('usage-timeline-scale')).toHaveTextContent('10.50');

    const bar = within(screen.getByRole('group')).getByRole('button');
    const fill = bar.firstElementChild as HTMLElement;
    expect(fill).toHaveClass('bg-ctp-blue');
    expect(fill.style.height).toBe('2%');

    fireEvent.focus(bar);
    expect(screen.getByTestId('usage-timeline-reading')).toHaveTextContent('0 tokens · 1 turn');
  });

  it('formats same-day, cross-midnight, multi-day, and cross-year date ranges consistently in local time', () => {
    // 1) Same local day (<= 25h, same date): end omits repeated date.
    const morning = Date.parse('2026-12-31T08:00:00-06:00');
    const evening = Date.parse('2026-12-31T21:15:00-06:00');
    const { rerender } = render(
      <TokenTimeline
        points={[
          makePoint(morning, morning + HOUR_MS, 100),
          makePoint(evening - HOUR_MS, evening, 200),
        ]}
      />,
    );
    let group = screen.getByRole('group');
    expect(group.nextElementSibling?.textContent).toBe('Dec 31, 8:00 AM9:15 PM');
    expect(group).toHaveAccessibleName(
      'Reported input and output tokens from Dec 31, 8:00 AM to 9:15 PM. Gaps indicate missing counts. Arrow keys move between bars.',
    );

    // 2) Within 25h but crossing midnight: end includes its day.
    const late = Date.parse('2026-12-30T22:00:00-06:00');
    const earlyNext = Date.parse('2026-12-31T04:30:00-06:00');
    rerender(
      <TokenTimeline
        points={[
          makePoint(late, late + HOUR_MS, 50),
          makePoint(earlyNext - HOUR_MS, earlyNext, 150),
        ]}
      />,
    );
    group = screen.getByRole('group');
    expect(group.nextElementSibling?.textContent).toBe('Dec 30, 10:00 PMDec 31, 4:30 AM');

    // 3) Multi-day within same year (> 25h): dates without year.
    const dec10 = Date.parse('2026-12-10T00:00:00-06:00');
    const dec15 = Date.parse('2026-12-15T00:00:00-06:00');
    rerender(
      <TokenTimeline
        points={[
          makePoint(dec10, dec10 + DAY_MS, 500),
          makePoint(dec15 - DAY_MS, dec15, 1_000),
        ]}
      />,
    );
    group = screen.getByRole('group');
    expect(group.nextElementSibling?.textContent).toBe('Dec 10Dec 15');

    // 4) Multi-day across two calendar years: includes year.
    const dec30 = Date.parse('2026-12-30T00:00:00-06:00');
    const jan2 = Date.parse('2027-01-02T12:00:00-06:00');
    rerender(
      <TokenTimeline
        points={[
          makePoint(dec30, dec30 + DAY_MS, 500),
          makePoint(jan2 - DAY_MS, jan2, 1_000),
        ]}
      />,
    );
    group = screen.getByRole('group');
    expect(group.nextElementSibling?.textContent).toBe('Dec 30, 2026Jan 2, 2027');
  });

  it('scales large values, distinguishes missing-count gaps, and supports hover and keyboard navigation', () => {
    const base = Date.parse('2026-12-10T00:00:00-06:00');
    const points: UsageTimelinePoint[] = [
      makePoint(base, base + DAY_MS, 10, 1), // tiny relative to 2,500,000 -> clamped to 2%
      makePoint(base + DAY_MS, base + 2 * DAY_MS, null, 3), // missing-count gap -> 2px bg-surface-2
      makePoint(base + 2 * DAY_MS, base + 3 * DAY_MS, 2_400_000, 12), // peak -> 100%
    ];

    render(<TokenTimeline points={points} />);

    expect(screen.getByText('2.4M peak · local time')).toBeVisible();
    expect(screen.getByTestId('usage-timeline-scale')).toHaveTextContent('2.4M1.2M0');
    expect(screen.getByTestId('usage-timeline-reading')).toHaveTextContent('Hover or focus a bar for its value.');

    const group = screen.getByRole('group');
    const bars = within(group).getAllByRole('button');
    expect(bars).toHaveLength(3);

    // Visual heights and classes
    const fills = bars.map((b) => b.firstElementChild as HTMLElement);
    expect(fills[0]).toHaveClass('bg-ctp-blue');
    expect(fills[0].style.height).toBe('2%');
    expect(fills[1]).toHaveClass('bg-surface-2');
    expect(fills[1].style.height).toBe('2px');
    expect(fills[2]).toHaveClass('bg-ctp-blue');
    expect(fills[2].style.height).toBe('100%');

    // Initial roving tabIndex puts the last bar in tab order.
    expect(bars.map((b) => b.tabIndex)).toEqual([-1, -1, 0]);
    expect(bars[0]).toHaveAccessibleName('Dec 10 · 10 tokens · 1 turn');
    expect(bars[1]).toHaveAccessibleName('Dec 11 · No token counts · 3 turns');
    expect(bars[2]).toHaveAccessibleName('Dec 12 · 2,400,000 tokens · 12 turns');

    // Hover updates reading and highlights the active bar.
    fireEvent.mouseEnter(bars[1]);
    expect(bars[1]).toHaveClass('bg-surface-1');
    expect(screen.getByTestId('usage-timeline-reading')).toHaveTextContent('Dec 11 · No token counts · 3 turns');

    // Keyboard navigation: ArrowLeft, ArrowRight, Home, End, boundary clamping.
    fireEvent.focus(bars[2]);
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(bars[2]).toHaveFocus();

    fireEvent.keyDown(group, { key: 'ArrowLeft' });
    expect(bars[1]).toHaveFocus();
    expect(screen.getByTestId('usage-timeline-reading')).toHaveTextContent('Dec 11 · No token counts · 3 turns');

    fireEvent.keyDown(group, { key: 'Home' });
    expect(bars[0]).toHaveFocus();
    expect(screen.getByTestId('usage-timeline-reading')).toHaveTextContent('Dec 10 · 10 tokens · 1 turn');

    fireEvent.keyDown(group, { key: 'ArrowLeft' });
    expect(bars[0]).toHaveFocus();

    fireEvent.keyDown(group, { key: 'End' });
    expect(bars[2]).toHaveFocus();
    expect(screen.getByTestId('usage-timeline-reading')).toHaveTextContent('Dec 12 · 2,400,000 tokens · 12 turns');

    // Unhandled key leaves focus untouched.
    fireEvent.keyDown(group, { key: 'x' });
    expect(bars[2]).toHaveFocus();
  });

  it('merges intervals from the newest end in narrow containers and resets active index when bars shrink', () => {
    // 24px / 8px per slot = max 3 bars; 5 points -> size = ceil(5 / 3) = 2 -> groups: [0], [1,2], [3,4].
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(24);
    const base = Date.parse('2026-12-01T00:00:00-06:00');
    const points: UsageTimelinePoint[] = [
      makePoint(base, base + DAY_MS, 50, 1), // oldest single-point bucket -> 50 tokens, 1 turn
      makePoint(base + DAY_MS, base + 2 * DAY_MS, null, 2), // null + null -> null, 5 turns
      makePoint(base + 2 * DAY_MS, base + 3 * DAY_MS, null, 3),
      makePoint(base + 3 * DAY_MS, base + 4 * DAY_MS, null, 1), // null + 300 -> 300 tokens, 4 turns
      makePoint(base + 4 * DAY_MS, base + 5 * DAY_MS, 300, 3),
    ];

    const { rerender } = render(<TokenTimeline points={points} />);

    expect(screen.getByText('300 peak · local time · each bar joins 2 intervals')).toBeVisible();
    const bars = within(screen.getByRole('group')).getAllByRole('button');
    expect(bars).toHaveLength(3);
    expect(bars[0]).toHaveAccessibleName('Dec 1 · 50 tokens · 1 turn');
    expect(bars[1]).toHaveAccessibleName('Dec 2 · No token counts · 5 turns');
    expect(bars[2]).toHaveAccessibleName('Dec 4 · 300 tokens · 4 turns');

    // Focus the last bar (index 2), then rerender with only 1 point so active >= bars.length resets safely.
    fireEvent.focus(bars[2]);
    expect(screen.getByTestId('usage-timeline-reading')).toHaveTextContent('Dec 4 · 300 tokens · 4 turns');

    rerender(<TokenTimeline points={[points[0]]} />);
    expect(screen.getByTestId('usage-timeline-reading')).toHaveTextContent('Hover or focus a bar for its value.');
  });
});
