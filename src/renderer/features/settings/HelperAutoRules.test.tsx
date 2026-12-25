import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { HelperAutoRules } from './HelperAutoRules';
import { HELPER_AUTO_RULE_PROVIDERS, type HelperAutoRule } from '../../../shared/helper-auto-rules';
import { providerName } from './helper-auto-pick';

const now = Date.parse('2026-11-01T09:00:00Z');
const rule: HelperAutoRule = { id: 'r1', provider: 'codex-cli', startMs: now, endMs: now + 1000, createdAtMs: now - 1000, zone: 'America/Los_Angeles' };
const props = { editable: true, busy: false, serverTime: new Date(now).toISOString() };

describe('Helper Auto provider rule rows', () => {
  it('shows window statuses, saved zone and the winning preference explanation, then expires live', () => {
    vi.useFakeTimers();
    const view = render(<HelperAutoRules {...props} rules={[rule, { ...rule, id: 'future', startMs: now + 5000, endMs: now + 10000 }, { ...rule, id: 'past', startMs: now - 5000, endMs: now }]} onSave={vi.fn()} />);
    expect(screen.getByText('Routing rules')).toBeTruthy();
    expect(within(screen.getByTestId('helper-auto-rule-r1')).getByText('Time window')).toBeTruthy();
    expect(within(screen.getByTestId('helper-auto-rule-r1')).getByText('Active')).toBeTruthy();
    expect(within(screen.getByTestId('helper-auto-rule-future')).getByText('Scheduled')).toBeTruthy();
    expect(within(screen.getByTestId('helper-auto-rule-past')).getByText('Expired')).toBeTruthy();
    expect(screen.getByTestId('helper-auto-rules-why').textContent).toContain('Active rule r1');
    expect(screen.getAllByText(/America\/Los_Angeles/)).toHaveLength(3);
    act(() => vi.advanceTimersByTime(1000));
    expect(within(screen.getByTestId('helper-auto-rule-r1')).getByText('Expired')).toBeTruthy();
    view.unmount();
    vi.useRealTimers();
  });
  it('creates using explicit UTC instants and a display-only zone', async () => {
    const save = vi.fn(async () => true);
    render(<HelperAutoRules {...props} rules={[]} onSave={save} />);
    fireEvent.click(screen.getByText('Add rule'));
    fireEvent.change(screen.getByLabelText('Rule provider'), { target: { value: 'codex-cli' } });
    fireEvent.change(screen.getByLabelText('Rule start UTC'), { target: { value: '2026-11-01T09:00' } });
    fireEvent.change(screen.getByLabelText('Rule end UTC'), { target: { value: '2026-11-01T10:00' } });
    fireEvent.change(screen.getByLabelText('Rule display zone'), { target: { value: 'America/New_York' } });
    fireEvent.submit(screen.getByRole('form'));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ operation: 'create', provider: 'codex-cli', startMs: now, endMs: now + 3600000, zone: 'America/New_York' }));
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
  });
  it('keeps exact instants on edit and leaves edits visible after a stale rejection', async () => {
    const save = vi.fn(async () => false);
    const precise = { ...rule, startMs: now + 123, endMs: now + 2345 };
    render(<HelperAutoRules {...props} rules={[precise]} onSave={save} />);
    fireEvent.click(screen.getByLabelText('Edit rule r1'));
    fireEvent.submit(screen.getByRole('form'));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ operation: 'update', id: 'r1', provider: rule.provider, startMs: precise.startMs, endMs: precise.endMs, zone: rule.zone }));
    expect(screen.getByRole('form')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Rule end UTC'), { target: { value: '2026-11-01T08:00' } });
    fireEvent.submit(screen.getByRole('form'));
    expect(screen.getByRole('alert').textContent).toContain('later than the start');
    expect(save).toHaveBeenCalledTimes(1);
  });
  it('deletes by stable ID and disables controls while busy or read-only', () => {
    const save = vi.fn(async () => true);
    const view = render(<HelperAutoRules {...props} rules={[rule]} onSave={save} />);
    fireEvent.click(screen.getByLabelText('Delete rule r1'));
    expect(save).toHaveBeenCalledWith({ operation: 'delete', id: 'r1' });
    view.rerender(<HelperAutoRules {...props} editable={false} rules={[rule]} onSave={save} />);
    expect((screen.getByText('Add rule') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText('Edit rule r1') as HTMLButtonElement).disabled).toBe(true);
  });
  it('lists Antigravity from HELPER_AUTO_RULE_PROVIDERS and creates, displays and edits an antigravity-cli rule', async () => {
    const save = vi.fn(async () => true);
    const agyRule: HelperAutoRule = { id: 'agy1', provider: 'antigravity-cli', startMs: now, endMs: now + 3600000, createdAtMs: now - 1000, zone: 'UTC' };
    const view = render(<HelperAutoRules {...props} rules={[]} onSave={save} />);
    fireEvent.click(screen.getByText('Add rule'));
    const select = screen.getByLabelText('Rule provider') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => [o.value, o.text])).toEqual(
      HELPER_AUTO_RULE_PROVIDERS.map((p) => [p, providerName(p)]),
    );
    expect(Array.from(select.options).map((o) => [o.value, o.text])).toContainEqual(['antigravity-cli', 'Antigravity']);
    fireEvent.change(select, { target: { value: 'antigravity-cli' } });
    fireEvent.change(screen.getByLabelText('Rule start UTC'), { target: { value: '2026-11-01T09:00' } });
    fireEvent.change(screen.getByLabelText('Rule end UTC'), { target: { value: '2026-11-01T10:00' } });
    fireEvent.change(screen.getByLabelText('Rule display zone'), { target: { value: 'UTC' } });
    fireEvent.submit(screen.getByRole('form'));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ operation: 'create', provider: 'antigravity-cli', startMs: now, endMs: now + 3600000, zone: 'UTC' }));

    view.rerender(<HelperAutoRules {...props} rules={[agyRule]} onSave={save} />);
    expect(within(screen.getByTestId('helper-auto-rule-agy1')).getByText('Antigravity')).toBeTruthy();
    expect(screen.getByTestId('helper-auto-rules-why').textContent).toContain('Active rule agy1 prefers Antigravity when eligible.');
    fireEvent.click(screen.getByLabelText('Edit rule agy1'));
    expect((screen.getByLabelText('Rule provider') as HTMLSelectElement).value).toBe('antigravity-cli');
    fireEvent.submit(screen.getByRole('form'));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith({ operation: 'update', id: 'agy1', provider: 'antigravity-cli', startMs: agyRule.startMs, endMs: agyRule.endMs, zone: 'UTC' }));
  });
});
