import type { PluginAPI } from '../../../../shared/plugin-types';
import { resolvePath } from '../../plugin-api-files';
import { isRemoteProjectId } from '../../remote-files';

export interface DeleteEntry {
  /** Path relative to `api.context.projectPath`, as the Files API takes it. */
  rel: string;
  /** Shown in the confirmation. */
  name: string;
}

/** Shows the user a failure; the Files tab passes its toast. */
export type NotifyFailure = (message: string) => void;

/** What the platform calls its Trash. */
export function trashName(): string {
  return window.clubhouse?.platform === 'win32' ? 'Recycle Bin' : 'Trash';
}

const plural = (n: number) => `${n} item${n === 1 ? '' : 's'}`;

/**
 * Moving to the Trash is only for files on this computer. A project on another
 * computer has no Trash here, so its deletes stay permanent and say so.
 */
function localTrash(api: PluginAPI): ((rel: string) => Promise<void>) | undefined {
  const projectId = api.context.projectId;
  const projectPath = api.context.projectPath;
  const trash = window.clubhouse?.file?.trash;
  if (!projectPath || (projectId && isRemoteProjectId(projectId)) || typeof trash !== 'function') return undefined;
  // The same resolution (and traversal check) api.files.delete uses for this root.
  return (rel) => trash(resolvePath(projectPath, rel));
}

/**
 * Deletes the Files tab's selected entries after the user confirms.
 *
 * - Local: moves them to the Trash. Anything the Trash refuses (a network
 *   volume, a Linux session without a trash service) is deleted permanently
 *   only after a second, explicit confirmation.
 * - Remote: deletes permanently, as before, with a destructive confirmation.
 *
 * Returns false when the user cancelled before anything changed.
 */
export async function deleteEntries(api: PluginAPI, entries: DeleteEntry[], notify?: NotifyFailure): Promise<boolean> {
  if (entries.length === 0) return false;
  const single = entries.length === 1 ? entries[0] : undefined;
  const trash = localTrash(api);

  if (!trash) {
    const confirmed = await api.ui.showConfirm(
      single ? `Delete "${single.name}"? This cannot be undone.` : `Delete ${plural(entries.length)}? This cannot be undone.`,
      { destructive: true, confirmLabel: 'Delete' },
    );
    if (!confirmed) return false;
    await deletePermanently(api, entries, entries.length, notify);
    return true;
  }

  const bin = trashName();
  const confirmed = await api.ui.showConfirm(
    single ? `Move "${single.name}" to the ${bin}?` : `Move ${plural(entries.length)} to the ${bin}?`,
    { destructive: true, confirmLabel: `Move to ${bin}` },
  );
  if (!confirmed) return false;

  const refused: DeleteEntry[] = [];
  for (const entry of entries) {
    try {
      await trash(entry.rel);
    } catch { // telemetry-exempt: the main handler counts trash errors; the user is asked about each refused item next
      refused.push(entry);
    }
  }
  if (refused.length === 0) return true;

  const permanent = await api.ui.showConfirm(
    refused.length === 1
      ? `"${refused[0].name}" can't be moved to the ${bin}. Delete it permanently?`
      : `${refused.length} of ${plural(entries.length)} can't be moved to the ${bin}. Delete them permanently?`,
    { destructive: true, confirmLabel: 'Delete permanently' },
  );
  if (!permanent) return true;
  await deletePermanently(api, refused, entries.length, notify);
  return true;
}

/** A single entry's failure propagates as before; a multi-delete keeps going and reports the count. */
async function deletePermanently(api: PluginAPI, entries: DeleteEntry[], total: number, notify?: NotifyFailure): Promise<void> {
  if (total === 1) {
    await api.files.delete(entries[0].rel);
    return;
  }
  let failed = 0;
  for (const entry of entries) {
    try {
      await api.files.delete(entry.rel);
    } catch { // telemetry-exempt: main's fileOp handler counts local delete errors only; a remote (Annex) delete has no such count. A failed reply is counted as "could not be deleted" and shown below, but the item may already be gone (a reply can be lost after a committed delete).
      failed += 1;
    }
  }
  if (failed > 0) {
    const message = `${failed} of ${plural(total)} could not be deleted.`;
    api.ui.showError(message);
    notify?.(message);
  }
}
