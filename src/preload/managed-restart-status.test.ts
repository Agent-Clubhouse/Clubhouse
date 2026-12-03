import { expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { managedAgents } from './managedAgents';
import { IPC } from '../shared/ipc-channels';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));
it('forwards only the selected target to the read-only restart-status handler', async () => {
  await managedAgents.managed.restartStatus('/fixture', 'remote||host||a');
  expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(IPC.MANAGED.RESTART_STATUS, '/fixture', 'remote||host||a');
});
