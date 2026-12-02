import { beforeEach, expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { annexClient } from './annexClient';
import { IPC } from '../shared/ipc-channels';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));
beforeEach(() => { vi.clearAllMocks(); vi.mocked(ipcRenderer.invoke).mockResolvedValue('inert'); });
it('forwards only selected target, reviewed setup selection and original admission/status through the human channel', async () => {
  const api = annexClient.annexClient, target = { projectId: 'p', agentId: 'a' }, change = { target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), setup: { blocks: [], skills: [], mcps: [] } }, commit = { operation: 'original', admission: 'c'.repeat(64) };
  await api.managedSetupRead('host', target); await api.managedSetupReview('host', change);
  await api.managedSetupSubmit('host', target, commit); await api.managedSetupOutcome('host', target, commit.operation);
  expect(vi.mocked(ipcRenderer.invoke).mock.calls).toEqual([
    [IPC.ANNEX_CLIENT.MANAGED_SETUP, 'host', 'read', target], [IPC.ANNEX_CLIENT.MANAGED_SETUP, 'host', 'review', change],
    [IPC.ANNEX_CLIENT.MANAGED_SETUP, 'host', 'submit', { target, ...commit }], [IPC.ANNEX_CLIENT.MANAGED_SETUP, 'host', 'status', { target, operation: commit.operation }],
  ]);
});
