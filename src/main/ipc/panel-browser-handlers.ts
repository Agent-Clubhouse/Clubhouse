import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { booleanArg, numberArg, stringArg, withHostValidatedArgs, withHostSender } from './validation';
import { listPanelBrowserState, onPanelBrowserStateChanged, registerPanelBrowserTab, unregisterPanelBrowserTab, unregisterPanelBrowserAgent, setPanelBrowserTakeOver, startPanelBrowserTargets } from '../services/panel-browser-targets';
import { broadcastToAllWindows } from '../util/ipc-broadcast';

export function registerPanelBrowserHandlers(): void {
  startPanelBrowserTargets();
  const id = stringArg({ maxLength: 128 });
  ipcMain.handle(IPC.PANEL_BROWSER.REGISTER_TAB, withHostValidatedArgs(
    [id, id, numberArg({ integer: true, min: 1 }), stringArg({ optional: true, maxLength: 256 })],
    (_event, agentId, tabId, webContentsId, label) => registerPanelBrowserTab({ agentId, tabId, webContentsId, label }), IPC.PANEL_BROWSER.REGISTER_TAB));
  ipcMain.handle(IPC.PANEL_BROWSER.UNREGISTER_TAB, withHostValidatedArgs([id, id],
    (_event, agentId, tabId) => unregisterPanelBrowserTab(agentId, tabId), IPC.PANEL_BROWSER.UNREGISTER_TAB));
  ipcMain.handle(IPC.PANEL_BROWSER.UNREGISTER_AGENT, withHostValidatedArgs([id],
    (_event, agentId) => unregisterPanelBrowserAgent(agentId), IPC.PANEL_BROWSER.UNREGISTER_AGENT));
  ipcMain.handle(IPC.PANEL_BROWSER.SET_TAKE_OVER, withHostValidatedArgs([id, id, booleanArg()],
    (_event, agentId, tabId, takenOver) => setPanelBrowserTakeOver(agentId, tabId, takenOver), IPC.PANEL_BROWSER.SET_TAKE_OVER));
  ipcMain.handle(IPC.PANEL_BROWSER.LIST_STATE, withHostSender(() => listPanelBrowserState(), IPC.PANEL_BROWSER.LIST_STATE));
  onPanelBrowserStateChanged(states => broadcastToAllWindows(IPC.PANEL_BROWSER.STATE_CHANGED, states));
}
