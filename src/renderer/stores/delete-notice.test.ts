import { beforeEach, describe, expect, it } from 'vitest';
import { showDeleteNotice } from './delete-notice';
import { useToastStore } from './toastStore';

describe('showDeleteNotice', () => {
  beforeEach(() => { useToastStore.setState({ toasts: [] }); });

  it('shows one notice that stays, with what is left of the agent and of its helpers', () => {
    showDeleteNotice('bold-owl', { ok: true, notice: 'Its folder was kept.', helpers: { ok: true, message: '', folderNotes: 'scout: Its folder was kept.' } });
    expect(useToastStore.getState().toasts).toMatchObject([
      { message: 'bold-owl was deleted. Its folder was kept. scout: Its folder was kept.', type: 'error', sticky: true },
    ]);
  });

  it('says that the agent stayed when only its helpers went, without the note of its own', () => {
    showDeleteNotice('bold-owl', { ok: false, notice: 'Its folder was kept.', helpers: { ok: false, message: '', folderNotes: 'scout: Its folder was kept.' } });
    expect(useToastStore.getState().toasts).toMatchObject([
      { message: 'bold-owl was not deleted, but some of its helpers were. scout: Its folder was kept.', type: 'error', sticky: true },
    ]);
  });

  it('shows nothing when nothing is left', () => {
    showDeleteNotice('bold-owl', { ok: true, helpers: { ok: true, message: 'Deleted 1 helper(s)' } });
    showDeleteNotice('bold-owl', { ok: false, notice: 'Its folder was kept.' });
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});
