import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageBackfillProgress, UsageDashboard, UsageInsights, UsageInsightTotals, UsageLedgerCommand, UsageLedgerReply } from '../../../shared/usage-ledger';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { UsageLedgerDashboard } from './UsageLedgerDashboard';

const totals: UsageInsightTotals = {
  turns: 60, output: 10, input: 5800, uncachedInput: 2400, cachedInput: 2900, cacheWrite: 500, reasoning: null,
  costUsdEquiv: null, costUsdPerTurn: null, costReportedTurns: 0, cacheHitRatio: 0.5, cacheWriteRatio: 0.086,
  cacheHitReportedTurns: 45, cacheWriteReportedTurns: 45, tokensPerTurn: 96.8, pairedTurns: 58, backfilledTurns: 5, unreportedTurns: 2, partialTurns: 1,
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
  expect(await screen.findByRole('group', { name: /Reported input and output tokens/ })).toBeVisible();
  expect(screen.getByText(/2 turns had no reported tokens/)).toBeVisible();
  expect(screen.getByText('Anthropic additive')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '30d' }));
  fireEvent.click(screen.getByRole('button', { name: 'Unlisted project 1' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Inspect No agent recorded · No project recorded' }));
  fireEvent.click(screen.getByRole('button', { name: 'Filter to this session' }));
  await waitFor(() => expect(bridge).toHaveBeenLastCalledWith({
    operation: 'read', query: { timeframe: '30d', projectId: 'project-1', sessionId: 'long-session' },
  }));
  const provider = screen.getByRole('combobox', { name: 'Provider' });
  fireEvent.change(provider, { target: { value: 'codex-cli' } });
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
    const chart = await screen.findByRole('group', { name: /Reported input and output tokens/ });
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

describe('coverage, turn math and counts', () => {
  const insights = dashboard.insights;
  const show = (next: Partial<UsageInsights>, backfill: UsageDashboard['backfill'] = null) => {
    bridge.mockResolvedValue({ dashboard: { ...dashboard, backfill, insights: { ...insights, ...next } } });
    return render(<UsageLedgerDashboard quotaRefreshing={false} />);
  };
  const scan: UsageDashboard['backfill'] = {
    finishedAt: date,
    providers: [
      { provider: 'claude-code', status: 'partial', eligible: 1, skipped: 1, through: date, reason: 'bounded_or_unreadable' },
      { provider: 'codex-cli', status: 'complete', eligible: 1, skipped: 0, through: date },
      { provider: 'antigravity-cli', status: 'skipped', eligible: 0, skipped: 1, through: null, reason: 'unsupported_format' },
      { provider: 'copilot-cli', status: 'unavailable', eligible: 0, skipped: 0, through: null, reason: 'no_source' },
    ],
  };

  it('flags partial and skipped scans beside the totals and jumps to the scan details', async () => {
    show({}, scan);
    const coverage = await screen.findByTestId('usage-coverage');
    expect(coverage).toHaveTextContent('Totals are partial');
    expect(coverage).toHaveTextContent('Claude Code scan partial (capped or unreadable)');
    expect(coverage).toHaveTextContent(/Antigravity.* not imported \(unsupported format\)/);
    expect(coverage).not.toHaveTextContent('Copilot');
    fireEvent.click(within(coverage).getByRole('button', { name: 'Scan details' }));
    expect(screen.getByRole('group', { name: 'History retention, export and scan' })).toHaveFocus();
    expect(screen.getByText(/1 eligible event$/)).toBeVisible();
  });

  it('says when nothing is known to be missing', async () => {
    show({ partialHistory: false, totals: { ...totals, unreportedTurns: 0, partialTurns: 0 } });
    expect(await screen.findByTestId('usage-coverage')).toHaveTextContent('No known gaps in this selection.');
  });

  it('names the tokens-per-turn denominator and what the reported cost covers', async () => {
    show({ totals: { ...totals, costUsdEquiv: 2, costUsdPerTurn: 0.5, costReportedTurns: 4 } });
    const math = await screen.findByTestId('usage-turn-math');
    expect(math).toHaveTextContent('Tokens per turn divides by the 58 of 60 counted turns that reported both input and output.');
    expect(math).toHaveTextContent('Reported cost $2.00 covers 4 of 60 turns, $0.50 per reported turn.');
    expect(math).toHaveTextContent('The other 56 turns reported no cost and are left out, not counted as $0.');
  });

  it('writes one of something in the singular', async () => {
    const one = { ...totals, turns: 1, pairedTurns: 1, unreportedTurns: 1, partialTurns: 1, backfilledTurns: 1 };
    const view = show({ totals: one, outliers: [{ id: 's', totals: one, reasons: ['high_turn_count'] }] });
    await screen.findByTestId('usage-turn-math');
    expect(view.container.textContent).toContain('1 turn had no reported tokens');
    expect(view.container.textContent).toContain('High turn count: 1 turn (flagged from 50)');
    expect(view.container.textContent).not.toMatch(/\b1 (turns|rows|sessions|events)\b/);
  });
});

describe('filters and loading', () => {
  it('reserves the results space while first reading', async () => {
    let answer!: (reply: UsageLedgerReply) => void;
    bridge.mockImplementationOnce(() => new Promise<UsageLedgerReply>((resolve) => { answer = resolve; }));
    render(<UsageLedgerDashboard quotaRefreshing={false} />);
    expect(screen.getByTestId('usage-ledger-skeleton')).toHaveClass('min-h-[34rem]');
    expect(screen.getByTestId('usage-applied-filters')).toHaveTextContent('Reading usage history');
    answer({ dashboard });
    await screen.findByTestId('usage-ledger-results');
    expect(screen.queryByTestId('usage-ledger-skeleton')).toBeNull();
    expect(screen.getByTestId('usage-applied-filters')).toHaveTextContent('No filters applied.');
  });

  it('applies a provider as soon as it is chosen, shows it as a chip, and marks old figures until the new ones arrive', async () => {
    render(<UsageLedgerDashboard quotaRefreshing={false} />);
    await screen.findByTestId('usage-ledger-results');
    let answer!: (reply: UsageLedgerReply) => void;
    bridge.mockImplementationOnce(() => new Promise<UsageLedgerReply>((resolve) => { answer = resolve; }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Provider' }), { target: { value: 'codex-cli' } });
    expect(bridge).toHaveBeenLastCalledWith({ operation: 'read', query: { timeframe: '7d', provider: 'codex-cli' } });
    const chips = screen.getByTestId('usage-applied-filters');
    expect(chips).toHaveTextContent('Provider: Codex');
    expect(chips).toHaveTextContent('Figures below are from the previous filters');
    expect(screen.getByTestId('usage-ledger-results')).toHaveAttribute('aria-busy', 'true');
    answer({ dashboard });
    await waitFor(() => expect(screen.getByTestId('usage-ledger-results')).toHaveAttribute('aria-busy', 'false'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Provider filter' }));
    await waitFor(() => expect(bridge).toHaveBeenLastCalledWith({ operation: 'read', query: { timeframe: '7d' } }));
  });

  it('applies a picked suggestion at once but waits while an ID is typed', async () => {
    render(<UsageLedgerDashboard quotaRefreshing={false} />);
    await screen.findByTestId('usage-ledger-results');
    const project = screen.getByRole('combobox', { name: 'Project' });
    const reads = bridge.mock.calls.length;
    fireEvent.input(project, { target: { value: 'project-' }, inputType: 'insertText' });
    fireEvent.input(project, { target: { value: 'project-1' }, inputType: 'insertText' });
    expect(bridge.mock.calls.length).toBe(reads);
    fireEvent.input(project, { target: { value: '' }, inputType: 'deleteContentBackward' });
    fireEvent.input(project, { target: { value: 'project-1' }, inputType: 'insertReplacementText' });
    await waitFor(() => expect(bridge).toHaveBeenLastCalledWith({ operation: 'read', query: { timeframe: '7d', projectId: 'project-1' } }));
  });

  it('says when the ledger could not be read, without a placeholder that never ends', async () => {
    bridge.mockRejectedValueOnce(new Error('no'));
    render(<UsageLedgerDashboard quotaRefreshing={false} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t read the usage ledger.');
    expect(screen.queryByTestId('usage-ledger-skeleton')).toBeNull();
  });
});

describe('session investigation', () => {
  const row = { id: 'durable_session_9', provider: 'claude-code', agentId: 'durable_77', projectId: 'project-1', lastTimestamp: date, totals };
  const listDurable = vi.fn(async () => [{ id: 'durable_77', name: 'swift-otter' }]);
  beforeEach(() => {
    useProjectStore.setState({ projects: [{ id: 'project-1', name: 'Clubhouse', path: '/repo' }] });
    useAgentStore.setState({ agents: {} });
    (window as unknown as { clubhouse: unknown }).clubhouse = { app: { usageLedger: bridge }, agent: { listDurable } };
    bridge.mockResolvedValue({ dashboard: { ...dashboard, insights: {
      ...dashboard.insights,
      totals: { ...totals, tokensPerTurn: 20_000 },
      breakdowns: { ...dashboard.insights.breakdowns, sessionId: [row], agentId: [{ id: 'durable_77', totals, projectId: 'project-1' }] },
      outliers: [{ ...row, totals: { ...totals, tokensPerTurn: 100_000 }, reasons: ['high_tokens_per_turn'] }],
    } } });
  });
  afterEach(() => { useProjectStore.setState({ projects: [] }); });

  it('names the agent, project and date, keeping raw IDs inside Details', async () => {
    render(<UsageLedgerDashboard quotaRefreshing={false} />);
    const review = await screen.findByTestId('usage-review');
    await waitFor(() => expect(review).toHaveTextContent('swift-otter · Clubhouse'));
    expect(listDurable).toHaveBeenCalledWith('/repo', { briefDisposed: true });
    expect(review).toHaveTextContent(/Claude Code · last turn .*2026/);
    expect(review).toHaveTextContent('5.0× the selection average of 20K');
    expect(review).not.toHaveTextContent('durable_');
    expect(screen.getByTestId('usage-breakdown-sessionId')).not.toHaveTextContent('durable_');

    fireEvent.click(within(review).getByRole('button', { name: 'Inspect swift-otter · Clubhouse' }));
    const detail = within(review).getByTestId('usage-session-detail');
    expect(detail).toHaveTextContent('from 58 turns with input and output');
    expect(detail).toHaveTextContent('50% / 8.6%');
    const raw = within(detail).getByText(/Session ID: durable_session_9/).closest('details')!;
    expect(raw.open).toBe(false);
    fireEvent.click(within(detail).getByRole('button', { name: 'Filter to this session' }));
    await waitFor(() => expect(bridge).toHaveBeenLastCalledWith({ operation: 'read', query: { timeframe: '7d', sessionId: 'durable_session_9' } }));
    expect(screen.getByTestId('usage-applied-filters')).toHaveTextContent('Session: swift-otter · Clubhouse');
  });

  it('opens a session from the breakdown without filtering', async () => {
    render(<UsageLedgerDashboard quotaRefreshing={false} />);
    const card = await screen.findByTestId('usage-breakdown-sessionId');
    const toggle = await within(card).findByRole('button', { name: 'swift-otter · Clubhouse' });
    const reads = bridge.mock.calls.length;
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(card).getByTestId('usage-session-detail')).toBeVisible();
    expect(bridge.mock.calls.length).toBe(reads);
  });
});

describe('a narrow pane', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('joins intervals so each bar stays apart, and reads out the focused one', async () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(240);
    const day = 86_400_000;
    const start = Date.parse('2026-10-01T00:00:00.000Z');
    const timeline = Array.from({ length: 60 }, (_, i) => ({
      start: new Date(start + i * day).toISOString(), end: new Date(start + (i + 1) * day).toISOString(), turns: 1, tokens: i === 0 ? null : 10,
    }));
    bridge.mockResolvedValue({ dashboard: { ...dashboard, insights: { ...dashboard.insights, timeline } } });
    render(<UsageLedgerDashboard quotaRefreshing={false} />);
    const chart = await screen.findByRole('group', { name: /Reported input and output tokens/ });
    const bars = within(chart).getAllByRole('button');
    expect(bars).toHaveLength(30);
    expect(chart).toHaveClass('gap-0.5');
    expect(screen.getByText(/each bar joins 2 intervals/)).toBeVisible();
    expect(screen.getByTestId('usage-timeline-scale')).toHaveTextContent('20100');
    expect(bars.filter((bar) => bar.tabIndex === 0)).toEqual([bars[29]]);
    fireEvent.focus(bars[29]);
    fireEvent.keyDown(bars[29], { key: 'ArrowLeft' });
    expect(bars[28]).toHaveFocus();
    expect(screen.getByTestId('usage-timeline-reading')).toHaveTextContent('20 tokens · 2 turns');
  });
});

describe('live backfill progress and cancellation', () => {
  it('shows live progress, cancels via cancel_backfill, and reports cancelled state honestly without stale cap copy', async () => {
    let listener: ((progress: UsageBackfillProgress) => void) | undefined;
    const onUsageBackfillProgress = vi.fn((cb: (progress: UsageBackfillProgress) => void) => {
      listener = cb;
      return () => { listener = undefined; };
    });
    let resolveBackfill!: (reply: UsageLedgerReply) => void;
    bridge.mockImplementation(async (command: UsageLedgerCommand): Promise<UsageLedgerReply> => {
      if (command.operation === 'read') return { dashboard };
      if (command.operation === 'backfill') return new Promise<UsageLedgerReply>((resolve) => { resolveBackfill = resolve; });
      return { saved: true };
    });
    (window as unknown as { clubhouse: unknown }).clubhouse = {
      app: { usageLedger: bridge, onUsageBackfillProgress },
    };

    const view = render(<UsageLedgerDashboard quotaRefreshing={false} />);
    await screen.findByTestId('usage-ledger-results');
    expect(onUsageBackfillProgress).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Backfill from local history' }));
    expect(screen.getByRole('button', { name: 'Cancel scan' })).toBeVisible();
    expect(screen.getByTestId('usage-backfill-progress')).toHaveTextContent('Scanning local provider history…');

    act(() => {
      listener?.({
        running: true,
        phase: 'scanning',
        provider: 'claude-code',
        filesScanned: 640,
        bytesScanned: Math.round(48.2 * 1024 * 1024),
        turnsImported: 1240,
        skipped: 0,
      });
    });
    expect(screen.getByTestId('usage-backfill-progress')).toHaveTextContent('Scanning Claude Code: 640 files (48.2 MB) · 1,240 turns imported');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel scan' }));
    await waitFor(() => expect(bridge).toHaveBeenCalledWith({ operation: 'cancel_backfill' }));
    expect(screen.getByRole('button', { name: 'Cancelling…' })).toBeDisabled();

    const cancelledState: NonNullable<UsageDashboard['backfill']> = {
      finishedAt: date,
      providers: [
        { provider: 'claude-code', status: 'partial', eligible: 1240, skipped: 0, through: date, reason: 'cancelled' },
        { provider: 'codex-cli', status: 'partial', eligible: 0, skipped: 0, through: null, reason: 'cancelled' },
      ],
    };
    await act(async () => {
      listener?.({ running: false, phase: 'cancelling', filesScanned: 640, bytesScanned: Math.round(48.2 * 1024 * 1024), turnsImported: 1240, skipped: 0 });
      resolveBackfill({ saved: true, backfill: cancelledState });
    });

    expect(await screen.findByText('Local history scan cancelled. Imported turns were kept.')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Cancel/ })).toBeNull();
    expect(screen.getByTestId('usage-coverage')).toHaveTextContent('Claude Code scan partial (cancelled)');
    expect(screen.getByRole('list', { name: 'Last history scan' })).toHaveTextContent('Claude Code partial scan (scan cancelled before completion)');
    expect(view.container.textContent).not.toContain('4 MB');
    expect(view.container.textContent).not.toContain('32 MB');
  });

  it('tracks an already-running background scan via progress events and refreshes when it completes', async () => {
    let listener: ((progress: UsageBackfillProgress) => void) | undefined;
    const onUsageBackfillProgress = vi.fn((cb: (progress: UsageBackfillProgress) => void) => {
      listener = cb;
      return () => { listener = undefined; };
    });
    (window as unknown as { clubhouse: unknown }).clubhouse = {
      app: { usageLedger: bridge, onUsageBackfillProgress },
    };

    render(<UsageLedgerDashboard quotaRefreshing={false} />);
    await screen.findByTestId('usage-ledger-results');
    const readsBefore = bridge.mock.calls.filter(([cmd]) => cmd.operation === 'read').length;

    act(() => {
      listener?.({ running: true, phase: 'indexing', filesScanned: 0, bytesScanned: 0, turnsImported: 0, skipped: 0 });
    });
    expect(screen.getByTestId('usage-backfill-progress')).toHaveTextContent('Indexing existing usage ledger…');
    expect(screen.getByRole('button', { name: 'Cancel scan' })).toBeVisible();

    act(() => {
      listener?.({ running: false, phase: 'scanning', filesScanned: 5, bytesScanned: 2048, turnsImported: 3, skipped: 0 });
    });
    await waitFor(() => {
      expect(bridge.mock.calls.filter(([cmd]) => cmd.operation === 'read').length).toBeGreaterThan(readsBefore);
    });
    expect(screen.queryByTestId('usage-backfill-progress')).toBeNull();
  });

  it('updates partial-scan footnote to avoid obsolete 4 MB / 32 MB limits', async () => {
    bridge.mockResolvedValue({
      dashboard: {
        ...dashboard,
        backfill: {
          finishedAt: date,
          providers: [
            { provider: 'claude-code', status: 'partial', eligible: 1, skipped: 1, through: date, reason: 'bounded_or_unreadable' },
          ],
        },
      },
    });
    const view = render(<UsageLedgerDashboard quotaRefreshing={false} />);
    await screen.findByTestId('usage-ledger-results');
    expect(view.container.textContent).toContain('oversized-line records');
    expect(view.container.textContent).not.toContain('4 MB');
    expect(view.container.textContent).not.toContain('32 MB');
  });

  it('resets the Cancelling button state when cancel_backfill returns saved=false and uses high-contrast caption tone', async () => {
    let resolveBackfill!: (reply: UsageLedgerReply) => void;
    bridge.mockImplementation(async (command: UsageLedgerCommand): Promise<UsageLedgerReply> => {
      if (command.operation === 'read') return { dashboard };
      if (command.operation === 'backfill') return new Promise<UsageLedgerReply>((resolve) => { resolveBackfill = resolve; });
      if (command.operation === 'cancel_backfill') return { saved: false };
      return { saved: true };
    });
    (window as unknown as { clubhouse: unknown }).clubhouse = { app: { usageLedger: bridge } };

    render(<UsageLedgerDashboard quotaRefreshing={false} />);
    await screen.findByTestId('usage-ledger-results');

    fireEvent.click(screen.getByRole('button', { name: 'Backfill from local history' }));
    expect(screen.getByTestId('usage-backfill-progress')).toHaveClass('text-ctp-subtext1');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel scan' }));
    await waitFor(() => expect(bridge).toHaveBeenCalledWith({ operation: 'cancel_backfill' }));
    // Because saved=false, the button must not stay stuck disabled as "Cancelling…".
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel scan' })).toBeEnabled());

    await act(async () => {
      resolveBackfill({ saved: true, backfill: { finishedAt: date, providers: [] } });
    });
    const doneStatus = await screen.findByText('Local history scan finished.');
    expect(doneStatus).toHaveClass('text-ctp-subtext1');
  });
});
