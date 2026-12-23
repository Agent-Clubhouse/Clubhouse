import { IPC } from '../../shared/ipc-channels';
import { booleanArg, numberArg, stringArg } from './validation';
import { handle, handleNoArgs } from './handle';
import { listPanelBrowserState, onPanelBrowserStateChanged, registerPanelBrowserTab, unregisterPanelBrowserTab, unregisterPanelBrowserAgent, setPanelBrowserTakeOver, startPanelBrowserTargets } from '../services/panel-browser-targets';
import { broadcastToAllWindows } from '../util/ipc-broadcast';

export function registerPanelBrowserHandlers(): void {
  startPanelBrowserTargets();
  const id = stringArg({ maxLength: 128 });
  handle(IPC.PANEL_BROWSER.REGISTER_TAB,
    [id, id, numberArg({ integer: true, min: 1 }), stringArg({ optional: true, maxLength: 256 })],
    (agentId, tabId, webContentsId, label) => registerPanelBrowserTab({ agentId, tabId, webContentsId, label }));
  handle(IPC.PANEL_BROWSER.UNREGISTER_TAB, [id, id], (agentId, tabId) => unregisterPanelBrowserTab(agentId, tabId));
  handle(IPC.PANEL_BROWSER.UNREGISTER_AGENT, [id], (agentId) => unregisterPanelBrowserAgent(agentId));
  handle(IPC.PANEL_BROWSER.SET_TAKE_OVER, [id, id, booleanArg()], (agentId, tabId, takenOver) => setPanelBrowserTakeOver(agentId, tabId, takenOver));
  handleNoArgs(IPC.PANEL_BROWSER.LIST_STATE, () => listPanelBrowserState());
  onPanelBrowserStateChanged(states => broadcastToAllWindows(IPC.PANEL_BROWSER.STATE_CHANGED, states));
}
