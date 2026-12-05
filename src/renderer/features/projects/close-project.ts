import { create } from 'zustand';
import { showConfirmDialog } from '../../plugins/PluginDialog';
import { useProjectStore } from '../../stores/projectStore';
import { useToastStore } from '../../stores/toastStore';
import { parseNamespacedId } from '../../stores/remoteProjectStore';

/** The other computer's project whose close dialog is open; RemoteProjectCloseHost shows it. */
export const useRemoteCloseStore = create<{ target: { machine: string; projectId: string } | null }>(() => ({ target: null }));

/** Close from a menu, shortcut or command: another computer's project opens its own close dialog. */
export function closeProjectFromUi(projectId: string): void {
  const remote = parseNamespacedId(projectId);
  if (remote) {
    useRemoteCloseStore.setState({ target: { machine: remote.satelliteId, projectId: remote.agentId } });
    return;
  }
  void requestCloseProject(projectId);
}

/** Shared Close action: unregister the captured project only. No agent stop or file deletion. */
export async function requestCloseProject(projectId: string, onConfirmed?: () => void): Promise<boolean> {
  const { promise } = showConfirmDialog('Close this project? Project-specific settings may need to be reconfigured.');
  if (!(await promise)) return false;
  onConfirmed?.();
  return unregisterProject(projectId);
}

/** Unregister without asking, for a caller that has already confirmed. A failure shows the Close error. */
export async function unregisterProject(projectId: string): Promise<boolean> {
  try {
    await useProjectStore.getState().removeProject(projectId);
    return true;
  } catch {
    // telemetry-exempt: show a fixed error; project paths and raw IPC errors stay private.
    useToastStore.getState().addToast('Could not close the project. Try again.', 'error');
    return false;
  }
}
