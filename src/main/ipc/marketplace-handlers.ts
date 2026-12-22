import { marketplaceRendererBridge } from '../services/marketplace-renderer-bridge';
import { ipcMain } from 'electron';
import { settingsChanged } from '../telemetry/feature-events';
import { IPC } from '../../shared/ipc-channels';
import * as marketplaceService from '../services/marketplace-service';
import * as pluginUpdateService from '../services/plugin-update-service';
import * as customMarketplaceService from '../services/custom-marketplace-service';
import type {
  MarketplaceInstallRequest,
  PluginUpdateRequest,
  CustomMarketplaceAddRequest,
  CustomMarketplaceRemoveRequest,
  CustomMarketplaceToggleRequest,
} from '../../shared/marketplace-types';
import type { MarketplaceSettings } from '../../shared/types';
import { isValidPluginId, reservedPluginIdError } from '../../shared/manifest-validator';
import { withHostSender, withHostValidatedArgs, objectArg } from './validation';

export function registerMarketplaceHandlers(): void {
  ipcMain.handle(IPC.MARKETPLACE.HOST_REFRESH_MANIFEST, withHostSender((event, id, operation) => marketplaceRendererBridge.refreshManifest(event.sender, id, operation), IPC.MARKETPLACE.HOST_REFRESH_MANIFEST));
  ipcMain.handle(IPC.MARKETPLACE.HOST_CLAIM, withHostSender((event, id, operation) => { marketplaceRendererBridge.claim(event.sender, id, operation); }, IPC.MARKETPLACE.HOST_CLAIM));
  ipcMain.handle(IPC.MARKETPLACE.HOST_READY, withHostSender((event) => { marketplaceRendererBridge.register(event.sender); }, IPC.MARKETPLACE.HOST_READY));
  ipcMain.handle(IPC.MARKETPLACE.HOST_REPLY, withHostSender((event, reply) => { marketplaceRendererBridge.reply(event.sender, reply); }, IPC.MARKETPLACE.HOST_REPLY));
  ipcMain.handle(IPC.MARKETPLACE.FETCH_REGISTRY, withHostSender(async () => {
    return marketplaceService.fetchRegistry();
  }, IPC.MARKETPLACE.FETCH_REGISTRY));

  ipcMain.handle(IPC.MARKETPLACE.INSTALL_PLUGIN, withHostValidatedArgs(
    [objectArg<MarketplaceInstallRequest>({
      validate: (v, name) => {
        if (typeof v.pluginId !== 'string' || !v.pluginId) throw new Error(`${name}.pluginId must be a non-empty string`);
        if (!isValidPluginId(v.pluginId)) throw new Error(`${name}.pluginId must match /^[a-z0-9-]+$/`);
        const reserved = reservedPluginIdError(v.pluginId);
        if (reserved) throw new Error(`${name}.pluginId is not allowed: ${reserved}`);
        if (typeof v.version !== 'string' || !v.version) throw new Error(`${name}.version must be a non-empty string`);
        if (typeof v.assetUrl !== 'string' || !v.assetUrl) throw new Error(`${name}.assetUrl must be a non-empty string`);
        if (typeof v.sha256 !== 'string' || !v.sha256) throw new Error(`${name}.sha256 must be a non-empty string`);
      },
    })],
    async (_event, req) => {
      return marketplaceService.installPlugin(req);
    },
    IPC.MARKETPLACE.INSTALL_PLUGIN,
  ));

  ipcMain.handle(IPC.MARKETPLACE.CHECK_PLUGIN_UPDATES, withHostSender(async () => {
    return pluginUpdateService.checkForPluginUpdates();
  }, IPC.MARKETPLACE.CHECK_PLUGIN_UPDATES));

  ipcMain.handle(IPC.MARKETPLACE.UPDATE_PLUGIN, withHostValidatedArgs(
    [objectArg<PluginUpdateRequest>({
      validate: (v, name) => {
        if (typeof v.pluginId !== 'string' || !v.pluginId) throw new Error(`${name}.pluginId must be a non-empty string`);
        if (!isValidPluginId(v.pluginId)) throw new Error(`${name}.pluginId must match /^[a-z0-9-]+$/`);
      },
    })],
    async (_event, req) => {
      return pluginUpdateService.updatePlugin(req.pluginId);
    },
    IPC.MARKETPLACE.UPDATE_PLUGIN,
  ));

  // Custom marketplace CRUD
  ipcMain.handle(IPC.MARKETPLACE.LIST_CUSTOM, withHostSender(async () => {
    return customMarketplaceService.listCustomMarketplaces();
  }, IPC.MARKETPLACE.LIST_CUSTOM));

  ipcMain.handle(IPC.MARKETPLACE.ADD_CUSTOM, withHostValidatedArgs(
    [objectArg<CustomMarketplaceAddRequest>({
      validate: (v, name) => {
        if (typeof v.name !== 'string' || !v.name) throw new Error(`${name}.name must be a non-empty string`);
        if (typeof v.url !== 'string' || !v.url) throw new Error(`${name}.url must be a non-empty string`);
      },
    })],
    async (_event, req) => {
      return customMarketplaceService.addCustomMarketplace(req);
    },
    IPC.MARKETPLACE.ADD_CUSTOM,
  ));

  ipcMain.handle(IPC.MARKETPLACE.REMOVE_CUSTOM, withHostValidatedArgs(
    [objectArg<CustomMarketplaceRemoveRequest>({
      validate: (v, name) => {
        if (typeof v.id !== 'string' || !v.id) throw new Error(`${name}.id must be a non-empty string`);
      },
    })],
    async (_event, req) => {
      return customMarketplaceService.removeCustomMarketplace(req);
    },
    IPC.MARKETPLACE.REMOVE_CUSTOM,
  ));

  ipcMain.handle(IPC.MARKETPLACE.TOGGLE_CUSTOM, withHostValidatedArgs(
    [objectArg<CustomMarketplaceToggleRequest>({
      validate: (v, name) => {
        if (typeof v.id !== 'string' || !v.id) throw new Error(`${name}.id must be a non-empty string`);
        if (typeof v.enabled !== 'boolean') throw new Error(`${name}.enabled must be a boolean`);
      },
    })],
    async (_event, req) => {
      return customMarketplaceService.toggleCustomMarketplace(req);
    },
    IPC.MARKETPLACE.TOGGLE_CUSTOM,
  ));

  ipcMain.handle(IPC.MARKETPLACE.FETCH_CUSTOM_REGISTRIES, withHostSender(async () => {
    const customs = await customMarketplaceService.listCustomMarketplaces();
    const { showBetaPlugins } = marketplaceService.getMarketplaceSettings();
    const allCustoms = showBetaPlugins
      ? [...customs, { id: '_preview', name: 'Preview plugins', url: marketplaceService.PREVIEW_REGISTRY_URL, enabled: true }]
      : customs;
    const result = await marketplaceService.fetchAllRegistries(allCustoms);
    return result.custom;
  }, IPC.MARKETPLACE.FETCH_CUSTOM_REGISTRIES));

  ipcMain.handle(IPC.MARKETPLACE.GET_SETTINGS, withHostSender(async () => {
    return marketplaceService.getMarketplaceSettings();
  }, IPC.MARKETPLACE.GET_SETTINGS));

  ipcMain.handle(IPC.MARKETPLACE.SAVE_SETTINGS, withHostValidatedArgs(
    [objectArg<MarketplaceSettings>({
      validate: (v, name) => {
        if (typeof v.showBetaPlugins !== 'boolean') throw new Error(`${name}.showBetaPlugins must be a boolean`);
      },
    })],
    async (_event, settings) => {
      await marketplaceService.saveMarketplaceSettings(settings);
      settingsChanged('marketplace');
    },
    IPC.MARKETPLACE.SAVE_SETTINGS,
  ));
}
