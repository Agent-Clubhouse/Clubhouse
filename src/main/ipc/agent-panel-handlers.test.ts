import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => any>(), host: true, publish: vi.fn(), sync: vi.fn(), listen: vi.fn() }));
vi.mock('electron', () => ({
 ipcMain: { handle: (key: string, handler: (...args: any[]) => any) => mocks.handlers.set(key, handler) },
 BrowserWindow: { fromWebContents: () => mocks.host ? {} : null },
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/settings-audit', () => ({ withSettingsSurface: (_scope: string, _actor: unknown, fn: () => unknown) => fn() }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../services/agent-panel-mcp-bridge', () => ({ publishPaneState: mocks.publish, syncPaneState: mocks.sync, onPaneCommand: mocks.listen }));
import { registerAgentPanelHandlers } from './agent-panel-handlers';
import { installTestHostEntryUrl, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';
import { IPC } from '../../shared/ipc-channels';
import { emptyPane } from '../../shared/agent-panel-mcp';
const sender = { mainFrame: { url: TEST_HOST_ENTRY_URL }, isDestroyed: () => false, getType: () => 'window' };
const event = () => ({ sender, senderFrame: sender.mainFrame });
beforeEach(() => { vi.clearAllMocks(); installTestHostEntryUrl(); mocks.host = true; registerAgentPanelHandlers(); });
it('accepts host state publication', async () => {
 await mocks.handlers.get(IPC.AGENT_PANEL.PUBLISH)!(event(), 'caller', emptyPane());
 expect(mocks.publish).toHaveBeenCalledWith('caller', emptyPane(), undefined);
});
it('refuses non-host senders and malformed state', async () => {
 mocks.host = false;
 await expect(async () => mocks.handlers.get(IPC.AGENT_PANEL.PUBLISH)!(event(), 'caller', emptyPane())).rejects.toThrow();
 mocks.host = true;
 await expect(async () => mocks.handlers.get(IPC.AGENT_PANEL.PUBLISH)!(event(), 'caller', {})).rejects.toThrow();
 expect(mocks.publish).not.toHaveBeenCalled();
});

it('validates host sync and returns drained state', async () => {
 const state = [{ seq: 1, request: { surface: 'terminal' } }];
 mocks.sync.mockReturnValue(state);
 expect(await mocks.handlers.get(IPC.AGENT_PANEL.SYNC)!(event(), 'caller', emptyPane())).toEqual(state);
 expect(mocks.sync).toHaveBeenCalledWith('caller', emptyPane());
 mocks.host = false;
 await expect(async () => mocks.handlers.get(IPC.AGENT_PANEL.SYNC)!(event(), 'caller', emptyPane())).rejects.toThrow();
});

it('validates and forwards applied acknowledgements', async () => {
 await mocks.handlers.get(IPC.AGENT_PANEL.PUBLISH)!(event(), 'caller', emptyPane(), 3);
 expect(mocks.publish).toHaveBeenCalledWith('caller', emptyPane(), 3);
 await expect(async () => mocks.handlers.get(IPC.AGENT_PANEL.PUBLISH)!(event(), 'caller', emptyPane(), -1)).rejects.toThrow();
 await expect(async () => mocks.handlers.get(IPC.AGENT_PANEL.PUBLISH)!(event(), 'caller', emptyPane(), 1.5)).rejects.toThrow();
});
