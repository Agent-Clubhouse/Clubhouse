import { useAnnexClientStore } from '../stores/annexClientStore';
import { usePluginUpdateStore } from '../stores/pluginUpdateStore';
import { isRemoteProjectId, parseNamespacedId, useRemoteProjectStore } from '../stores/remoteProjectStore';
import { useUIStore } from '../stores/uiStore';
import type { PluginRegistryEntry, PluginRenderMode } from '../../shared/plugin-types';
import { usePluginStore } from '../plugins/plugin-store';
import { CANVAS_VIEW_ID } from './coreAppItems';
import { hasAppSidebarTab, isRetiredPanel } from './retiredTitleTabs';

export interface LegacyPluginTab { id: string; label: string; icon?: string; mode: PluginRenderMode; layout: 'sidebar-content' | 'full' }
const EMPTY_IDS: readonly string[] = [];

export function pluginTabRoute(tab: Pick<LegacyPluginTab, 'mode' | 'id'>): string {
  return tab.mode === 'app' ? `plugin:app:${tab.id}` : `plugin:${tab.id}`;
}

/** An enabled project wins for dual-scope tabs, even on a restored app route. */
function tabMode({ manifest, source }: PluginRegistryEntry, projectEnabled: boolean): PluginRenderMode | null {
  const { id, scope } = manifest;
  if (source === 'builtin' && (isRetiredPanel(id) || id === CANVAS_VIEW_ID || id === 'group-project')) return null;
  if (projectEnabled && (scope === 'project' || scope === 'dual')) return 'project';
  return scope === 'app' || scope === 'dual' ? 'app' : null;
}

/** Navigation adapter only: legacy manifests and SDK versions remain unchanged. */
export function legacyPluginTabs(plugins: Record<string, PluginRegistryEntry>, projectEnabled: readonly string[], appEnabled: readonly string[]): LegacyPluginTab[] {
  const tabs: LegacyPluginTab[] = [];
  for (const entry of Object.values(plugins)) {
    const { manifest, status } = entry;
    const { id } = manifest;
    const tab = manifest.contributes?.tab;
    // Same app-first switch as plugin-starts.isOn, including project-only plugins.
    if (!tab || status !== 'activated' || !appEnabled.includes(id)) continue;
    const mode = tabMode(entry, projectEnabled.includes(id));
    if (!mode) continue;
    const label = typeof tab.label === 'string' && tab.label.trim() ? tab.label : manifest.name || id;
    tabs.push({ id, label, icon: tab.icon, mode, layout: tab.layout ?? 'sidebar-content' });
  }
  // Legacy tabs have no order field. Discovery and activation order vary between launches.
  return tabs.sort((a, b) => a.id.localeCompare(b.id, 'en'));
}

/** The project may change before the host-following effect in ChromeBody runs. */
export function usePluginHost(projectId: string | null) {
  const activeHostId = useUIStore(s => s.activeHostId);
  const remote = projectId ? parseNamespacedId(projectId) : null;
  const hostId = remote?.satelliteId ?? (activeHostId === 'local' ? null : activeHostId);
  const plugins = usePluginStore(s => s.plugins);
  const satellite = useAnnexClientStore(s => hostId ? s.satellites.find(host => host.id === hostId) : undefined);
  const paused = useAnnexClientStore(s => hostId ? s.satellitePaused[hostId] : false);
  const matches = useRemoteProjectStore(s => hostId ? s.pluginMatchState[hostId] : undefined);
  const malformed = projectId && isRemoteProjectId(projectId) && (!remote?.satelliteId || !remote.agentId);
  const identity = hostId ? satellite?.fingerprint && `remote:${satellite.fingerprint.toLowerCase()}` : 'local';
  const allows = (id: string) => {
    if (malformed || (hostId && projectId && !remote)) return false;
    if (!hostId) return true;
    if (!identity || satellite?.state !== 'connected' || !satellite.snapshotReceipt || satellite.needsPairing
      || satellite.snapshotUnavailable || satellite.snapshot?.sessionPaused || paused) return false;
    // The projected matches can outlive a connection or a local plugin update.
    const snapshot = satellite.snapshot;
    if (!Array.isArray(matches) || !Array.isArray(snapshot?.plugins) || snapshot.snapshotTruncated?.omitted?.includes('plugins')) return false;
    const offered = snapshot.plugins.filter(item => item?.id === id);
    const projected = matches.filter(item => item?.id === id);
    const manifest = plugins[id]?.manifest;
    return !!manifest && projected.length === 1 && projected[0].status === 'matched' && projected[0].annexEnabled === true
      && offered.length === 1 && offered[0].annexEnabled === true && offered[0].version === manifest.version && offered[0].scope === manifest.scope;
  };
  return { allows, identity, generation: satellite?.connectionGeneration };
}

export function useLegacyPluginTabs(projectId: string | null): LegacyPluginTab[] {
  const host = usePluginHost(projectId);
  const plugins = usePluginStore(s => s.plugins);
  const projectEnabled = usePluginStore(s => (projectId ? s.projectEnabled[projectId] : undefined) ?? EMPTY_IDS);
  const appEnabled = usePluginStore(s => s.appEnabled);
  const external = usePluginStore(s => s.externalPluginsEnabled);
  const safeMode = usePluginStore(s => s.safeModeActive);
  const loadedModulesKey = usePluginStore(s => Object.keys(s.modules).filter(id => Boolean(s.modules[id])).sort().join('\0'));
  const loadedModuleIds = new Set(loadedModulesKey ? loadedModulesKey.split('\0') : EMPTY_IDS);
  if (safeMode) return [];
  return legacyPluginTabs(plugins, projectEnabled, appEnabled)
    .filter(tab => loadedModuleIds.has(tab.id) && (external || plugins[tab.id].source === 'builtin') && host.allows(tab.id));
}

/** Local eligibility for a selected route. The host gate also applies before mounting it. */
export function usePluginView(id: string, app: boolean, projectId: string | null, saved: boolean): PluginRenderMode | 'opening' | 'reloading' | null {
  const updating = usePluginUpdateStore(s => !!s.updating[id]);
  return usePluginStore(s => {
    const entry = s.plugins[id];
    if (!entry?.manifest || s.safeModeActive || !s.appEnabled.includes(id)
      || (entry.source !== 'builtin' && !s.externalPluginsEnabled)) return null;
    const { manifest, status } = entry;
    const canStart = status === 'registered' || status === 'deactivated';
    if (!canStart && status !== 'activated') return null;
    const running = status === 'activated' && !!s.modules[id];
    const { tab, railItem } = manifest.contributes ?? {};
    // Standalone rail items and deliberate Canvas opens keep their original activation hosts.
    if (!tab) return app && railItem && manifest.scope !== 'project' && (running || canStart) ? 'app' : null;
    // A sidebar tab stays on the rail in a project. At Home, a connection
    // can open its MainPanel directly under the same gates as a full tab.
    const homeSidebar = app && projectId === null && hasAppSidebarTab(manifest);
    if (tab.layout !== 'full' && !homeSidebar) return null;
    const project = projectId ? s.projectEnabled[projectId]?.includes(id) : false;
    if (id === CANVAS_VIEW_ID && entry.source === 'builtin') {
      if (app) return running || canStart ? 'app' : null;
      if (project === false) return null;
      return !project || canStart ? 'opening' : running ? 'project' : null;
    }
    if (manifest.scope !== 'dual' && app !== (manifest.scope === 'app')) return null;
    // A switch stops the old context before activating the restored project's view.
    if (saved && manifest.scope === 'project' && project !== false && (canStart || project === undefined)) {
      return updating ? 'reloading' : 'opening';
    }
    const mode = tabMode(entry, !!project);
    if (!mode) return null;
    if (updating && !running) return 'reloading';
    return running ? mode : null;
  });
}
