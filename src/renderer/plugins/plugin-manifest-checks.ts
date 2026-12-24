/** What a discovered plugin's manifest decides before it may run: its version, its id and its canvas widgets. */
import type { PluginManifest, PluginSource } from '../../shared/plugin-types';
import { preRegisterFromManifest } from './canvas-widget-registry';
import { pluginIdConflict, usePluginStore } from './plugin-store';
import { rendererLog } from './renderer-logger';

/**
 * The `engine.api` an incompatible manifest declares, kept on its registry
 * entry so Settings and the removed-API notice can name the version (0 if none).
 */
export function declaredApiVersion(rawManifest: unknown): number {
  const engine = (rawManifest as { engine?: { api?: unknown } } | null)?.engine;
  return typeof engine?.api === 'number' ? engine.api : 0;
}

/**
 * True, with a warning logged, when a discovered plugin's id already belongs to
 * a built-in plugin or another folder. The plugin that has the id is left alone.
 */
export function skipForIdConflict(pluginId: string, source: PluginSource, pluginPath: string): boolean {
  const conflict = pluginIdConflict(usePluginStore.getState().plugins, pluginId, pluginPath);
  if (!conflict) return false;
  rendererLog('core:plugins', 'warn', `Skipping plugin at ${pluginPath}: ${conflict}`, {
    meta: { pluginId, pluginPath, source },
  });
  return true;
}

/** The registry entry an incompatible plugin gets, so it appears in Settings. */
export function incompatibleManifest(id: string, rawManifest: unknown): PluginManifest {
  const raw = rawManifest as Record<string, unknown> | null;
  return {
    id,
    name: raw?.name as string || 'Unknown Plugin',
    version: raw?.version as string || '0.0.0',
    engine: { api: declaredApiVersion(rawManifest) },
    scope: 'project',
  };
}

/** Registers a manifest's canvas widgets, so they appear in the context menu before activation. */
export function preRegisterCanvasWidgets(manifest: PluginManifest): void {
  for (const widget of manifest.contributes?.canvasWidgets ?? []) preRegisterFromManifest(manifest.id, widget);
}
