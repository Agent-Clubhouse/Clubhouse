import { expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { annexClient } from './annexClient';
import { IPC } from '../shared/ipc-channels';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));
it('forwards only selected host and metadata-page query through the human read IPC', async () => {
  const query = { kind: 'skill' as const, offset: 25, selection: 'a'.repeat(64) };
  await annexClient.annexClient.getManagedLibrary('selected-host', query);
  expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(IPC.ANNEX_CLIENT.GET_MANAGED_LIBRARY, 'selected-host', query);
});
