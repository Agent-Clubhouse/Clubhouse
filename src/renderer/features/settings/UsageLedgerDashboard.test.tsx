import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { UsageDashboard, UsageInsightTotals, UsageLedgerCommand, UsageLedgerReply } from '../../../shared/usage-ledger';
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


it('shows backfill exclusion receipts and uses a readable token for quota figures', async () => {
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
      insights: {
        ...dashboard.insights, quotaPacing: [{
          provider: 'claude-code', window: 'weekly', usedPercent: 92, pacePercent: 75, observedAt: Date.parse(date),
          resetsAt: Date.parse('2027-01-01T00:00:00Z'), burnPerHour: 0.5, projectedExhaustionAt: null,
          projectedRemainingPercent: 2, lookback: '2h',
        }],
      },
    },
  });
  render(<UsageLedgerDashboard quotaRefreshing={false} />);
  expect(await screen.findByText(/3 sidechain usage records excluded/)).toBeVisible();
  expect(screen.getByText(/2 subagent rollouts excluded/)).toBeVisible();
  expect(screen.getByText('1 malformed ledger row skipped')).toBeVisible();
  expect(screen.getByText(/92% used · 75% even pace/)).toHaveClass('text-ctp-subtext1');
  expect(screen.getByText(/Projected 2% left at reset/)).toHaveClass('text-ctp-subtext1');
});
