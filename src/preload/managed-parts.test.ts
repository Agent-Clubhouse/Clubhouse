import { beforeEach, expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { annexClient } from './annexClient';
import { IPC } from '../shared/ipc-channels';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));
beforeEach(() => { vi.clearAllMocks(); vi.mocked(ipcRenderer.invoke).mockResolvedValue('inert'); });
it('forwards only selected target, reviewed block action and original admission/status through the human channel', async () => {
  const api = annexClient.annexClient, target = { projectId: 'p', agentId: 'a', partId: 'block' }, change = { target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), action: 'update' as const, draft: { name: 'Block', description: '', content: 'Human text' } }, commit = { operation: 'original', admission: 'c'.repeat(64) };
  await api.managedPartsRead('host', target); await api.managedPartsReview('host', change);
  await api.managedPartsSubmit('host', target, commit); await api.managedPartsOutcome('host', target, commit.operation);
  expect(vi.mocked(ipcRenderer.invoke).mock.calls).toEqual([
    [IPC.ANNEX_CLIENT.MANAGED_PARTS, 'host', 'read', target], [IPC.ANNEX_CLIENT.MANAGED_PARTS, 'host', 'review', change],
    [IPC.ANNEX_CLIENT.MANAGED_PARTS, 'host', 'submit', { target, ...commit }], [IPC.ANNEX_CLIENT.MANAGED_PARTS, 'host', 'status', { target, operation: commit.operation }],
  ]);
});
