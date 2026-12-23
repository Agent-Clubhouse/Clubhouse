import type { MarketplaceHostTask, MarketplaceHostReply } from '../shared/annex-marketplace';
import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { subscription } from './subscription';
import type { PluginUpdatesStatus } from '../shared/marketplace-types';

export const marketplace = {
  marketplace: {
  refreshHostTaskManifest: (id: string, operation: string) => ipcRenderer.invoke(IPC.MARKETPLACE.HOST_REFRESH_MANIFEST, id, operation),
  authorizeHostTask: (id: string, operation: string) => ipcRenderer.invoke(IPC.MARKETPLACE.HOST_CLAIM, id, operation),
  registerHostRenderer: () => ipcRenderer.invoke(IPC.MARKETPLACE.HOST_READY),
  replyHostTask: (reply: MarketplaceHostReply) => ipcRenderer.invoke(IPC.MARKETPLACE.HOST_REPLY, reply),
  onHostTask: subscription<[task: MarketplaceHostTask]>(IPC.MARKETPLACE.HOST_TASK),
  fetchRegistry: () =>
    ipcRenderer.invoke(IPC.MARKETPLACE.FETCH_REGISTRY),
  installPlugin: (req: { pluginId: string; version: string; assetUrl: string; sha256: string }) =>
    ipcRenderer.invoke(IPC.MARKETPLACE.INSTALL_PLUGIN, req),
  checkPluginUpdates: () =>
    ipcRenderer.invoke(IPC.MARKETPLACE.CHECK_PLUGIN_UPDATES),
  updatePlugin: (req: { pluginId: string }) =>
    ipcRenderer.invoke(IPC.MARKETPLACE.UPDATE_PLUGIN, req),
  onPluginUpdatesChanged: subscription<[status: PluginUpdatesStatus]>(IPC.MARKETPLACE.PLUGIN_UPDATES_CHANGED),
  listCustomMarketplaces: () =>
    ipcRenderer.invoke(IPC.MARKETPLACE.LIST_CUSTOM),
  addCustomMarketplace: (req: { name: string; url: string }) =>
    ipcRenderer.invoke(IPC.MARKETPLACE.ADD_CUSTOM, req),
  removeCustomMarketplace: (req: { id: string }) =>
    ipcRenderer.invoke(IPC.MARKETPLACE.REMOVE_CUSTOM, req),
  toggleCustomMarketplace: (req: { id: string; enabled: boolean }) =>
    ipcRenderer.invoke(IPC.MARKETPLACE.TOGGLE_CUSTOM, req),
  fetchCustomRegistries: () =>
    ipcRenderer.invoke(IPC.MARKETPLACE.FETCH_CUSTOM_REGISTRIES),
  getMarketplaceSettings: () =>
    ipcRenderer.invoke(IPC.MARKETPLACE.GET_SETTINGS),
  saveMarketplaceSettings: (settings: { showBetaPlugins: boolean }) =>
    ipcRenderer.invoke(IPC.MARKETPLACE.SAVE_SETTINGS, settings),
  },
};
