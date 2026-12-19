import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedPartSummary } from '../../../shared/managed-agents-types';
import { PartLibraryView } from './PartLibraryView';

/** A rename that was rejected may still have applied (#5364): the panel says so, reads once, and retries from what it read. */

function part(id: string, over: Partial<ManagedPartSummary> = {}): ManagedPartSummary {
  return { id, kind: 'block', name: id, description: '', builtin: false, revision: 3, updatedAt: '', usedBy: [], templates: [], preview: '', ...over };
}
const m = () => window.clubhouse.managed;
const FAILED = { ok: false, code: 'failed' } as never;
const STALE = { ok: false, code: 'stale', message: 'It changed since you opened it.' } as never;
const list = (...parts: ManagedPartSummary[]) => ({ ok: true, value: parts }) as never;

/** Resolves a mocked read later, so a test can change the screen while the read is in flight. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const rules = part('rules', { name: 'Rules', usedBy: [{ projectPath: '/p', projectName: 'P', agentId: 'a', agentName: 'a', color: 'indigo', running: false }, { projectPath: '/p', projectName: 'P', agentId: 'b', agentName: 'b', color: 'indigo', running: false }] });
const style = part('style', { name: 'Style', revision: 7, usedBy: rules.usedBy });

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(m(), 'onChanged').mockImplementation(() => () => {});
  vi.spyOn(m(), 'getPart').mockImplementation((async (id: string) => ({ ok: true, value: { ...part(id), content: { kind: 'block', content: 'x' } } })) as never);
});

async function openRename(name: string) {
  const rows = await screen.findAllByTestId('managed-library-row');
  const row = rows.find((r) => r.textContent?.includes(name))!;
  fireEvent.click(within(row).getByRole('button', { expanded: false }));
  fireEvent.click(screen.getByRole('button', { name: `Rename ${name}` }));
  return screen.getByRole('textbox', { name: 'New name' }) as HTMLInputElement;
}
/** Lets every promise already settled run its continuation. */
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Rename' }));

describe('a rejected rename', () => {
  it('says the new name may be saved, reads the library once, and retries from the name and revision it read', async () => {
    const read = vi.spyOn(m(), 'listParts').mockResolvedValue(list(rules, style));
    const update = vi.spyOn(m(), 'updatePart').mockResolvedValue(FAILED);
    render(<PartLibraryView kind="block" />);
    const input = await openRename('Rules');
    fireEvent.change(input, { target: { value: 'House rules' } });
    expect(read).toHaveBeenCalledTimes(1);
    // The write landed; the reply was lost. The library has the new name at revision 4.
    read.mockResolvedValue(list(part('rules', { name: 'Rules v2', revision: 4, usedBy: rules.usedBy }), style));
    submit();

    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/may already be saved: the part changed in the library/));
    expect(screen.getByRole('alert').textContent).not.toMatch(/^Not saved/);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenLastCalledWith({ id: 'rules', expectedRevision: 3, expectedName: 'Rules', name: 'House rules' });
    // The row shows what is stored, and the form is usable again.
    expect(screen.getAllByTestId('managed-library-row')[0].textContent).toContain('Rules v2');
    expect((screen.getByRole('textbox', { name: 'New name' }) as HTMLInputElement).disabled).toBe(false);

    update.mockResolvedValue({ ok: true, value: part('rules', { name: 'House rules', revision: 5 }) } as never);
    submit();
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update).toHaveBeenLastCalledWith({ id: 'rules', expectedRevision: 4, expectedName: 'Rules v2', name: 'House rules' });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('says the rename did save when the read shows the new name', async () => {
    const read = vi.spyOn(m(), 'listParts').mockResolvedValue(list(rules, style));
    const update = vi.spyOn(m(), 'updatePart').mockResolvedValue(FAILED);
    render(<PartLibraryView kind="block" />);
    const input = await openRename('Rules');
    fireEvent.change(input, { target: { value: 'House rules' } });
    read.mockResolvedValue(list(part('rules', { name: 'House rules', revision: 4, usedBy: rules.usedBy }), style));
    submit();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Something went wrong. Try again. The new name did save: the library now shows "House rules".'));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('says Not saved when the read finds the part as it was, and when main refused it', async () => {
    const read = vi.spyOn(m(), 'listParts').mockResolvedValue(list(rules, style));
    const update = vi.spyOn(m(), 'updatePart').mockResolvedValue(FAILED);
    render(<PartLibraryView kind="block" />);
    const input = await openRename('Rules');
    fireEvent.change(input, { target: { value: 'House rules' } });
    submit();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Not saved. Something went wrong. Try again.'));

    update.mockResolvedValue(STALE);
    submit();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Not saved. It changed since you opened it.'));
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('keeps saying the outcome is unknown when the read fails, without an unhandled rejection', async () => {
    const read = vi.spyOn(m(), 'listParts').mockResolvedValue(list(rules, style));
    const update = vi.spyOn(m(), 'updatePart').mockResolvedValue(FAILED);
    render(<PartLibraryView kind="block" />);
    const input = await openRename('Rules');
    fireEvent.change(input, { target: { value: 'House rules' } });
    read.mockRejectedValue(new Error('offline'));
    submit();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Something went wrong. Try again. The new name may already be saved, and the library could not be read to check. Check the library before you rename again.'));
    expect(read).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledTimes(1);
    expect((screen.getByRole('textbox', { name: 'New name' }) as HTMLInputElement).disabled).toBe(false);
  });
});

describe('a rejected rename when the screen changes', () => {
  it('shows nothing from the read on the part opened meanwhile', async () => {
    const read = vi.spyOn(m(), 'listParts').mockResolvedValue(list(rules, style));
    vi.spyOn(m(), 'updatePart').mockResolvedValue(FAILED);
    render(<PartLibraryView kind="block" />);
    const input = await openRename('Rules');
    fireEvent.change(input, { target: { value: 'House rules' } });
    const slow = deferred<unknown>();
    read.mockReturnValue(slow.promise as never);
    submit();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));

    // Open the other part while the read is in flight.
    const rows = screen.getAllByTestId('managed-library-row');
    fireEvent.click(within(rows[1]).getByRole('button', { expanded: false }));
    expect(screen.queryByRole('alert')).toBeNull();
    slow.resolve(list(part('rules', { name: 'House rules', revision: 4, usedBy: rules.usedBy }), part('style', { name: 'Style', revision: 8, usedBy: rules.usedBy })));
    await flush();
    expect(screen.queryByRole('alert')).toBeNull();
    // The answer for the closed panel was not painted into the list.
    expect(screen.getAllByTestId('managed-library-row')[0].textContent).toContain('Rules');
    expect(screen.getAllByTestId('managed-library-row')[0].textContent).not.toContain('House rules');
    // And renaming the part now open sends its own revision.
    const update = vi.spyOn(m(), 'updatePart').mockResolvedValue({ ok: true, value: part('style') } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Rename Style' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'New name' }), { target: { value: 'Looks' } });
    submit();
    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 'style', expectedRevision: 7, expectedName: 'Style', name: 'Looks' }));
  });

  it('drops a rejection that arrives after the panel was closed, and reads nothing', async () => {
    const read = vi.spyOn(m(), 'listParts').mockResolvedValue(list(rules, style));
    const slow = deferred<unknown>();
    vi.spyOn(m(), 'updatePart').mockReturnValue(slow.promise as never);
    render(<PartLibraryView kind="block" />);
    const input = await openRename('Rules');
    fireEvent.change(input, { target: { value: 'House rules' } });
    submit();
    const rows = screen.getAllByTestId('managed-library-row');
    fireEvent.click(within(rows[0]).getByRole('button', { expanded: true }));
    expect(screen.queryByTestId('managed-part-detail')).toBeNull();
    slow.resolve(FAILED);
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    fireEvent.click(within(screen.getAllByTestId('managed-library-row')[0]).getByRole('button', { expanded: false }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
