import { usePluginStore } from './plugin-store';
import type { MarketplaceRuntime } from '../../shared/annex-marketplace';
import { refreshReviewedMarketplacePlugin } from './marketplace-scoped-refresh';
let registered = false;
export function initializeMarketplaceHostBridge() {
  if (registered || !window.clubhouse.marketplace?.onHostTask) return;
  registered = true;
  const runtime = (): MarketplaceRuntime => {
    const store = usePluginStore.getState();
    return { safeMode: store.safeModeActive, externalEnabled: store.externalPluginsEnabled,
      plugins: Object.values(store.plugins).slice(0, 1000).map(p => ({ id: p.manifest.id, version: p.manifest.version, status: p.status === 'enabled' || p.status === 'deactivated' ? 'registered' : p.status })) as MarketplaceRuntime['plugins'],
    };
  };
  window.clubhouse.marketplace.onHostTask(async task => {
    let refreshed = task.action === 'inspect';
    if (!refreshed) {
      try {
        const loader = await import('./plugin-loader');
        if (!task.pluginId || !task.version) throw new Error('invalid_reviewed_plugin_task');
        refreshed = await refreshReviewedMarketplacePlugin(task.pluginId, task.version,
          Object.assign(() => window.clubhouse.marketplace.authorizeHostTask(task.id, task.operation), { refreshManifest: () => window.clubhouse.marketplace.refreshHostTaskManifest(task.id, task.operation) }), {
            state: () => usePluginStore.getState(),
            discover: () => window.clubhouse.plugin.discoverCommunity(),
            register: (manifest, pluginPath) => {
              if (!usePluginStore.getState().registerPlugin(manifest, 'marketplace', pluginPath, 'registered')) throw new Error('reviewed_plugin_id_in_use');
            },
            refreshManifest: () => window.clubhouse.marketplace.refreshHostTaskManifest(task.id, task.operation),
            reload: (id, fence) => loader.hotReloadPlugin(id, fence),
            activate: (id, fence) => loader.activatePlugin(id, undefined, undefined, fence),
          });
      } catch { /* telemetry-exempt: only a public reload-needed warning crosses the host boundary. */ }
    }
    await window.clubhouse.marketplace.replyHostTask({ id: task.id, operation: task.operation, runtime: runtime(), refreshed });
  });
  void window.clubhouse.marketplace.registerHostRenderer();
}
