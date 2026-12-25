/** Starting a plugin in the app or in a project, and trying again when that fails. */
import { buildPluginModuleUrl } from '../../shared/plugin-protocol-url';
import type { PluginContext, PluginModule, PluginRegistryEntry } from '../../shared/plugin-types';
import { ATTR, isTelemetryEnabled, tel } from '../telemetry';
import type { Classification } from '../telemetry/facade';
import { getBuiltinPlugins } from './builtin';
import { setContextManifest } from './context-manifests';
import { dynamicImportModule } from './dynamic-import';
import { computeWorkspaceRoot, createPluginAPI } from './plugin-api-factory';
import { holdForApproval } from './plugin-approval';
import { pluginCommandRegistry } from './plugin-commands';
import { checkPluginEffect, type PluginEffectFence, PluginEffectFenceError } from './plugin-effect-fence';
import { pluginHotkeyRegistry } from './plugin-hotkeys';
import { registerPackThemes } from './plugin-pack-themes';
import {
  activationContextKey, activeContexts, cancelStarts, contextStarts, disposeSubscriptions, isOn, isStillOpen, liveStarts, type PluginStart,
  startsUnderWay, undoStart, wasOvertaken,
} from './plugin-starts';
import { type ActivationAttempt, activationFailures, clearActivationFailure } from './plugin-stop';
import { usePluginStore } from './plugin-store';
import { PLUGIN_ACTIVATE_TIMEOUT_MS, PLUGIN_IPC_TIMEOUT_MS, PluginActivationTimeoutError, withTimeout } from './plugin-timeouts';
import { rendererLog } from './renderer-logger';
import { readSystemValue } from './system-storage';

// A plugin that errors during activation used to be skipped permanently, so
// a transient failure was indistinguishable from a broken plugin and only a
// restart recovered. Failures are now retried with exponential backoff.

/** Max activation attempts (initial attempt + retries) before giving up. */
export const MAX_ACTIVATION_ATTEMPTS = 4;
/** Base delay for exponential backoff between activation retries. */
export const ACTIVATION_RETRY_BASE_MS = 1_000;
/** Upper bound on a single backoff delay. */
export const ACTIVATION_RETRY_MAX_MS = 30_000;

/** Last activation arguments per context key — lets a manual retry re-dispatch. */
const lastActivationAttempt = new Map<string, ActivationAttempt>();
/**
 * Most recent activation arguments per plugin id, regardless of context. A
 * canvas widget knows only the plugin id, so this is how a manual retry
 * recovers the project context of the attempt that failed.
 */
const lastAttemptByPlugin = new Map<string, ActivationAttempt>();

/** In-flight lazy chunk imports for built-in plugins, keyed by plugin id. */
const inFlightBuiltinLoads = new Map<string, Promise<PluginModule | undefined>>();

function loadBuiltinModule(pluginId: string): Promise<PluginModule | undefined> {
  const existing = inFlightBuiltinLoads.get(pluginId);
  if (existing) return existing;
  const builtin = getBuiltinPlugins().find((p) => p.manifest.id === pluginId);
  if (!builtin) return Promise.resolve(undefined);
  if (builtin.module) return Promise.resolve(builtin.module);
  if (!builtin.loadModule) return Promise.resolve(undefined);
  const load = Promise.resolve()
    .then(() => builtin.loadModule!())
    .finally(() => {
      if (inFlightBuiltinLoads.get(pluginId) === load) inFlightBuiltinLoads.delete(pluginId);
    });
  inFlightBuiltinLoads.set(pluginId, load);
  return load;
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

/**
 * User-initiated retry (e.g. from a stuck canvas widget). Clears the backoff
 * state and the errored status so activation can run again immediately.
 * Returns false when there's nothing to retry, or the plugin is off.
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
  // One that is off stays off until it is turned on in Settings.
  if (!isOn(pluginId, resolvedProjectId)) return false;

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
  const contextKey = activationContextKey(pluginId, projectId);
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
 * attempts only: not already-active contexts, blocked statuses, a plugin that is off, a project
 * plugin without a project, or an errored plugin whose retry is still
 * backing off or out of attempts (those would re-report the old error).
 */
function willAttemptActivation(entry: PluginRegistryEntry, contextKey: string, projectId?: string): boolean {
  if (activeContexts.has(contextKey)) return false;
  if (entry.status === 'incompatible' || entry.status === 'disabled' || entry.status === 'pending-approval') return false;
  if (!isOn(entry.manifest.id, projectId)) return false;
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
  if (fence) await checkPluginEffect(fence);
  const entry = usePluginStore.getState().plugins[pluginId];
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

  // Read now, not by the caller: it may have been turned off since a list was read.
  if (!isOn(pluginId, projectId)) {
    rendererLog('core:plugins', 'debug', `Not starting ${pluginId}: it is off`, { meta: { pluginId, projectId } });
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

  // The newest start of a context wins; an older one that is still under way undoes itself.
  // It counts from here, before anything is awaited, so stopping the plugin finds it.
  // One that is already running stays, also in the moment before its start has ended.
  if (!activeContexts.has(activationContextKey(pluginId, projectId))) cancelStarts(pluginId, projectId);
  const start: PluginStart = { entry, projectId, projectPath, hotkeys: [] };
  startsUnderWay.add(start);
  let result: StartResult;
  try {
    result = await runStart(start, projectPath, fence);
  } finally {
    if (result !== 'running') await undoStart(start);
    // Stopping the plugin cancels the start until here, so one that was stopped shows no error.
    const error = result && result !== 'running' && !wasOvertaken(start) ? result.error : undefined;
    startsUnderWay.delete(start);
    if (error !== undefined) {
      usePluginStore.getState().setPluginStatus(pluginId, 'errored', error);
      // Tried again later, unless a reviewed request started it.
      if (!fence) recordActivationFailure(pluginId, projectId, projectPath);
    }
  }
  for (const stopped of start.stopped ?? []) {
    if (liveStarts(pluginId).some((other) => other.projectId === stopped.projectId)) continue;
    if (stopped.projectId && !isStillOpen(stopped.projectId)) continue;
    await activatePluginNow(pluginId, stopped.projectId, stopped.projectPath, fence);
  }
}

/** Adds the default hotkeys of the manifest's commands, for those the plugin registered without registerWithHotkey(). */
function registerManifestHotkeys({ entry: { manifest }, hotkeys }: PluginStart): void {
  for (const { id, title, defaultBinding, global } of manifest.contributes?.commands ?? []) {
    const fullId = `${manifest.id}:${id}`;
    if (!defaultBinding || pluginHotkeyRegistry.getBinding(manifest.id, id) || !pluginCommandRegistry.has(fullId)) continue;
    hotkeys.push(pluginHotkeyRegistry.register(
      manifest.id, id, title, (...args: unknown[]) => pluginCommandRegistry.execute(fullId, ...args), defaultBinding, { global },
    ));
  }
}

/** How a start ended: with a running context, with an error to show, or neither. */
type StartResult = 'running' | { error: string } | undefined;

/** Carries out a start that activatePluginNow let through. Unless it says 'running', the caller undoes the start. */
async function runStart(start: PluginStart, projectPath?: string, fence?: PluginEffectFence): Promise<StartResult> {
  const { entry, projectId } = start;
  const pluginId = entry.manifest.id;
  const contextKey = activationContextKey(pluginId, projectId);

  if (entry.source !== 'builtin' && await holdForApproval(pluginId, fence, start)) return;
  if (activeContexts.has(contextKey) || wasOvertaken(start)) return;
  const store = usePluginStore.getState();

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
  start.ctx = ctx;
  setContextManifest(ctx, entry.manifest);

  // Load settings — try in-memory store first, then persist from disk
  const settingsKey = projectId ? `${projectId}:${pluginId}` : `app:${pluginId}`;
  let savedSettings = store.pluginSettings[settingsKey];
  if (!savedSettings) {
    try {
      const scope = projectId || 'app';
      const persisted = await withTimeout(
        `settings read for "${pluginId}"`,
        PLUGIN_IPC_TIMEOUT_MS,
        () => readSystemValue(`settings-${scope}-${pluginId}`),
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

  const registerModule = (module: PluginModule) => {
    start.mod = module;
    store.setPluginModule(pluginId, module);
  };

  try {
    let mod: PluginModule | undefined;
    await checkPluginEffect(fence);
    if (wasOvertaken(start)) return;
    const isPack = entry.manifest.kind === 'pack';

    if (isPack) {
      // Pack plugins have no main.js — use an empty synthetic module.
      mod = {};
      registerModule(mod);

      // Register pack contributions
      if (entry.manifest.contributes?.themes) {
        registerPackThemes(pluginId, entry.manifest.contributes.themes);
      }

      rendererLog('core:plugins', 'info', `Pack plugin "${pluginId}" activated`, {
        meta: { pluginId, themes: entry.manifest.contributes?.themes?.length ?? 0 },
      });
    } else if (entry.source === 'builtin') {
      mod = usePluginStore.getState().modules[pluginId];
      if (!mod) {
        try {
          await checkPluginEffect(fence);
          mod = await loadBuiltinModule(pluginId);
          await checkPluginEffect(fence);
          if (wasOvertaken(start)) return;
        } catch (err) {
          if (err instanceof PluginEffectFenceError) throw err;
          if (wasOvertaken(start)) return;
          const errMsg = err instanceof Error ? err.message : String(err);
          const errStack = err instanceof Error ? err.stack : undefined;
          rendererLog('core:plugins', 'error', `Failed to load module for built-in plugin "${pluginId}"`, {
            meta: { pluginId, error: errMsg, stack: errStack },
          });
          return { error: `Failed to load module for built-in plugin "${pluginId}": ${errMsg}` };
        }
        if (!mod) {
          rendererLog('core:plugins', 'error', `Built-in plugin ${pluginId} has no module`);
          return;
        }
        registerModule(mod);
      } else {
        start.mod = mod;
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
        if (wasOvertaken(start)) return;
      } catch (err) {
      if (err instanceof PluginEffectFenceError) throw err;
        if (wasOvertaken(start)) return;
        const errMsg = err instanceof Error ? err.message : String(err);
        const errStack = err instanceof Error ? err.stack : undefined;
        rendererLog('core:plugins', 'error', `Failed to load module for plugin "${pluginId}"`, {
          meta: { pluginId, modulePath: fullModulePath, moduleUrl, error: errMsg, stack: errStack },
        });
        return { error: `Failed to load module due to module-graph resolution: ${errMsg}` };
      }

      // Validate that the loaded module has expected exports
      if (!mod || (typeof mod !== 'object' && typeof mod !== 'function')) {
        const errMsg = `Plugin module at "${fullModulePath}" did not export a valid module object`;
        rendererLog('core:plugins', 'error', errMsg, { meta: { pluginId, modulePath: fullModulePath } });
        return { error: errMsg };
      }

      await checkPluginEffect(fence);
      registerModule(mod);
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
      await checkPluginEffect(fence);
      if (wasOvertaken(start)) return;
      start.entered = true;
      const activate = mod.activate?.bind(mod);
      if (activate) {
        await withTimeout(`activate() for "${pluginId}"`, PLUGIN_ACTIVATE_TIMEOUT_MS, async () => {
          try {
            await activate(ctx, api);
          } finally {
            // It may end long after it was stopped or timed out, with more subscriptions by then.
            if (start.cancelled || start.undone) disposeSubscriptions(ctx);
          }
        });
      }

      // Before its hotkeys, which a newer start would otherwise take for its own
      await checkPluginEffect(fence);
      if (wasOvertaken(start)) return;
      registerManifestHotkeys(start);
    }

    // Update status
    await checkPluginEffect(fence);
    if (wasOvertaken(start)) return;
    store.setPluginStatus(pluginId, 'activated');
    contextStarts.set(ctx, start);
    activeContexts.set(contextKey, ctx);
    clearActivationFailure(pluginId, projectId);
    store.bumpContextRevision();
    return 'running';
  } catch (err) {
    if (err instanceof PluginEffectFenceError) throw err;
    const errMsg = err instanceof Error ? err.message : String(err);
    const errStack = err instanceof Error ? err.stack : undefined;
    rendererLog('core:plugins', 'error', `Error activating plugin "${pluginId}"`, {
      meta: { pluginId, source: entry.source, error: errMsg, stack: errStack },
    });
    // A detailed error: message on first line, stack on subsequent lines
    return { error: errStack ? `Activation failed: ${errMsg}\n${errStack}` : `Activation failed: ${errMsg}` };
  }
}

/** @internal — only for tests */
export function _resetActivationRetries(): void {
  for (const record of activationFailures.values()) {
    if (record.timer) clearTimeout(record.timer);
  }
  activationFailures.clear();
  lastActivationAttempt.clear();
  lastAttemptByPlugin.clear();
  inFlightBuiltinLoads.clear();
}
