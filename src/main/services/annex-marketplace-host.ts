import * as path from 'path';
import { AnnexMarketplace } from './annex-marketplace';
import { discoverCommunityPlugins } from './plugin-discovery';
import { marketplaceRendererBridge } from './marketplace-renderer-bridge';
import { isValidPluginId } from '../../shared/manifest-validator';

let loadedMarketplace: typeof import('./marketplace-service') | null = null;
async function loadMarketplace(): Promise<typeof import('./marketplace-service')> {
  loadedMarketplace ??= await import(/* webpackChunkName: "marketplace" */ './marketplace-service');
  return loadedMarketplace;
}

export const annexMarketplace = new AnnexMarketplace({
  catalog: async () => {
    const marketplace = await loadMarketplace();
    return (await marketplace.fetchAllRegistries(await marketplace.additionalMarketplaces())).allPlugins;
  },
  installed: async () => {
    const [marketplace, plugins] = await Promise.all([loadMarketplace(), discoverCommunityPlugins()]);
    return plugins.flatMap(p => {
      if (!isValidPluginId(p.manifest.id) || typeof p.manifest.version !== 'string') return [];
      let identity: string | null;
      try { identity = path.resolve(p.pluginPath) === path.resolve(marketplace.marketplacePluginInstallPath(p.manifest.id)) ? marketplace.installedPluginIdentity(p.manifest.id) : 'unavailable'; } catch { /* telemetry-exempt: an unreadable installed identity is reported as unavailable for that plugin. */ identity = 'unavailable'; }
      return identity ? [{ id: p.manifest.id, version: p.manifest.version, identity }] : [];
    });
  },
  runtime: (operation, action, pluginId, check, version) => marketplaceRendererBridge.request(operation, action, pluginId, check, version),
  install: async (req, execution) => (await loadMarketplace()).installPlugin(req, execution),
  identity: (pluginId) => {
    if (!loadedMarketplace) throw new Error('installed_plugin_identity_unavailable');
    return loadedMarketplace.installedPluginIdentity(pluginId);
  },
});
