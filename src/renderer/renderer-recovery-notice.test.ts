import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useToastStore } from './stores/toastStore';
import { RENDERER_RECOVERY_MESSAGE, showRendererRecoveryNotice } from './renderer-recovery-notice';

const take = vi.fn();
beforeEach(() => {
  take.mockReset();
  useToastStore.setState({ toasts: [] });
  (window as unknown as { clubhouse: unknown }).clubhouse = { app: { takeRendererRecoveryNotice: take }, log: { write: vi.fn() } };
});

describe('showRendererRecoveryNotice', () => {
  it('shows the notice when main reloaded this window', async () => {
    take.mockResolvedValue(true);
    await showRendererRecoveryNotice();
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([RENDERER_RECOVERY_MESSAGE]);
  });

  it('shows nothing on a normal start', async () => {
    take.mockResolvedValue(false);
    await showRendererRecoveryNotice();
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('never throws', async () => {
    take.mockRejectedValue(new Error('no'));
    await expect(showRendererRecoveryNotice()).resolves.toBeUndefined();
  });
});
