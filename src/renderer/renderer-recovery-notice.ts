import { rendererLog } from './plugins/renderer-logger';
import { useToastStore } from './stores/toastStore';

export const RENDERER_RECOVERY_MESSAGE = 'The window was reloaded after a crash. Your agents kept running.';

/** Shows the notice when main reloaded this window after its renderer died (#4507). Never throws. */
export async function showRendererRecoveryNotice(): Promise<void> {
  try {
    if (await window.clubhouse.app.takeRendererRecoveryNotice()) {
      useToastStore.getState().addToast(RENDERER_RECOVERY_MESSAGE, 'info');
    }
  } catch (err) {
    rendererLog('core:process', 'warn', 'Could not read the renderer recovery notice', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  }
}
