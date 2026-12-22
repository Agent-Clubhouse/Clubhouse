import { initializeMarketplaceHostBridge } from './marketplace-host-bridge';
import type { PluginContext, PluginModule, PluginManifest, PluginRegistryEntry, PluginSource, PluginThemeDeclaration } from '../../shared/plugin-types';
import { PERMISSION_RISK_LEVELS } from '../../shared/plugin-types';
import type { ThemeDefinition, ThemeColors, HljsColors, TerminalColors, ThemeFonts, ThemeGradients } from '../../shared/types';
import { pluginIdConflict, usePluginStore } from './plugin-store';
import { validateManifest } from './manifest-validator';
import { createPluginAPI, computeWorkspaceRoot } from './plugin-api-factory';
import { handlePermissionViolation } from './plugin-api-shared';
import { isPluginIsolationEnabled } from './isolation/gate';
import { IsolatedPluginModuleError, pluginFrameHost } from './isolation/frame-host';
import { installIsolatedHostBridge } from './isolation/host-forwarder';
import { pluginHotkeyRegistry } from './plugin-hotkeys';
import { removeStyles } from './plugin-styles';
import { getBuiltinPlugins, getDefaultEnabledIds, type ExperimentalFlags } from './builtin';
import { preRegisterFromManifest } from './canvas-widget-registry';
import { rendererLog } from './renderer-logger';
import { dynamicImportModule } from './dynamic-import';
import { buildPluginModuleUrl } from '../../shared/plugin-protocol-url';
import { registerTheme, unregisterTheme } from '../themes';
import { RETIRED_EXPERIMENTAL_FLAGS, stripRetiredPluginIds } from './retired-plugins';
import { ATTR, isTelemetryEnabled, tel } from '../telemetry';
import type { Classification } from '../telemetry/facade';

export type PluginEffectFence = (() => Promise<void>) & { refreshManifest?: () => Promise<unknown> };
export class PluginEffectFenceError extends Error { constructor() { super('Reviewed plugin authority or artifact changed'); } }
async function checkPluginEffect(fence?: PluginEffectFence) {
  if (!fence) return;
  try { await fence(); } catch { throw new PluginEffectFenceError(); }
}

/**
 * The `engine.api` an incompatible manifest declares, kept on its registry
 * entry so Settings and the removed-API notice can name the version (0 if none).
 */
function declaredApiVersion(rawManifest: unknown): number {
  const engine = (rawManifest as { engine?: { api?: unknown } } | null)?.engine;
  return typeof engine?.api === 'number' ? engine.api : 0;
}

/**
 * True, with a warning logged, when a discovered plugin's id already belongs to
 * a built-in plugin or another folder. The plugin that has the id is left alone.
 */
function skipForIdConflict(pluginId: string, source: PluginSource, pluginPath: string): boolean {
  const conflict = pluginIdConflict(usePluginStore.getState().plugins, pluginId, pluginPath);
  if (!conflict) return false;
  rendererLog('core:plugins', 'warn', `Skipping plugin at ${pluginPath}: ${conflict}`, {
    meta: { pluginId, pluginPath, source },
  });
  return true;
}

const activeContexts = new Map<string, PluginContext>();

// Host-state forwarding for isolated plugins (#4939 step 6). Installs on the
// first isolated activation only, so nothing runs while isolation is off.
pluginFrameHost.setOnFirstUse(() => installIsolatedHostBridge(pluginFrameHost));

/** Clean up host-side context tracking when the main watchdog retires an isolated frame. */
function cleanupRetiredIsolatedContext(contextKey: string, pluginId: string): void {
  cleanupRetiredIsolatedSubscriptions(contextKey, pluginId);
  // As in deactivatePlugin: once no context remains, drop the plugin's hotkeys,
  // including manifest default bindings that point at the retired frame.
  const hasRemainingContexts = [...activeContexts.keys()].some(
    (key) => key === pluginId || key.startsWith(`${pluginId}:`),
  );
  if (!hasRemainingContexts) pluginHotkeyRegistry.clearPlugin(pluginId);
}

function cleanupRetiredIsolatedSubscriptions(contextKey: string, pluginId: string): void {
  const ctx = activeContexts.get(contextKey);
  if (!ctx) return;
  const subs = [...ctx.subscriptions].reverse();
  ctx.subscriptions = [];
  for (const sub of subs) {
    try {
      sub.dispose();
    } catch (err) {
      rendererLog('core:plugins', 'error', `Error disposing subscription for ${pluginId}`, {
        meta: { pluginId, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
  activeContexts.delete(contextKey);
  usePluginStore.getState().bumpContextRevision();
}

// ── Activation timeouts ───────────────────────────────────────────────
// Activation awaits several IPC round-trips into the main process. If the
// main process is busy (e.g. mid app-update) one of those can hang forever,
// which used to leave the plugin — and any canvas widget it provides —
// spinning until a full app restart. Each await is bounded instead.

/** Timeout for a single IPC round-trip during activation. */
export const PLUGIN_IPC_TIMEOUT_MS = 10_000;
/** Timeout for the plugin's own activate() hook. */
export const PLUGIN_ACTIVATE_TIMEOUT_MS = 20_000;

export class PluginActivationTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = 'PluginActivationTimeoutError';
  }
}

/**
 * Bound a promise by `timeoutMs`. The AbortSignal is handed to `work` so
 * abort-aware callees can bail early; IPC calls that ignore it are simply
 * abandoned — the timeout still unblocks activation either way.
 */
export async function withTimeout<T>(
  label: string,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new PluginActivationTimeoutError(label, timeoutMs));
    }, timeoutMs);
  });
  try {
    return await Promise.race([work(controller.signal), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── Activation retry / backoff ────────────────────────────────────────
// A plugin that errors during activation used to be skipped permanently, so
// a transient failure was indistinguishable from a broken plugin and only a
// restart recovered. Failures are now retried with exponential backoff.

/** Max activation attempts (initial attempt + retries) before giving up. */
export const MAX_ACTIVATION_ATTEMPTS = 4;
/** Base delay for exponential backoff between activation retries. */
export const ACTIVATION_RETRY_BASE_MS = 1_000;
/** Upper bound on a single backoff delay. */
export const ACTIVATION_RETRY_MAX_MS = 30_000;

interface ActivationAttempt {
  projectId?: string;
  projectPath?: string;
}

interface ActivationFailure extends ActivationAttempt {
  attempts: number;
  nextEligibleAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Last activation arguments per context key — lets a manual retry re-dispatch. */
const lastActivationAttempt = new Map<string, ActivationAttempt>();
/**
 * Most recent activation arguments per plugin id, regardless of context. A
 * canvas widget knows only the plugin id, so this is how a manual retry
 * recovers the project context of the attempt that failed.
 */
const lastAttemptByPlugin = new Map<string, ActivationAttempt>();
/** Failure bookkeeping per context key. */
const activationFailures = new Map<string, ActivationFailure>();

function activationContextKey(pluginId: string, projectId?: string): string {
  return projectId ? `${pluginId}:${projectId}` : pluginId;
}

/** Backoff delay for the Nth attempt (1-based), capped. */
export function activationRetryDelay(attempts: number): number {
  return Math.min(ACTIVATION_RETRY_BASE_MS * 2 ** (attempts - 1), ACTIVATION_RETRY_MAX_MS);
}

/**
 * Record a failed activation and schedule an automatic retry unless the
 * attempt budget is exhausted.
 */
function recordActivationFailure(pluginId: string, projectId?: string, projectPath?: string): void {
  const key = activationContextKey(pluginId, projectId);
  const prev = activationFailures.get(key);
  if (prev?.timer) clearTimeout(prev.timer);
  const attempts = (prev?.attempts ?? 0) + 1;

  if (attempts >= MAX_ACTIVATION_ATTEMPTS) {
    activationFailures.set(key, { attempts, nextEligibleAt: Infinity, projectId, projectPath });
    rendererLog('core:plugins', 'error', `Giving up on activating "${pluginId}" after ${attempts} attempts`, {
      meta: { pluginId, projectId, attempts },
    });
    return;
  }

  const delay = activationRetryDelay(attempts);
  const timer = setTimeout(() => {
    const record = activationFailures.get(key);
    if (record) record.timer = undefined;
    void activatePlugin(pluginId, projectId, projectPath);
  }, delay);
  // Don't hold the process open for a retry (no-op in the renderer).
  (timer as unknown as { unref?: () => void }).unref?.();

  activationFailures.set(key, {
    attempts,
    nextEligibleAt: Date.now() + delay,
    projectId,
    projectPath,
    timer,
  });
  rendererLog('core:plugins', 'warn', `Scheduling activation retry for "${pluginId}" in ${delay}ms`, {
    meta: { pluginId, projectId, attempts, delay },
  });
}

/** Clear failure bookkeeping after a successful activation. */
function clearActivationFailure(pluginId: string, projectId?: string): void {
  const key = activationContextKey(pluginId, projectId);
  const record = activationFailures.get(key);
  if (record?.timer) clearTimeout(record.timer);
  activationFailures.delete(key);
}

/**
 * User-initiated retry (e.g. from a stuck canvas widget). Clears the backoff
 * state and the errored status so activation can run again immediately.
 * Returns false when there's nothing to retry.
 */
export function retryPluginActivation(pluginId: string, projectId?: string): boolean {
  const store = usePluginStore.getState();
  const entry = store.plugins[pluginId];
  if (!entry) return false;

  // Fall back to the project context of the last attempt when the caller
  // (e.g. a canvas widget) only knows the plugin id.
  const fallback = lastAttemptByPlugin.get(pluginId);
  const resolvedProjectId = projectId ?? fallback?.projectId;
  const resolvedKey = activationContextKey(pluginId, resolvedProjectId);
  const resolvedAttempt = lastActivationAttempt.get(resolvedKey) ?? fallback;

  if (entry.manifest.scope === 'project' && !resolvedProjectId) return false;

  clearActivationFailure(pluginId, resolvedProjectId);
  if (entry.status === 'errored') {
    store.setPluginStatus(pluginId, 'registered');
  }
  rendererLog('core:plugins', 'info', `Manual activation retry for "${pluginId}"`, {
    meta: { pluginId, projectId: resolvedProjectId },
  });
  void activatePlugin(pluginId, resolvedProjectId, resolvedAttempt?.projectPath);
  return true;
}

// ── Plugin system ready gate ─────────────────────────────────────────
// Resolves when initializePluginSystem() completes (including safe mode).
// Consumers (e.g. project switch in App.tsx) should await this before
// attempting to activate project-scoped plugins.
let _pluginSystemReadyResolve: () => void;
export let pluginSystemReady: Promise<void> = new Promise<void>((resolve) => {
  _pluginSystemReadyResolve = resolve;
});

// ── Pack plugin helpers ───────────────────────────────────────────────

/** Build a namespaced theme ID for a plugin-contributed theme. */
function packThemeId(pluginId: string, themeId: string): string {
  return `plugin:${pluginId}:${themeId}`;
}

/** Convert a plugin theme declaration to a ThemeDefinition and register it. */
function registerPackThemes(pluginId: string, themes: PluginThemeDeclaration[]): void {
  for (const decl of themes) {
    const def: ThemeDefinition = {
      id: packThemeId(pluginId, decl.id),
      name: decl.name,
      type: decl.type,
      colors: decl.colors as ThemeColors,
      hljs: decl.hljs as HljsColors,
      terminal: decl.terminal as TerminalColors,
      ...(decl.fonts ? { fonts: decl.fonts as ThemeFonts } : {}),
      ...(decl.gradients ? { gradients: decl.gradients as ThemeGradients } : {}),
    };
    registerTheme(def);
  }
}

/** Unregister all themes contributed by a plugin. */
function unregisterPackThemes(pluginId: string, themes: PluginThemeDeclaration[]): void {
  for (const decl of themes) {
    unregisterTheme(packThemeId(pluginId, decl.id));
  }
}

/**
 * Returns IDs of built-in plugins eligible for project-level activation.
 * Includes ALL project/dual-scoped builtins — the app-first gate in
 * handleProjectSwitch() controls actual activation via appEnabled.
 */
export function getBuiltinProjectPluginIds(experimentalFlags: ExperimentalFlags = {}): string[] {
  return getBuiltinPlugins(experimentalFlags)
    .filter(({ manifest }) =>
      manifest.scope === 'project' || manifest.scope === 'dual',
    )
    .map(({ manifest }) => manifest.id);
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
    // Fetch experimental flags to gate conditional built-in plugins
    let experimentalFlags: ExperimentalFlags = {};
    try {
      experimentalFlags = await window.clubhouse.app.getExperimentalSettings();
    } catch {
      // Default to empty — no experimental plugins
    }

    // Register built-in plugins
    const builtins = getBuiltinPlugins(experimentalFlags);
    const defaults = getDefaultEnabledIds(experimentalFlags);
    for (const { manifest, module: mod } of builtins) {
      store.registerPlugin(manifest, 'builtin', '', 'registered');
      // Built-in manifests are loaded by initializeTrustedManifests in the main
      // process at startup — no IPC registration needed.
      store.setPluginModule(manifest.id, mod);
      // Only auto-enable default plugins at app level (app-level acts as availability gate for all scopes)
      if (defaults.has(manifest.id)) {
        store.enableApp(manifest.id);
      }
    }

    // Read persisted external-plugins-enabled flag
    let externalEnabled = false;
    try {
      const persisted = await window.clubhouse.plugin.storageRead({
        pluginId: '_system',
        scope: 'global',
        key: 'external-plugins-enabled',
      });
      externalEnabled = persisted === true;
    } catch {
      // Default to disabled
    }
    store.setExternalPluginsEnabled(externalEnabled);

    // Read persisted showBetaPlugins flag from marketplace settings
    let betaPluginsEnabled = false;
    try {
      const marketplaceSettings = await window.clubhouse.marketplace.getMarketplaceSettings();
      betaPluginsEnabled = marketplaceSettings?.showBetaPlugins === true;
    } catch {
      // Default to disabled
    }
    store.setShowBetaPlugins(betaPluginsEnabled);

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
            // Pre-register canvas widgets so they appear in the context menu before activation
            if (result.manifest.contributes?.canvasWidgets) {
              for (const widgetDecl of result.manifest.contributes.canvasWidgets) {
                preRegisterFromManifest(result.manifest.id, widgetDecl);
              }
            }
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
            const partialManifest: PluginManifest = {
              id: derivedId,
              name: (rawManifest as Record<string, unknown>)?.name as string || 'Unknown Plugin',
              version: (rawManifest as Record<string, unknown>)?.version as string || '0.0.0',
              engine: { api: declaredApiVersion(rawManifest) },
              scope: 'project',
            };
            store.registerPlugin(partialManifest, source, pluginPath, 'incompatible', result.errors.join('; '));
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
    try {
      const appConfig = await window.clubhouse.plugin.storageRead({
        pluginId: '_system',
        scope: 'global',
        key: 'app-enabled',
      }) as string[] | undefined;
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
          await window.clubhouse.plugin.storageWrite({
            pluginId: '_system',
            scope: 'global',
            key: 'app-enabled',
            value: usePluginStore.getState().appEnabled,
          });
          rendererLog('core:plugins', 'info', 'Removed retired built-in plugins from app-enabled list');
        }
      }
    } catch {
      // No saved config — auto-enabled builtins remain
    }

    // Migration: canvas was previously auto-enabled in-memory via the
    // experimental 'canvas' flag but never persisted to the app-enabled
    // storage.  v0.38 removed the flag path, so existing users who had
    // canvas enabled lost their enablement.  Sub-plugins (group-project)
    // require MCP which is configured via MCP settings.
    if (experimentalFlags && experimentalFlags.canvas) {
      const migrationState = usePluginStore.getState();
      if (!migrationState.appEnabled.includes('canvas')) {
        migrationState.enableApp('canvas');
        rendererLog('core:plugins', 'info', 'Migrated canvas from experimental flag to app-enabled');
      }
      // Persist the migrated state
      try {
        await window.clubhouse.plugin.storageWrite({
          pluginId: '_system',
          scope: 'global',
          key: 'app-enabled',
          value: usePluginStore.getState().appEnabled,
        });
      } catch { /* best effort */ }
    }

    // Clean up stale experimental flags in a single pass.
    // - 'canvas': migrated to app-enabled above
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
      if (appEnabledSet.has(manifest.id) && manifest.contributes?.canvasWidgets) {
        for (const widgetDecl of manifest.contributes.canvasWidgets) {
          preRegisterFromManifest(manifest.id, widgetDecl);
        }
      }
    }

    // Activate plugins — write startup marker after manifest pre-registration
    // succeeds (above) but before activation, so a crash during init triggers
    // safe mode on the next launch without false-positives from invalid manifests.
    await window.clubhouse.plugin.startupMarkerWrite(appEnabled);

    for (const pluginId of appEnabled) {
      const entry = currentState.plugins[pluginId];
      if (entry && (entry.manifest.scope === 'app' || entry.manifest.scope === 'dual')) {
        await activatePlugin(pluginId);
      }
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

/**
 * Activate a plugin, measured as `clubhouse.plugin.activate` (spec §4.10).
 * Built-in plugin ids are sent as-is; any other plugin is `other` plus a
 * salted id hash. No span when there is nothing to activate.
 */
export async function activatePlugin(
  pluginId: string,
  projectId?: string,
  projectPath?: string,
  fence?: PluginEffectFence,
): Promise<void> {
  const entry = usePluginStore.getState().plugins[pluginId];
  const contextKey = projectId ? `${pluginId}:${projectId}` : pluginId;
  if (!entry || !isTelemetryEnabled() || !willAttemptActivation(entry, contextKey, projectId)) {
    return activatePluginNow(pluginId, projectId, projectPath, fence);
  }
  const builtin = entry.source === 'builtin';
  const attempt = (activationFailures.get(activationContextKey(pluginId, projectId))?.attempts ?? 0) + 1;
  return tel.flow('clubhouse.plugin.activate', {
    attrs: [
      ATTR.pluginRef(builtin ? (pluginId as Parameters<typeof ATTR.pluginRef>[0]) : 'other'),
      ...(builtin ? [] : [ATTR.pluginIdHash(pluginId)]),
      ATTR.pluginOrigin(builtin ? 'builtin' : entry.source === 'marketplace' ? 'marketplace' : 'sideloaded'),
      ATTR.pluginScope(entry.manifest.scope),
      ATTR.pluginApiVersion(String(entry.manifest.engine?.api ?? 'none')),
      ATTR.attempt(attempt),
    ],
  }, () => activatePluginNow(pluginId, projectId, projectPath, fence), {
    classify: () => classifyActivation(pluginId, contextKey),
  });
}

/**
 * Mirrors activatePluginNow's early returns, so the span covers real
 * attempts only: not already-active contexts, blocked statuses, a project
 * plugin without a project, or an errored plugin whose retry is still
 * backing off or out of attempts (those would re-report the old error).
 */
function willAttemptActivation(entry: PluginRegistryEntry, contextKey: string, projectId?: string): boolean {
  if (activeContexts.has(contextKey)) return false;
  if (entry.status === 'incompatible' || entry.status === 'disabled' || entry.status === 'pending-approval') return false;
  if (entry.manifest.scope === 'project' && !projectId) return false;
  if (entry.status === 'errored') {
    const failure = activationFailures.get(activationContextKey(entry.manifest.id, projectId));
    if ((failure?.attempts ?? 0) >= MAX_ACTIVATION_ATTEMPTS) return false;
    if (failure && Date.now() < failure.nextEligibleAt) return false;
  }
  return true;
}

/** The activation outcome, from the plugin's state once activatePluginNow settled. */
export function classifyActivation(pluginId: string, contextKey: string): Classification {
  if (activeContexts.has(contextKey)) return 'ok';
  const entry = usePluginStore.getState().plugins[pluginId];
  if (entry?.status !== 'errored') return { outcome: 'skipped' };
  const detail = entry.error ?? '';
  if (/module-graph resolution|Failed to load module/i.test(detail)) return { error: 'module_resolve_failed' };
  if (/did not export/i.test(detail)) return { error: 'invalid_export' };
  if (/timed out|timeout/i.test(detail)) return { error: 'activation_timeout' };
  return { error: 'activate_threw' };
}

async function activatePluginNow(
  pluginId: string,
  projectId?: string,
  projectPath?: string,
  fence?: PluginEffectFence,
): Promise<void> {
  await checkPluginEffect(fence);
  const store = usePluginStore.getState();
  const entry = store.plugins[pluginId];
  if (!entry) {
    rendererLog('core:plugins', 'error', `Cannot activate unknown plugin: ${pluginId}`);
    return;
  }

  if (entry.status === 'incompatible' || entry.status === 'disabled' || entry.status === 'pending-approval') {
    rendererLog('core:plugins', 'warn', `Skipping activation of ${pluginId}: ${entry.status}`, {
      meta: { pluginId, status: entry.status, error: entry.error },
    });
    return;
  }

  // An errored plugin is retryable: activation failures are often transient
  // (busy main process during an app update). Skip only while a backoff is
  // still pending or the attempt budget is spent.
  if (entry.status === 'errored') {
    const failure = activationFailures.get(activationContextKey(pluginId, projectId));
    const attempts = failure?.attempts ?? 0;
    if (attempts >= MAX_ACTIVATION_ATTEMPTS) {
      rendererLog('core:plugins', 'warn', `Skipping activation of ${pluginId}: errored, retries exhausted`, {
        meta: { pluginId, status: entry.status, error: entry.error, attempts },
      });
      return;
    }
    if (failure && Date.now() < failure.nextEligibleAt) {
      rendererLog('core:plugins', 'debug', `Deferring activation of ${pluginId}: retry already scheduled`, {
        meta: { pluginId, attempts, nextEligibleAt: failure.nextEligibleAt },
      });
      return;
    }
    if (failure?.timer) {
      clearTimeout(failure.timer);
      failure.timer = undefined;
    }
  }

  if (entry.manifest.scope === 'project' && !projectId) {
    rendererLog('core:plugins', 'warn', `Skipping activation of project-scoped plugin "${pluginId}" without project context`);
    return;
  }

  const contextKey = projectId ? `${pluginId}:${projectId}` : pluginId;
  if (activeContexts.has(contextKey)) {
    return; // Already activated
  }

  // Remember the arguments so a user-initiated retry can re-dispatch with the
  // same project context.
  lastActivationAttempt.set(contextKey, { projectId, projectPath });
  lastAttemptByPlugin.set(pluginId, { projectId, projectPath });

  const ctx: PluginContext = {
    pluginId,
    pluginPath: entry.pluginPath,
    scope: entry.manifest.scope,
    projectId,
    projectPath,
    subscriptions: [],
    settings: {},
  };

  // Load settings — try in-memory store first, then persist from disk
  const settingsKey = projectId ? `${projectId}:${pluginId}` : `app:${pluginId}`;
  let savedSettings = store.pluginSettings[settingsKey];
  if (!savedSettings) {
    try {
      const scope = projectId || 'app';
      const persisted = await withTimeout(
        `settings read for "${pluginId}"`,
        PLUGIN_IPC_TIMEOUT_MS,
        () => window.clubhouse.plugin.storageRead({
          pluginId: '_system',
          scope: 'global',
          key: `settings-${scope}-${pluginId}`,
        }),
      ) as Record<string, unknown> | undefined;
      if (persisted && typeof persisted === 'object') {
        await checkPluginEffect(fence);
        store.loadPluginSettings(settingsKey, persisted);
        savedSettings = persisted;
      }
    } catch (err) {
      if (err instanceof PluginEffectFenceError) throw err;
      // No persisted settings (or the read hung) — use defaults rather than
      // blocking activation forever.
      if (err instanceof PluginActivationTimeoutError) {
        rendererLog('core:plugins', 'warn', `Timed out reading settings for plugin "${pluginId}"`, {
          meta: { pluginId, projectId, timeoutMs: PLUGIN_IPC_TIMEOUT_MS },
        });
      }
    }
  }
  if (savedSettings) {
    ctx.settings = { ...savedSettings };
  }

  try {
    await checkPluginEffect(fence);
    let mod: PluginModule;
    const isPack = entry.manifest.kind === 'pack';
    const useIsolatedRuntime = !isPack && entry.source !== 'builtin' && isPluginIsolationEnabled();

    if (useIsolatedRuntime) {
      const activationMode = (!projectId && entry.manifest.scope === 'dual') ? 'app' as const : undefined;

      try {
        await withTimeout(
          `activate() for "${pluginId}"`,
          PLUGIN_ACTIVATE_TIMEOUT_MS,
          async (signal) => {
            await checkPluginEffect(fence);
            return pluginFrameHost.activateIsolated({
              contextKey,
              pluginId,
              manifest: entry.manifest,
              ctx,
              mode: activationMode ?? (ctx.scope === 'app' ? 'app' : 'project'),
              projectId,
              projectPath,
              signal,
              onPermissionViolation: handlePermissionViolation,
              onFrameRetired: cleanupRetiredIsolatedContext,
            });
          },
        );
      } catch (err) {
        if (err instanceof PluginEffectFenceError) throw err;
        if (err instanceof IsolatedPluginModuleError && err.phase === 'module') {
          rendererLog('core:plugins', 'error', `Failed to load isolated module for plugin "${pluginId}"`, {
            meta: { pluginId, error: err.message, stack: err.stack },
          });
          store.setPluginStatus(
            pluginId,
            'errored',
            `Failed to load module due to module-graph resolution: ${err.message}`,
          );
          if (!fence) recordActivationFailure(pluginId, projectId, projectPath);
          return;
        }
        throw err;
      }

      // Manifest-declared command hotkeys, as in-process: only for commands the
      // plugin registered (in its frame) without registerWithHotkey().
      const isolatedCommands = entry.manifest.contributes?.commands;
      if (isolatedCommands?.some((cmd) => cmd.defaultBinding)) {
        const commandRegistry = (await import('./plugin-commands')).pluginCommandRegistry;
        for (const cmd of isolatedCommands) {
          if (!cmd.defaultBinding) continue;
          const fullCmdId = `${pluginId}:${cmd.id}`;
          if (pluginHotkeyRegistry.getBinding(pluginId, cmd.id)) continue;
          if (!commandRegistry.has(fullCmdId)) continue;
          await checkPluginEffect(fence);
          pluginHotkeyRegistry.register(
            pluginId, cmd.id, cmd.title,
            (...args: unknown[]) => commandRegistry.execute(fullCmdId, ...args),
            cmd.defaultBinding,
            { global: cmd.global },
          );
        }
      }

      await checkPluginEffect(fence);
      store.setPluginStatus(pluginId, 'activated');
      activeContexts.set(contextKey, ctx);
      clearActivationFailure(pluginId, projectId);
      store.bumpContextRevision();
      return;
    }

    if (isPack) {
      // Pack plugins have no main.js — use an empty synthetic module.
      mod = {};
      store.setPluginModule(pluginId, mod);

      // Register pack contributions
      if (entry.manifest.contributes?.themes) {
        registerPackThemes(pluginId, entry.manifest.contributes.themes);
      }

      rendererLog('core:plugins', 'info', `Pack plugin "${pluginId}" activated`, {
        meta: { pluginId, themes: entry.manifest.contributes?.themes?.length ?? 0 },
      });
    } else if (entry.source === 'builtin') {
      // Built-in plugins already have their module set during registration
      mod = store.modules[pluginId];
      if (!mod) {
        rendererLog('core:plugins', 'error', `Built-in plugin ${pluginId} has no module`);
        return;
      }
    } else {
      // Dynamic import for community plugins.
      // Strip leading "./" from manifest.main so joining doesn't create an
      // unresolvable "./"-prefixed segment (kept from #1499).
      const mainPath = (entry.manifest.main || 'main.js').replace(/^\.\//, '');
      const fullModulePath = `${entry.pluginPath}/${mainPath}`;

      // Serve the module over the custom same-origin `clubhouse-plugin:` scheme
      // (Part B). Unlike a file:// URL or a pathless blob URL, this lets the
      // module's relative/bare imports resolve in both dev and prod. The
      // Date.now() version is embedded in the URL path so a re-import after a
      // plugin rebuild busts the cache for the entry AND its sibling modules.
      const moduleUrl = buildPluginModuleUrl(fullModulePath, Date.now());

      try {
        await checkPluginEffect(fence);
        mod = await dynamicImportModule(moduleUrl);
        await checkPluginEffect(fence);
      } catch (err) {
      if (err instanceof PluginEffectFenceError) throw err;
        const errMsg = err instanceof Error ? err.message : String(err);
        const errStack = err instanceof Error ? err.stack : undefined;
        rendererLog('core:plugins', 'error', `Failed to load module for plugin "${pluginId}"`, {
          meta: { pluginId, modulePath: fullModulePath, moduleUrl, error: errMsg, stack: errStack },
        });
        store.setPluginStatus(
          pluginId,
          'errored',
          `Failed to load module due to module-graph resolution: ${errMsg}`,
        );
        if (!fence) recordActivationFailure(pluginId, projectId, projectPath);
        return;
      }

      // Validate that the loaded module has expected exports
      if (!mod || (typeof mod !== 'object' && typeof mod !== 'function')) {
        const errMsg = `Plugin module at "${fullModulePath}" did not export a valid module object`;
        rendererLog('core:plugins', 'error', errMsg, { meta: { pluginId, modulePath: fullModulePath } });
        store.setPluginStatus(pluginId, 'errored', errMsg);
        if (!fence) recordActivationFailure(pluginId, projectId, projectPath);
        return;
      }

      await checkPluginEffect(fence);
      store.setPluginModule(pluginId, mod);
    }

    if (!isPack) {
      // Create the API — for dual plugins activated at app level, set mode explicitly
      const activationMode = (!projectId && entry.manifest.scope === 'dual') ? 'app' as const : undefined;
      await checkPluginEffect(fence);
      const api = createPluginAPI(ctx, activationMode, entry.manifest);

      if (entry.manifest.permissions?.includes('files')) {
        // Raw plugin data-directory operations require files permission (#1682).
        try {
          const dataDirRelative = projectId ? `files/${projectId}` : 'files';
          await withTimeout(
            `data directory mkdir for "${pluginId}"`,
            PLUGIN_IPC_TIMEOUT_MS,
            async () => { await checkPluginEffect(fence); return window.clubhouse.plugin.mkdir(pluginId, 'global', dataDirRelative); },
          );
        } catch (error) {
          if (error instanceof PluginEffectFenceError) throw error;
          // Best-effort — don't block activation if mkdir fails or hangs
          rendererLog('core:plugins', 'warn', `Failed to create data directory for plugin "${pluginId}"`);
        }
      }

      // Ensure the workspace directory exists if the plugin has workspace permission
      if (entry.manifest.permissions?.includes('workspace')) {
        try {
          const workspaceDir = computeWorkspaceRoot(pluginId);
          await withTimeout(
            `workspace mkdir for "${pluginId}"`,
            PLUGIN_IPC_TIMEOUT_MS,
            async () => { await checkPluginEffect(fence); return window.clubhouse.file.mkdir(workspaceDir); },
          );
        } catch (error) {
          if (error instanceof PluginEffectFenceError) throw error;
          rendererLog('core:plugins', 'warn', `Failed to create workspace directory for plugin "${pluginId}"`);
        }
      }

      // Call activate if it exists. A hung activate() would otherwise leave the
      // plugin's widgets on a placeholder spinner indefinitely — bound it so the
      // failure surfaces and the retry path can run.
      if (mod.activate) {
        await withTimeout(
          `activate() for "${pluginId}"`,
          PLUGIN_ACTIVATE_TIMEOUT_MS,
          async () => { await checkPluginEffect(fence); return mod.activate!(ctx, api); },
        );
      }

      // Auto-register manifest-declared command hotkeys
      const commands = entry.manifest.contributes?.commands;
      if (commands) {
        for (const cmd of commands) {
          if (cmd.defaultBinding) {
            const fullCmdId = `${pluginId}:${cmd.id}`;
            // Only register if the plugin didn't already register via registerWithHotkey()
            if (!pluginHotkeyRegistry.getBinding(pluginId, cmd.id)) {
              const existing = (await import('./plugin-commands')).pluginCommandRegistry;
              await checkPluginEffect(fence);
              if (existing.has(fullCmdId)) {
                // Command handler was registered but no hotkey yet — add the hotkey
                pluginHotkeyRegistry.register(
                  pluginId, cmd.id, cmd.title,
                  (...args: unknown[]) => existing.execute(fullCmdId, ...args),
                  cmd.defaultBinding,
                  { global: cmd.global },
                );
              }
            }
          }
        }
      }
    }

    // Update status
    await checkPluginEffect(fence);
    store.setPluginStatus(pluginId, 'activated');
    activeContexts.set(contextKey, ctx);
    clearActivationFailure(pluginId, projectId);
    store.bumpContextRevision();
  } catch (err) {
      if (err instanceof PluginEffectFenceError) throw err;
    const errMsg = err instanceof Error ? err.message : String(err);
    const errStack = err instanceof Error ? err.stack : undefined;
    rendererLog('core:plugins', 'error', `Error activating plugin "${pluginId}"`, {
      meta: { pluginId, source: entry.source, error: errMsg, stack: errStack },
    });
    // Store a detailed error: message on first line, stack on subsequent lines
    const errorDetail = errStack ? `Activation failed: ${errMsg}\n${errStack}` : `Activation failed: ${errMsg}`;
    store.setPluginStatus(pluginId, 'errored', errorDetail);
    if (!fence) recordActivationFailure(pluginId, projectId, projectPath);
  }
}

export async function deactivatePlugin(pluginId: string, projectId?: string, fence?: PluginEffectFence): Promise<void> {
  await checkPluginEffect(fence);
  const store = usePluginStore.getState();
  const contextKey = projectId ? `${pluginId}:${projectId}` : pluginId;
  const ctx = activeContexts.get(contextKey);

  // Cancel any pending activation retry for this context regardless of whether
  // a context exists — a deactivated plugin should not be revived by a timer.
  clearActivationFailure(pluginId, projectId);

  if (!ctx) return;

  // Dispose subscriptions in reverse order; clear to release references
  const subs = [...ctx.subscriptions].reverse();
  ctx.subscriptions = [];
  for (const sub of subs) {
    await checkPluginEffect(fence);
    try {
      sub.dispose();
    } catch (err) {
      rendererLog('core:plugins', 'error', `Error disposing subscription for ${pluginId}`, {
        meta: { pluginId, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  // Tear down any isolated runtime frame for this context before clearing state.
  if (pluginFrameHost.hasActiveFrame(contextKey)) {
    await pluginFrameHost.deactivateIsolated(contextKey);
  }

  // Remove this context
  activeContexts.delete(contextKey);
  usePluginStore.getState().bumpContextRevision();

  // Check if any other contexts remain for this plugin
  const hasRemainingContexts = [...activeContexts.keys()].some(
    (key) => key === pluginId || key.startsWith(`${pluginId}:`)
  );

  if (!hasRemainingContexts) {
    const entry = store.plugins[pluginId];
    const isPack = entry?.manifest.kind === 'pack';

    if (isPack) {
      // Unregister pack contributions
      if (entry?.manifest.contributes?.themes) {
        unregisterPackThemes(pluginId, entry.manifest.contributes.themes);
      }
    } else {
      // Call deactivate on the module only when all contexts are gone
      const mod = store.modules[pluginId];
      if (mod?.deactivate) {
        try {
          await checkPluginEffect(fence);
          await mod.deactivate();
          await checkPluginEffect(fence);
        } catch (err) {
          if (err instanceof PluginEffectFenceError) throw err;
          rendererLog('core:plugins', 'error', `Error in deactivate for ${pluginId}`, {
            meta: { pluginId, error: err instanceof Error ? err.message : String(err) },
          });
        }
      }
    }

    await checkPluginEffect(fence);
    // Clean up hotkeys and styles
    pluginHotkeyRegistry.clearPlugin(pluginId);
    removeStyles(pluginId);
    if (entry?.source !== 'builtin') {
      store.removePluginModule(pluginId);
    }
    store.setPluginStatus(pluginId, 'deactivated');
  }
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
      if (entry && (entry.manifest.scope === 'project' || entry.manifest.scope === 'dual')) {
        await deactivatePlugin(pluginId, oldProjectId);
      }
    }
  }

  // Activate project-scoped and dual-scoped plugins for the new project
  // Only activate if the plugin is also enabled at app level (app-first gate)
  const newEnabled = store.projectEnabled[newProjectId] || [];
  for (const pluginId of newEnabled) {
    const entry = store.plugins[pluginId];
    if (entry && (entry.manifest.scope === 'project' || entry.manifest.scope === 'dual')) {
      if (!store.appEnabled.includes(pluginId)) continue;
      await activatePlugin(pluginId, newProjectId, newProjectPath);
    }
  }
}

export function getActiveContext(pluginId: string, projectId?: string): PluginContext | undefined {
  const contextKey = projectId ? `${pluginId}:${projectId}` : pluginId;
  return activeContexts.get(contextKey);
}

/**
 * Hot-reload a community plugin after its files have been updated on disk.
 * This tears down the running plugin instance (all contexts), re-reads the
 * manifest, clears the cached module, and re-activates the plugin in all
 * scopes where it was enabled — preserving app/project enabled state and
 * plugin settings across the reload.
 *
 * Built-in plugins cannot be hot-reloaded.
 *
 * With `restoreActiveOnly`, only the contexts running now come back. If one of
 * them fails, the whole plugin is left stopped and `errored`, without throwing.
 */
export async function hotReloadPlugin(
  pluginId: string,
  fence?: PluginEffectFence,
  opts?: { restoreActiveOnly?: boolean },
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

  // 1. Snapshot the full enabled state BEFORE deactivation so we can restore
  //    all scopes — not just the ones that happened to be active in memory.
  const wasAppEnabled = store.appEnabled.includes(pluginId);
  const enabledProjectIds: Array<{ projectId: string; projectPath?: string }> = [];
  for (const [projectId, enabledIds] of Object.entries(store.projectEnabled)) {
    if (enabledIds.includes(pluginId)) {
      // Try to get the project path from the active context if available
      const ctxKey = `${pluginId}:${projectId}`;
      const ctx = activeContexts.get(ctxKey);
      enabledProjectIds.push({ projectId, projectPath: ctx?.projectPath });
    }
  }

  // 2. Deactivate all active contexts for this plugin
  const activeKeys = [...activeContexts.keys()].filter(
    (key) => key === pluginId || key.startsWith(`${pluginId}:`)
  );
  const wasActive = activeKeys.map((key) => {
    const ctx = activeContexts.get(key)!;
    return { projectId: ctx.projectId, projectPath: ctx.projectPath };
  });
  for (const { projectId } of wasActive) {
    await deactivatePlugin(pluginId, projectId, fence);
  }

  // If the plugin had no active contexts, ensure module cleanup
  if (activeKeys.length === 0) {
    await checkPluginEffect(fence);
    store.removePluginModule(pluginId);
  }

  // 3. Re-read manifest from disk (with retry for in-flight file writes)
  let discovered: { manifest: unknown; pluginPath: string; fromMarketplace: boolean } | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    await checkPluginEffect(fence);
    const communityPlugins = await window.clubhouse.plugin.discoverCommunity();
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
    await checkPluginEffect(fence);
    store.registerPlugin(entry.manifest, entry.source, entry.pluginPath, 'incompatible', error);
    return;
  }

  // 4. Check for permission escalation — new elevated/dangerous permissions
  //    (including 'storage', #4939 / #1682) require user approval before
  //    re-activation.
  const oldPerms = new Set(entry.manifest.permissions || []);
  const newPerms = validation.manifest.permissions || [];
  const addedPerms = newPerms.filter((p) => !oldPerms.has(p));
  const escalatedPerms = addedPerms.filter(
    (p) => PERMISSION_RISK_LEVELS[p] === 'elevated' || PERMISSION_RISK_LEVELS[p] === 'dangerous'
  );

  if (escalatedPerms.length > 0) {
    await checkPluginEffect(fence);
    store.registerPlugin(validation.manifest, entry.source, entry.pluginPath, 'pending-approval');
    store.setPendingPermissions(pluginId, escalatedPerms);
    if (isPluginIsolationEnabled()) {
      await window.clubhouse.plugin.setPendingApproval?.(pluginId, true);
    }
    // A remote refresh never admits or approves escalated permissions. Local approval controls own the next step.
    if (!fence) await window.clubhouse.plugin.refreshManifestFromDisk(pluginId);
    return;
  }

  // 5. Re-register with updated manifest (preserve original source)
  await checkPluginEffect(fence);
  store.registerPlugin(validation.manifest, entry.source, entry.pluginPath, 'registered');
  // Refresh trusted manifest from disk (main process re-reads it)
  await checkPluginEffect(fence);
  if (fence) {
    if (!fence.refreshManifest) throw new PluginEffectFenceError();
    await fence.refreshManifest();
  } else await window.clubhouse.plugin.refreshManifestFromDisk(pluginId);
  await checkPluginEffect(fence);

  if (opts?.restoreActiveOnly) {
    for (const { projectId, projectPath } of wasActive) {
      // The new manifest may no longer have this scope.
      if (validation.manifest.scope === (projectId ? 'app' : 'project')) continue;
      await activatePlugin(pluginId, projectId, projectPath, fence);
      const after = usePluginStore.getState().plugins[pluginId];
      if (after?.status !== 'errored') continue;
      // Also cancels the retry for each context, so none comes back on its own.
      for (const context of wasActive) await deactivatePlugin(pluginId, context.projectId, fence);
      store.removePluginModule(pluginId);
      store.setPluginStatus(pluginId, 'errored', after.error);
      return;
    }
    return;
  }

  // 6. Re-activate in all enabled scopes. We use the snapshotted enabled
  //    state rather than just activeContexts, so project-scoped contexts
  //    that were enabled but not yet activated also get restored.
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

  // Re-activate app-level context if it was enabled
  const updatedManifest = validation.manifest;
  if (wasAppEnabled && (updatedManifest.scope === 'app' || updatedManifest.scope === 'dual')) {
    await tryActivate();
  }

  // Re-activate project-level contexts for all projects where the plugin was enabled
  if (updatedManifest.scope === 'project' || updatedManifest.scope === 'dual') {
    for (const { projectId, projectPath } of enabledProjectIds) {
      // Only activate if still app-enabled (app-first gate)
      if (!wasAppEnabled) continue;
      await tryActivate(projectId, projectPath);
    }
  }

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
 * Approve pending permissions for a plugin that was updated with new
 * elevated/dangerous permissions. This clears the pending-approval state
 * and activates the plugin in all enabled scopes.
 */
export async function approvePluginPermissions(pluginId: string): Promise<void> {
  const store = usePluginStore.getState();
  const entry = store.plugins[pluginId];

  if (!entry || entry.status !== 'pending-approval') {
    rendererLog('core:plugins', 'warn', `Cannot approve permissions for ${pluginId}: not pending`);
    return;
  }

  store.setPendingPermissions(pluginId, undefined);
  store.setPluginStatus(pluginId, 'registered');
  if (isPluginIsolationEnabled()) {
    await window.clubhouse.plugin.setPendingApproval?.(pluginId, false);
  }

  rendererLog('core:plugins', 'info', `Permissions approved for ${pluginId}, activating`);

  // Activate in all enabled scopes
  const wasAppEnabled = store.appEnabled.includes(pluginId);
  if (wasAppEnabled && (entry.manifest.scope === 'app' || entry.manifest.scope === 'dual')) {
    await activatePlugin(pluginId);
  }

  if (entry.manifest.scope === 'project' || entry.manifest.scope === 'dual') {
    for (const [projectId, enabledIds] of Object.entries(store.projectEnabled)) {
      if (enabledIds.includes(pluginId) && wasAppEnabled) {
        await activatePlugin(pluginId, projectId);
      }
    }
  }
}

/**
 * Reject pending permissions for a plugin that was updated with new
 * elevated/dangerous permissions. This disables the plugin.
 */
export function rejectPluginPermissions(pluginId: string): void {
  const store = usePluginStore.getState();
  const entry = store.plugins[pluginId];

  if (!entry || entry.status !== 'pending-approval') return;

  store.setPendingPermissions(pluginId, undefined);
  store.setPluginStatus(pluginId, 'disabled', 'New permissions were not approved');

  rendererLog('core:plugins', 'info', `Permissions rejected for ${pluginId}, plugin disabled`);
}

/**
 * Discover and register newly added local plugins without touching existing ones.
 * Scans ~/.clubhouse/plugins/, finds directories not yet registered in the store,
 * validates their manifests, and registers them. Returns the IDs of newly found plugins.
 */
export async function discoverNewPlugins(): Promise<string[]> {
  const store = usePluginStore.getState();
  const communityPlugins = await window.clubhouse.plugin.discoverCommunity();
  const newPluginIds: string[] = [];

  for (const { manifest: rawManifest, pluginPath, fromMarketplace } of communityPlugins) {
    const id = (rawManifest as Record<string, unknown>)?.id as string | undefined;
    if (!id || store.plugins[id]) continue; // already registered

    const source = fromMarketplace ? 'marketplace' as const : 'community' as const;
    if (skipForIdConflict(id, source, pluginPath)) continue;
    const result = validateManifest(rawManifest);
    if (result.valid && result.manifest) {
      store.registerPlugin(result.manifest, source, pluginPath, 'registered');
      // Notify main process to load trusted manifest from disk
      window.clubhouse.plugin.refreshManifestFromDisk(result.manifest.id);
      newPluginIds.push(result.manifest.id);
      rendererLog('core:plugins', 'info', `Discovered new plugin: ${result.manifest.id}`, {
        meta: { pluginPath, source },
      });
    } else {
      rendererLog('core:plugins', 'warn', `New plugin incompatible: ${pluginPath}`, {
        meta: { pluginPath, errors: result.errors },
      });
      const partialManifest: PluginManifest = {
        id: id || pluginPath.replace(/\/+$/, '').split('/').pop() || 'unknown',
        name: (rawManifest as Record<string, unknown>)?.name as string || 'Unknown Plugin',
        version: (rawManifest as Record<string, unknown>)?.version as string || '0.0.0',
        engine: { api: declaredApiVersion(rawManifest) },
        scope: 'project',
      };
      store.registerPlugin(partialManifest, source, pluginPath, 'incompatible', result.errors.join('; '));
      newPluginIds.push(partialManifest.id);
    }
  }

  return newPluginIds;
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
      && existing.manifest.kind !== 'pack' && hasActiveContext(id)) {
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
      const appEnabled = usePluginStore.getState().appEnabled;
      const scope = validation.manifest.scope;
      if (appEnabled.includes(id) && !isActive) {
        if (scope === 'app' || scope === 'dual') {
          await activatePlugin(id);
          if (usePluginStore.getState().plugins[id]?.status === 'activated') {
            result.activated.push(id);
          }
        }
      }

      // Mission 69: When called with an active project context, also
      // activate project-scoped (and dual-scoped) plugins at project
      // level if the user has them enabled for that project. Without
      // this, after toggling the external master flag from off→on and
      // running "Reload Local Plugins", project-scope plugins remain
      // dormant until the user navigates away and back to the project.
      if (opts?.activeProjectId && (scope === 'project' || scope === 'dual')) {
        const fresh = usePluginStore.getState();
        const inAppEnabled = fresh.appEnabled.includes(id);
        const inProjectEnabled = (fresh.projectEnabled[opts.activeProjectId] ?? []).includes(id);
        const projectKey = `${id}:${opts.activeProjectId}`;
        const alreadyActiveAtProject = activeContexts.has(projectKey);
        if (inAppEnabled && inProjectEnabled && !alreadyActiveAtProject) {
          await activatePlugin(id, opts.activeProjectId, opts.activeProjectPath);
          if (activeContexts.has(projectKey) && !result.activated.includes(id)) {
            result.activated.push(id);
          }
        }
      }
    } else {
      // Plugin is incompatible — register with error details
      const partialManifest: PluginManifest = {
        id,
        name: (rawManifest as Record<string, unknown>)?.name as string || 'Unknown Plugin',
        version: (rawManifest as Record<string, unknown>)?.version as string || '0.0.0',
        engine: { api: declaredApiVersion(rawManifest) },
        scope: 'project',
      };
      store.registerPlugin(partialManifest, source, pluginPath, 'incompatible', validation.errors.join('; '));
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
  const contexts = [...activeContexts.entries()].filter(([key]) => key === pluginId || key.startsWith(`${pluginId}:`));
  for (const [, { projectId }] of contexts) await deactivatePlugin(pluginId, projectId);
  usePluginStore.getState().releasePlugin(pluginId);
}

function hasActiveContext(pluginId: string): boolean {
  return [...activeContexts.keys()].some((key) => key === pluginId || key.startsWith(`${pluginId}:`));
}

/** @internal — only for tests */
export function _resetActiveContexts(): void {
  activeContexts.clear();
  _resetActivationRetries();
  pluginFrameHost.reset();
}

/** @internal — only for tests */
export function _resetActivationRetries(): void {
  for (const record of activationFailures.values()) {
    if (record.timer) clearTimeout(record.timer);
  }
  activationFailures.clear();
  lastActivationAttempt.clear();
  lastAttemptByPlugin.clear();
}

/** @internal — only for tests */
export function _resetPluginSystemReady(): void {
  pluginSystemReady = new Promise<void>((resolve) => {
    _pluginSystemReadyResolve = resolve;
  });
}
