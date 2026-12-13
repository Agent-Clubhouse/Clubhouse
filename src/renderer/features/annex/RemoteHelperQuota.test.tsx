import { describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { RemoteHelperQuota, useHelperQuotaObservation } from './RemoteHelperQuota';

const time = '2026-12-02T12:00:00.000Z';
const reset = '2026-12-03T12:00:00.000Z';
const quota = () => ({ state: 'known', source: 'cli_query', asOf: time, weekly: { usedPercent: 25.5, resetsAt: reset }, fiveHour: { usedPercent: 0, resetsAt: null } });
const data = (reading: unknown = quota()) => ({ serverTime: time, providers: { 'codex-cli': { quota: reading } } });
function Harness({ context = 'host', payload = data(), connected = true }: { context?: string; payload?: unknown; connected?: boolean }) {
  const observation = useHelperQuotaObservation(context);
  return <><button onClick={() => observation.begin().accept(payload)}>Read</button><RemoteHelperQuota host="Office" connected={connected} loading={observation.loading} value={observation.value} /></>;
}
function show(payload: unknown) { render(<Harness payload={payload} />); fireEvent.click(screen.getByText('Read')); }

describe('remote helper quota', () => {
  it('shows both pools and their readings under a partial provider without displaying arbitrary host labels', () => {
    const exhausted = { state: 'exhausted', source: 'cli_query', asOf: time, resetsAt: reset };
    show({ serverTime: time, providers: { 'antigravity-cli': {
      quota: { ...quota(), unscopedLimitReached: false },
      pools: [
        { id: 'Claude and GPT models', quota: exhausted },
        { id: 'Gemini Models', quota: { ...quota(), weekly: { usedPercent: 0, resetsAt: reset } } },
        { id: 'PRIVATE_POOL', quota: { ...exhausted, resetsAt: 'PRIVATE_RESET' } },
      ],
    } } });
    const table = screen.getByRole('table');
    const rows = within(table).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('Partially limited');
    expect(rows[1]).not.toHaveTextContent(/full|exhausted|limit reached/i);
    expect(rows[2]).toHaveTextContent('Gemini Models');
    expect(within(rows[2]).getAllByText('0% used')).toHaveLength(2);
    expect(within(table).getByRole('row', { name: /Claude\/GPT/ })).toHaveTextContent(`Limit reached. Resets ${reset}`);
    expect(table).not.toHaveTextContent('PRIVATE');
    expect(within(table).queryByRole('button')).toBeNull();
  });

  it('withholds stale pool percentages and resets even while another group is available', () => {
    show({ serverTime: time, providers: { 'antigravity-cli': {
      quota: quota(),
      pools: [
        { id: 'Gemini Models', quota: quota() },
        { id: 'Claude/GPT', quota: { ...quota(), state: 'unknown', unknownReason: 'stale' } },
      ],
    } } });
    const stale = screen.getByRole('row', { name: /Claude\/GPT/ });
    expect(stale).toHaveTextContent('Plan limit unknown');
    expect(stale).not.toHaveTextContent(/% used|Resets/);
    expect(screen.getByRole('row', { name: /Gemini Models/ })).toHaveTextContent('25.5% used');
  });

  it('shows reported percentages, including a real zero, and absolute host timestamps in plain rows', () => {
    show(data());
    const table = screen.getByRole('table', { name: 'Helper provider quota on Office' });
    expect(within(table).getByText('25.5% used')).toBeInTheDocument();
    expect(within(table).getByText('0% used')).toBeInTheDocument();
    expect(screen.getByText(`Host read on Office: ${time}.`)).toBeInTheDocument();
    expect(screen.getByText(`Resets ${reset}`)).toBeInTheDocument();
    expect(screen.getByText(/not comparable capacity or token cost/)).toBeInTheDocument();
    expect(within(table).queryByRole('button')).not.toBeInTheDocument();
  });

  it.each(['not_read', 'stale', 'not_applicable', 'read_failed', 'not_supported'])('withholds all windows for unknown quota (%s), even with old numbers attached', unknownReason => {
    show(data({ ...quota(), state: 'unknown', unknownReason }));
    expect(screen.getByText(/Plan limit unknown/)).toBeInTheDocument();
    expect(screen.getAllByText('Unknown')).toHaveLength(2);
    expect(screen.queryByText(/% used|Resets /)).not.toBeInTheDocument();
    expect(screen.getByText(time)).toBeInTheDocument();
  });

  it.each([undefined, null, {}, { ...quota(), state: 'future' }, { ...quota(), source: 'none' }, { ...quota(), asOf: null }, { ...quota(), asOf: '2026-02-31T00:00:00Z' }])('does not invent a quota for an unavailable or unsupported reading %#', reading => {
    show(data(reading === undefined ? {} : reading));
    expect(screen.getByText('Quota unavailable')).toBeInTheDocument();
    expect(screen.getAllByText('Unknown')).toHaveLength(2);
    expect(screen.queryByText(/% used/)).not.toBeInTheDocument();
  });

  it.each([-1, 101, Infinity, NaN, '10', undefined])('rejects malformed window percentage %s without affecting another valid window', usedPercent => {
    show(data({ ...quota(), weekly: { usedPercent, resetsAt: reset } }));
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(screen.getByText('0% used')).toBeInTheDocument();
  });

  it('keeps missing windows and missing numeric usage distinct and shows only an explicit host limit', () => {
    show(data({ ...quota(), state: 'exhausted', weekly: { usedPercent: null, resetsAt: null, limitReached: true }, fiveHour: null }));
    expect(screen.getByText('Usage not reported')).toBeInTheDocument();
    expect(screen.getByText('Host reports limit reached.')).toBeInTheDocument();
    expect(screen.getByText('Not shared')).toBeInTheDocument();
    expect(screen.queryByText(/% used/)).not.toBeInTheDocument();
  });

  it('omits model windows, arbitrary labels and provider names', () => {
    show({ ...data(), labels: { quota: { known: 'PRIVATE_LABEL' } }, providers: { PRIVATE_PROVIDER: { quota: { ...quota(), modelWindows: [{ name: 'PRIVATE_MODEL', usedPercent: 80 }] } } } });
    expect(screen.getByText('Other provider')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/PRIVATE_/);
  });

  it.each([null, [], {}, { ...data(), serverTime: '2026-02-31T00:00:00Z' }, { ...data(), providers: [] }])('refuses an invalid top-level response %#', payload => {
    show(payload);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByText(/Helper quota is unavailable/)).toBeInTheDocument();
  });

  it('distinguishes a valid empty response from failure', () => {
    show({ serverTime: time, providers: {} });
    expect(screen.getByText('The host shared no provider quota entries.')).toBeInTheDocument();
  });

  it('invalidates observations on context changes, including a return to the original context', () => {
    const view = render(<Harness />);
    fireEvent.click(screen.getByText('Read'));
    expect(screen.getByRole('table')).toBeInTheDocument();
    view.rerender(<Harness context="renewed" />);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    view.rerender(<Harness />);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Read'));
    expect(screen.getByRole('table')).toBeInTheDocument();
    view.rerender(<Harness connected={false} />);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByText('Reconnect to read helper quota.')).toBeInTheDocument();
  });

  it('rejects late results, clears previous evidence on refresh and keeps failed reads unavailable', () => {
    let current!: ReturnType<typeof useHelperQuotaObservation>;
    function Pending({ context }: { context: string }) { current = useHelperQuotaObservation(context); return <RemoteHelperQuota host="Office" connected loading={current.loading} value={current.value} />; }
    const view = render(<Pending context="original" />);
    let old!: ReturnType<typeof current.begin>, fresh!: ReturnType<typeof current.begin>;
    act(() => { old = current.begin(); fresh = current.begin(); });
    act(() => fresh.accept(data()));
    expect(screen.getByText('25.5% used')).toBeInTheDocument();
    act(() => old.reject());
    expect(screen.getByRole('table')).toBeInTheDocument();
    act(() => { old = current.begin(); });
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    view.rerender(<Pending context="renewed" />);
    view.rerender(<Pending context="original" />);
    act(() => old.accept(data()));
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    act(() => current.begin().reject());
    expect(screen.getByText(/Helper quota is unavailable/)).toBeInTheDocument();
  });
});
