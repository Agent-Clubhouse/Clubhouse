import type { PluginManifest, PluginRegistryEntry } from '../../shared/plugin-types';

/** Built-ins whose own view was replaced by the Agent Panel, in a project and app-wide. */
const RETIRED_PANELS = new Set(['files', 'git', 'terminal', 'browser']);

/** These still declare a tab, which paired computers on v0.43 read, but have no view here. */
export function isRetiredPanel(pluginId: string): boolean {
  return RETIRED_PANELS.has(pluginId);
}

/** Connections can open an app context at Home, where there is no agent rail. */
export function hasAppSidebarTab(manifest: PluginManifest | undefined): boolean {
  if (manifest?.scope !== 'dual' && manifest?.scope !== 'app') return false;
  const tab = manifest.contributes?.tab;
  return !!tab && (tab.layout === undefined || tab.layout === 'sidebar-content');
}

/** Only explicit Canvas navigation can reopen a project canvas; saved title tabs cannot. */
export function isRetiredTitleTab(tab: string, plugins: Record<string, PluginRegistryEntry>, canvasNavigation = false): boolean {
  if (!tab.startsWith('plugin:')) return false;
  const app = tab.startsWith('plugin:app:');
  const id = tab.slice(app ? 'plugin:app:'.length : 'plugin:'.length);
  if (id === 'canvas') return !app && !canvasNavigation;
  if (isRetiredPanel(id)) return true;
  const manifest = plugins[id]?.manifest;
  if (app && hasAppSidebarTab(manifest)) return false;
  const contribution = manifest?.contributes?.tab;
  // Wait for registration before classifying community plugins, including full-layout left-nav views.
  return !!contribution && contribution.layout !== 'full';
}
