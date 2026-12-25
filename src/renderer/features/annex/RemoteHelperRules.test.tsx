import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { RemoteHelperRules } from './RemoteHelperRules';
import { helperAutoRuleStatus, type HelperAutoRule } from '../../../shared/helper-auto-rules';
import { providerName } from '../settings/helper-auto-pick';

const time = '2026-12-03T12:00:00.000Z', now = Date.parse(time);
const rule = (change: Partial<HelperAutoRule> = {}): HelperAutoRule => ({ id: 'r1', provider: 'codex-cli', startMs: now - 1000, endMs: now + 1000, createdAtMs: now - 2000, zone: 'America/Los_Angeles', ...change });
const payload = (rules: unknown = [rule()]) => ({ serverTime: time, autoRules: { rules, editable: true } });
const show = (value: unknown) => render(<RemoteHelperRules host="Office" connected loading={false} value={value} />);
afterEach(() => vi.useRealTimers());

describe('remote routing rules', () => {
  it('uses the local labels and provider names, with the rule kind, IANA zone and end-exclusive UTC window', () => {
    show(payload());
    const table = screen.getByRole('table', { name: 'Routing rules on Office' });
    expect(within(table).getByText('Time window')).toBeInTheDocument();
    expect(within(table).getByText(providerName('codex-cli'))).toBeInTheDocument();
    expect(within(table).getByText(helperAutoRuleStatus(rule(), now))).toBeInTheDocument();
    expect(within(table).getByText('America/Los_Angeles')).toBeInTheDocument();
    expect(within(table).getByText(`${new Date(now - 1000).toISOString()} to ${new Date(now + 1000).toISOString()}. End exclusive.`)).toBeInTheDocument();
    expect(screen.getByText(/Host read on Office at.*States are at this read time/)).toBeInTheDocument();
    expect(screen.getByText(/Rules guide new Auto helpers when eligible/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('renders an antigravity-cli rule cleanly instead of marking routing rules unavailable', () => {
    show(payload([rule({ id: 'agy-1', provider: 'antigravity-cli' })]));
    expect(screen.queryByText(/Routing rules are unavailable/)).not.toBeInTheDocument();
    const table = screen.getByRole('table', { name: 'Routing rules on Office' });
    expect(within(table).getByText('Antigravity')).toBeInTheDocument();
    expect(within(table).getByText('Active')).toBeInTheDocument();
    expect(screen.getByText('Active rule agy-1 prefers Antigravity when eligible.')).toBeInTheDocument();
  });

  it.each([[now - 1, 'Scheduled'], [now, 'Active'], [now + 1000, 'Expired']])('uses inclusive start/exclusive end at host time %s', (hostNow, state) => {
    show({ ...payload([rule({ startMs: now, endMs: now + 1000 })]), serverTime: new Date(hostNow).toISOString() });
    expect(within(screen.getByRole('table')).getByText(state)).toBeInTheDocument();
  });

  it('freezes state at the host read regardless of controller time or elapsed timers', () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    show(payload());
    expect(screen.getByText('Active')).toBeInTheDocument();
    vi.advanceTimersByTime(86400000);
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.queryByText('Expired')).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses creation time and stable ID precedence, without promising that the preference runs', () => {
    show(payload([rule({ id: 'older', createdAtMs: now - 3000 }), rule({ id: 'r1' }), rule({ id: 'r9', provider: 'claude-code' })]));
    expect(screen.getByText(/Active rule r9 prefers/)).toHaveTextContent('when eligible');
    expect(screen.getAllByText('Another active rule takes precedence.')).toHaveLength(2);
    expect(screen.getByText('Preferred when eligible')).toBeInTheDocument();
  });

  it('shows a valid empty list distinctly from unsupported or failed reads', () => {
    show(payload([]));
    expect(screen.getByText('No routing rules were saved on this host at read time.')).toBeInTheDocument();
    expect(screen.getByText('No active rule, so Smart routing uses its usual selection.')).toBeInTheDocument();
  });

  it.each([undefined, null, {}, [], { serverTime: time }, payload(null), payload([{}]), payload([rule(), rule()]),
    payload([rule({ zone: 'PRIVATE_TEXT' })]), payload([rule({ provider: 'unknown' as never })]), payload([rule({ startMs: now, endMs: now })]),
    payload([rule({ createdAtMs: Infinity })]), payload(Array.from({ length: 1001 }, (_, i) => rule({ id: `r${i}` }))),
    { ...payload(), serverTime: '2026-02-31T12:00:00Z' }, { ...payload(), serverTime: 'garbage' }])('withholds malformed, missing or ambiguous response %#', value => {
    show(value);
    expect(screen.getByText(/Routing rules are unavailable/)).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByText(/No routing rules were saved/)).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('PRIVATE_TEXT');
  });

  it('does not expose unrelated settings, native data or host label text', () => {
    show({ ...payload([{ ...rule(), env: { API_TOKEN: 'PRIVATE_ENV' } }]), labels: 'PRIVATE_LABEL', native: 'PRIVATE_CONFIG' });
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/PRIVATE_/);
  });

  it('withholds prior rows during disconnection or loading', () => {
    const view = render(<RemoteHelperRules host="Office" connected={false} loading={false} value={payload()} />);
    expect(screen.getByText('Reconnect to read routing rules.')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    view.rerender(<RemoteHelperRules host="Office" connected loading value={payload()} />);
    expect(screen.getByText('Reading routing rules on Office…')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });
});
