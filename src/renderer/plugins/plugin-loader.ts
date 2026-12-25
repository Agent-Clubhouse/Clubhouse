import { initializeMarketplaceHostBridge } from './marketplace-host-bridge';
import type { PluginManifest } from '../../shared/plugin-types';
import { pluginIdConflict, usePluginStore } from './plugin-store';
import { readDisabledBuiltins, readSystemValue, saveAppEnabled } from './system-storage';
import {
  _resetAcceptedPermissions, acceptPermissions, declinePermissions, forgetDecline, hasAnswer, permissionsToApprove, recordPluginsAlreadyOn,
} from './accepted-permissions';
import type { OpenProject } from './open-project';
import { validateManifest } from './manifest-validator';
import { isSameManifest } from '../../shared/manifest-validator';
import { forgetPermissionViolations } from './plugin-api-shared';
import { getBuiltinPlugins, getDefaultEnabledIds } from './builtin';
import { rendererLog } from './renderer-logger';
import { RETIRED_EXPERIMENTAL_FLAGS, stripRetiredPluginIds } from './retired-plugins';
import { checkPluginEffect, type PluginEffectFence, PluginEffectFenceError } from './plugin-effect-fence';
import { declaredApiVersion, incompatibleManifest, preRegisterCanvasWidgets, skipForIdConflict } from './plugin-manifest-checks';
import { registerPackThemes, unregisterPackThemes } from './plugin-pack-themes';
import { activeContextKeys, activeContexts, inOpenProject, isStillOpen, liveStarts, runsInApp, runsInProjects, startsUnderWay } from './plugin-starts';
import { clearActivationFailure, deactivatePlugin, stopPlugin } from './plugin-stop';
import { holdForApproval, PERMISSIONS_DECLINED } from './plugin-approval';
import { _resetActivationRetries, activatePlugin } from './plugin-activation';

export { deactivatePlugin, stopPlugin } from './plugin-stop';
export { ACTIVATION_RETRY_BASE_MS, ACTIVATION_RETRY_MAX_MS, MAX_ACTIVATION_ATTEMPTS, _resetActivationRetries, activatePlugin, activationRetryDelay, classifyActivation, retryPluginActivation } from './plugin-activation';

export { PluginEffectFenceError } from './plugin-effect-fence';
export type { PluginEffectFence } from './plugin-effect-fence';
export { PLUGIN_ACTIVATE_TIMEOUT_MS, PLUGIN_DEACTIVATE_TIMEOUT_MS, PLUGIN_IPC_TIMEOUT_MS, PluginActivationTimeoutError, withTimeout } from './plugin-timeouts';
export { getActiveContext } from './plugin-starts';

/**
 * The person is turning a plugin on. For a local plugin they never answered
 * for, that accepts the permissions it asks for. Any other plugin asks first,
 * including one whose permissions they turned down before. That it was asked
 * is saved, so a later first start doesn't count it as already accepted.
 */
export async function answerByTurningOn(pluginId: string): Promise<void> {
  forgetPermissionViolations(pluginId);
  const entry = usePluginStore.getState().plugins[pluginId];
  if (!entry || entry.source === 'builtin' || entry.status === 'incompatible') return;
  if (await hasAnswer(pluginId)) {
    await forgetDecline(pluginId);
  } else if (entry.source === 'community') {
    await acceptPermissions(pluginId, entry.manifest.permissions ?? []);
    if (entry.status === 'pending-approval') {
      usePluginStore.getState().setPendingPermissions(pluginId, undefined);
      usePluginStore.getState().setPluginStatus(pluginId, 'registered');
    }
  } else {
    await acceptPermissions(pluginId, []);
  }
  await holdForApproval(pluginId);
}

// ── Plugin system ready gate ─────────────────────────────────────────
// Resolves when initializePluginSystem() completes (including safe mode).
// Consumers (e.g. project switch in App.tsx) should await this before
// attempting to activate project-scoped plugins.
let _pluginSystemReadyResolve: () => void;
export let pluginSystemReady: Promise<void> = new Promise<void>((resolve) => {
  _pluginSystemReadyResolve = resolve;
});

/**
 * Returns IDs of built-in plugins eligible for project-level activation.
 * Includes ALL project/dual-scoped builtins — the app-first gate in
 * handleProjectSwitch() controls actual activation via appEnabled.
 */
export function getBuiltinProjectPluginIds(): string[] {
  return getBuiltinPlugins()
    .filter(({ manifest }) => runsInProjects(manifest))
    .map(({ manifest }) => manifest.id);
}

/** What `read` gives, or `fallback` when it fails. */
async function readOr<T>(fallback: T, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    // telemetry-exempt: a setting that can't be read keeps its default.
    return fallback;
  }
}

/** The manifests on disk of the external plugins among `enabledIds`; the first folder with an id has it. */
async function externalPluginsOn(enabledIds: string[]): Promise<PluginManifest[]> {
  const { plugins } = usePluginStore.getState();
  if (enabledIds.every((id) => plugins[id]?.source === 'builtin')) return [];
  const found = new Map<string, PluginManifest>();
  for (const { manifest: raw, pluginPath } of await window.clubhouse.plugin.discoverCommunity()) {
    const { valid, manifest } = validateManifest(raw);
    if (!valid || !manifest || found.has(manifest.id) || !enabledIds.includes(manifest.id)) continue;
    if (!pluginIdConflict(plugins, manifest.id, pluginPath)) found.set(manifest.id, manifest);
  }
  return [...found.values()];
}

export async function initializePluginSystem(): Promise<void> {
  initializeMarketplaceHostBridge();
  const store = usePluginStore.getState();

  // Main decides safe mode at startup (crash-loop dialog or --safe-mode).
  if (await window.clubhouse.plugin.isSafeModeActive()) {
    store.setSafeModeActive(true);
    rendererLog('core:plugins', 'warn', 'Safe mode active — no plugins will be loaded');
    _pluginSystemReadyResolve();
    return;
  }

  rendererLog('core:plugins', 'info', 'Initializing plugin system');

  try {
    // Saved experimental flags, for the cleanup of old ones below
    const experimentalFlags = await readOr<Record<string, boolean>>({}, () => window.clubhouse.app.getExperimentalSettings());

    // Register built-in plugins
    const builtins = getBuiltinPlugins();
    const defaults = getDefaultEnabledIds();
    const turnedOff = await readOr<ReadonlySet<unknown>>(new Set(), readDisabledBuiltins);
    for (const { manifest, module: mod } of builtins) {
      store.registerPlugin(manifest, 'builtin', '', 'registered');
      // Built-in manifests are loaded by initializeTrustedManifests in the main
      // process at startup — no IPC registration needed.
      store.setPluginModule(manifest.id, mod);
      // Only auto-enable default plugins at app level (app-level acts as availability gate for all scopes),
      // and leave the ones the person turned off as they are
      if (defaults.has(manifest.id) && !turnedOff.has(manifest.id)) {
        store.enableApp(manifest.id);
      }
    }

    const externalEnabled = await readOr(false, async () => await readSystemValue('external-plugins-enabled') === true);
    store.setExternalPluginsEnabled(externalEnabled);
    store.setShowBetaPlugins(await readOr(false, async () => (await window.clubhouse.marketplace.getMarketplaceSettings())?.showBetaPlugins === true));

    // Discover community plugins (only when external plugins are enabled)
    if (externalEnabled) {
      try {
        const communityPlugins = await window.clubhouse.plugin.discoverCommunity();
        for (const { manifest: rawManifest, pluginPath, fromMarketplace } of communityPlugins) {
          const source = fromMarketplace ? 'marketplace' as const : 'community' as const;
          const result = validateManifest(rawManifest);
          if (result.valid && result.manifest) {
            if (skipForIdConflict(result.manifest.id, source, pluginPath)) continue;
            store.registerPlugin(result.manifest, source, pluginPath, 'registered');
            preRegisterCanvasWidgets(result.manifest);
            // Notify main process to load trusted manifest from disk
            window.clubhouse.plugin.refreshManifestFromDisk(result.manifest.id);
            // Log deprecation warnings for plugins on old API versions
            if (result.warnings.length > 0) {
              rendererLog('core:plugins', 'warn', `Plugin "${result.manifest.name}" (${result.manifest.id}): ${result.warnings.join('; ')}`, {
                meta: { pluginId: result.manifest.id, warnings: result.warnings },
              });
            }
          } else {
            rendererLog('core:plugins', 'warn', `Community plugin incompatible: ${pluginPath}`, {
              meta: { pluginPath, errors: result.errors },
            });
            // Register as incompatible so it appears in settings
            const derivedId = (rawManifest as Record<string, unknown>)?.id as string || pluginPath.replace(/\/+$/, '').split('/').pop() || '';
            if (!derivedId) {
              rendererLog('core:plugins', 'warn', `Skipping plugin with empty ID: ${pluginPath}`, { meta: { pluginPath } });
              continue;
            }
            if (skipForIdConflict(derivedId, source, pluginPath)) continue;
            store.registerPlugin(incompatibleManifest(derivedId, rawManifest), source, pluginPath, 'incompatible', result.errors.join('; '));
          }
        }
      } catch (err) {
        rendererLog('core:plugins', 'error', 'Community plugin discovery failed', {
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }

    // Load persisted enabled lists
    // App-level config — merge with auto-enabled builtins so new builtins are always included
    let enabledListRead = false;
    try {
      const appConfig = await readSystemValue('app-enabled') as string[] | undefined;
      enabledListRead = true;
      if (Array.isArray(appConfig)) {
        // Drop removed built-ins (e.g. the Hub) so they don't linger as dead IDs.
        const { ids: persisted, changed } = stripRetiredPluginIds(
          appConfig,
          (id) => id in usePluginStore.getState().plugins,
        );
        // Merge: persisted list + any auto-enabled builtins not already present
        const currentAppEnabled = usePluginStore.getState().appEnabled;
        const merged = [...new Set([...persisted, ...currentAppEnabled])];
        store.loadAppPluginConfig(merged);
        if (changed) {
          await saveAppEnabled();
          rendererLog('core:plugins', 'info', 'Removed retired built-in plugins from app-enabled list');
        }
      }
    } catch {
      // No saved config — auto-enabled builtins remain
    }

    // Clean up stale experimental flags in a single pass.
    // - 'canvas': on by default now, like every built-in plugin
    // - 'mcp': the Clubhouse MCP always runs now, with no setting (D69)
    // - retired features (Assistant, Agent Queue, Sessions): removed outright
    // - 'annex', 'clubhouseMcp', 'review': graduated long ago, and nothing reads them
    {
      const staleKeys = ['canvas', 'mcp', 'annex', 'clubhouseMcp', 'review', ...RETIRED_EXPERIMENTAL_FLAGS];
      const keysToRemove = staleKeys.filter((k) => experimentalFlags && k in experimentalFlags);
      if (keysToRemove.length > 0) {
        try {
          const cleaned = { ...experimentalFlags };
          for (const k of keysToRemove) delete cleaned[k];
          await window.clubhouse.app.saveExperimentalSettings(cleaned);
          for (const k of keysToRemove) {
            rendererLog('core:plugins', 'info', `Cleared stale '${k}' experimental flag`);
          }
        } catch { /* best effort */ }
      }
    }

    // Activate app-scoped and dual-scoped plugins that are in appEnabled.
    // Re-read the store to get the CURRENT state — the `store` reference
    // captured at the top of this function is stale after all the
    // registerPlugin / loadAppPluginConfig calls above.
    const currentState = usePluginStore.getState();
    const appEnabled = currentState.appEnabled;

    // Pre-register canvas widgets from enabled built-in plugin manifests so
    // they appear in the context menu immediately — before project-scoped
    // plugins have been activated via handleProjectSwitch().
    // Only pre-register for plugins that are actually in appEnabled.
    const appEnabledSet = new Set(appEnabled);
    for (const { manifest } of builtins) {
      if (appEnabledSet.has(manifest.id)) preRegisterCanvasWidgets(manifest);
    }

    // Settle permissions before anything starts. Also read when external plugins
    // are off, so turning them on later doesn't ask about what they already had.
    // Without the list of plugins that are on, that waits for the next start.
    if (enabledListRead) await recordPluginsAlreadyOn(() => externalPluginsOn(appEnabled));
    for (const pluginId of appEnabled) await holdForApproval(pluginId);

    // Activate plugins — write startup marker after manifest pre-registration
    // succeeds (above) but before activation, so a crash during init triggers
    // safe mode on the next launch without false-positives from invalid manifests.
    await window.clubhouse.plugin.startupMarkerWrite(appEnabled);

    for (const pluginId of appEnabled) {
      const entry = currentState.plugins[pluginId];
      if (entry && runsInApp(entry.manifest)) await activatePlugin(pluginId);
    }

    // Clear startup marker after successful init
    await window.clubhouse.plugin.startupMarkerClear();

    const state = usePluginStore.getState();
    const pluginCount = Object.keys(state.plugins).length;
    const activeCount = Object.values(state.plugins).filter((p) => p.status === 'activated').length;
    rendererLog('core:plugins', 'info', 'Plugin system initialized', {
      meta: { pluginCount, activeCount, appEnabled: state.appEnabled },
    });
  } catch (err) {
    rendererLog('core:plugins', 'error', 'Plugin system initialization failed', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  } finally {
    _pluginSystemReadyResolve();
  }
}

/** Runs `start` for the app and for each of `projects` (id and path), as the plugin's scope allows. A plugin that is off there doesn't start. */
async function startInScope(
  pluginId: string,
  projects: Iterable<[string, string | undefined]>,
  start: (projectId?: string, projectPath?: string) => Promise<void>,
): Promise<void> {
  const manifest = usePluginStore.getState().plugins[pluginId]?.manifest;
  if (!manifest) return;
  if (runsInApp(manifest)) await start();
  if (!runsInProjects(manifest)) return;
  for (const [projectId, projectPath] of projects) {
    if (isStillOpen(projectId)) await start(projectId, projectPath);
  }
}

/**
 * Starts a plugin that was just turned on or approved, app-wide and in the open
 * project, where it is on. Other projects start it when they are opened.
 */
export function startPlugin(pluginId: string, open?: OpenProject): Promise<void> {
  return startInScope(pluginId, inOpenProject(open), (projectId, projectPath) => activatePlugin(pluginId, projectId, projectPath));
}

export async function handleProjectSwitch(
  oldProjectId: string | null,
  newProjectId: string,
  newProjectPath: string,
): Promise<void> {
  const store = usePluginStore.getState();

  // Deactivate project-scoped and dual-scoped plugins for the old project
  if (oldProjectId) {
    const oldEnabled = store.projectEnabled[oldProjectId] || [];
    for (const pluginId of oldEnabled) {
      const entry = store.plugins[pluginId];
      if (entry && runsInProjects(entry.manifest)) await deactivatePlugin(pluginId, oldProjectId);
    }
  }

  // Activate project-scoped and dual-scoped plugins for the new project.
  // One that is off in the app doesn't start (app-first gate).
  const newEnabled = store.projectEnabled[newProjectId] || [];
  for (const pluginId of newEnabled) {
    const entry = store.plugins[pluginId];
    if (entry && runsInProjects(entry.manifest)) await activatePlugin(pluginId, newProjectId, newProjectPath);
  }
}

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

/**
 * Approve the elevated/dangerous permissions a plugin waits for. This is
 * remembered and clears the pending-approval state. A plugin that is on then
 * starts: app-wide, and in the open project; other projects start it when they
 * are opened. One that is off stays off.
 *
 * `listed` is what the person saw. Nothing is approved when the plugin asks for
 * something else by now; its row shows the new list.
 */
export async function approvePluginPermissions(pluginId: string, opts?: OpenProject & { listed?: readonly string[] }): Promise<void> {
  const entry = usePluginStore.getState().plugins[pluginId];

  if (!entry || entry.status !== 'pending-approval') {
    rendererLog('core:plugins', 'warn', `Cannot approve permissions for ${pluginId}: not pending`);
    return;
  }
  const pending = entry.pendingPermissions ?? [];
  if (opts?.listed && (opts.listed.length !== pending.length || pending.some((p) => !opts.listed!.includes(p)))) {
    rendererLog('core:plugins', 'warn', `Not approving permissions for ${pluginId}: it asks for something else now`);
    return;
  }

  await acceptPermissions(pluginId, entry.manifest.permissions ?? []);

  // The plugin may have changed, or been answered for, while that was saved.
  const now = usePluginStore.getState().plugins[pluginId];
  if (now?.status !== 'pending-approval' || await holdForApproval(pluginId)) return;
  const store = usePluginStore.getState();
  store.setPendingPermissions(pluginId, undefined);
  store.setPluginStatus(pluginId, 'registered');

  rendererLog('core:plugins', 'info', `Permissions approved for ${pluginId}`);

  await startPlugin(pluginId, opts);
}

/**
 * Reject the elevated/dangerous permissions a plugin waits for. This is
 * remembered and disables the plugin.
 */
export function rejectPluginPermissions(pluginId: string): void {
  const store = usePluginStore.getState();
  const entry = store.plugins[pluginId];

  if (!entry || entry.status !== 'pending-approval') return;

  store.setPendingPermissions(pluginId, undefined);
  store.setPluginStatus(pluginId, 'disabled', PERMISSIONS_DECLINED);
  void declinePermissions(pluginId, entry.pendingPermissions ?? []);

  rendererLog('core:plugins', 'info', `Permissions rejected for ${pluginId}, plugin disabled`);
}

export interface RefreshResult {
  /** Plugin IDs that were newly discovered. */
  discovered: string[];
  /** Plugin IDs that were re-registered with an updated manifest. */
  refreshed: string[];
  /** Plugin IDs that were activated (were enabled but not active). */
  activated: string[];
  /** Plugin IDs whose API version is no longer supported. */
  incompatible: string[];
  /** Plugin IDs that were running and could not be reloaded; they are now stopped. */
  failed?: string[];
}

/**
 * Refresh ALL community plugins from disk — not just new ones.
 *
 * Re-discovers every community plugin, updates manifests for already-
 * registered plugins, and activates any that are in the enabled list
 * but not currently active (e.g. after an app update or failed init).
 *
 * When called with an `activeProject` context (Mission 69), also
 * activates project-scoped plugins for that project. Without the
 * context, project-scope plugins are only registered — they won't
 * activate until the user navigates away from and back to the project.
 *
 * Plugins whose API version is no longer supported are flagged as
 * incompatible with an explicit error message rather than silently
 * dropped.
 *
 * With `reloadActive`, running local (sideloaded) plugins are also restarted so
 * their code is imported again (#1679). Only the "Reload Local Plugins" button
 * asks for this; the other callers must not restart anything.
 */
export async function refreshCommunityPlugins(opts?: {
  activeProjectId?: string;
  activeProjectPath?: string;
  reloadActive?: boolean;
}): Promise<RefreshResult> {
  const store = usePluginStore.getState();
  const result: RefreshResult = { discovered: [], refreshed: [], activated: [], incompatible: [] };

  if (!store.externalPluginsEnabled) return result;

  const communityPlugins = await window.clubhouse.plugin.discoverCommunity();
  const foundPaths = new Set(communityPlugins.map((p: { pluginPath: string }) => p.pluginPath));

  for (const { manifest: rawManifest, pluginPath, fromMarketplace } of communityPlugins) {
    const id = (rawManifest as Record<string, unknown>)?.id as string | undefined;
    if (!id) continue;

    // A renamed folder: the one that registered this id is gone, so this one takes over.
    const owner = usePluginStore.getState().plugins[id];
    if (owner && owner.source !== 'builtin' && !foundPaths.has(owner.pluginPath)) {
      await releaseMissingPlugin(id, owner.pluginPath);
    }

    const source = fromMarketplace ? 'marketplace' as const : 'community' as const;
    if (skipForIdConflict(id, source, pluginPath)) continue;
    const validation = validateManifest(rawManifest);
    const existing = store.plugins[id];

    // Runs before the manifest is re-registered below: hotReloadPlugin reads the
    // new one from disk itself and checks it against the one registered now.
    // Packs have no code to import.
    if (opts?.reloadActive && source === 'community' && existing?.source === 'community'
      && existing.manifest.kind !== 'pack' && activeContextKeys(id).length > 0) {
      try {
        await hotReloadPlugin(id, undefined, { restoreActiveOnly: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        rendererLog('core:plugins', 'error', `Failed to reload plugin "${id}"`, {
          meta: { pluginId: id, error: message },
        });
        usePluginStore.getState().setPluginStatus(id, 'errored', `Reload failed: ${message}`);
      }
      const status = usePluginStore.getState().plugins[id]?.status;
      if (status === 'errored') {
        (result.failed ??= []).push(id);
        continue;
      }
      if (status === 'pending-approval') {
        result.refreshed.push(id);
        continue;
      }
    }

    if (validation.valid && validation.manifest) {
      // A running plugin that now asks for more stops until that is approved.
      const asksForMore = (await permissionsToApprove(validation.manifest)).length > 0;
      if (asksForMore) await stopPlugin(id);

      // Preserve activated status for plugins that are already running
      const isActive = usePluginStore.getState().plugins[id]?.status === 'activated';
      store.registerPlugin(validation.manifest, source, pluginPath, isActive ? 'activated' : 'registered');
      window.clubhouse.plugin.refreshManifestFromDisk(validation.manifest.id);

      if (existing) {
        result.refreshed.push(id);
      } else {
        result.discovered.push(id);
        rendererLog('core:plugins', 'info', `Discovered new plugin: ${id}`, {
          meta: { pluginPath, source },
        });
      }

      if (asksForMore && usePluginStore.getState().appEnabled.includes(id) && await holdForApproval(id)) continue;

      // For already-active pack plugins, re-register themes so the
      // theme registry reflects any manifest changes (new colors, added/
      // removed themes).  The registry is separate from the store, so
      // just preserving the 'activated' status above is not enough.
      if (isActive && validation.manifest.kind === 'pack') {
        // Register over the existing entries, then drop only the themes the new
        // manifest removed. Unregistering first would leave the active theme
        // missing for a moment and the theme store would fall back (#2096).
        const nextThemes = validation.manifest.contributes?.themes ?? [];
        registerPackThemes(id, nextThemes);
        const nextIds = new Set(nextThemes.map((t) => t.id));
        const removed = (existing?.manifest.contributes?.themes ?? []).filter((t) => !nextIds.has(t.id));
        unregisterPackThemes(id, removed);
      }

      // Activate if the plugin is in app-enabled but not yet active
      if (!isActive && runsInApp(validation.manifest) && usePluginStore.getState().appEnabled.includes(id)) {
        await activatePlugin(id);
        if (usePluginStore.getState().plugins[id]?.status === 'activated') result.activated.push(id);
      }

      // Mission 69: When called with an active project context, also
      // activate project-scoped (and dual-scoped) plugins at project
      // level if the user has them enabled for that project. Without
      // this, after toggling the external master flag from off→on and
      // running "Reload Local Plugins", project-scope plugins remain
      // dormant until the user navigates away and back to the project.
      if (opts?.activeProjectId && runsInProjects(validation.manifest)) {
        const fresh = usePluginStore.getState();
        const projectKey = `${id}:${opts.activeProjectId}`;
        if (fresh.appEnabled.includes(id) && fresh.projectEnabled[opts.activeProjectId]?.includes(id) && isStillOpen(opts.activeProjectId) && !activeContexts.has(projectKey)) {
          await activatePlugin(id, opts.activeProjectId, opts.activeProjectPath);
          if (activeContexts.has(projectKey) && !result.activated.includes(id)) {
            result.activated.push(id);
          }
        }
      }
    } else {
      // Plugin is incompatible — register with error details
      store.registerPlugin(incompatibleManifest(id, rawManifest), source, pluginPath, 'incompatible', validation.errors.join('; '));
      result.incompatible.push(id);

      if (existing && existing.status !== 'incompatible') {
        // Plugin was previously working — this is a newly broken plugin
        rendererLog('core:plugins', 'warn', `Plugin "${id}" is now incompatible`, {
          meta: { pluginId: id, pluginPath, errors: validation.errors },
        });
      }
    }
  }

  if (result.discovered.length || result.activated.length || result.incompatible.length || result.failed) {
    rendererLog('core:plugins', 'info', 'Community plugins refreshed', {
      meta: { ...result },
    });
  }

  return result;
}

/** Stop a plugin whose folder is gone and free its id. Where it is enabled is kept. */
async function releaseMissingPlugin(pluginId: string, pluginPath: string): Promise<void> {
  rendererLog('core:plugins', 'info', `Releasing plugin "${pluginId}": its folder is gone`, { meta: { pluginId, pluginPath } });
  await stopPlugin(pluginId);
  usePluginStore.getState().releasePlugin(pluginId);
}

/** @internal — only for tests */
export function _resetActiveContexts(): void {
  activeContexts.clear();
  startsUnderWay.clear();
  _resetAcceptedPermissions();
  _resetActivationRetries();
}

/** @internal — only for tests */
export function _resetPluginSystemReady(): void {
  pluginSystemReady = new Promise<void>((resolve) => {
    _pluginSystemReadyResolve = resolve;
  });
}
