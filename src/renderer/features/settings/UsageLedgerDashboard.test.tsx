import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageDashboard, UsageInsights, UsageInsightTotals, UsageLedgerCommand, UsageLedgerReply } from '../../../shared/usage-ledger';
import { UsageLedgerDashboard } from './UsageLedgerDashboard';

const totals: UsageInsightTotals = {
  turns: 60, output: 10, input: 5800, uncachedInput: 2400, cachedInput: 2900, cacheWrite: 500, reasoning: null,
  costUsdEquiv: null, costUsdPerTurn: null, costReportedTurns: 0, cacheHitRatio: 0.5, cacheWriteRatio: 0.086,
  cacheHitReportedTurns: 45, cacheWriteReportedTurns: 45, tokensPerTurn: 96.8, backfilledTurns: 5, unreportedTurns: 2, partialTurns: 1,
};
const date = '2026-12-31T12:00:00.000Z';
const dashboard: UsageDashboard = {
  retentionDays: null, backfill: null,
  insights: {
    version: 1, query: { timeframe: '7d' }, readAt: date, since: '2026-12-25',
    coverageStart: date, partialHistory: true, truncated: false, totals,
    timeline: [{ start: '2026-12-30T00:00:00.000Z', end: date, turns: 60, tokens: 5810 }],
    cache: [{ semantics: 'anthropic_additive', totals }],
    breakdowns: { provider: [], model: [], projectId: [{ id: 'project-1', totals }], agentId: [], sessionId: [] },
    outliers: [{ id: 'long-session', totals, reasons: ['high_turn_count'] }],
    quotaPacing: [],
    advisorySignals: { thresholds: [], autoRuleHints: [] },
  },
};
const bridge = vi.fn(async (command: UsageLedgerCommand): Promise<UsageLedgerReply> => command.operation === 'read' ? { dashboard } : { saved: true });

beforeEach(() => {
  bridge.mockImplementation(async (command) => command.operation === 'read' ? { dashboard } : { saved: true });
  (window as unknown as { clubhouse: unknown }).clubhouse = { app: { usageLedger: bridge } };
});

it('displays coverage, cache evidence, chart, and applies timeframe, project and session filters', async () => {
  render(<UsageLedgerDashboard quotaRefreshing={false} />);
  expect(await screen.findByRole('img', { name: /Reported input and output tokens/ })).toBeVisible();
  expect(screen.getByText(/2 turns had no reported tokens/)).toBeVisible();
  expect(screen.getByText('Anthropic additive')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '30d' }));
  fireEvent.click(screen.getByRole('button', { name: 'project-1' }));
  fireEvent.click(screen.getByRole('button', { name: 'long-session' }));
  await waitFor(() => expect(bridge).toHaveBeenLastCalledWith({
    operation: 'read', query: { timeframe: '30d', projectId: 'project-1', sessionId: 'long-session' },
  }));
  const provider = screen.getByRole('combobox', { name: 'Provider' });
  fireEvent.change(provider, { target: { value: 'codex-cli' } });
  fireEvent.blur(provider);
  await waitFor(() => expect(bridge).toHaveBeenLastCalledWith({
    operation: 'read', query: { timeframe: '30d', projectId: 'project-1', sessionId: 'long-session', provider: 'codex-cli' },
  }));
  fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
  await waitFor(() => expect(bridge).toHaveBeenLastCalledWith({ operation: 'read', query: { timeframe: '30d' } }));
});

it('exports the chosen window, saves retention, and clears only after confirmation', async () => {
  render(<UsageLedgerDashboard quotaRefreshing={false} />);
  const retention = await screen.findByRole('combobox', { name: 'Retention' });
  await waitFor(() => expect(retention).toBeEnabled());
  expect(retention).toHaveValue('unbounded');
  fireEvent.change(retention, { target: { value: '90' } });
  await waitFor(() => expect(bridge).toHaveBeenCalledWith({ operation: 'retention', retentionDays: 90 }));
  const exportCsv = screen.getByRole('button', { name: 'Export CSV' });
  await waitFor(() => expect(exportCsv).toBeEnabled());
  fireEvent.click(exportCsv);
  expect(await screen.findByText('CSV export saved.')).toBeVisible();
  expect(bridge).toHaveBeenCalledWith({ operation: 'export', format: 'csv', query: { timeframe: '7d' } });
  fireEvent.click(screen.getByRole('button', { name: 'Clear history…' }));
  expect(await screen.findByRole('dialog')).toBeVisible();
  expect(bridge).not.toHaveBeenCalledWith(expect.objectContaining({ operation: 'clear' }));
  fireEvent.click(screen.getByTestId('confirm-destructive-cancel'));
  expect(bridge).not.toHaveBeenCalledWith(expect.objectContaining({ operation: 'clear' }));
  fireEvent.click(screen.getByRole('button', { name: 'Clear history…' }));
  fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
  expect(await screen.findByText('Usage history cleared.')).toBeVisible();
  expect(bridge).toHaveBeenCalledWith({ operation: 'clear', confirm: 'clear_usage_history' });
});


it('shows backfill exclusion receipts', async () => {
  const finishedAt = date;
  bridge.mockResolvedValueOnce({
    dashboard: {
      ...dashboard,
      backfill: {
        finishedAt, skippedLedgerLines: 1,
        providers: [
          { provider: 'claude-code', status: 'complete', eligible: 2, skipped: 3, through: date, excludedSidechainRecords: 3 },
          { provider: 'codex-cli', status: 'complete', eligible: 2, skipped: 2, through: date, excludedSubagentRollouts: 2 },
        ],
      },
    },
  });
  render(<UsageLedgerDashboard quotaRefreshing={false} />);
  expect(await screen.findByText(/3 sidechain usage records excluded/)).toBeVisible();
  expect(screen.getByText(/2 subagent rollouts excluded/)).toBeVisible();
  expect(screen.getByText('1 malformed ledger row skipped')).toBeVisible();
});

describe('timeline labels, in this computer’s time', () => {
  const HOUR = 3_600_000;
  const show = async (timeframe: 'ytd' | 'all', timeline: UsageInsights['timeline']) => {
    bridge.mockResolvedValue({ dashboard: { ...dashboard, insights: { ...dashboard.insights, query: { timeframe }, timeline } } });
    const view = render(<UsageLedgerDashboard quotaRefreshing={false} />);
    const chart = await screen.findByRole('img', { name: /Reported input and output tokens/ });
    return { chart, ends: chart.nextElementSibling!.textContent, view };
  };
  const point = (start: number, end: number) => ({ start: new Date(start).toISOString(), end: new Date(end).toISOString(), turns: 1, tokens: 5 });

  beforeEach(() => { vi.stubEnv('TZ', 'America/Chicago'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each(['ytd', 'all'] as const)('labels a %s timeline within one day by time, never the same date twice', async (timeframe) => {
    const midnight = Date.parse('2026-12-31T00:00:00-06:00');
    const now = Date.parse('2026-12-31T23:33:00-06:00');
    const { chart, ends } = await show(timeframe, [point(midnight, midnight + HOUR), point(now - HOUR, now)]);
    expect(ends).toBe('Dec 31, 12:00 AM11:33 PM');
    expect(chart.getAttribute('aria-label')).not.toContain('Jan 1');
    expect((chart.firstElementChild as HTMLElement).title).toBe('Dec 31, 12:00 AM · 5 tokens');
  });

  it('labels a longer timeline by date, with the year when it spans two', async () => {
    const { ends } = await show('all', [
      point(Date.parse('2026-12-31T00:00:00-06:00'), Date.parse('2027-01-01T00:00:00-06:00')),
      point(Date.parse('2027-01-01T00:00:00-06:00'), Date.parse('2027-01-02T12:00:00-06:00')),
    ]);
    expect(ends).toBe('Dec 31, 2026Jan 2, 2027');
  });
});
