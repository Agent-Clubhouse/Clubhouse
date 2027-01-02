import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { AutoBudgetPolicy } from '../../../shared/helper-auto-budget';
import { FIVE_HOUR_WINDOW_MS, WEEKLY_WINDOW_MS, type QuotaProjection } from '../../../shared/quota-pace';
import type { ShownBar, ShownQuotas } from './usage-quota-cache';
import { PLAN_PROVIDERS, UsagePlanLimits } from './UsagePlanLimits';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

const isoFromNow = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function makeBar(over: Partial<ShownBar> = {}): ShownBar {
  return {
    key: 'weekly',
    label: 'Weekly',
    limitName: 'weekly limit',
    windowMs: WEEKLY_WINDOW_MS,
    usedPercent: 40,
    resetsAt: isoFromNow(2 * DAY_MS),
    asOf: isoFromNow(-2 * MIN_MS),
    ...over,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('PLAN_PROVIDERS', () => {
  it('orders quota-reader providers ahead of unknown-quota providers', () => {
    const unknownIndex = PLAN_PROVIDERS.findIndex((p) => p.quotaKind === 'unknown');
    expect(unknownIndex).toBeGreaterThan(0);
    expect(PLAN_PROVIDERS.slice(0, unknownIndex).every((p) => p.quotaKind === 'reader')).toBe(true);
    expect(PLAN_PROVIDERS.slice(unknownIndex).every((p) => p.quotaKind === 'unknown')).toBe(true);
    expect(PLAN_PROVIDERS[PLAN_PROVIDERS.length - 1].id).toBe('copilot-cli');
  });
});

describe('UsagePlanLimits', () => {
  it('renders refreshing status, Reading… for unread readers, and unknown for non-readers', () => {
    render(
      <UsagePlanLimits
        quotas={{
          // Even if stale bars exist under copilot-cli, unknown quotaKind stays unknown.
          'copilot-cli': { asOf: isoFromNow(0), latest: isoFromNow(0), bars: [makeBar({ usedPercent: 50 })] },
        }}
        refreshing={true}
        missed={new Set()}
      />,
    );

    expect(screen.getByRole('heading', { name: 'Plan limits' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Refreshing…');
    expect(screen.getByTestId('usage-quota-claude-code')).toHaveTextContent('Reading…');
    expect(screen.getByTestId('usage-quota-codex-cli')).toHaveTextContent('Reading…');
    expect(screen.getByTestId('usage-quota-copilot-cli')).toHaveTextContent('GitHub Copilotunknown');
    expect(screen.getByTestId('usage-quota-copilot-cli')).not.toHaveTextContent('%');
  });

  it('shows unknown when not refreshing and filters rendered providers with providerIds', () => {
    render(
      <UsagePlanLimits
        quotas={{}}
        refreshing={false}
        missed={new Set(['codex-cli'])}
        providerIds={['codex-cli', 'copilot-cli']}
      />,
    );

    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getAllByTestId(/^usage-quota-/).map((el) => el.dataset.testid)).toEqual([
      'usage-quota-codex-cli',
      'usage-quota-copilot-cli',
    ]);
    expect(screen.getByTestId('usage-quota-codex-cli')).toHaveTextContent('Codexunknown');
    expect(screen.getByTestId('usage-quota-copilot-cli')).toHaveTextContent('GitHub Copilotunknown');
  });

  it('shows asOf age and missed refresh note only when not currently refreshing', () => {
    const quotas: ShownQuotas = {
      'codex-cli': {
        asOf: isoFromNow(-3 * HOUR_MS),
        latest: isoFromNow(-3 * HOUR_MS),
        bars: [makeBar({ usedPercent: 25 })],
      },
    };

    const { rerender } = render(
      <UsagePlanLimits quotas={quotas} refreshing={false} missed={new Set(['codex-cli'])} providerIds={['codex-cli']} />,
    );
    expect(screen.getByTestId('usage-quota-codex-cli')).toHaveTextContent('as of 3h ago, couldn’t refresh');

    rerender(
      <UsagePlanLimits quotas={quotas} refreshing={true} missed={new Set(['codex-cli'])} providerIds={['codex-cli']} />,
    );
    expect(screen.getByTestId('usage-quota-codex-cli')).toHaveTextContent('as of 3h ago');
    expect(screen.getByTestId('usage-quota-codex-cli')).not.toHaveTextContent('couldn’t refresh');
  });

  it('renders single-pool multi-window quotas (5h + weekly) with color thresholds, pace, and reset text', () => {
    const quotas: ShownQuotas = {
      'claude-code': {
        asOf: isoFromNow(-30_000),
        latest: isoFromNow(-30_000),
        bars: [
          makeBar({ key: 'weekly', label: 'Weekly', limitName: 'weekly limit', windowMs: WEEKLY_WINDOW_MS, usedPercent: 0, resetsAt: isoFromNow(3.5 * DAY_MS) }),
          makeBar({ key: 'fiveHour', label: '5-hour', limitName: '5-hour limit', windowMs: FIVE_HOUR_WINDOW_MS, usedPercent: 85, resetsAt: isoFromNow(2 * HOUR_MS) }),
          makeBar({ key: 'model:sonnet', label: 'Weekly, Sonnet', limitName: 'Sonnet weekly limit', windowMs: null, usedPercent: 100, limitReached: true, resetsAt: isoFromNow(DAY_MS) }),
        ],
      },
    };

    render(<UsagePlanLimits quotas={quotas} refreshing={false} missed={new Set()} providerIds={['claude-code']} />);

    const section = screen.getByTestId('usage-quota-claude-code');
    expect(section).toHaveTextContent('as of just now');

    const weekly = within(section).getByRole('meter', { name: 'Claude Code weekly limit' });
    const fiveHour = within(section).getByRole('meter', { name: 'Claude Code 5-hour limit' });
    const sonnet = within(section).getByRole('meter', { name: 'Claude Code Sonnet weekly limit' });

    expect(weekly).toHaveAttribute('aria-valuemin', '0');
    expect(weekly).toHaveAttribute('aria-valuemax', '100');
    expect(weekly).toHaveAttribute('aria-valuenow', '0');
    expect(weekly).toHaveAttribute('aria-valuetext', '0% used');

    expect(fiveHour).toHaveAttribute('aria-valuenow', '85');
    expect(fiveHour).toHaveAttribute('aria-valuetext', '85% used');

    expect(sonnet).toHaveAttribute('aria-valuenow', '100');
    expect(sonnet).toHaveAttribute('aria-valuetext', '100% used (Limit reached)');

    const fills = within(section).getAllByTestId('usage-bar-fill');
    expect(fills[0]).toHaveStyle({ width: '0%' });
    expect(fills[0]).toHaveClass('bg-ctp-green');
    expect(fills[1]).toHaveStyle({ width: '85%' });
    expect(fills[1]).toHaveClass('bg-ctp-yellow');
    expect(fills[2]).toHaveStyle({ width: '100%' });
    expect(fills[2]).toHaveClass('bg-ctp-red');

    // Weekly (3.5/7 elapsed = 50%) and 5-hour (3/5 elapsed = 60%) have pace markers; Sonnet (windowMs: null) does not.
    const paces = within(section).getAllByTestId('usage-bar-pace');
    expect(paces).toHaveLength(2);
    expect(parseFloat(paces[0].style.left)).toBeCloseTo(50, 1);
    expect(parseFloat(paces[1].style.left)).toBeCloseTo(60, 1);
    expect(section).toHaveTextContent('Even pace: 50% used by now.');
    expect(section).toHaveTextContent('Even pace: 60% used by now.');
  });

  it('handles expired windows (reset since reading) and null usedPercent without drawing a meter or fill', () => {
    const quotas: ShownQuotas = {
      'codex-cli': {
        asOf: isoFromNow(-2 * HOUR_MS),
        latest: isoFromNow(-2 * HOUR_MS),
        bars: [
          makeBar({ key: 'weekly', label: 'Weekly', limitName: 'weekly limit', usedPercent: 75, resetsAt: isoFromNow(-5 * MIN_MS) }),
          makeBar({ key: 'fiveHour', label: '5-hour', limitName: '5-hour limit', usedPercent: null, resetsAt: null, windowMs: null }),
        ],
      },
    };

    render(<UsagePlanLimits quotas={quotas} refreshing={false} missed={new Set()} providerIds={['codex-cli']} />);

    const section = screen.getByTestId('usage-quota-codex-cli');
    expect(within(section).queryByRole('meter')).toBeNull();
    expect(within(section).queryByTestId('usage-bar-fill')).toBeNull();
    expect(within(section).queryByTestId('usage-bar-pace')).toBeNull();
    expect(within(section).getAllByText('unknown')).toHaveLength(2);
    expect(section).toHaveTextContent('Reset since this reading');
  });

  it('renders auto-reserve ceiling marker and lowers yellow warning threshold when reservePolicy is enabled', () => {
    const policy: AutoBudgetPolicy = {
      version: 1,
      enabled: true,
      reserves: { 'claude-code': 10, 'codex-cli': 30 },
    };
    const quotas: ShownQuotas = {
      'codex-cli': {
        asOf: isoFromNow(0),
        latest: isoFromNow(0),
        bars: [makeBar({ usedPercent: 70 })],
      },
    };

    const { rerender } = render(
      <UsagePlanLimits
        quotas={quotas}
        refreshing={false}
        missed={new Set()}
        providerIds={['codex-cli']}
        reservePolicy={policy}
      />,
    );

    const section = screen.getByTestId('usage-quota-codex-cli');
    // Ceiling is 100 - 30 = 70%; at 70% used the bar turns yellow even though 70 < 80.
    expect(within(section).getByTestId('usage-bar-fill')).toHaveClass('bg-ctp-yellow');
    const reserve = within(section).getByTestId('usage-bar-reserve');
    expect(reserve).toHaveStyle({ left: '70%' });
    expect(reserve).toHaveAttribute('title', 'Auto reserve ceiling (70% used — 30% kept for manual CLI)');
    expect(section).toHaveTextContent('Auto reserve ceiling (70% used — 30% kept for manual CLI).');

    // Disabling reservePolicy hides the marker and restores green for 70%.
    rerender(
      <UsagePlanLimits
        quotas={quotas}
        refreshing={false}
        missed={new Set()}
        providerIds={['codex-cli']}
        reservePolicy={{ ...policy, enabled: false }}
      />,
    );
    expect(within(section).queryByTestId('usage-bar-reserve')).toBeNull();
    expect(within(section).getByTestId('usage-bar-fill')).toHaveClass('bg-ctp-green');
  });

  it('renders current forecasts and filters out stale forecasts older than 30 minutes', () => {
    const current: QuotaProjection[] = [
      { lookback: '2h', newestAt: NOW - 10 * MIN_MS, outcome: 'runs_out', earlyMs: 48 * HOUR_MS },
      { lookback: '24h', newestAt: NOW - 5 * MIN_MS, outcome: 'left', leftPercent: 35 },
    ];
    const stale: QuotaProjection[] = [
      { lookback: '2h', newestAt: NOW - 31 * MIN_MS, outcome: 'left', leftPercent: 50 },
    ];
    const quotas: ShownQuotas = {
      'codex-cli': {
        asOf: isoFromNow(0),
        latest: isoFromNow(0),
        bars: [
          makeBar({ key: 'weekly', label: 'Weekly', limitName: 'weekly limit', usedPercent: 50, projections: current }),
          makeBar({ key: 'fiveHour', label: '5-hour', limitName: '5-hour limit', usedPercent: 20, projections: stale }),
        ],
      },
    };

    render(<UsagePlanLimits quotas={quotas} refreshing={false} missed={new Set()} providerIds={['codex-cli']} />);

    const section = screen.getByTestId('usage-quota-codex-cli');
    expect(within(section).getByText('Weekly forecast')).toBeInTheDocument();
    expect(section).toHaveTextContent('At the last 2 hours’ rate, weekly limit reached ~2 days early');
    expect(section).toHaveTextContent('At the last 24 hours’ rate, projected ~65% used at reset');
    expect(within(section).queryByText('5-hour forecast')).toBeNull();
  });

  it('groups multi-pool quotas with primary pools open and secondary pools collapsed, and sanitizes labels in remote mode', () => {
    const quotas: ShownQuotas = {
      'antigravity-cli': {
        asOf: isoFromNow(0),
        latest: isoFromNow(0),
        bars: [
          makeBar({ key: 'bucket:claude', group: 'Claude and GPT models', label: 'Weekly', limitName: 'weekly limit', usedPercent: 95 }),
          makeBar({ key: 'bucket:custom', group: 'Internal Team Pool', label: 'Custom', limitName: 'custom limit', usedPercent: 60 }),
          makeBar({ key: 'bucket:gemini-w', group: 'Gemini Models', label: 'Weekly', limitName: 'weekly limit', usedPercent: 12 }),
          makeBar({ key: 'model:secret', group: 'Gemini Models', label: 'Weekly, Secret', limitName: 'Secret weekly limit', usedPercent: 5 }),
        ],
      },
    };

    const { rerender } = render(
      <UsagePlanLimits quotas={quotas} refreshing={false} missed={new Set()} providerIds={['antigravity-cli']} remote={false} />,
    );

    const section = screen.getByTestId('usage-quota-antigravity-cli');
    expect(within(section).getByText('Gemini Models')).toBeVisible();
    expect(within(section).getByText('Claude and GPT models')).not.toBeVisible();
    expect(within(section).getByText('Internal Team Pool')).not.toBeVisible();

    rerender(
      <UsagePlanLimits quotas={quotas} refreshing={false} missed={new Set()} providerIds={['antigravity-cli']} remote={true} />,
    );
    expect(section.textContent).not.toContain('Internal Team Pool');
    expect(section.textContent).not.toContain('Secret');
    expect(section.textContent).not.toContain('Custom');
    expect(within(section).getByText('Gemini Models')).toBeVisible();
    expect(within(section).getByText('Weekly, Model 1')).toBeVisible();
    expect(section.textContent).toContain('Claude/GPT');
    expect(section.textContent).toContain('Model group 3');
    expect(section.textContent).toContain('Other limit');
  });

  it('renders summary cards with limiting-window headline, status dots, and click/button navigation without firing on summary disclosure clicks', () => {
    const onOpenProvider = vi.fn();
    const quotas: ShownQuotas = {
      'codex-cli': {
        asOf: isoFromNow(0),
        latest: isoFromNow(0),
        bars: [
          makeBar({ key: 'weekly', label: 'Weekly', limitName: 'weekly limit', usedPercent: 35, resetsAt: isoFromNow(2 * DAY_MS + 4 * HOUR_MS) }),
          makeBar({ key: 'fiveHour', label: '5-hour', limitName: '5-hour limit', usedPercent: 82, resetsAt: isoFromNow(90 * MIN_MS) }),
        ],
      },
      'antigravity-cli': {
        asOf: isoFromNow(0),
        latest: isoFromNow(0),
        bars: [
          makeBar({ key: 'g-w', group: 'Gemini Models', label: 'Weekly', limitName: 'weekly limit', usedPercent: 10, resetsAt: isoFromNow(DAY_MS) }),
          // Secondary pool is 100% reached, but should NOT override the open primary pool as the card's headline.
          makeBar({ key: 'c-w', group: 'Claude and GPT models', label: 'Weekly', limitName: 'weekly limit', usedPercent: 100, limitReached: true, resetsAt: isoFromNow(DAY_MS) }),
        ],
      },
    };

    render(
      <UsagePlanLimits
        quotas={quotas}
        refreshing={false}
        missed={new Set()}
        providerIds={['codex-cli', 'antigravity-cli', 'copilot-cli']}
        onOpenProvider={onOpenProvider}
      />,
    );

    const codexCard = screen.getByTestId('usage-card-codex-cli');
    expect(codexCard).toHaveTextContent('82%');
    expect(codexCard).toHaveTextContent('5-hour limit · resets in 1h 30m');
    expect(codexCard.querySelector('.bg-ctp-yellow')).not.toBeNull();

    // Headlined 5-hour bar keeps its duplicate percent & reset text sr-only.
    const codexBars = within(codexCard).getAllByTestId('usage-bar');
    expect(codexBars[1].querySelector('.sr-only')?.textContent).toBe('82% used');

    const agyCard = screen.getByTestId('usage-card-antigravity-cli');
    expect(agyCard).toHaveTextContent('10%');
    expect(agyCard).toHaveTextContent('weekly limit · resets in 1d 0h');

    // Clicking the disclosure summary toggles details without opening the provider tab.
    fireEvent.click(within(agyCard).getByText('Other model pools'));
    expect(onOpenProvider).not.toHaveBeenCalled();

    // Clicking the card body opens the provider.
    fireEvent.click(codexCard);
    expect(onOpenProvider).toHaveBeenCalledWith('codex-cli');

    // Clicking the explicit Details button opens the provider.
    fireEvent.click(screen.getByRole('button', { name: 'Open GitHub Copilot tab' }));
    expect(onOpenProvider).toHaveBeenCalledWith('copilot-cli');
    expect(onOpenProvider).toHaveBeenCalledTimes(2);
  });
});
