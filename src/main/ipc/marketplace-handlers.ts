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
import { isPermissionList } from '../../shared/marketplace-types';
import type { MarketplaceSettings } from '../../shared/types';
import { isValidPluginId, reservedPluginIdError } from '../../shared/manifest-validator';
import { withHostSender, objectArg } from './validation';
import { handle, handleNoArgs } from './handle';

export function registerMarketplaceHandlers(): void {
  ipcMain.handle(IPC.MARKETPLACE.HOST_REFRESH_MANIFEST, withHostSender((event, id, operation) => marketplaceRendererBridge.refreshManifest(event.sender, id, operation), IPC.MARKETPLACE.HOST_REFRESH_MANIFEST));
  ipcMain.handle(IPC.MARKETPLACE.HOST_CLAIM, withHostSender((event, id, operation) => { marketplaceRendererBridge.claim(event.sender, id, operation); }, IPC.MARKETPLACE.HOST_CLAIM));
  ipcMain.handle(IPC.MARKETPLACE.HOST_READY, withHostSender((event) => { marketplaceRendererBridge.register(event.sender); }, IPC.MARKETPLACE.HOST_READY));
  ipcMain.handle(IPC.MARKETPLACE.HOST_REPLY, withHostSender((event, reply) => { marketplaceRendererBridge.reply(event.sender, reply); }, IPC.MARKETPLACE.HOST_REPLY));
  handleNoArgs(IPC.MARKETPLACE.FETCH_REGISTRY, async () => marketplaceService.fetchRegistry());

  handle(IPC.MARKETPLACE.INSTALL_PLUGIN, [objectArg<MarketplaceInstallRequest>({
    validate: (v, name) => {
      if (typeof v.pluginId !== 'string' || !v.pluginId) throw new Error(`${name}.pluginId must be a non-empty string`);
      if (!isValidPluginId(v.pluginId)) throw new Error(`${name}.pluginId must match /^[a-z0-9-]+$/`);
      const reserved = reservedPluginIdError(v.pluginId);
      if (reserved) throw new Error(`${name}.pluginId is not allowed: ${reserved}`);
      if (typeof v.version !== 'string' || !v.version) throw new Error(`${name}.version must be a non-empty string`);
      if (typeof v.assetUrl !== 'string' || !v.assetUrl) throw new Error(`${name}.assetUrl must be a non-empty string`);
      if (typeof v.sha256 !== 'string' || !v.sha256) throw new Error(`${name}.sha256 must be a non-empty string`);
      if (v.api !== undefined && typeof v.api !== 'number') throw new Error(`${name}.api must be a number`);
      if (v.permissions !== undefined && !isPermissionList(v.permissions)) throw new Error(`${name}.permissions must be a list of strings`);
    },
  })], marketplaceService.installPlugin);

  handleNoArgs(IPC.MARKETPLACE.CHECK_PLUGIN_UPDATES, async () => pluginUpdateService.checkForPluginUpdates());

  handle(IPC.MARKETPLACE.UPDATE_PLUGIN,
    [objectArg<PluginUpdateRequest>({
      validate: (v, name) => {
        if (typeof v.pluginId !== 'string' || !v.pluginId) throw new Error(`${name}.pluginId must be a non-empty string`);
        if (!isValidPluginId(v.pluginId)) throw new Error(`${name}.pluginId must match /^[a-z0-9-]+$/`);
      },
    })],
    async (req) => pluginUpdateService.updatePlugin(req.pluginId));

  // Custom marketplace CRUD
  handleNoArgs(IPC.MARKETPLACE.LIST_CUSTOM, async () => customMarketplaceService.listCustomMarketplaces());

  handle(IPC.MARKETPLACE.ADD_CUSTOM, [objectArg<CustomMarketplaceAddRequest>({
    validate: (v, name) => {
      if (typeof v.name !== 'string' || !v.name) throw new Error(`${name}.name must be a non-empty string`);
      if (typeof v.url !== 'string' || !v.url) throw new Error(`${name}.url must be a non-empty string`);
    },
  })], customMarketplaceService.addCustomMarketplace);

  handle(IPC.MARKETPLACE.REMOVE_CUSTOM, [objectArg<CustomMarketplaceRemoveRequest>({
    validate: (v, name) => {
      if (typeof v.id !== 'string' || !v.id) throw new Error(`${name}.id must be a non-empty string`);
    },
  })], customMarketplaceService.removeCustomMarketplace);

  handle(IPC.MARKETPLACE.TOGGLE_CUSTOM, [objectArg<CustomMarketplaceToggleRequest>({
    validate: (v, name) => {
      if (typeof v.id !== 'string' || !v.id) throw new Error(`${name}.id must be a non-empty string`);
      if (typeof v.enabled !== 'boolean') throw new Error(`${name}.enabled must be a boolean`);
    },
  })], customMarketplaceService.toggleCustomMarketplace);

  handleNoArgs(IPC.MARKETPLACE.FETCH_CUSTOM_REGISTRIES, async () => {
    const result = await marketplaceService.fetchAllRegistries(await marketplaceService.additionalMarketplaces());
    return result.custom;
  });

  handleNoArgs(IPC.MARKETPLACE.GET_SETTINGS, async () => marketplaceService.getMarketplaceSettings());

  handle(IPC.MARKETPLACE.SAVE_SETTINGS, [objectArg<MarketplaceSettings>({
    validate: (v, name) => {
      if (typeof v.showBetaPlugins !== 'boolean') throw new Error(`${name}.showBetaPlugins must be a boolean`);
    },
  })], async (settings) => {
    await marketplaceService.saveMarketplaceSettings(settings);
    settingsChanged('marketplace');
  });
}
