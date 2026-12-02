import { expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { annexClient } from './annexClient';
import { IPC } from '../shared/ipc-channels';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn(async () => ({ version: 1, state: 'unavailable', reason: 'invalid' })) } }));
it('forwards only the explicitly selected host through a read-only human IPC', async () => {
  await annexClient.annexClient.getNotificationSettings('selected-host');
  expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(IPC.ANNEX_CLIENT.GET_NOTIFICATION_SETTINGS, 'selected-host');
});
