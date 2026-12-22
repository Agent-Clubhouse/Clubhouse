import { UNSAVED_CHANGES_QUERY_EVENT } from '../../../shared/unsaved-changes';
import { showConfirmDialog } from '../../plugins/PluginDialog';
import { getDirtyFileNames, hasDirtyFiles } from '../../plugins/builtin/files/state';
import { registerNavigationGuard } from '../../stores/navigationGuard';
import { joinNames } from '../agents/settings/joinNames';

/**
 * Keeps unsaved Files edits from being dropped silently (#6130): opening
 * another project unloads the Files plugin, and closing or reloading the window
 * loses the drafts. Returns a function that removes the guard.
 */
export function installUnsavedFilesGuard(): () => void {
  /** Navigations waiting on the open question; null while nothing is asked. */
  let queued: Array<() => void> | null = null;

  const removeGuard = registerNavigationGuard({
    scope: 'project',
    blocks: hasDirtyFiles,
    pending: () => queued !== null,
    ask: (proceed) => {
      if (queued) {
        queued.push(proceed);
        return;
      }
      queued = [proceed];
      const names = [...new Set(getDirtyFileNames())];
      const { promise } = showConfirmDialog(
        `Your unsaved changes to ${joinNames(names)} will be lost.`,
        { confirmLabel: 'Discard and leave', destructive: true },
      );
      void promise.then((leave) => {
        const waiting = queued ?? [];
        queued = null;
        if (leave) waiting.forEach((run) => run());
      });
    },
  });

  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (!hasDirtyFiles()) return;
    event.preventDefault();
    event.returnValue = '';
  };
  const onQuery = (event: Event) => {
    if (hasDirtyFiles()) event.preventDefault();
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener(UNSAVED_CHANGES_QUERY_EVENT, onQuery);

  return () => {
    removeGuard();
    window.removeEventListener('beforeunload', onBeforeUnload);
    window.removeEventListener(UNSAVED_CHANGES_QUERY_EVENT, onQuery);
  };
}
