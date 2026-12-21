import type { PluginRegistryEntry } from '../../shared/plugin-types';

const RETIRED_BUILTINS = new Set(['files', 'git', 'terminal', 'browser', 'canvas']);

/** Only explicit Canvas navigation can reopen a project canvas; saved title tabs cannot. */
export function isRetiredTitleTab(tab: string, plugins: Record<string, PluginRegistryEntry>, canvasNavigation = false): boolean {
  if (!tab.startsWith('plugin:') || tab.startsWith('plugin:app:')) return false;
  const id = tab.slice('plugin:'.length);
  if (id === 'canvas' && canvasNavigation) return false;
  if (RETIRED_BUILTINS.has(id)) return true;
  const contribution = plugins[id]?.manifest.contributes?.tab;
  // Wait for registration before classifying community plugins, including full-layout left-nav views.
  return !!contribution && contribution.layout !== 'full';
}
