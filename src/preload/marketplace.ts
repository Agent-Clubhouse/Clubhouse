import type { MarketplaceHostTask, MarketplaceHostReply } from '../shared/annex-marketplace';
import { request } from './request';
import { IPC } from '../shared/ipc-channels';
import { subscription } from './subscription';
import type { MarketplaceInstallRequest, PluginUpdatesStatus } from '../shared/marketplace-types';

export const marketplace = {
  marketplace: {
  refreshHostTaskManifest: request<[id: string, operation: string]>(IPC.MARKETPLACE.HOST_REFRESH_MANIFEST, 2),
  authorizeHostTask: request<[id: string, operation: string]>(IPC.MARKETPLACE.HOST_CLAIM, 2),
  registerHostRenderer: request<[]>(IPC.MARKETPLACE.HOST_READY, 0),
  replyHostTask: request<[reply: MarketplaceHostReply]>(IPC.MARKETPLACE.HOST_REPLY, 1),
  onHostTask: subscription<[task: MarketplaceHostTask]>(IPC.MARKETPLACE.HOST_TASK),
  fetchRegistry: request<[]>(IPC.MARKETPLACE.FETCH_REGISTRY, 0),
  installPlugin: request<[req: MarketplaceInstallRequest]>(IPC.MARKETPLACE.INSTALL_PLUGIN, 1),
  checkPluginUpdates: request<[]>(IPC.MARKETPLACE.CHECK_PLUGIN_UPDATES, 0),
  updatePlugin: request<[req: { pluginId: string }]>(IPC.MARKETPLACE.UPDATE_PLUGIN, 1),
  onPluginUpdatesChanged: subscription<[status: PluginUpdatesStatus]>(IPC.MARKETPLACE.PLUGIN_UPDATES_CHANGED),
  listCustomMarketplaces: request<[]>(IPC.MARKETPLACE.LIST_CUSTOM, 0),
  addCustomMarketplace: request<[req: { name: string; url: string }]>(IPC.MARKETPLACE.ADD_CUSTOM, 1),
  removeCustomMarketplace: request<[req: { id: string }]>(IPC.MARKETPLACE.REMOVE_CUSTOM, 1),
  toggleCustomMarketplace: request<[req: { id: string; enabled: boolean }]>(IPC.MARKETPLACE.TOGGLE_CUSTOM, 1),
  fetchCustomRegistries: request<[]>(IPC.MARKETPLACE.FETCH_CUSTOM_REGISTRIES, 0),
  getMarketplaceSettings: request<[]>(IPC.MARKETPLACE.GET_SETTINGS, 0),
  saveMarketplaceSettings: request<[settings: { showBetaPlugins: boolean }]>(IPC.MARKETPLACE.SAVE_SETTINGS, 1),
  },
};
