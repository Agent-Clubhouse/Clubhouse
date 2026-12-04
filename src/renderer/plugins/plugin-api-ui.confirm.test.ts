import { describe, it, expect, vi, beforeEach } from 'vitest';

const { showConfirmDialog } = vi.hoisted(() => ({
  showConfirmDialog: vi.fn((_message: string, _options?: unknown) => ({ promise: Promise.resolve(true), cleanup: () => {} })),
}));
vi.mock('./PluginDialog', () => ({ showConfirmDialog, showInputDialog: vi.fn(), showApprovalDialog: vi.fn() }));

import { createUIAPI } from './plugin-api-ui';
import type { PluginContext } from '../../shared/plugin-types';

const ctx = (): PluginContext => ({ pluginId: 'p', pluginPath: '', scope: 'project', subscriptions: [], settings: {} });

describe('api.ui.showConfirm options (#4513)', () => {
  beforeEach(() => showConfirmDialog.mockClear());

  it('keeps the one-argument form unchanged', async () => {
    await createUIAPI(ctx()).showConfirm('Delete it?');
    expect(showConfirmDialog).toHaveBeenCalledWith('Delete it?', undefined);
  });

  it('passes the destructive flag and a label through', async () => {
    await createUIAPI(ctx()).showConfirm('Remove it?', { destructive: true, confirmLabel: 'Remove' });
    expect(showConfirmDialog).toHaveBeenCalledWith('Remove it?', { destructive: true, confirmLabel: 'Remove' });
  });

  it('drops ill-typed fields and keeps a label short and on one line', async () => {
    await createUIAPI(ctx()).showConfirm('Remove it?', { destructive: 'yes', confirmLabel: `Go\n${'x'.repeat(80)}` } as never);
    const options = showConfirmDialog.mock.calls[0][1] as { destructive?: unknown; confirmLabel?: string };
    expect(options.destructive).toBeUndefined();
    expect(options.confirmLabel).toBe(`Go ${'x'.repeat(37)}`);
  });
});
