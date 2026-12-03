import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { emptyUsageTotals } from '../../../shared/dispatcher-usage';
import { RemoteDispatcherUsage } from './RemoteDispatcherUsage';

const snapshot = () => ({ day: '2001-02-03', conversations: { ...emptyUsageTotals(), turns: 3, turnsWithoutUsage: 1, input: 1200, output: 48, costUsd: 0.25, costIsEstimate: true },
  background: { ...emptyUsageTotals(), turns: 2, turnsWithoutUsage: 2 } });
it('shows the host day and separate plain usage rows without turning missing reports into zero', () => {
  render(<RemoteDispatcherUsage host="Office" connected loading={false} value={{ ...snapshot(), unknown: 'PRIVATE_HOST_TEXT' }} />);
  expect(screen.getByText('Host day on Office: 2001-02-03. From the latest settings read.')).toBeInTheDocument();
  const table = screen.getByRole('table', { name: 'Dispatcher usage on Office' });
  const conversation = within(table).getByRole('row', { name: /Conversations/ }), background = within(table).getByRole('row', { name: /Background work/ });
  expect(conversation).toHaveTextContent('3 turns, 1.2K tokens in and 48 out'); expect(conversation).toHaveTextContent('1 turn without a usage report.');
  expect(conversation).toHaveTextContent('$0.25'); expect(conversation).toHaveTextContent('Includes API-price estimates.');
  expect(background).toHaveTextContent('2 turns; usage not reported'); expect(background).not.toHaveTextContent('0 tokens');
  expect(screen.queryByRole('button')).not.toBeInTheDocument(); expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(document.body).not.toHaveTextContent('PRIVATE_HOST_TEXT');
});
it('distinguishes a genuinely empty host day from unavailable data', () => {
  render(<RemoteDispatcherUsage host="Office" connected loading={false} value={{ day: '2026-12-02', conversations: emptyUsageTotals(), background: emptyUsageTotals() }} />);
  expect(screen.getAllByText('None yet')).toHaveLength(4); expect(screen.queryByText(/unavailable/)).not.toBeInTheDocument();
});
it.each(['missing', 'malformed', 'invalid-day', 'negative', 'nonfinite', 'bad-missing-count', 'unknown-cost-type', 'invalid-estimate'] as const)('withholds %s instead of substituting zero usage or reflecting unknown text', kind => {
  const value: unknown = kind === 'missing' ? undefined : kind === 'malformed' ? { private: 'PRIVATE_HOST_TEXT' }
    : { ...snapshot(), ...(kind === 'invalid-day' ? { day: '2026-02-31' } : {}), conversations: { ...snapshot().conversations,
      ...(kind === 'negative' ? { input: -1 } : kind === 'nonfinite' ? { output: Infinity } : kind === 'bad-missing-count' ? { turnsWithoutUsage: 4 }
        : kind === 'unknown-cost-type' ? { costUsd: 'PRIVATE_HOST_TEXT' } : kind === 'invalid-estimate' ? { costIsEstimate: 'PRIVATE_HOST_TEXT' } : {}) } };
  render(<RemoteDispatcherUsage host="Office" connected loading={false} value={value} />);
  expect(screen.getByRole('status')).toHaveTextContent('Dispatcher usage is unavailable'); expect(screen.queryByRole('table')).not.toBeInTheDocument();
  expect(document.body).not.toHaveTextContent('PRIVATE_HOST_TEXT'); expect(document.body).not.toHaveTextContent('None yet');
});
it.each([{ connected: false, loading: false, text: 'Reconnect' }, { connected: true, loading: true, text: 'Reading' }])('hides even a valid previous snapshot while $text', state => {
  render(<RemoteDispatcherUsage host="Office" {...state} value={snapshot()} />);
  expect(screen.getByRole('status')).toHaveTextContent(state.text); expect(screen.queryByRole('table')).not.toBeInTheDocument();
});
it('does not round a tiny positive cost down to zero', () => {
  const value = snapshot(); value.conversations.costUsd = 0.000001;
  render(<RemoteDispatcherUsage host="Office" connected loading={false} value={value} />); expect(screen.getByText('< $0.0001')).toBeInTheDocument();
});
