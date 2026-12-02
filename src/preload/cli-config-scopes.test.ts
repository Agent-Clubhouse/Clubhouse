import { expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));
import { ipcRenderer } from 'electron';
import { agentSettings } from './agentSettings';
import { IPC } from '../shared/ipc-channels';
it('exposes only selected project/agent identity for the passive scope read', async () => {
  vi.mocked(ipcRenderer.invoke).mockResolvedValue({ status: 'ok', scopes: [] });
  expect(await agentSettings.agentSettings.readCliConfigScopes('/project', 'agent')).toEqual({ status: 'ok', scopes: [] });
  expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(IPC.AGENT.READ_CLI_CONFIG_SCOPES, '/project', 'agent');
});
