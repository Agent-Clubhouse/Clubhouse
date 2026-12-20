import { useRemoteProjectStore, parseNamespacedId } from '../stores/remoteProjectStore';
import { useUIStore } from '../stores/uiStore';
import type { PluginRegistryEntry, PluginRenderMode } from '../../shared/plugin-types';
import { usePluginStore } from '../plugins/plugin-store';

export interface LegacyPluginTab { id: string; label: string; icon?: string; mode: PluginRenderMode; layout: 'sidebar-content' | 'full' }
const EMPTY_IDS: readonly string[] = [];
const NATIVE_TABS = new Set(['files', 'git', 'terminal', 'browser', 'canvas', 'group-project']);

/** Navigation adapter only: legacy manifests and SDK versions remain unchanged. */
export function legacyPluginTabs(plugins: Record<string, PluginRegistryEntry>, projectEnabled: readonly string[], appEnabled: readonly string[]): LegacyPluginTab[] {
  return Object.values(plugins).flatMap(entry => {
    const { manifest, status, source } = entry;
    const tab = manifest.contributes?.tab;
    if (!tab || status !== 'activated' || (source === 'builtin' && NATIVE_TABS.has(manifest.id))) return [];
    const project = manifest.scope !== 'app' && projectEnabled.includes(manifest.id);
    const app = manifest.scope !== 'project' && appEnabled.includes(manifest.id);
    if (!project && !app) return [];
    return [{ id: manifest.id, label: tab.label, icon: tab.icon, mode: project ? 'project' as const : 'app' as const, layout: tab.layout ?? 'sidebar-content' }];
  });
}
export function useLegacyPluginTabs(projectId: string | null): LegacyPluginTab[] {
  const plugins = usePluginStore(s => s.plugins);
  const projectEnabled = usePluginStore(s => (projectId ? s.projectEnabled[projectId] : undefined) ?? EMPTY_IDS);
  const appEnabled = usePluginStore(s => s.appEnabled);
  const loadedModulesKey = usePluginStore(s => Object.keys(s.modules).filter(id => Boolean(s.modules[id])).sort().join('\0'));
  const loadedModuleIds = new Set(loadedModulesKey ? loadedModulesKey.split('\0') : EMPTY_IDS);
  const activeHostId = useUIStore(s => s.activeHostId);
  const hostId = (projectId ? parseNamespacedId(projectId)?.satelliteId : null) ?? activeHostId;
  const matches = useRemoteProjectStore(s => hostId ? s.pluginMatchState[hostId] : undefined);
  return legacyPluginTabs(plugins, projectEnabled, appEnabled)
    .filter(tab => loadedModuleIds.has(tab.id) && (!hostId || hostId === 'local' || matches?.some(match => match.id === tab.id && match.status === 'matched' && match.annexEnabled)));
}
