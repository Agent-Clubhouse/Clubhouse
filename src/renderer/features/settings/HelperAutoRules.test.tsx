import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { HelperAutoRules } from './HelperAutoRules';
import { HELPER_AUTO_RULE_PROVIDERS, type HelperAutoRule, type HelperAutoRuleChange } from '../../../shared/helper-auto-rules';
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
  describe('priority', () => {
    const HOUR = 3_600_000;
    const broad: HelperAutoRule = { id: 'broad', provider: 'antigravity-cli', startMs: now - 10 * HOUR, endMs: now + 26 * HOUR, createdAtMs: now - HOUR, zone: 'UTC' };
    const burn: HelperAutoRule = { id: 'burn', provider: 'claude-code', startMs: now - HOUR, endMs: now + 3 * HOUR, createdAtMs: now - 20 * HOUR, zone: 'UTC' };
    const why = () => screen.getByTestId('helper-auto-rules-why').textContent;
    const row = (id: string) => within(screen.getByTestId(`helper-auto-rule-${id}`));
    const priorityInput = () => screen.getByLabelText('Rule priority') as HTMLInputElement;

    it('offers a whole-number field from -100 to 100 that starts at 0 and explains the order', () => {
      render(<HelperAutoRules {...props} rules={[]} onSave={vi.fn()} />);
      fireEvent.click(screen.getByText('Add rule'));
      const input = priorityInput();
      expect([input.type, input.min, input.max, input.step, input.value, input.required]).toEqual(['number', '-100', '100', '1', '0', true]);
      expect(screen.getByText("When active rules overlap, the higher priority is tried first. At the same priority the shorter window comes first, then the newest rule. If a rule's provider is not eligible, the next active rule is tried.")).toBeTruthy();
    });

    it('sends a chosen priority on create and leaves the default out', async () => {
      const save = vi.fn<(change: HelperAutoRuleChange) => Promise<boolean>>(async () => true);
      render(<HelperAutoRules {...props} rules={[]} onSave={save} />);
      for (const [typed, sent] of [['25', { priority: 25 }], ['-100', { priority: -100 }], ['0', {}]] as const) {
        fireEvent.click(screen.getByText('Add rule'));
        fireEvent.change(screen.getByLabelText('Rule start UTC'), { target: { value: '2026-11-01T09:00' } });
        fireEvent.change(screen.getByLabelText('Rule end UTC'), { target: { value: '2026-11-01T10:00' } });
        fireEvent.change(screen.getByLabelText('Rule display zone'), { target: { value: 'UTC' } });
        fireEvent.change(priorityInput(), { target: { value: typed } });
        fireEvent.submit(screen.getByRole('form'));
        await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
        const change = save.mock.lastCall![0];
        expect(change).toEqual({ operation: 'create', provider: HELPER_AUTO_RULE_PROVIDERS[0], startMs: now, endMs: now + HOUR, zone: 'UTC', ...sent });
        expect('priority' in change).toBe('priority' in sent);
      }
    });

    it('loads a saved priority for editing, changes it, and clears it by saving 0', async () => {
      const save = vi.fn<(change: HelperAutoRuleChange) => Promise<boolean>>(async () => true);
      const ranked = { ...burn, priority: -3 };
      render(<HelperAutoRules {...props} rules={[ranked]} onSave={save} />);
      const base = { operation: 'update', id: 'burn', provider: 'claude-code', startMs: burn.startMs, endMs: burn.endMs, zone: 'UTC' };
      fireEvent.click(screen.getByLabelText('Edit rule burn'));
      expect(priorityInput().value).toBe('-3');
      fireEvent.submit(screen.getByRole('form'));
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ ...base, priority: -3 }));
      await waitFor(() => expect(screen.queryByRole('form')).toBeNull());

      fireEvent.click(screen.getByLabelText('Edit rule burn'));
      fireEvent.change(priorityInput(), { target: { value: '100' } });
      fireEvent.submit(screen.getByRole('form'));
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ ...base, priority: 100 }));
      await waitFor(() => expect(screen.queryByRole('form')).toBeNull());

      fireEvent.click(screen.getByLabelText('Edit rule burn'));
      fireEvent.change(priorityInput(), { target: { value: '0' } });
      fireEvent.submit(screen.getByRole('form'));
      await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
      expect(save.mock.lastCall![0]).toEqual(base);
      expect(save.mock.lastCall![0]).not.toHaveProperty('priority');
    });

    it.each(['', '1.5', '101', '-101', '1e1'])('refuses priority %j without saving', (typed) => {
      const save = vi.fn(async () => true);
      render(<HelperAutoRules {...props} rules={[burn]} onSave={save} />);
      fireEvent.click(screen.getByLabelText('Edit rule burn'));
      fireEvent.change(priorityInput(), { target: { value: typed } });
      fireEvent.submit(screen.getByRole('form'));
      expect(screen.getByRole('alert').textContent).toContain('whole-number priority from -100 to 100');
      expect(save).not.toHaveBeenCalled();
      expect(screen.getByRole('form')).toBeTruthy();
    });

    it('shows a priority on a row only when it is not 0', () => {
      render(<HelperAutoRules {...props} rules={[burn, { ...broad, priority: 0 }, { ...rule, priority: 7 }, { ...rule, id: 'low', priority: -100 }]} onSave={vi.fn()} />);
      expect(screen.queryByTestId('helper-auto-rule-burn-priority')).toBeNull();
      expect(screen.queryByTestId('helper-auto-rule-broad-priority')).toBeNull();
      expect(row('r1').getByText('Priority 7')).toBeTruthy();
      expect(row('low').getByText('Priority -100')).toBeTruthy();
    });

    it('names the shorter override as the winner, then the broader rule once the override ends', () => {
      vi.useFakeTimers();
      const ending = { ...burn, endMs: now + 1000 };
      const view = render(<HelperAutoRules {...props} rules={[broad, ending]} onSave={vi.fn()} />);
      expect(why()).toBe('Active rule burn prefers Claude Code when eligible. If it is not, the next active rule is tried in order.');
      expect(row('broad').getByText('Fallback 1: used when the active rules ahead of it have no eligible provider.')).toBeTruthy();
      expect(row('burn').queryByText(/Fallback/)).toBeNull();
      act(() => vi.advanceTimersByTime(1000));
      expect(row('burn').getByText('Expired')).toBeTruthy();
      expect(why()).toBe('Active rule broad prefers Antigravity when eligible.');
      expect(screen.queryByText(/Fallback/)).toBeNull();
      view.unmount();
      vi.useRealTimers();
    });

    it('names the higher priority as the winner over a shorter window', () => {
      const view = render(<HelperAutoRules {...props} rules={[{ ...broad, priority: 1 }, burn]} onSave={vi.fn()} />);
      expect(why()).toContain('Active rule broad prefers Antigravity when eligible.');
      expect(row('burn').getByText('Fallback 1: used when the active rules ahead of it have no eligible provider.')).toBeTruthy();
      view.rerender(<HelperAutoRules {...props} rules={[{ ...broad, priority: 1 }, { ...burn, priority: 2 }]} onSave={vi.fn()} />);
      expect(why()).toContain('Active rule burn prefers Claude Code when eligible.');
      expect(row('broad').getByText('Fallback 1: used when the active rules ahead of it have no eligible provider.')).toBeTruthy();
    });

    it('numbers each active fallback in the order it is tried and leaves scheduled and expired rules unnumbered', () => {
      const third = { ...broad, id: 'third', provider: 'codex-cli' as const, priority: -1 };
      const later = { ...burn, id: 'later', priority: 100, startMs: now + 1000, endMs: now + 2000 };
      const over = { ...burn, id: 'over', priority: 100, startMs: now - 2000, endMs: now };
      render(<HelperAutoRules {...props} rules={[third, later, broad, over, burn]} onSave={vi.fn()} />);
      expect(why()).toBe('Active rule burn prefers Claude Code when eligible. If it is not, the next active rule is tried in order.');
      expect(row('broad').getByText('Fallback 1: used when the active rules ahead of it have no eligible provider.')).toBeTruthy();
      expect(row('third').getByText('Fallback 2: used when the active rules ahead of it have no eligible provider.')).toBeTruthy();
      for (const id of ['burn', 'later', 'over']) expect(row(id).queryByText(/Fallback/)).toBeNull();
    });

    it('disables the field while busy and keeps rows readable when read-only', () => {
      const view = render(<HelperAutoRules {...props} rules={[{ ...burn, priority: 4 }]} onSave={vi.fn()} />);
      fireEvent.click(screen.getByLabelText('Edit rule burn'));
      view.rerender(<HelperAutoRules {...props} busy rules={[{ ...burn, priority: 4 }]} onSave={vi.fn()} />);
      expect(priorityInput().disabled).toBe(true);
      view.rerender(<HelperAutoRules {...props} editable={false} rules={[{ ...burn, priority: 4 }]} onSave={vi.fn()} />);
      expect(row('burn').getByText('Priority 4')).toBeTruthy();
      expect((screen.getByText('Save rule') as HTMLButtonElement).disabled).toBe(true);
    });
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
