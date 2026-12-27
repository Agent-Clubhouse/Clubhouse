import type { PluginManifest } from '../../shared/plugin-types';
import type { SatelliteConnection } from '../../shared/types';
import { usePluginStore } from '../plugins/plugin-store';

export function fullPlugin(scope: PluginManifest['scope'], id = 'legacy-full', label = 'Legacy Full'): PluginManifest {
  const manifest: PluginManifest = {
    id, name: label, version: '1.0.0', engine: { api: 0.8 }, scope, main: 'main.js',
    contributes: { tab: { label, layout: 'full' } },
  };
  const store = usePluginStore.getState();
  store.setExternalPluginsEnabled(true);
  store.registerPlugin(manifest, 'community', '/legacy', 'activated');
  store.enableApp(id);
  store.setPluginModule(id, { MainPanel: () => null });
  return manifest;
}

export function pluginSatellite(plugin: PluginManifest): SatelliteConnection {
  const { id, name, version, scope } = plugin;
  return {
    id: 'sat', fingerprint: 'PINNED', state: 'connected', alias: 'Studio', icon: '', color: 'blue',
    host: 'studio', mainPort: 1, pairingPort: 2, lastError: null, snapshotReceipt: 'current',
    snapshot: {
      projects: [], agents: {}, quickAgents: {}, theme: null, orchestrators: null, pendingPermissions: [], lastSeq: 1,
      plugins: [{ id, name, version, scope, annexEnabled: true }],
    },
  };
}
