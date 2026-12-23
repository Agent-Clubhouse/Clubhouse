export type ReviewedMarketplaceFence = (() => Promise<void>) & { refreshManifest?: () => Promise<unknown> };
import type { PluginRegistryEntry, PluginManifest } from '../../shared/plugin-types';
import { isSameManifest, validateManifest } from '../../shared/manifest-validator';
export interface ReviewedRefreshDeps {
  state(): { safeModeActive: boolean; externalPluginsEnabled: boolean; plugins: Record<string, PluginRegistryEntry>; appEnabled: string[]; projectEnabled?: Record<string, string[]> };
  discover(): Promise<Array<{ manifest: PluginManifest; pluginPath: string }>>;
  register(manifest: PluginManifest, path: string): void;
  refreshManifest(id: string): Promise<unknown>;
  reload(id: string, fence: ReviewedMarketplaceFence): Promise<void>;
  activate(id: string, fence: ReviewedMarketplaceFence): Promise<void>;
}
/** A marketplace intent can refresh exactly one plugin; it cannot clear any existing human decision. */
export async function refreshReviewedMarketplacePlugin(id: string, version: string, authority: ReviewedMarketplaceFence, deps: ReviewedRefreshDeps): Promise<boolean> {
  const allowed = () => {
    const state = deps.state(); const entry = state.plugins[id];
    return !state.safeModeActive && state.externalPluginsEnabled && entry?.status !== 'pending-approval' && entry?.status !== 'disabled';
  };
  if (!allowed()) return false;
  const enablement = () => { const state = deps.state(); return JSON.stringify([state.appEnabled.includes(id), Object.entries(state.projectEnabled ?? {}).filter(([, ids]) => ids.includes(id)).map(([key]) => key).sort()]); };
  const originalEnablement = enablement();
  const fence = Object.assign(async () => { await authority(); if (!allowed() || enablement() !== originalEnablement) throw new Error('plugin_human_decision_changed'); }, { refreshManifest: authority.refreshManifest });
  await fence();
  const found = (await deps.discover()).find(p => p.manifest.id === id);
  await fence();
  if (!found || found.manifest.version !== version) throw new Error('reviewed_plugin_artifact_changed');
  const checked = validateManifest(found.manifest);
  if (!checked.valid || !checked.manifest) throw new Error('reviewed_plugin_manifest_invalid');
  if (deps.state().plugins[id]) { await deps.reload(id, fence); return true; }
  await fence(); deps.register(checked.manifest, found.pluginPath);
  await fence(); const inMain = await deps.refreshManifest(id); await fence();
  if (inMain && !isSameManifest(inMain, checked.manifest)) throw new Error('reviewed_plugin_artifact_changed');
  if (deps.state().appEnabled.includes(id) && (checked.manifest.scope === 'app' || checked.manifest.scope === 'dual')) await deps.activate(id, fence);
  return true;
}
