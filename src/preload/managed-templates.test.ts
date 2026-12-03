import { beforeEach, expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { annexClient } from './annexClient';
import { IPC } from '../shared/ipc-channels';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));
beforeEach(() => { vi.clearAllMocks(); vi.mocked(ipcRenderer.invoke).mockResolvedValue('inert'); });
it('forwards only selected target, reviewed setup selection and original admission/status through the human channel', async () => {
  const api = annexClient.annexClient, target = { templateId: 'template' }, change = { target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), action: 'save' as const, draft: { name: 'T', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} } }, commit = { operation: 'original', admission: 'c'.repeat(64) };
  await api.managedTemplatesRead('host', target); await api.managedTemplatesReview('host', change);
  await api.managedTemplatesSubmit('host', target, commit); await api.managedTemplatesOutcome('host', target, commit.operation);
  expect(vi.mocked(ipcRenderer.invoke).mock.calls).toEqual([
    [IPC.ANNEX_CLIENT.MANAGED_TEMPLATES, 'host', 'read', target], [IPC.ANNEX_CLIENT.MANAGED_TEMPLATES, 'host', 'review', change],
    [IPC.ANNEX_CLIENT.MANAGED_TEMPLATES, 'host', 'submit', { target, ...commit }], [IPC.ANNEX_CLIENT.MANAGED_TEMPLATES, 'host', 'status', { target, operation: commit.operation }],
  ]);
});
