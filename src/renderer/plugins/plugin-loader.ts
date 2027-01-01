import { initializeMarketplaceHostBridge } from './marketplace-host-bridge';
import type { PluginManifest } from '../../shared/plugin-types';
import { pluginIdConflict, usePluginStore } from './plugin-store';
import { readDisabledBuiltins, readSystemValue, saveAppEnabled } from './system-storage';
import { _resetAcceptedPermissions, recordPluginsAlreadyOn } from './accepted-permissions';
import { validateManifest } from '../../shared/manifest-validator';
import { getBuiltinPlugins, getDefaultEnabledIds } from './builtin';
import { rendererLog } from './renderer-logger';
import { tel } from '../telemetry';
import { RETIRED_EXPERIMENTAL_FLAGS, stripRetiredPluginIds } from './retired-plugins';
import { incompatibleManifest, preRegisterCanvasWidgets, skipForIdConflict } from './plugin-manifest-checks';
import { activeContexts, runsInApp, startsUnderWay } from './plugin-starts';
import { holdForApproval } from './plugin-approval';
import { _resetActivationRetries, activatePlugin } from './plugin-activation';

export { getBuiltinProjectPluginIds, handleProjectSwitch, startPlugin } from './plugin-scopes';
export { answerByTurningOn, approvePluginPermissions, rejectPluginPermissions } from './plugin-permission-answers';
export { hotReloadPlugin } from './plugin-hot-reload';
export { refreshCommunityPlugins } from './plugin-refresh';
export type { RefreshResult } from './plugin-refresh';

export { deactivatePlugin, stopPlugin } from './plugin-stop';
export { ACTIVATION_RETRY_BASE_MS, ACTIVATION_RETRY_MAX_MS, MAX_ACTIVATION_ATTEMPTS, _resetActivationRetries, activatePlugin, activationRetryDelay, classifyActivation, retryPluginActivation } from './plugin-activation';

export { PluginEffectFenceError } from './plugin-effect-fence';
export type { PluginEffectFence } from './plugin-effect-fence';
export { PLUGIN_ACTIVATE_TIMEOUT_MS, PLUGIN_DEACTIVATE_TIMEOUT_MS, PLUGIN_IPC_TIMEOUT_MS, PluginActivationTimeoutError, withTimeout } from './plugin-timeouts';
export { getActiveContext } from './plugin-starts';

// ── Plugin system ready gate ─────────────────────────────────────────
// Resolves when initializePluginSystem() completes (including safe mode).
// Consumers (e.g. project switch in App.tsx) should await this before
// attempting to activate project-scoped plugins.
let _pluginSystemReadyResolve: () => void;
export let pluginSystemReady: Promise<void> = new Promise<void>((resolve) => {
  _pluginSystemReadyResolve = resolve;
});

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

export async function initializePluginSystem(onActivationSettled?: (owner: string) => Promise<void>): Promise<void> {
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
      // process at startup — no IPC registration needed. Production built-in
      // modules load lazily on first activation; tests may supply them eagerly.
      if (mod) store.setPluginModule(manifest.id, mod);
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
        tel.exception(err, { handled: true });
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
    } catch { // telemetry-exempt: no saved config; the auto-enabled builtins remain.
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
        } catch { /* telemetry-exempt: best-effort cleanup of stale experimental flags. */ }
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
      if (onActivationSettled) await onActivationSettled(pluginId);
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
    tel.exception(err, { handled: true });
    rendererLog('core:plugins', 'error', 'Plugin system initialization failed', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  } finally {
    _pluginSystemReadyResolve();
  }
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
