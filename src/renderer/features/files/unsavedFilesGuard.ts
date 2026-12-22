import { UNSAVED_CHANGES_QUERY_EVENT } from '../../../shared/unsaved-changes';
import { showConfirmDialog } from '../../plugins/PluginDialog';
import { getDirtyFileNames } from '../../plugins/builtin/files/state';
import { registerNavigationGuard } from '../../stores/navigationGuard';
import { joinNames } from '../agents/settings/joinNames';

/** Unsaved text held outside the Files tab, such as a canvas file card's. */
export interface UnsavedDraftSource {
  /** The files with unsaved text now. */
  names: () => string[];
  /** Drop that text. Called only after the person chooses to discard. */
  discard: () => void;
}

const sources = new Set<UnsavedDraftSource>();
let installs = 0;
let detach: (() => void) | null = null;

function unsavedNames(): string[] {
  return [...new Set([...getDirtyFileNames(), ...[...sources].flatMap((source) => source.names())])];
}

const hasUnsaved = () => unsavedNames().length > 0;

/**
 * Keeps unsaved file edits from being dropped silently (#6130): opening
 * another project unloads the Files plugin, and closing or reloading the window
 * loses the drafts. One guard per window however often it is installed, so one
 * question covers every draft. Returns a function that releases this install.
 */
export function installUnsavedFilesGuard(): () => void {
  if (installs++ === 0) detach = attachGuard();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--installs > 0) return;
    detach?.();
    detach = null;
  };
}

/**
 * Add drafts the guard must also protect. Registering installs the shared guard
 * if App hasn't mounted it (tests, standalone mounts). Returns a function that
 * removes the source.
 */
export function registerUnsavedDraftSource(source: UnsavedDraftSource): () => void {
  sources.add(source);
  const release = installUnsavedFilesGuard();
  return () => {
    sources.delete(source);
    release();
  };
}

function attachGuard(): () => void {
  /** Navigations waiting on the open question; null while nothing is asked. */
  let queued: Array<() => void> | null = null;

  const removeGuard = registerNavigationGuard({
    scope: 'project',
    blocks: hasUnsaved,
    pending: () => queued !== null,
    ask: (proceed) => {
      if (queued) {
        queued.push(proceed);
        return;
      }
      queued = [proceed];
      const names = unsavedNames();
      const { promise } = showConfirmDialog(
        `Your unsaved changes to ${joinNames(names)} will be lost.`,
        { confirmLabel: 'Discard and leave', destructive: true },
      );
      void promise.then((leave) => {
        const waiting = queued ?? [];
        queued = null;
        if (!leave) return;
        sources.forEach((source) => source.discard());
        waiting.forEach((run) => run());
      });
    },
  });

  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (!hasUnsaved()) return;
    event.preventDefault();
    event.returnValue = '';
  };
  const onQuery = (event: Event) => {
    if (hasUnsaved()) event.preventDefault();
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener(UNSAVED_CHANGES_QUERY_EVENT, onQuery);

  return () => {
    removeGuard();
    window.removeEventListener('beforeunload', onBeforeUnload);
    window.removeEventListener(UNSAVED_CHANGES_QUERY_EVENT, onQuery);
  };
}
