import { expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { annexClient } from './annexClient';
import { IPC } from '../shared/ipc-channels';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));
it('forwards only the selected host through the private app-defaults read IPC', async () => {
  await annexClient.annexClient.getAgentAppDefaults('selected-host');
  expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(IPC.ANNEX_CLIENT.GET_AGENT_APP_DEFAULTS, 'selected-host');
});
