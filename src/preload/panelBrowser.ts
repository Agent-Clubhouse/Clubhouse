import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { subscription } from './subscription';
import type { PanelBrowserState, RegisterPanelBrowserTab } from '../shared/panel-browser';
export const panelBrowser = {
  panelBrowser: {
    registerTab: (request: RegisterPanelBrowserTab): Promise<PanelBrowserState> => ipcRenderer.invoke(IPC.PANEL_BROWSER.REGISTER_TAB, request.agentId, request.tabId, request.webContentsId, request.label),
    unregisterTab: (agentId: string, tabId: string): Promise<void> => ipcRenderer.invoke(IPC.PANEL_BROWSER.UNREGISTER_TAB, agentId, tabId),
    unregisterAgent: (agentId: string): Promise<void> => ipcRenderer.invoke(IPC.PANEL_BROWSER.UNREGISTER_AGENT, agentId),
    setTakeOver: (agentId: string, tabId: string, takenOver: boolean): Promise<void> => ipcRenderer.invoke(IPC.PANEL_BROWSER.SET_TAKE_OVER, agentId, tabId, takenOver),
    listState: (): Promise<PanelBrowserState[]> => ipcRenderer.invoke(IPC.PANEL_BROWSER.LIST_STATE),
    onStateChanged: subscription<[states: PanelBrowserState[]]>(IPC.PANEL_BROWSER.STATE_CHANGED),
  },
};
