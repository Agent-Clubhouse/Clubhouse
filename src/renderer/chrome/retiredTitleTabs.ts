import type { PluginRegistryEntry } from '../../shared/plugin-types';

/** Built-ins whose own view was replaced by the Agent Panel, in a project and app-wide. */
const RETIRED_PANELS = new Set(['files', 'git', 'terminal', 'browser']);

/** Only explicit Canvas navigation can reopen a project canvas; saved title tabs cannot. */
export function isRetiredTitleTab(tab: string, plugins: Record<string, PluginRegistryEntry>, canvasNavigation = false): boolean {
  if (!tab.startsWith('plugin:')) return false;
  if (tab.startsWith('plugin:app:')) return RETIRED_PANELS.has(tab.slice('plugin:app:'.length));
  const id = tab.slice('plugin:'.length);
  if (id === 'canvas') return !canvasNavigation;
  if (RETIRED_PANELS.has(id)) return true;
  const contribution = plugins[id]?.manifest.contributes?.tab;
  // Wait for registration before classifying community plugins, including full-layout left-nav views.
  return !!contribution && contribution.layout !== 'full';
}
