/** Replacing a running plugin with a changed copy of itself. */
import { isSameManifest } from '../../shared/manifest-validator';
import { validateManifest } from './manifest-validator';
import type { OpenProject } from './open-project';
import { activatePlugin } from './plugin-activation';
import { holdForApproval } from './plugin-approval';
import { checkPluginEffect, type PluginEffectFence, PluginEffectFenceError } from './plugin-effect-fence';
import { declaredApiVersion } from './plugin-manifest-checks';
import { startInScope } from './plugin-scopes';
import { activeContextKeys, activeContexts, inOpenProject, isStillOpen, liveStarts } from './plugin-starts';
import { clearActivationFailure, stopPlugin } from './plugin-stop';
import { usePluginStore } from './plugin-store';
import { rendererLog } from './renderer-logger';

/**
 * Hot-reload a community plugin after its files have been updated on disk.
 * This tears down the running plugin instance (all contexts), re-reads the
 * manifest, clears the cached module, and re-activates the plugin where it is
 * on: app-wide, in the projects it was running in, and in the open project.
 * Other projects start it when they are opened, also one that was running if
 * another was opened meanwhile. App/project enabled state and
 * plugin settings are preserved across the reload.
 *
 * Built-in plugins cannot be hot-reloaded.
 *
 * With `restoreActiveOnly`, only the contexts running now come back. If one of
 * them fails, the whole plugin is left stopped and `errored`, without throwing.
 */
export async function hotReloadPlugin(
  pluginId: string,
  fence?: PluginEffectFence,
  opts?: OpenProject & { restoreActiveOnly?: boolean },
): Promise<void> {
  await checkPluginEffect(fence);
  const store = usePluginStore.getState();
  const entry = store.plugins[pluginId];

  if (!entry) {
    rendererLog('core:plugins', 'error', `Cannot hot-reload unknown plugin: ${pluginId}`);
    return;
  }

  if (entry.source === 'builtin') {
    rendererLog('core:plugins', 'warn', `Cannot hot-reload built-in plugin: ${pluginId}`);
    return;
  }

  rendererLog('core:plugins', 'info', `Hot-reloading plugin: ${pluginId}`);

  // 1. Remember which contexts are running, with their project paths
  const wasActive = activeContextKeys(pluginId).map((key) => {
    const { projectId, projectPath } = activeContexts.get(key)!;
    return { projectId, projectPath };
  });

  // 2. Stop them, and the starts under way
  await stopPlugin(pluginId, fence);

  // If the plugin had no active contexts, ensure module cleanup
  if (wasActive.length === 0) {
    await checkPluginEffect(fence);
    store.removePluginModule(pluginId);
  }

  // 3. Re-read manifest from disk (with retry for in-flight file writes)
  let discovered: { manifest: unknown; pluginPath: string; fromMarketplace: boolean } | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    await checkPluginEffect(fence);
    const communityPlugins = await window.clubhouse.plugin.discoverCommunity().catch(async (err: unknown) => {
      // It is stopped by now, so its row says why.
      const error = `Could not read the plugins folder: ${err instanceof Error ? err.message : String(err)}. Restart Clubhouse to try again.`;
      // Here and below: a start may have come while the folder was read. Stopped first, so the row keeps the reason.
      await stopPlugin(pluginId, fence);
      await checkPluginEffect(fence);
      usePluginStore.getState().setPluginStatus(pluginId, 'errored', error);
      throw new Error(error);
    });
    await checkPluginEffect(fence);
    discovered = communityPlugins.find(
      (p: { pluginPath: string }) => p.pluginPath === entry.pluginPath
    );
    if (discovered) break;
    // Brief pause before retry in case files are still being written
    if (attempt === 0) {
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  if (!discovered) {
    rendererLog('core:plugins', 'error', `Plugin ${pluginId} no longer found at ${entry.pluginPath}`);
    await stopPlugin(pluginId, fence);
    await checkPluginEffect(fence);
    store.setPluginStatus(pluginId, 'errored', 'Plugin files not found after update');
    return;
  }

  const validation = validateManifest(discovered.manifest);
  if (!validation.valid || !validation.manifest) {
    rendererLog('core:plugins', 'error', `Updated plugin ${pluginId} has invalid manifest`, {
      meta: { errors: validation.errors },
    });
    // Keep the refused update's API version on the entry, so Settings and the
    // removed-API notice name the version that was refused, not the old one.
    await stopPlugin(pluginId, fence);
    await checkPluginEffect(fence);
    store.registerPlugin(
      { ...entry.manifest, engine: { ...entry.manifest.engine, api: declaredApiVersion(discovered.manifest) } },
      entry.source, entry.pluginPath, 'incompatible', validation.errors.join('; '),
    );
    return;
  }

  // The plugin keeps its id across an update; a different id is a different plugin.
  if (validation.manifest.id !== pluginId) {
    const error = `Updated manifest has id "${validation.manifest.id}", expected "${pluginId}"`;
    rendererLog('core:plugins', 'error', `Cannot reload plugin ${pluginId}: ${error}`, { meta: { pluginId } });
    await stopPlugin(pluginId, fence);
    await checkPluginEffect(fence);
    store.registerPlugin(entry.manifest, entry.source, entry.pluginPath, 'incompatible', error);
    return;
  }

  // 4. Re-register with updated manifest. A marketplace update can replace a
  //    local plugin, so where it came from is read again too.
  await checkPluginEffect(fence);
  // A start that came while the folder was read runs the old version: it stops, and starts again below.
  for (const { projectId, projectPath } of liveStarts(pluginId)) wasActive.push({ projectId, projectPath });
  store.registerPlugin(validation.manifest, discovered.fromMarketplace ? 'marketplace' : 'community', entry.pluginPath, 'registered');
  await stopPlugin(pluginId, fence);

  // 5. Elevated/dangerous permissions (including 'storage', #4939 / #1682) that
  //    aren't accepted yet require user approval before re-activation.
  if (await holdForApproval(pluginId, fence)) {
    // A remote refresh never admits or approves escalated permissions. Local approval controls own the next step.
    if (!fence) await window.clubhouse.plugin.refreshManifestFromDisk(pluginId);
    return;
  }

  // Refresh trusted manifest from disk (main process re-reads it)
  await checkPluginEffect(fence);
  if (fence) {
    if (!fence.refreshManifest) throw new PluginEffectFenceError();
    const inMain = await fence.refreshManifest();
    if (inMain && !isSameManifest(inMain, validation.manifest)) throw new PluginEffectFenceError();
  } else await window.clubhouse.plugin.refreshManifestFromDisk(pluginId);
  await checkPluginEffect(fence);

  if (opts?.restoreActiveOnly) {
    for (const { projectId, projectPath } of wasActive) {
      // The new manifest may no longer have this scope.
      if (validation.manifest.scope === (projectId ? 'app' : 'project')) continue;
      if (projectId && !isStillOpen(projectId)) continue;
      await activatePlugin(pluginId, projectId, projectPath, fence);
      const after = usePluginStore.getState().plugins[pluginId];
      if (after?.status !== 'errored') continue;
      // Also cancels the retry for each context, so none comes back on its own.
      await stopPlugin(pluginId, fence);
      store.removePluginModule(pluginId);
      store.setPluginStatus(pluginId, 'errored', after.error);
      return;
    }
    return;
  }

  // 6. Re-activate app-wide, in the projects it was running in and in the open
  //    one, wherever it is still on. Each project comes with its own path.
  const activationErrors: string[] = [];

  // Helper to attempt activation and track errors
  const tryActivate = async (projectId?: string, projectPath?: string) => {
    await activatePlugin(pluginId, projectId, projectPath, fence);
    const postEntry = usePluginStore.getState().plugins[pluginId];
    if (postEntry?.status === 'errored') {
      const label = projectId ? `project ${projectId}` : 'app';
      activationErrors.push(`${label}: ${postEntry.error || 'unknown error'}`);
      // Reset status so subsequent activations aren't skipped, and drop the
      // backoff state — a hot reload is a fresh start for the attempt budget.
      usePluginStore.getState().setPluginStatus(pluginId, 'registered');
      clearActivationFailure(pluginId, projectId);
    }
  };

  const projects = new Map<string, string | undefined>();
  for (const { projectId, projectPath } of wasActive) if (projectId) projects.set(projectId, projectPath);
  for (const [projectId, projectPath] of inOpenProject(opts)) projects.set(projectId, projectPath);
  await startInScope(pluginId, projects, tryActivate);

  const finalEntry = usePluginStore.getState().plugins[pluginId];

  if (activationErrors.length > 0) {
    rendererLog('core:plugins', 'warn', `Plugin ${pluginId} hot-reloaded with activation errors`, {
      meta: { newVersion: finalEntry?.manifest.version, status: finalEntry?.status, errors: activationErrors },
    });
    throw new Error(`Hot-reload activation failed: ${activationErrors.join('; ')}`);
  }

  rendererLog('core:plugins', 'info', `Plugin ${pluginId} hot-reloaded successfully`, {
    meta: { newVersion: finalEntry?.manifest.version, status: finalEntry?.status },
  });
}
