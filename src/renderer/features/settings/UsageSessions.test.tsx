import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import {
  USAGE_DIMENSIONS,
  USAGE_OUTLIER_LIMITS,
  type UsageDimension,
  type UsageInsightRow,
  type UsageInsights,
  type UsageInsightTotals,
  type UsageOutlier,
} from '../../../shared/usage-ledger';
import type { UsageNames } from './usage-names';
import { DIMENSION_LABELS, UsageBreakdowns } from './UsageSessions';

function makeTotals(over: Partial<UsageInsightTotals> = {}): UsageInsightTotals {
  return {
    turns: 10,
    unreportedTurns: 0,
    partialTurns: 0,
    backfilledTurns: 0,
    input: 12_000,
    uncachedInput: 4_000,
    output: 3_000,
    cachedInput: 8_000,
    cacheWrite: 1_000,
    reasoning: null,
    tokensPerTurn: 1_500,
    pairedTurns: 10,
    costUsdEquiv: 0.25,
    costUsdPerTurn: 0.025,
    costReportedTurns: 10,
    cacheHitRatio: 0.6,
    cacheWriteRatio: 0.1,
    cacheHitReportedTurns: 10,
    cacheWriteReportedTurns: 10,
    ...over,
  };
}

function makeInsights(over: Partial<UsageInsights> = {}): UsageInsights {
  return {
    version: 1,
    query: { timeframe: '7d' },
    readAt: '2026-12-31T12:00:00.000Z',
    since: '2026-12-25',
    coverageStart: '2026-12-25T00:00:00.000Z',
    partialHistory: false,
    truncated: false,
    totals: makeTotals({ tokensPerTurn: 20_000 }),
    cache: [],
    timeline: [],
    breakdowns: {
      provider: [],
      model: [],
      projectId: [],
      agentId: [],
      sessionId: [],
    },
    outliers: [],
    quotaPacing: [],
    advisorySignals: { thresholds: [], autoRuleHints: [] },
    ...over,
  };
}

function makeNames(over: Partial<UsageNames> = {}): UsageNames {
  const agents: Record<string, string> = { 'agent-1': 'swift-otter' };
  const projects: Record<string, string> = { 'proj-1': 'Clubhouse' };
  return {
    agent: (id) => agents[id],
    project: (id) => projects[id],
    session: (row) => [
      row.agentId ? agents[row.agentId] ?? 'Unlisted agent' : 'No agent recorded',
      row.projectId ? projects[row.projectId] ?? 'Unlisted project' : 'No project recorded',
    ].join(' · '),
    sessionWhen: (row) => (row.provider ? `${row.provider} · recent` : ''),
    ...over,
  };
}

afterEach(() => {
  cleanup();
});

describe('DIMENSION_LABELS', () => {
  it('defines a human-readable label for every usage dimension', () => {
    for (const dim of USAGE_DIMENSIONS) {
      expect(DIMENSION_LABELS[dim]).toBeTruthy();
    }
    expect(DIMENSION_LABELS).toEqual({
      provider: 'Provider',
      model: 'Model',
      projectId: 'Project',
      agentId: 'Agent',
      sessionId: 'Session',
    });
  });
});

describe('UsageBreakdowns', () => {
  it('renders empty states across all breakdown cards and Sessions to review', () => {
    render(
      <UsageBreakdowns
        insights={makeInsights()}
        names={makeNames()}
        label={(_field, id) => id}
        select={vi.fn()}
      />,
    );

    for (const field of USAGE_DIMENSIONS) {
      const card = screen.getByTestId(`usage-breakdown-${field}`);
      expect(card).toHaveTextContent(`${DIMENSION_LABELS[field]} breakdown`);
      expect(card).toHaveTextContent('No matching entries.');
    }

    const review = screen.getByTestId('usage-review');
    expect(review).toHaveTextContent('Sessions to review');
    expect(review).toHaveTextContent('No outlier sessions in this selection.');
  });

  it('caps each breakdown card to 5 entries, handles unknown token/cost fields, and calls select on click', () => {
    const select = vi.fn();
    const providers: UsageInsightRow[] = Array.from({ length: 7 }, (_, i) => ({
      id: `prov-${i}`,
      totals: makeTotals({
        turns: i === 0 ? 1 : i + 1,
        input: i === 1 ? null : (i + 1) * 1_000,
        output: i === 1 ? null : i === 2 ? null : 500,
        tokensPerTurn: i === 1 ? null : 1_500,
        costUsdEquiv: i === 0 ? 1.25 : null,
      }),
    }));
    const projects: UsageInsightRow[] = [
      { id: 'proj-1', totals: makeTotals({ input: 500, output: 500 }) },
      { id: '(unattributed)', totals: makeTotals({ input: 0, output: 0 }) },
    ];

    render(
      <UsageBreakdowns
        insights={makeInsights({
          breakdowns: {
            provider: providers,
            model: [],
            projectId: projects,
            agentId: [{ id: '(unattributed)', totals: makeTotals({ input: null, output: 250 }) }],
            sessionId: [],
          },
        })}
        names={makeNames()}
        label={(field: UsageDimension, id: string) => (id === '(unattributed)' ? 'Unattributed' : `${field}:${id}`)}
        select={select}
      />,
    );

    const providerCard = screen.getByTestId('usage-breakdown-provider');
    const providerItems = within(providerCard).getAllByRole('listitem');
    expect(providerItems).toHaveLength(5);
    expect(providerCard).not.toHaveTextContent('prov-5');
    expect(providerCard).not.toHaveTextContent('prov-6');

    // Row 0: 1 turn, cost reported
    expect(providerItems[0]).toHaveTextContent('1.5K');
    expect(providerItems[0].querySelector('span[title]')?.getAttribute('title')).toBe('1 turn · 1.5K tokens/turn · $1.25 reported');
    // Row 1: both input & output null -> em dash, no reported cost in title
    expect(providerItems[1]).toHaveTextContent('—');
    expect(providerItems[1].querySelector('span[title]')?.getAttribute('title')).toBe('2 turns · — tokens/turn');
    // Row 2: input 3000, output null -> sums known part (3K)
    expect(providerItems[2]).toHaveTextContent('3K');

    // Clicking a provider selects it
    fireEvent.click(within(providerCard).getByRole('button', { name: 'provider:prov-0' }));
    expect(select).toHaveBeenCalledWith('provider', 'prov-0');

    // Project card: (unattributed) is disabled and excluded from raw IDs Details
    const projectCard = screen.getByTestId('usage-breakdown-projectId');
    expect(within(projectCard).getByRole('button', { name: 'Unattributed' })).toBeDisabled();
    const projectDetails = projectCard.querySelector('details')!;
    expect(projectDetails).not.toBeNull();
    expect(projectDetails.textContent).toContain('projectId:proj-1: proj-1');
    expect(projectDetails.textContent).not.toContain('(unattributed)');

    // Agent card with ONLY (unattributed) has no raw IDs Details and shows output-only amount
    const agentCard = screen.getByTestId('usage-breakdown-agentId');
    expect(agentCard.querySelector('details')).toBeNull();
    expect(agentCard).toHaveTextContent('250');
  });

  it('expands a session independently in breakdown vs review lists, renders full details, and filters to the session', () => {
    const select = vi.fn();
    const row: UsageInsightRow = {
      id: 'sess-42',
      provider: 'claude-code',
      agentId: 'agent-1',
      projectId: 'proj-1',
      totals: makeTotals({
        turns: 60,
        unreportedTurns: 2,
        input: 50_000,
        output: 10_000,
        tokensPerTurn: 1_034.5,
        pairedTurns: 58,
        cacheHitRatio: 0.5,
        cacheWriteRatio: 0.125,
        costUsdEquiv: 0.42,
        costReportedTurns: 12,
      }),
    };
    const outlier: UsageOutlier = { ...row, reasons: ['high_turn_count'] };

    render(
      <UsageBreakdowns
        insights={makeInsights({
          breakdowns: {
            provider: [],
            model: [],
            projectId: [],
            agentId: [],
            sessionId: [
              row,
              { id: '(unattributed)', totals: makeTotals({ input: null, output: null }) },
            ],
          },
          outliers: [outlier],
        })}
        names={makeNames()}
        label={(_field, id) => id}
        select={select}
      />,
    );

    const sessionCard = screen.getByTestId('usage-breakdown-sessionId');
    const reviewCard = screen.getByTestId('usage-review');

    // Unattributed session button is disabled and has no aria-expanded
    const unattrButton = within(sessionCard).getByRole('button', { name: 'Unattributed' });
    expect(unattrButton).toBeDisabled();
    expect(unattrButton).not.toHaveAttribute('aria-expanded');

    // Opening in breakdown opens ONLY breakdown, not review
    const breakdownBtn = within(sessionCard).getByRole('button', { name: 'swift-otter · Clubhouse' });
    expect(breakdownBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(breakdownBtn);
    expect(breakdownBtn).toHaveAttribute('aria-expanded', 'true');
    expect(breakdownBtn).toHaveAttribute('aria-controls');
    expect(within(sessionCard).getByTestId('usage-session-detail')).toBeVisible();
    expect(within(reviewCard).queryByTestId('usage-session-detail')).toBeNull();

    // Verify detail facts
    const detail = within(sessionCard).getByTestId('usage-session-detail');
    expect(detail).toHaveTextContent('Agent');
    expect(detail).toHaveTextContent('swift-otter');
    expect(detail).toHaveTextContent('Project');
    expect(detail).toHaveTextContent('Clubhouse');
    expect(detail).toHaveTextContent('60 turns, 2 without reported tokens');
    expect(detail).toHaveTextContent('50K / 10K');
    expect(detail).toHaveTextContent('from 58 turns with input and output');
    expect(detail).toHaveTextContent('50% / 12.5%');
    expect(detail).toHaveTextContent('$0.42 from 12 of 60 turns');
    expect(detail).toHaveTextContent('Session ID: sess-42');
    expect(detail).toHaveTextContent('Agent ID: agent-1');
    expect(detail).toHaveTextContent('Project ID: proj-1');

    // Opening in review switches the open panel to review and toggles button text to Hide details
    fireEvent.click(within(reviewCard).getByRole('button', { name: 'Inspect swift-otter · Clubhouse' }));
    expect(within(sessionCard).queryByTestId('usage-session-detail')).toBeNull();
    expect(within(reviewCard).getByTestId('usage-session-detail')).toBeVisible();
    const hideBtn = within(reviewCard).getByRole('button', { name: 'Hide swift-otter · Clubhouse' });
    expect(hideBtn).toHaveTextContent('Hide details');

    // Filter to this session calls select('sessionId', row.id)
    fireEvent.click(within(reviewCard).getByRole('button', { name: 'Filter to this session' }));
    expect(select).toHaveBeenCalledWith('sessionId', 'sess-42');

    // Clicking Hide details closes it
    fireEvent.click(hideBtn);
    expect(within(reviewCard).queryByTestId('usage-session-detail')).toBeNull();
  });

  it('explains all outlier reasons and renders missing/unlisted session detail fields without NaN or undefined', () => {
    const outlierWithAllReasons: UsageOutlier = {
      id: 'sess-all',
      agentId: 'unknown-agent',
      projectId: 'unknown-proj',
      totals: makeTotals({
        turns: 75,
        pairedTurns: 1,
        input: null,
        output: null,
        tokensPerTurn: 90_000,
        cacheWriteRatio: 0.45,
        cacheHitRatio: 0.1,
        costUsdEquiv: null,
      }),
      reasons: ['high_turn_count', 'cache_write_heavy', 'high_tokens_per_turn'],
    };
    const outlierWithoutAverage: UsageOutlier = {
      id: 'sess-minimal',
      totals: makeTotals({
        turns: 1,
        input: null,
        output: null,
        tokensPerTurn: null,
        cacheWriteRatio: null,
        cacheHitRatio: null,
        costUsdEquiv: null,
      }),
      reasons: ['high_tokens_per_turn', 'cache_write_heavy'],
    };

    const { rerender } = render(
      <UsageBreakdowns
        insights={makeInsights({
          totals: makeTotals({ tokensPerTurn: 30_000 }),
          outliers: [outlierWithAllReasons],
        })}
        names={makeNames()}
        label={(_field, id) => id}
        select={vi.fn()}
      />,
    );

    const review = screen.getByTestId('usage-review');
    expect(review).toHaveTextContent(`High turn count: 75 turns (flagged from ${USAGE_OUTLIER_LIMITS.turns}).`);
    expect(review).toHaveTextContent('Heavy cache writes, low hits: writes 45% of input, hits 10% (flagged from 30% writes with under 20% hits).');
    expect(review).toHaveTextContent('High tokens per turn: 90K, 3.0× the selection average of 30K (flagged from 3× the average and at least 50K).');

    fireEvent.click(within(review).getByRole('button', { name: 'Inspect Unlisted agent · Unlisted project' }));
    const detail = within(review).getByTestId('usage-session-detail');
    expect(detail).toHaveTextContent('Unlisted agent');
    expect(detail).toHaveTextContent('Unlisted project');
    expect(detail).toHaveTextContent('When');
    expect(detail).toHaveTextContent('Not recorded');
    expect(detail).toHaveTextContent('— / —');
    expect(detail).toHaveTextContent('None reported');

    // Now test null selection average and missing agentId/projectId/metrics
    rerender(
      <UsageBreakdowns
        insights={makeInsights({
          totals: makeTotals({ tokensPerTurn: null }),
          outliers: [outlierWithoutAverage],
        })}
        names={makeNames()}
        label={(_field, id) => id}
        select={vi.fn()}
      />,
    );
    expect(review).toHaveTextContent('High tokens per turn: — (flagged from 3× the average and at least 50K).');
    expect(review).toHaveTextContent('Heavy cache writes, low hits: writes — of input, hits —');
    expect(review.textContent).not.toContain('NaN');
    expect(review.textContent).not.toContain('undefined');

    fireEvent.click(within(review).getByRole('button', { name: 'Inspect No agent recorded · No project recorded' }));
    const minimalDetail = within(review).getByTestId('usage-session-detail');
    expect(minimalDetail).toHaveTextContent('Session ID: sess-minimal');
    expect(minimalDetail).not.toHaveTextContent('Agent ID:');
    expect(minimalDetail).not.toHaveTextContent('Project ID:');
  });
});
