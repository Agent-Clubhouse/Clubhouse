import { usePluginStore } from './plugin-store';
import type { MarketplaceRuntime } from '../../shared/annex-marketplace';
import { useProjectStore } from '../stores/projectStore';
let registered = false;
export function initializeMarketplaceHostBridge() {
  if (registered || !window.clubhouse.marketplace.onHostTask) return;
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
        if (task.pluginId && task.version) {
          const found = (await window.clubhouse.plugin.discoverCommunity()).find((p: { manifest: { id: string; version: string } }) => p.manifest.id === task.pluginId);
          if (found?.manifest.version !== task.version) throw new Error('marketplace_runtime_version_changed');
        }
        await window.clubhouse.marketplace.authorizeHostTask(task.id, task.operation);
        if (task.action === 'update-refresh' && task.pluginId) await loader.hotReloadPlugin(task.pluginId);
        else if (task.action === 'install-refresh') {
          const state = useProjectStore.getState(); const project = state.projects.find(p => p.id === state.activeProjectId && p.path !== '__remote__');
          await loader.refreshCommunityPlugins({ activeProjectId: project?.id, activeProjectPath: project?.path });
        }
        refreshed = true;
      } catch { /* Only a public reload-needed warning crosses the host boundary. */ }
    }
    await window.clubhouse.marketplace.replyHostTask({ id: task.id, operation: task.operation, runtime: runtime(), refreshed });
  });
  void window.clubhouse.marketplace.registerHostRenderer();
}
