import * as path from 'path';
import { AnnexMarketplace } from './annex-marketplace';
import * as marketplace from './marketplace-service';
import { discoverCommunityPlugins } from './plugin-discovery';
import { marketplaceRendererBridge } from './marketplace-renderer-bridge';
import { isValidPluginId } from '../../shared/manifest-validator';
export const annexMarketplace = new AnnexMarketplace({
  catalog: async () => (await marketplace.fetchAllRegistries(await marketplace.additionalMarketplaces())).allPlugins,
  installed: async () => (await discoverCommunityPlugins()).flatMap(p => {
    if (!isValidPluginId(p.manifest.id) || typeof p.manifest.version !== 'string') return [];
    let identity: string | null;
    try { identity = path.resolve(p.pluginPath) === path.resolve(marketplace.marketplacePluginInstallPath(p.manifest.id)) ? marketplace.installedPluginIdentity(p.manifest.id) : 'unavailable'; } catch { identity = 'unavailable'; }
    return identity ? [{ id: p.manifest.id, version: p.manifest.version, identity }] : [];
  }),
  runtime: (operation, action, pluginId, check, version) => marketplaceRendererBridge.request(operation, action, pluginId, check, version),
  install: marketplace.installPlugin,
  identity: marketplace.installedPluginIdentity,
});
