/** Keeping a plugin from running until a person accepts the permissions it asks for. */
import type { PluginRegistryEntry } from '../../shared/plugin-types';
import { permissionsToApprove, wereDeclined } from './accepted-permissions';
import { checkPluginEffect, type PluginEffectFence } from './plugin-effect-fence';
import { liveStarts, type PluginStart } from './plugin-starts';
import { stopPlugin } from './plugin-stop';
import { usePluginStore } from './plugin-store';
import { rendererLog } from './renderer-logger';

export const PERMISSIONS_DECLINED = 'New permissions were not approved. To be asked again, turn the plugin off and then on.';

/**
 * Keeps an external plugin from starting while it asks for permissions the
 * person hasn't accepted: it waits for approval, or stays off when they already
 * said no to the same ones. Returns whether it was kept from starting. If not,
 * `start.stopped` gets what this stopped before the permissions were accepted.
 */
export async function holdForApproval(pluginId: string, fence?: PluginEffectFence, start?: PluginStart): Promise<boolean> {
  let entry: PluginRegistryEntry | undefined = usePluginStore.getState().plugins[pluginId];
  if (!entry || entry.source === 'builtin') return false;
  let missing = await permissionsToApprove(entry.manifest);
  await checkPluginEffect(fence);
  if (missing.length > 0) {
    const stopped = [...(start && !start.cancelled ? [start] : []), ...liveStarts(pluginId)];
    // Nothing of it keeps running meanwhile.
    await stopPlugin(pluginId, fence);
    // It may have been approved, replaced or removed while it stopped.
    entry = usePluginStore.getState().plugins[pluginId];
    if (!entry || entry.status === 'incompatible') return true;
    missing = await permissionsToApprove(entry.manifest);
    if (start && missing.length === 0) start.stopped = stopped;
  }
  if (missing.length === 0) return false;
  const store = usePluginStore.getState();
  if (wereDeclined(pluginId, missing)) {
    store.setPendingPermissions(pluginId, undefined);
    store.setPluginStatus(pluginId, 'disabled', PERMISSIONS_DECLINED);
  } else {
    store.setPluginStatus(pluginId, 'pending-approval');
    store.setPendingPermissions(pluginId, missing);
  }
  rendererLog('core:plugins', 'info', `Not starting ${pluginId}: it asks for permissions that aren't approved`, {
    meta: { pluginId, permissions: missing },
  });
  return true;
}
