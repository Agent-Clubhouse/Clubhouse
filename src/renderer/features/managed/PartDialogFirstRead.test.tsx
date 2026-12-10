import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedPart, ManagedPartSummary } from '../../../shared/managed-agents-types';
import { PartDialog } from './PartDialog';

/** Editing a part whose first read hasn't loaded, or failed, shows no form (#5427). */

function full(id: string, text: string, over: Partial<ManagedPartSummary> = {}): ManagedPart {
  return {
    id, kind: 'block', name: id, description: '', builtin: false, revision: 1, updatedAt: '', usedBy: [], templates: [], preview: '', ...over,
    content: { kind: 'block', content: text },
  };
}
const m = () => window.clubhouse.managed;
const REFUSED = { ok: false, code: 'not_found', message: 'That part is not in the library.' } as never;

beforeEach(() => { vi.restoreAllMocks(); });

const noForm = (): void => {
  expect(screen.queryByTestId('managed-part-name')).toBeNull();
  expect(screen.queryByRole('textbox', { name: 'Block text' })).toBeNull();
  expect(screen.queryByTestId('managed-part-save')).toBeNull();
};

describe('PartDialog: the first read of the part being edited (#5427)', () => {
  it('shows only loading text until the part has been read', async () => {
    let answer = (_v: unknown): void => undefined;
    vi.spyOn(m(), 'getPart').mockReturnValue(new Promise((resolve) => { answer = resolve; }) as never);
    render(<PartDialog open kind="block" editId="rules" onClose={vi.fn()} />);
    expect(screen.getByText(/Loading/)).toBeTruthy();
    noForm();
    await act(async () => { answer({ ok: true, value: full('rules', 'stored', { name: 'Rules' }) }); });
    const text = await screen.findByRole('textbox', { name: 'Block text' });
    expect((text as HTMLTextAreaElement).value).toBe('stored');
    expect(screen.queryByText(/Loading/)).toBeNull();
  });

  it('a refused first read shows the error with Retry and Close, no fields, and never saves', async () => {
    vi.spyOn(m(), 'getPart').mockResolvedValue(REFUSED);
    const update = vi.spyOn(m(), 'updatePart');
    const onClose = vi.fn();
    render(<PartDialog open kind="block" editId="rules" onClose={onClose} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/That part is not in the library/);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    noForm();
    // The footer's Close (the dialog's own close button is named Close too).
    fireEvent.click(screen.getByText('Close', { selector: 'button' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  it('Retry reads the part again, and when that works its fields show', async () => {
    const read = vi.spyOn(m(), 'getPart').mockResolvedValueOnce(REFUSED);
    render(<PartDialog open kind="block" editId="rules" onClose={vi.fn()} />);
    await screen.findByRole('alert');
    read.mockResolvedValueOnce({ ok: true, value: full('rules', 'stored', { name: 'Rules' }) } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const text = await screen.findByRole('textbox', { name: 'Block text' });
    expect((text as HTMLTextAreaElement).value).toBe('stored');
    expect((screen.getByTestId('managed-part-name') as HTMLInputElement).value).toBe('Rules');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('managed-part-save')).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith('rules');
  });

  it('switching from part A to part B whose read fails never shows A\'s fields under B', async () => {
    const read = vi.spyOn(m(), 'getPart').mockResolvedValueOnce({ ok: true, value: full('a', 'text of A', { name: 'Part A' }) } as never);
    const { rerender } = render(<PartDialog open kind="block" editId="a" onClose={vi.fn()} />);
    await waitFor(() => expect((screen.getByTestId('managed-part-name') as HTMLInputElement).value).toBe('Part A'));
    read.mockResolvedValueOnce(REFUSED);
    rerender(<PartDialog open kind="block" editId="b" onClose={vi.fn()} />);
    // At once, before B's answer: A's fields are gone.
    noForm();
    expect(screen.queryByDisplayValue('text of A')).toBeNull();
    await screen.findByRole('alert');
    noForm();
    expect(screen.queryByDisplayValue('Part A')).toBeNull();
  });

  it('a late answer for the earlier part is still dropped', async () => {
    let answerA = (_v: unknown): void => undefined;
    const read = vi.spyOn(m(), 'getPart').mockReturnValueOnce(new Promise((resolve) => { answerA = resolve; }) as never);
    const { rerender } = render(<PartDialog open kind="block" editId="a" onClose={vi.fn()} />);
    read.mockResolvedValueOnce({ ok: true, value: full('b', 'text of B', { name: 'Part B' }) } as never);
    rerender(<PartDialog open kind="block" editId="b" onClose={vi.fn()} />);
    await waitFor(() => expect((screen.getByTestId('managed-part-name') as HTMLInputElement).value).toBe('Part B'));
    await act(async () => { answerA({ ok: true, value: full('a', 'text of A', { name: 'Part A' }) }); });
    expect((screen.getByTestId('managed-part-name') as HTMLInputElement).value).toBe('Part B');
    expect(screen.queryByDisplayValue('text of A')).toBeNull();
  });

  it('a new part is unchanged: its form shows at once, with no read', () => {
    const read = vi.spyOn(m(), 'getPart');
    render(<PartDialog open kind="block" onClose={vi.fn()} />);
    expect(screen.getByTestId('managed-part-name')).toBeTruthy();
    expect(screen.getByTestId('managed-part-save')).toBeTruthy();
    expect(screen.queryByText(/Loading/)).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });
});
