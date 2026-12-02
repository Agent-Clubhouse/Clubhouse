import { expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { agentSettings } from './agentSettings';
import { IPC } from '../shared/ipc-channels';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));
it('reads with registered selection and saves only the original token plus value changes', async () => {
  const changes = [{ id: '["mcp_servers","a","command"]', value: '"node"' }];
  await agentSettings.agentSettings.readCodexMcpValues('/agent', '/project', 'agent');
  await agentSettings.agentSettings.saveCodexMcpValues('original-token', changes);
  expect(vi.mocked(ipcRenderer.invoke).mock.calls).toEqual([
    [IPC.AGENT.READ_CODEX_MCP_VALUES, '/agent', '/project', 'agent'], [IPC.AGENT.SAVE_CODEX_MCP_VALUES, 'original-token', changes],
  ]);
});
