import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedPart, ManagedPartSummary } from '../../../shared/managed-agents-types';
import { PartDialog } from './PartDialog';
import { ManagedUiError } from './managedApi';
import { copyFailureText, createFailureText, failedOutcome, partialCopyText, saveFailureText } from './partWriteOutcome';

/** A failed part save or Save as copy says what may already exist (#5347). */

function part(id: string, over: Partial<ManagedPartSummary> = {}): ManagedPartSummary {
  return { id, kind: 'block', name: id, description: '', builtin: false, revision: 1, updatedAt: '', usedBy: [], templates: [], preview: '', ...over };
}
function full(id: string, text: string, over: Partial<ManagedPartSummary> = {}): ManagedPart {
  return { ...part(id, over), content: { kind: 'block', content: text } };
}
const m = () => window.clubhouse.managed;
const STALE = { ok: false, code: 'stale', message: 'It changed since you opened it.' } as never;
const FAILED = { ok: false, code: 'failed' } as never;
const opened = { revision: 1, name: 'Rules', description: '' };

beforeEach(() => { vi.restoreAllMocks(); });

describe('the outcome of a failed write', () => {
  it('is not saved only when main refused it with a specific reason', () => {
    expect(failedOutcome(new ManagedUiError('invalid', 'x'))).toBe('not-saved');
    expect(failedOutcome(new ManagedUiError('name_taken', 'x'))).toBe('not-saved');
    expect(failedOutcome(new ManagedUiError('failed', 'x'))).toBe('unknown');
    expect(failedOutcome(new Error('reply lost'))).toBe('unknown');
  });

  it('words each case without claiming a rollback it cannot know', () => {
    const lost = new Error('reply lost');
    const refused = new ManagedUiError('invalid', 'Check the name, paths and fields.');
    expect(saveFailureText(refused, undefined, opened)).toBe('Not saved. Check the name, paths and fields.');
    expect(saveFailureText(lost, { ...opened }, opened)).toMatch(/^Not saved\./);
    expect(saveFailureText(lost, { ...opened, revision: 2 }, opened)).toMatch(/may or may not have saved/);
    expect(saveFailureText(lost, null, opened)).toMatch(/may or may not have saved, and the part could not be read/);
    expect(saveFailureText(lost, undefined, opened)).not.toMatch(/^Not saved/);
    expect(createFailureText(lost)).toMatch(/may or may not have been created. Check the library/);
    expect(createFailureText(refused)).toMatch(/^Not saved\./);
    expect(copyFailureText(lost)).toMatch(/may or may not have been made/);
    expect(partialCopyText('Rules copy', refused)).toMatch(/"Rules copy" was made.*were not added to it/);
    expect(partialCopyText('Rules copy', lost)).toMatch(/may or may not have been added to it/);
  });
});

describe('PartDialog after a failed write', () => {
  async function openEdit() {
    vi.spyOn(m(), 'getPart').mockResolvedValue({ ok: true, value: full('rules', 'old', { name: 'Rules' }) } as never);
    render(<PartDialog open kind="block" editId="rules" onClose={vi.fn()} />);
    const text = await screen.findByRole('textbox', { name: 'Block text' });
    await waitFor(() => expect((text as HTMLTextAreaElement).value).toBe('old'));
    fireEvent.change(text, { target: { value: 'new' } });
  }

  it('does not say Not saved when the save failed unclearly and the stored part has moved on', async () => {
    await openEdit();
    const update = vi.spyOn(m(), 'updatePart').mockResolvedValue(FAILED);
    // The write landed: the part is at revision 2 now.
    vi.mocked(m().getPart).mockResolvedValue({ ok: true, value: full('rules', 'new', { name: 'Rules', revision: 2 }) } as never);
    fireEvent.click(screen.getByTestId('managed-part-save'));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(alert.textContent).toMatch(/may or may not have saved/));
    expect(alert.textContent).not.toMatch(/^Not saved/);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('says Not saved when the stored part is unchanged, and when the check cannot be read, says it is unknown', async () => {
    await openEdit();
    vi.spyOn(m(), 'updatePart').mockResolvedValue(FAILED);
    fireEvent.click(screen.getByTestId('managed-part-save'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/^Not saved\./);
    vi.mocked(m().getPart).mockResolvedValue(FAILED);
    fireEvent.click(screen.getByTestId('managed-part-save'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/could not be read to check/));
  });

  it('a create that failed unclearly points to the library instead of claiming nothing was made', async () => {
    const create = vi.spyOn(m(), 'createPart').mockResolvedValue(FAILED);
    render(<PartDialog open kind="block" onClose={vi.fn()} />);
    fireEvent.change(screen.getByTestId('managed-part-name'), { target: { value: 'Rules' } });
    fireEvent.click(screen.getByTestId('managed-part-save'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/may or may not have been created. Check the library/);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('a retry after a rejected copy update finishes the copy it made instead of forking another', async () => {
    await openEdit();
    const update = vi.spyOn(m(), 'updatePart')
      .mockResolvedValueOnce(STALE)
      .mockResolvedValueOnce({ ok: false, code: 'invalid', message: 'Check the name, paths and fields.' } as never)
      .mockResolvedValue({ ok: true, value: part('rules-copy', { revision: 3 }) } as never);
    const fork = vi.spyOn(m(), 'forkPart').mockResolvedValue({ ok: true, value: part('rules-copy', { name: 'Rules copy' }) } as never);
    vi.mocked(m().getPart).mockImplementation((async (id: string) => ({
      ok: true, value: id === 'rules-copy' ? full('rules-copy', 'old', { name: 'Rules copy', revision: 2 }) : full('rules', 'theirs', { name: 'Rules', revision: 2 }),
    })) as never);
    fireEvent.click(screen.getByTestId('managed-part-save'));
    fireEvent.click(await screen.findByTestId('managed-stale-fork'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/"Rules copy" was made in the library, but your changes were not added to it/));
    expect(fork).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('managed-stale-fork'));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(3));
    expect(fork).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'rules-copy', expectedRevision: 2, content: { kind: 'block', content: 'new' } }));
  });

  it('when the copy it made is gone, the next click makes a fresh copy', async () => {
    await openEdit();
    vi.spyOn(m(), 'updatePart')
      .mockResolvedValueOnce(STALE)
      .mockResolvedValueOnce({ ok: false, code: 'invalid', message: 'Check the name, paths and fields.' } as never)
      .mockResolvedValue({ ok: true, value: part('rules-copy-2', { revision: 2 }) } as never);
    const fork = vi.spyOn(m(), 'forkPart')
      .mockResolvedValueOnce({ ok: true, value: part('rules-copy', { name: 'Rules copy' }) } as never)
      .mockResolvedValueOnce({ ok: true, value: part('rules-copy-2', { name: 'Rules copy 2' }) } as never);
    vi.mocked(m().getPart).mockImplementation((async (id: string) => (id === 'rules-copy'
      ? { ok: false, code: 'not_found' }
      : { ok: true, value: full('rules', 'theirs', { name: 'Rules', revision: 2 }) })) as never);
    fireEvent.click(screen.getByTestId('managed-part-save'));
    fireEvent.click(await screen.findByTestId('managed-stale-fork'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/"Rules copy" was made/));
    fireEvent.click(screen.getByTestId('managed-stale-fork'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/"Rules copy" is no longer in the library/));
    expect(fork).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('managed-stale-fork'));
    await waitFor(() => expect(fork).toHaveBeenCalledTimes(2));
  });

  it('a fork that failed unclearly says a copy may exist', async () => {
    await openEdit();
    vi.spyOn(m(), 'updatePart').mockResolvedValue(STALE);
    vi.spyOn(m(), 'forkPart').mockResolvedValue(FAILED);
    vi.mocked(m().getPart).mockResolvedValue({ ok: true, value: full('rules', 'theirs', { name: 'Rules', revision: 2 }) } as never);
    fireEvent.click(screen.getByTestId('managed-part-save'));
    fireEvent.click(await screen.findByTestId('managed-stale-fork'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/A copy may or may not have been made/));
  });
});
