import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ProviderQuotaHistorySeries } from '../../../shared/usage-summary';
import { UsageBurnChart } from './UsageBurnChart';

const DAY_MS = 24 * 60 * 60_000;
const BASE = Date.parse('2026-12-10T12:00:00.000Z');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('UsageBurnChart', () => {
  it('renders an empty state when fewer than 2 readings exist', () => {
    const onePoint: ProviderQuotaHistorySeries[] = [{
      windowKey: 'weekly',
      label: 'Weekly',
      samples: [{ at: BASE, usedPercent: 25, resetsAt: BASE + 5 * DAY_MS }],
    }];
    render(<UsageBurnChart providerName="Codex" quotaKind="reader" series={onePoint} />);
    expect(screen.getByTestId('usage-burn-chart-empty')).toHaveTextContent('At least 2 readings');
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('renders an unavailable message for providers without plan-limit reporting', () => {
    render(<UsageBurnChart providerName="GitHub Copilot" quotaKind="unknown" />);
    expect(screen.getByTestId('usage-burn-chart-unavailable')).toHaveTextContent('GitHub Copilot does not report plan limits');
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('plots count-up burn trajectory with reset boundaries, reserve ceiling, and accessible summary', () => {
    const reset1 = BASE + DAY_MS;
    const reset2 = BASE + 8 * DAY_MS;
    const series: ProviderQuotaHistorySeries[] = [{
      windowKey: 'weekly',
      label: 'Weekly',
      samples: [
        { at: BASE - 2 * DAY_MS, usedPercent: 20, resetsAt: reset1 },
        { at: BASE, usedPercent: 75, resetsAt: reset1 },
        { at: BASE + 2 * DAY_MS, usedPercent: 10, resetsAt: reset2 },
        { at: BASE + 4 * DAY_MS, usedPercent: 45, resetsAt: reset2 },
      ],
    }];

    render(<UsageBurnChart providerName="Codex" quotaKind="reader" series={series} ceiling={70} />);

    const img = screen.getByRole('img', { name: /Codex Weekly 15-day burn history/i });
    expect(img).toHaveAttribute('aria-label', expect.stringContaining('latest 45% used'));
    expect(img).toHaveAttribute('aria-label', expect.stringContaining('1 reset'));
    expect(img).toHaveAttribute('aria-label', expect.stringContaining('reserve ceiling at 70% used'));

    // Two reset epochs => 2 polyline segments and 1 vertical reset marker.
    expect(screen.getAllByTestId('usage-burn-line')).toHaveLength(2);
    expect(screen.getAllByTestId('usage-burn-reset-marker')).toHaveLength(1);
    expect(screen.getByTestId('usage-burn-reserve-line')).toBeInTheDocument();
    expect(screen.getByTestId('usage-burn-summary')).toHaveTextContent('Latest: 45% used · Peak: 75% used · 4 readings · 1 reset · Reserve ceiling: 70% used');
  });

  it('omits reserve ceiling line when no ceiling is provided and switches between multiple windows', () => {
    const series: ProviderQuotaHistorySeries[] = [
      {
        windowKey: 'weekly',
        label: 'Weekly',
        samples: [
          { at: BASE - DAY_MS, usedPercent: 10, resetsAt: BASE + 6 * DAY_MS },
          { at: BASE, usedPercent: 30, resetsAt: BASE + 6 * DAY_MS },
        ],
      },
      {
        windowKey: 'fiveHour',
        label: '5-hour',
        samples: [
          { at: BASE - 3_600_000, usedPercent: 5, resetsAt: BASE + 4 * 3_600_000 },
          { at: BASE, usedPercent: 55, resetsAt: BASE + 4 * 3_600_000 },
        ],
      },
    ];

    render(<UsageBurnChart providerName="Claude Code" quotaKind="reader" series={series} />);
    expect(screen.queryByTestId('usage-burn-reserve-line')).toBeNull();
    expect(screen.getByTestId('usage-burn-summary')).toHaveTextContent('Latest: 30% used');

    fireEvent.click(screen.getByRole('button', { name: /5-hour/i }));
    expect(screen.getByTestId('usage-burn-summary')).toHaveTextContent('Latest: 55% used');
  });

  it('keeps the window selector visible when switching to a 1-point window so the user can switch back', () => {
    const series: ProviderQuotaHistorySeries[] = [
      {
        windowKey: 'weekly',
        label: 'Weekly',
        samples: [
          { at: BASE - DAY_MS, usedPercent: 15, resetsAt: BASE + 6 * DAY_MS },
          { at: BASE, usedPercent: 42, resetsAt: BASE + 6 * DAY_MS },
        ],
      },
      {
        windowKey: 'fiveHour',
        label: '5-hour',
        samples: [
          { at: BASE, usedPercent: 10, resetsAt: BASE + 5 * 3_600_000 },
        ],
      },
    ];

    render(<UsageBurnChart providerName="Codex" quotaKind="reader" series={series} />);
    expect(screen.getByTestId('usage-burn-summary')).toHaveTextContent('Latest: 42% used');

    fireEvent.click(screen.getByRole('button', { name: /5-hour/i }));
    expect(screen.getByTestId('usage-burn-chart-empty')).toBeVisible();
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByRole('button', { name: /Weekly/i })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: /Weekly/i }));
    expect(screen.getByTestId('usage-burn-chart')).toBeVisible();
    expect(screen.getByTestId('usage-burn-summary')).toHaveTextContent('Latest: 42% used');
  });

  it('filters non-finite sample coordinates defensively before plotting SVG', () => {
    const series: ProviderQuotaHistorySeries[] = [{
      windowKey: 'weekly',
      label: 'Weekly',
      samples: [
        { at: Number.NaN, usedPercent: 50, resetsAt: null },
        { at: BASE - DAY_MS, usedPercent: Number.POSITIVE_INFINITY, resetsAt: null },
        { at: BASE - DAY_MS, usedPercent: 20, resetsAt: BASE + 6 * DAY_MS },
        { at: BASE, usedPercent: 120, resetsAt: BASE + 6 * DAY_MS },
      ],
    }];

    render(<UsageBurnChart providerName="Codex" quotaKind="reader" series={series} />);
    const line = screen.getByTestId('usage-burn-line');
    expect(line.getAttribute('points')).not.toContain('NaN');
    expect(screen.getByTestId('usage-burn-summary')).toHaveTextContent('Latest: 100% used · Peak: 100% used · 2 readings');
  });

  it('draws at the pane width so narrow text is not scaled down, and reads out a reading by keyboard', () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(300);
    const series: ProviderQuotaHistorySeries[] = [{
      windowKey: 'weekly', label: 'Weekly',
      samples: [
        { at: BASE - DAY_MS, usedPercent: 10, resetsAt: BASE + 6 * DAY_MS },
        { at: BASE, usedPercent: 30, resetsAt: BASE + 6 * DAY_MS },
      ],
    }];
    render(<UsageBurnChart providerName="Codex" quotaKind="reader" series={series} />);
    const img = screen.getByRole('img', { name: /Codex Weekly/ });
    expect(img).toHaveAttribute('viewBox', '0 0 300 160');
    for (const tick of ['0%', '25%', '50%', '75%', '100%']) expect(img).toHaveTextContent(tick);
    const group = screen.getByRole('group', { name: /Weekly readings/ });
    fireEvent.keyDown(group, { key: 'ArrowLeft' });
    expect(screen.getByTestId('usage-burn-readout')).toHaveTextContent('10% used');
    expect(screen.getByTestId('usage-burn-cursor')).toBeInTheDocument();
    fireEvent.keyDown(group, { key: 'End' });
    expect(screen.getByTestId('usage-burn-readout')).toHaveTextContent('30% used');
  });
});
