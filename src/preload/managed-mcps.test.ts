import { beforeEach, expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { annexClient } from './annexClient';
import { IPC } from '../shared/ipc-channels';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));
beforeEach(() => { vi.clearAllMocks(); vi.mocked(ipcRenderer.invoke).mockResolvedValue('inert'); });
it('forwards only selected target, reviewed MCP action and original admission/status through the human channel', async () => {
  const api = annexClient.annexClient, target = { projectId: 'p', agentId: 'a', partId: 'mcp' }, change = { target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), action: 'update' as const, draft: { name: 'Skill', description: '', content: { serverKey: 'human-mcp', transport: 'stdio' as const, command: 'node', args: ['Human text'] } } }, commit = { operation: 'original', admission: 'c'.repeat(64) };
  await api.managedMcpsRead('host', target); await api.managedMcpsReview('host', change);
  await api.managedMcpsSubmit('host', target, commit); await api.managedMcpsOutcome('host', target, commit.operation);
  expect(vi.mocked(ipcRenderer.invoke).mock.calls).toEqual([
    [IPC.ANNEX_CLIENT.MANAGED_MCPS, 'host', 'read', target], [IPC.ANNEX_CLIENT.MANAGED_MCPS, 'host', 'review', change],
    [IPC.ANNEX_CLIENT.MANAGED_MCPS, 'host', 'submit', { target, ...commit }], [IPC.ANNEX_CLIENT.MANAGED_MCPS, 'host', 'status', { target, operation: commit.operation }],
  ]);
});
