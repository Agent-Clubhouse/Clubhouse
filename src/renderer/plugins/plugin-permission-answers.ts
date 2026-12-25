/** What a person answers when a plugin asks for permissions. */
import { acceptPermissions, declinePermissions, forgetDecline, hasAnswer } from './accepted-permissions';
import type { OpenProject } from './open-project';
import { forgetPermissionViolations } from './plugin-api-shared';
import { holdForApproval, PERMISSIONS_DECLINED } from './plugin-approval';
import { startPlugin } from './plugin-scopes';
import { usePluginStore } from './plugin-store';
import { rendererLog } from './renderer-logger';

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
