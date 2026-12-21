import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() }));
vi.mock('electron', () => ({ ipcRenderer: mocks }));
import { agentPanel } from './agentPanel';
import { IPC } from '../shared/ipc-channels';
import { emptyPane } from '../shared/agent-panel-mcp';
beforeEach(() => { vi.clearAllMocks(); mocks.invoke.mockResolvedValue(undefined); });
it('publishes state on its host channel', async () => {
 const state = emptyPane();
 await agentPanel.agentPanel.publish('caller', state);
 expect(mocks.invoke).toHaveBeenCalledWith(IPC.AGENT_PANEL.PUBLISH, 'caller', state, 0);
});
it('delivers and removes command listeners', () => {
 const callback = vi.fn();
 const stop = agentPanel.agentPanel.onCommand(callback);
 const command = { agentId: 'caller', state: emptyPane() };
 mocks.on.mock.calls[0][1]({}, command);
 expect(callback).toHaveBeenCalledWith(command);
 stop();
 expect(mocks.removeListener).toHaveBeenCalledWith(IPC.AGENT_PANEL.COMMAND, mocks.on.mock.calls[0][1]);
});

it('returns queued hydration on the host sync channel', async () => {
 const state = emptyPane();
 const commands = [{ seq: 4, request: { surface: 'terminal' } }];
 mocks.invoke.mockResolvedValue(commands);
 await expect(agentPanel.agentPanel.sync('caller', state)).resolves.toEqual(commands);
 expect(mocks.invoke).toHaveBeenCalledWith(IPC.AGENT_PANEL.SYNC, 'caller', state);
});

it('publishes the applied sequence acknowledgement with state', async () => {
 const state = emptyPane();
 await agentPanel.agentPanel.publish('caller', state, 7);
 expect(mocks.invoke).toHaveBeenCalledWith(IPC.AGENT_PANEL.PUBLISH, 'caller', state, 7);
});
