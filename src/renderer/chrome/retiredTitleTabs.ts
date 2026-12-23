import type { PluginRegistryEntry } from '../../shared/plugin-types';

/** Built-ins whose own view was replaced by the Agent Panel, in a project and app-wide. */
const RETIRED_PANELS = new Set(['files', 'git', 'terminal', 'browser']);

/** These still declare a tab, which paired computers on v0.43 read, but have no view here. */
export function isRetiredPanel(pluginId: string): boolean {
  return RETIRED_PANELS.has(pluginId);
}

/** Only explicit Canvas navigation can reopen a project canvas; saved title tabs cannot. */
export function isRetiredTitleTab(tab: string, plugins: Record<string, PluginRegistryEntry>, canvasNavigation = false): boolean {
  if (!tab.startsWith('plugin:')) return false;
  if (tab.startsWith('plugin:app:')) return isRetiredPanel(tab.slice('plugin:app:'.length));
  const id = tab.slice('plugin:'.length);
  if (id === 'canvas') return !canvasNavigation;
  if (isRetiredPanel(id)) return true;
  const contribution = plugins[id]?.manifest.contributes?.tab;
  // Wait for registration before classifying community plugins, including full-layout left-nav views.
  return !!contribution && contribution.layout !== 'full';
}
