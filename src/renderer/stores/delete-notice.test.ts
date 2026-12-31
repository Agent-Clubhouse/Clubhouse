import { beforeEach, describe, expect, it } from 'vitest';
import { showDeleteNotice } from './delete-notice';
import { useToastStore } from './toastStore';

describe('showDeleteNotice', () => {
  beforeEach(() => { useToastStore.setState({ toasts: [] }); });

  it('shows one notice that stays, with what is left of the agent and of its helpers', () => {
    showDeleteNotice('bold-owl', { notice: 'Its folder was kept.', helpers: { ok: true, message: '', folderNotes: 'scout: Its folder was kept.' } });
    expect(useToastStore.getState().toasts).toMatchObject([
      { message: 'bold-owl was deleted. Its folder was kept. scout: Its folder was kept.', type: 'error', sticky: true },
    ]);
  });

  it('shows nothing when nothing is left', () => {
    showDeleteNotice('bold-owl', { helpers: { ok: true, message: 'Deleted 1 helper(s)' } });
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});
