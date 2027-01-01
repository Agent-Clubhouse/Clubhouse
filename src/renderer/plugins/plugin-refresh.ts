/** Reading the installed plugins again, and starting, reloading or stopping what changed. */
import { permissionsToApprove } from './accepted-permissions';
import { validateManifest } from '../../shared/manifest-validator';
import { activatePlugin } from './plugin-activation';
import { holdForApproval } from './plugin-approval';
import { hotReloadPlugin } from './plugin-hot-reload';
import { incompatibleManifest, skipForIdConflict } from './plugin-manifest-checks';
import { registerPackThemes, unregisterPackThemes } from './plugin-pack-themes';
import { activeContextKeys, activeContexts, isStillOpen, runsInApp, runsInProjects } from './plugin-starts';
import { stopPlugin } from './plugin-stop';
import { usePluginStore } from './plugin-store';
import { rendererLog } from './renderer-logger';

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
      } catch (err) { // telemetry-exempt: the plugin is marked errored with the reload failure, shown to the user.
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
