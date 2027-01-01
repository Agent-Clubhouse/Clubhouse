import type { Disposable, PluginContext, PluginManifest, PluginPermission } from '../../shared/plugin-types';
import { rendererLog } from './renderer-logger';
import { tel } from '../telemetry';
import { usePluginStore } from './plugin-store';
import { saveAppEnabled } from './system-storage';

// Keep one captured context per activation: MCP token lifetime is keyed by
// context object identity, so rebuilding an API must reuse the same snapshot.
const boundContexts = new WeakMap<PluginContext, PluginContext>();

export function bindPluginContext(ctx: PluginContext): PluginContext {
  let bound = boundContexts.get(ctx);
  if (!bound) {
    bound = Object.freeze({ ...ctx });
    boundContexts.set(ctx, bound);
  }
  return bound;
}

/** The subscriptions of contexts that were stopped. A context and its bound copy share them. */
const endedSubscriptions = new WeakSet<Disposable[]>();

/** Marks a context as stopped for good, so a call that comes late registers nothing over a newer start. */
export function endContext(ctx: PluginContext): void {
  endedSubscriptions.add(ctx.subscriptions);
}

export const hasContextEnded = (ctx: PluginContext): boolean => endedSubscriptions.has(ctx.subscriptions);

/** What registering returns once the context has ended. */
export const NOTHING_TO_DISPOSE: Disposable = { dispose: () => {} };

/**
 * Creates a Proxy that defers scope-violation errors to invocation time.
 *
 * Why not throw on property access?  React 19 dev-mode's `addObjectDiffToProperties`
 * enumerates prop values when diffing component renders.  If the `api` object is passed
 * as a prop, React will read `api.projects` (the Proxy), then inspect its properties —
 * triggering the `get` trap.  Throwing there crashes the app.
 *
 * Instead, `get` returns a function that throws when *called* (or when cast to a
 * primitive).  This keeps React's enumeration safe while still giving plugin authors a
 * clear error at the call-site.
 */
export function unavailableAPIProxy<T>(apiName: string, scope: string): T {
  return new Proxy({} as object, {
    get(_t, prop) {
      // Symbols (Symbol.toPrimitive, Symbol.iterator, $$typeof, etc.) — safe to ignore
      if (typeof prop === 'symbol') return undefined;
      // Return a callable that throws on invocation
      return function unavailable() {
        throw new Error(`api.${apiName} is not available for ${scope}-scoped plugins`);
      };
    },
  }) as T;
}

/** One-shot guard: tracks `pluginId:permission` pairs already enforced since the plugin was turned on. */
const enforcedViolations = new Set<string>();

/** Reset enforced violations — only for tests. */
export function _resetEnforcedViolations(): void {
  enforcedViolations.clear();
}

/** Lets a plugin that is turned on again be turned off again for the same call. */
export function forgetPermissionViolations(pluginId: string): void {
  for (const key of enforcedViolations) if (key.startsWith(`${pluginId}:`)) enforcedViolations.delete(key);
}

export function handlePermissionViolation(pluginId: string, permission: PluginPermission, apiName: string): void {
  const key = `${pluginId}:${permission}`;
  if (enforcedViolations.has(key)) return;
  enforcedViolations.add(key);

  const store = usePluginStore.getState();
  const entry = store.plugins[pluginId];
  const pluginName = entry?.manifest.name ?? pluginId;

  store.recordPermissionViolation({
    pluginId,
    pluginName,
    permission,
    apiName,
    timestamp: Date.now(),
  });

  rendererLog('core:plugins', 'error', `Permission violation: plugin '${pluginId}' tried to use api.${apiName} without '${permission}' permission`);

  setTimeout(async () => {
    try {
      const loader = await import('./plugin-loader');
      const s = usePluginStore.getState();
      // Off first, so nothing starts it again while it stops.
      s.disableApp(pluginId);
      s.setPluginStatus(pluginId, 'disabled', `Disabled: used api.${apiName} without '${permission}' permission`);
      // Saved first, without waiting for it: a failed save still stops the plugin, and a slow stop is already saved.
      await Promise.all([saveAppEnabled(), loader.stopPlugin(pluginId)]);
    } catch (err) {
      tel.exception(err, { handled: true });
      rendererLog('core:plugins', 'error', `Failed to disable plugin '${pluginId}' after permission violation`, {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    }
  }, 0);
}

/**
 * Same pattern as `unavailableAPIProxy`, but for permission denial.
 * Defers errors to invocation time so React 19 dev-mode prop enumeration stays safe.
 */
export function permissionDeniedProxy<T>(pluginId: string, permission: PluginPermission, apiName: string): T {
  return new Proxy({} as object, {
    get(_t, prop) {
      if (typeof prop === 'symbol') return undefined;
      return function permissionDenied() {
        handlePermissionViolation(pluginId, permission, apiName);
        throw new Error(`Plugin '${pluginId}' requires '${permission}' permission to use api.${apiName}`);
      };
    },
  }) as T;
}

/** Renderer API gating only; the shared preload bridge is still reachable by same-realm plugins (#2080). */
export function hasPermission(manifest: PluginManifest | undefined, perm: PluginPermission): boolean {
  if (!manifest) return false;
  return Array.isArray(manifest.permissions) && manifest.permissions.includes(perm);
}

/** Throws unless the manifest has the permission, `purpose` ending the sentence. With `violation`, also turns the plugin off for trying. */
export function requirePermission(
  pluginId: string, manifest: PluginManifest | undefined, permission: PluginPermission, purpose: string, violation?: string,
): void {
  if (hasPermission(manifest, permission)) return;
  if (violation) handlePermissionViolation(pluginId, permission, violation);
  throw new Error(`Plugin '${pluginId}' requires '${permission}' permission${purpose}`);
}

/** Throws unless the plugin is on in the target project too: both projects must agree. An app-scoped plugin is on in all of them. */
export function requireEnabledInProject(pluginId: string, project: { id: string; name: string }, access: string): void {
  const { projectEnabled, appEnabled } = usePluginStore.getState();
  if (appEnabled.includes(pluginId) || projectEnabled[project.id]?.includes(pluginId)) return;
  throw new Error(
    `Plugin '${pluginId}' is not enabled in target project '${project.name}'. ` +
    `Cross-project ${access} requires the plugin to be enabled in both projects.`,
  );
}

/**
 * Wraps API construction with scope check (existing) then permission check (new).
 * - scope denied → unavailableAPIProxy
 * - permission denied → permissionDeniedProxy
 * - both pass → construct API normally
 */
export function gated<T>(
  scopeAvailable: boolean,
  scopeLabel: string,
  apiName: string,
  permission: PluginPermission,
  pluginId: string,
  manifest: PluginManifest | undefined,
  construct: () => T,
): T {
  if (!scopeAvailable) return unavailableAPIProxy<T>(apiName, scopeLabel);
  if (!hasPermission(manifest, permission)) return permissionDeniedProxy<T>(pluginId, permission, apiName);
  return construct();
}
