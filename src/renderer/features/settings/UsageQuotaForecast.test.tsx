import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { UsageLedgerReply } from '../../../shared/usage-ledger';
import { UsageQuotaForecast } from './UsageQuotaForecast';

const at = Date.parse('2026-12-31T12:00:00.000Z');
const row = (provider: 'claude-code' | 'codex-cli') => ({
  provider, window: 'weekly' as const, usedPercent: 92, pacePercent: 75, observedAt: at, resetsAt: at + 12 * 3_600_000,
  burnPerHour: 0.5, projectedExhaustionAt: null, projectedRemainingPercent: 2, lookback: '2h' as const,
});

it('shows pacing and hints for the shown providers only, in a readable color', async () => {
  const usageLedger = vi.fn(async () => ({ dashboard: { insights: {
    quotaPacing: [row('claude-code'), row('codex-cli')],
    advisorySignals: { thresholds: [], autoRuleHints: [{ kind: 'review_preference', provider: 'claude-code', resetsAt: at }] },
  } } }) as unknown as UsageLedgerReply);
  (window as unknown as { clubhouse: unknown }).clubhouse = { app: { usageLedger } };
  render(<UsageQuotaForecast providerIds={['claude-code']} quotaRefreshing={false} />);
  expect(await screen.findByText(/92% used · 75% even pace/)).toHaveClass('text-ctp-subtext1');
  expect(screen.getByText(/2% left at reset/)).toHaveClass('text-ctp-subtext1');
  expect(screen.getByText(/Review Auto preferences for Claude Code/)).toBeVisible();
  expect(screen.queryByText(/Codex/)).toBeNull();
  expect(screen.getByText('Weekly reset pacing and forecast')).toBeVisible();
  expect(usageLedger).toHaveBeenCalledWith({ operation: 'read', query: { timeframe: 'today' } });
});
