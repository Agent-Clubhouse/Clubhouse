import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { RemoteAutoBudget } from './RemoteAutoBudget';
const time = '2026-12-03T12:00:00.000Z';
const policy = () => ({ version: 1, enabled: true, reserves: { 'claude-code': 20, 'codex-cli': 0 } });
const payload = (autoBudget: unknown = { invalid: false, policy: policy() }) => ({ serverTime: time, autoBudget, providers: {
  'claude-code': { enabled: true, available: false, autoCandidate: true }, 'codex-cli': { enabled: false, available: true, autoCandidate: false }, 'copilot-cli': {},
} });
const show = (value: unknown) => render(<RemoteAutoBudget host="Office" connected loading={false} value={value} />);

describe('remote Auto budget and providers', () => {
  it('shows explicit provider flags and saved percentages, including a real zero', () => {
    show(payload());
    const table = screen.getByRole('table', { name: 'Auto budget and providers on Office' });
    const rows = within(table).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('Claude');
    expect(within(rows[1]).getByText('Enabled')).toBeInTheDocument();
    expect(within(rows[1]).getByText('Unavailable')).toBeInTheDocument();
    expect(within(rows[1]).getByText('Yes')).toBeInTheDocument();
    expect(within(rows[1]).getByText('20% (saved)')).toBeInTheDocument();
    expect(within(rows[2]).getByText('Disabled')).toBeInTheDocument();
    expect(within(rows[2]).getByText('Available')).toBeInTheDocument();
    expect(within(rows[2]).getByText('No')).toBeInTheDocument();
    expect(within(rows[2]).getByText('0% (saved)')).toBeInTheDocument();
    expect(within(rows[3]).getAllByText('Unknown')).toHaveLength(3);
    expect(within(rows[3]).getByText('Not in policy')).toBeInTheDocument();
    expect(screen.getByText('Prefer useful work before quota resets: Enabled (saved).')).toBeInTheDocument();
    expect(screen.getByText(`Host read on Office: ${time}.`)).toBeInTheDocument();
    expect(screen.getByText(/not remaining quota or effective runtime gates/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('keeps a disabled policy distinct and labels retained numbers as saved', () => {
    show(payload({ invalid: false, policy: { ...policy(), enabled: false } }));
    expect(screen.getByText(/Disabled \(saved\)/)).toBeInTheDocument();
    expect(screen.getByText('20% (saved)')).toBeInTheDocument();
  });

  it.each([[{ invalid: false, policy: null }, 'No saved policy', 'Not saved'], [{ invalid: true, policy: null }, 'Host reports an invalid saved policy', 'Unknown']])('distinguishes explicit absent and invalid policies without synthesizing reserves', (budget, label, cell) => {
    show(payload(budget));
    expect(screen.getByText(`Prefer useful work before quota resets: ${label}.`)).toBeInTheDocument();
    expect(within(screen.getByRole('table')).getAllByText(cell).length).toBeGreaterThanOrEqual(3);
    expect(screen.queryByText(/% \(saved\)/)).not.toBeInTheDocument();
  });

  it.each([undefined, {}, null, { policy: policy() }, { invalid: 'false', policy: policy() }, { invalid: true, policy: policy() },
    { invalid: false, policy: { ...policy(), version: 2 } }, { invalid: false, policy: { ...policy(), reserves: { 'codex-cli': 20 } } },
    { invalid: false, policy: { ...policy(), reserves: { 'claude-code': 101, 'codex-cli': 0 } } },
    { invalid: false, policy: { ...policy(), reserves: { 'claude-code': 1.2, 'codex-cli': '0' } } },
    { invalid: false, policy: { ...policy(), native: 'PRIVATE_POLICY' } }])('keeps unavailable or malformed policy evidence unknown %#', budget => {
    show({ ...payload(), autoBudget: budget });
    expect(screen.getByText('Prefer useful work before quota resets: Unknown.')).toBeInTheDocument();
    expect(screen.queryByText(/% \(saved\)/)).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('PRIVATE_POLICY');
  });

  it.each([undefined, null, 0, 1, 'true', 'false', 'PRIVATE_FLAG'])('never coerces provider flags %s', flag => {
    show({ ...payload(), providers: { 'copilot-cli': { enabled: flag, available: flag, autoCandidate: flag, autoEligible: false } } });
    const row = within(screen.getByRole('table')).getAllByRole('row')[1];
    expect(within(row).getAllByText('Unknown')).toHaveLength(3);
    expect(document.body.textContent).not.toContain('PRIVATE_FLAG');
  });

  it('shows saved reserves even if a provider entry is missing, without inventing its status', () => {
    show({ ...payload(), providers: {} });
    expect(screen.getByText('20% (saved)')).toBeInTheDocument();
    expect(screen.getByText('0% (saved)')).toBeInTheDocument();
    expect(screen.getAllByText('Unknown')).toHaveLength(6);
  });

  it.each([null, {}, [], { ...payload(), serverTime: '2026-02-31T00:00:00Z' }, { ...payload(), providers: [] },
    { ...payload(), providers: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`p${i}`, {}])) }])('withholds an invalid top-level read %#', value => {
    show(value);
    expect(screen.getByText(/Auto budget and provider settings are unavailable/)).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('excludes arbitrary provider names and unrelated native data', () => {
    show({ ...payload({ invalid: false, policy: null }), providers: { PRIVATE_PROVIDER: { env: 'PRIVATE_ENV', model: 'PRIVATE_MODEL' } }, native: 'PRIVATE_CONFIG' });
    expect(screen.getByText('Other provider')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/PRIVATE_/);
  });

  it('distinguishes no provider entries and hides old rows during loading/disconnection', () => {
    const value = { ...payload({ invalid: false, policy: null }), providers: {} };
    const view = show(value);
    expect(screen.getByText('The host shared no provider settings.')).toBeInTheDocument();
    view.rerender(<RemoteAutoBudget host="Office" connected={false} loading={false} value={payload()} />);
    expect(screen.getByText('Reconnect to read Auto budget and providers.')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    view.rerender(<RemoteAutoBudget host="Office" connected loading value={payload()} />);
    expect(screen.getByText('Reading Auto budget and providers on Office…')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });
});
