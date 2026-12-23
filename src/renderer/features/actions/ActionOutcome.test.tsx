import { expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { ActionRun, ActionView } from '../../../shared/actions';
import { ActionLineContent } from './ActionListPresentation';
import { ActionCard } from './ActionCard';
import { OutcomeDot, formatWhen, outcomeWords } from './ActionOutcome';

it('never formats invalid Date-domain times as Invalid Date', () => {
  expect(formatWhen(Number.MAX_SAFE_INTEGER)).toBe('Time unavailable');
  render(<ActionLineContent name="Reminder" enabled description="Wake Selected" lastRun={{ outcome: 'done', startedAt: Number.MAX_SAFE_INTEGER }} />);
  expect(screen.getByText(/Time unavailable/)).toBeInTheDocument(); expect(document.body).not.toHaveTextContent('Invalid Date');
  expect(formatWhen(0)).not.toContain('Invalid Date');
});

it('renders uncertain action outcomes as Delivery unknown across ActionOutcome, ActionLineContent, and ActionCard (#5187)', async () => {
  expect(outcomeWords('uncertain')).toBe('Delivery unknown');
  const { container } = render(<OutcomeDot outcome="uncertain" />);
  expect(container.querySelector('span')?.className).toContain('bg-ctp-peach');

  render(<ActionLineContent name="Morning check" enabled description="Message lead" lastRun={{ outcome: 'uncertain', startedAt: 1_700_000_000_000 }} />);
  expect(screen.getByText(/Last recorded: Delivery unknown/)).toBeInTheDocument();

  const run: ActionRun = {
    id: 'run-u1',
    actionId: 'a-u1',
    owner: { kind: 'user' },
    trigger: { kind: 'manual', at: 1_700_000_000_000 },
    chain: [],
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_002_000,
    outcome: 'uncertain',
    reason: 'Delivery could not be confirmed',
    steps: [{ kind: 'message', outcome: 'done', detail: 'Delivery could not be confirmed', delivery: 'uncertain', attemptId: 'att-1' }],
  };
  const action: ActionView = {
    id: 'a-u1',
    name: 'Morning check',
    owner: { kind: 'user' },
    enabled: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    overlap: 'skip',
    trigger: { kind: 'event', event: 'app.started', source: { kind: 'app' } },
    steps: [{ kind: 'message', agentId: 'lead', text: 'Ping' }],
    running: false,
    lastRun: run,
  };
  const prevActions = window.clubhouse?.actions;
  window.clubhouse = {
    ...window.clubhouse,
    actions: {
      ...prevActions,
      history: vi.fn(async () => [run]),
      onChanged: vi.fn(() => () => {}),
    },
  } as typeof window.clubhouse;

  try {
    render(<ActionCard action={action} onClose={vi.fn()} onEdit={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('action-run')).toBeInTheDocument());
    const row = screen.getByTestId('action-run');
    expect(row).toHaveTextContent('Delivery unknown');
    expect(row).toHaveTextContent('Delivery could not be confirmed. Do not assume it was or wasn’t received.');
    expect(row).not.toHaveTextContent('Cancelled');
    expect(row).not.toHaveTextContent('dropped');
  } finally {
    if (prevActions) window.clubhouse.actions = prevActions;
  }
});
