import { beforeEach, describe, expect, it } from 'vitest';
import { warnAboutCommit } from './commit-warning';
import { useToastStore } from './toastStore';

describe('warnAboutCommit', () => {
  beforeEach(() => { useToastStore.setState({ toasts: [] }); });

  it('shows a notice that stays, naming what was deleted', () => {
    warnAboutCommit('bold-owl', 'Its commit abc is on no branch.');
    expect(useToastStore.getState().toasts).toMatchObject([{ message: 'bold-owl was deleted. Its commit abc is on no branch.', type: 'error', sticky: true }]);
  });

  it('shows nothing without a warning', () => {
    warnAboutCommit('bold-owl', undefined);
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});
