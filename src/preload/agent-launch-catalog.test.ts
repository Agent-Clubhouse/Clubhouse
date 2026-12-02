import { expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { annexClient } from './annexClient';
import { IPC } from '../shared/ipc-channels';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));
it('sends only host and selected registered target on the read channel', async () => {
  const target = { projectId: 'p', agentId: 'a' };
  await annexClient.annexClient.agentLaunchCatalogRead('host', target);
  expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(IPC.ANNEX_CLIENT.AGENT_LAUNCH_CATALOG, 'host', target);
});
