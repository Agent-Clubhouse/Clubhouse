import { describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { AGY_GROUP_QUOTA_WINDOWS, AGY_QUOTA_AS_OF } from '../../../shared/__fixtures__/antigravity-group-quota';
import { classifyQuota, quotaPools } from '../../../shared/helper-routing';
import { useHostObservation } from '../../hooks/useHostObservation';
import { RemoteHelperQuota } from './RemoteHelperQuota';

const time = '2026-12-02T12:00:00.000Z';
const reset = '2026-12-03T12:00:00.000Z';
const quota = () => ({ state: 'known', source: 'cli_query', asOf: time, weekly: { usedPercent: 25.5, resetsAt: reset }, fiveHour: { usedPercent: 0, resetsAt: null } });
const data = (reading: unknown = quota()) => ({ serverTime: time, providers: { 'codex-cli': { quota: reading } } });
function Harness({ context = 'host', payload = data(), connected = true }: { context?: string; payload?: unknown; connected?: boolean }) {
  const observation = useHostObservation(context);
  return <><button onClick={() => observation.begin().accept(payload)}>Read</button><RemoteHelperQuota host="Office" connected={connected} loading={observation.loading} value={observation.value} /></>;
}
function show(payload: unknown) { render(<Harness payload={payload} />); fireEvent.click(screen.getByText('Read')); }
function showPools(pools: unknown[], serverTime = time) {
  show({ serverTime, providers: { 'antigravity-cli': {
    quota: { state: 'known', source: 'cli_query', asOf: serverTime, unscopedLimitReached: false }, pools,
  } } });
}

describe('remote helper quota', () => {
  it.each([0, 100])('shows the projected Claude/GPT resetless five-hour bucket at %i%% alongside Gemini', used => {
    const windows = AGY_GROUP_QUOTA_WINDOWS.map(w => used === 100 && w.group === 'Claude and GPT models'
      ? { ...w, usedPercent: w.window === '5h' ? 100 : 10, limitReached: w.window === '5h' } : w);
    const raw = { ...classifyQuota(windows, AGY_QUOTA_AS_OF), source: 'cli_query' as const };
    const pools = quotaPools('antigravity-cli', raw, AGY_QUOTA_AS_OF);
    expect(pools.find(p => p.id === 'Claude and GPT models')?.quota.fiveHour).toBeNull();
    showPools(pools.reverse(), new Date(AGY_QUOTA_AS_OF).toISOString());
    const table = screen.getByRole('table');
    const rows = within(table).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('Partially limited');
    expect(rows[1]).not.toHaveTextContent(/full|exhausted|limit reached/i);
    expect(rows[2]).toHaveTextContent('Gemini Models');
    expect(within(rows[2]).getAllByText('0% used')).toHaveLength(2);
    expect(rows[3]).toHaveTextContent('Claude/GPT');
    const [status, weekly, fiveHour] = within(rows[3]).getAllByRole('cell');
    expect(status).toHaveTextContent('Limit reached');
    expect(weekly).toHaveTextContent(used === 100 ? '10% used' : '100% used');
    expect(weekly).toHaveTextContent('Resets 2026-12-18T19:29:00.000Z');
    expect(within(fiveHour).getByText(`${used}% used`)).toBeVisible();
    expect(fiveHour).toHaveTextContent('Reset not reported');
    expect(fiveHour.textContent?.includes('Host reports limit reached.')).toBe(used === 100);
    expect(within(table).queryByRole('button')).toBeNull();
  });

  it('ignores sibling buckets and rejects malformed same-group readings', () => {
    showPools([{ id: 'Claude/GPT', quota: { ...quota(), fiveHour: null, buckets: [
      { group: 'Gemini Models', window: '5h', usedPercent: 100, limitReached: true, resetsAt: null },
      { group: 'Claude/GPT', window: 'weekly', usedPercent: 50, resetsAt: null },
      { group: 'Claude/GPT', window: '5h', usedPercent: 101, limitReached: true, resetsAt: null },
    ] } }]);
    const row = screen.getByRole('row', { name: /Claude\/GPT/ });
    expect(row).toHaveTextContent('Unavailable');
    expect(row).not.toHaveTextContent(/100%|101%|50%|limit reached/i);
  });

  it('reports a provider limit when every pool has a current reached window', () => {
    showPools(['Gemini Models', 'Claude/GPT'].map(id => ({ id, quota: {
      ...quota(), state: 'exhausted', weekly: { usedPercent: 100, resetsAt: reset, limitReached: true },
    } })));
    const rows = screen.getAllByRole('row');
    expect(rows[1]).toHaveTextContent('Limit reached');
    expect(rows[1]).not.toHaveTextContent('Partially limited');
  });

  it.each(['known', 'exhausted'])('does not count a malformed %s pool toward partial status', state => {
    const reached = state === 'known';
    showPools([
      { id: 'Gemini Models', quota: { ...quota(), state, weekly: { usedPercent: 101, resetsAt: reset }, fiveHour: null } },
      { id: 'Claude/GPT', quota: { ...quota(), state: reached ? 'exhausted' : 'known',
        weekly: { usedPercent: reached ? 100 : 10, limitReached: reached, resetsAt: reset } } },
    ]);
    const rows = screen.getAllByRole('row');
    expect(rows[1]).not.toHaveTextContent(/Partially limited|Limit reached/);
    expect(rows[2]).toHaveTextContent('Gemini Models');
    expect(rows[2]).toHaveTextContent('Quota unavailable');
    expect(rows[2]).not.toHaveTextContent(/Limit available|Limit reached|101%/);
  });

  it('does not show or sort an expired reached window as exhausted at the host read time', () => {
    showPools([
      { id: 'Claude/GPT', quota: { ...quota(), state: 'exhausted', resetsAt: time,
        weekly: { usedPercent: 100, resetsAt: time, limitReached: true }, fiveHour: null } },
      { id: 'Gemini Models', quota: quota() },
    ], '2026-12-02T12:01:00Z');
    const rows = screen.getAllByRole('row');
    expect(rows[2]).toHaveTextContent('Claude/GPT');
    expect(rows[2]).toHaveTextContent('Quota unavailable');
    expect(rows[3]).toHaveTextContent('Gemini Models');
    expect(screen.getByRole('table')).not.toHaveTextContent(/Partially limited|limit reached|100%/i);
  });

  it('keeps the first 32 pools without exposing arbitrary host labels', () => {
    showPools(Array.from({ length: 33 }, (_, i) => ({ id: i ? `PRIVATE_POOL_${i}` : 'Gemini Models', quota: quota() })));
    const rows = screen.getAllByRole('row');
    expect(rows).toHaveLength(34);
    expect(rows[2]).toHaveTextContent('Gemini Models');
    expect(rows[33]).toHaveTextContent('Model group 32');
    expect(screen.getByRole('table')).not.toHaveTextContent('PRIVATE');
  });

  it('withholds stale pool percentages and resets even while another group is available', () => {
    show({ serverTime: time, providers: { 'antigravity-cli': {
      quota: quota(),
      pools: [
        { id: 'Gemini Models', quota: quota() },
        { id: 'Claude/GPT', quota: { ...quota(), state: 'unknown', unknownReason: 'stale', fiveHour: null,
          buckets: [{ group: 'Claude/GPT', window: '5h', usedPercent: 100, resetsAt: null, limitReached: true }] } },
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
    let current!: ReturnType<typeof useHostObservation>;
    function Pending({ context }: { context: string }) { current = useHostObservation(context); return <RemoteHelperQuota host="Office" connected loading={current.loading} value={current.value} />; }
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
