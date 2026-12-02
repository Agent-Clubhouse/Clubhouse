import { beforeEach, expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { annexClient } from './annexClient';
import { IPC } from '../shared/ipc-channels';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));
beforeEach(() => { vi.clearAllMocks(); vi.mocked(ipcRenderer.invoke).mockResolvedValue('inert'); });
it('forwards only selected target, full reviewed JSON and original admission/status through the human channel', async () => {
  const api = annexClient.annexClient, target = { projectId: 'p', agentId: 'a' }, change = { target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), content: '{"allow":["Read"]}' }, commit = { operation: 'original', admission: 'c'.repeat(64) };
  await api.agentPermissionsRead('host', target); await api.agentPermissionsReview('host', change);
  await api.agentPermissionsSubmit('host', target, commit); await api.agentPermissionsOutcome('host', target, commit.operation);
  expect(vi.mocked(ipcRenderer.invoke).mock.calls).toEqual([
    [IPC.ANNEX_CLIENT.AGENT_PERMISSIONS, 'host', 'read', target], [IPC.ANNEX_CLIENT.AGENT_PERMISSIONS, 'host', 'review', change],
    [IPC.ANNEX_CLIENT.AGENT_PERMISSIONS, 'host', 'submit', { target, ...commit }], [IPC.ANNEX_CLIENT.AGENT_PERMISSIONS, 'host', 'status', { target, operation: commit.operation }],
  ]);
});
