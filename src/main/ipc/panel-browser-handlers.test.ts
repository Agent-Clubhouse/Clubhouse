import { beforeEach, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => any>(), window: true }));
vi.mock('electron', () => ({
  ipcMain: { handle: (key: string, fn: (...args: any[]) => any) => f.handlers.set(key, fn) },
  BrowserWindow: { fromWebContents: () => f.window ? {} : null },
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/settings-audit', () => ({ withSettingsSurface: (_scope: string, _actor: unknown, fn: () => unknown) => fn() }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../services/panel-browser-targets', () => ({
  startPanelBrowserTargets: vi.fn(), registerPanelBrowserTab: vi.fn(), unregisterPanelBrowserTab: vi.fn(),
  unregisterPanelBrowserAgent: vi.fn(), setPanelBrowserTakeOver: vi.fn(), listPanelBrowserState: vi.fn((): unknown[] => []), onPanelBrowserStateChanged: vi.fn(),
}));
import { registerPanelBrowserHandlers } from './panel-browser-handlers';
import { registerPanelBrowserTab } from '../services/panel-browser-targets';
import { installTestHostEntryUrl, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';
import { IPC } from '../../shared/ipc-channels';
const sender = { mainFrame: { url: TEST_HOST_ENTRY_URL }, isDestroyed: () => false, getType: () => 'window' };
const event = () => ({ sender, senderFrame: sender.mainFrame });
beforeEach(() => {
  vi.clearAllMocks();
  installTestHostEntryUrl();
  f.window = true;
  registerPanelBrowserHandlers();
});
it.each(Object.values(IPC.PANEL_BROWSER).filter(c => c !== IPC.PANEL_BROWSER.STATE_CHANGED))('%s rejects non-host senders', async channel => {
  f.window = false;
  await expect(async () => f.handlers.get(channel)!(event())).rejects.toThrow();
  f.window = true;
  await expect(async () => f.handlers.get(channel)!({ ...event(), senderFrame: {} })).rejects.toThrow();
});
it.each([
  ['a', 'b', '42'], ['a', 'b', -1], ['a', 'b', 1.5], ['a', 'b', 42, 'x'.repeat(257)],
])('rejects invalid registration arguments %j', async (...args) => {
  await expect(async () => f.handlers.get(IPC.PANEL_BROWSER.REGISTER_TAB)!(event(), ...args)).rejects.toThrow();
  expect(registerPanelBrowserTab).not.toHaveBeenCalled();
});
it('passes validated registration to the service', () => {
  f.handlers.get(IPC.PANEL_BROWSER.REGISTER_TAB)!(event(), 'owner', 'tab', 42, 'Page');
  expect(registerPanelBrowserTab).toHaveBeenCalledWith({ agentId: 'owner', tabId: 'tab', webContentsId: 42, label: 'Page' });
});
