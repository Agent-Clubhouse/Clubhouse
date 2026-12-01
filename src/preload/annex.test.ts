import { ipcRenderer } from 'electron';
import { annex } from './annex';
import { IPC } from '../shared/ipc-channels';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn(async () => ({ public: 'status' })) } }));

it('exposes diagnostic readers on separate channels with debug explicitly off by default', async () => {
  await expect(annex.annex.readDiagnosticStatus()).resolves.toEqual({ public: 'status' });
  expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC.ANNEX.READ_DIAGNOSTIC_STATUS, false);
  await annex.annex.readDiagnosticStatus(true);
  expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC.ANNEX.READ_DIAGNOSTIC_STATUS, true);
  await annex.annex.readPeerDiagnosticStatus('peer');
  expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC.ANNEX.READ_PEER_DIAGNOSTIC_STATUS, 'peer', false);
  await annex.annex.readPeerDiagnosticStatus('peer', true);
  expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(IPC.ANNEX.READ_PEER_DIAGNOSTIC_STATUS, 'peer', true);
  expect(ipcRenderer.invoke).toHaveBeenCalledTimes(4);
});
