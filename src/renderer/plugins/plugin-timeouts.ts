/** How long a plugin's own code and its IPC calls may take. */

// Activation awaits several IPC round-trips into the main process. If the
// main process is busy (e.g. mid app-update) one of those can hang forever,
// which used to leave the plugin — and any canvas widget it provides —
// spinning until a full app restart. Each await is bounded instead.

/** Timeout for a single IPC round-trip during activation. */
export const PLUGIN_IPC_TIMEOUT_MS = 10_000;
/** Timeout for the plugin's own activate() hook. */
export const PLUGIN_ACTIVATE_TIMEOUT_MS = 20_000;
/** Timeout for the plugin's own deactivate() hook. */
export const PLUGIN_DEACTIVATE_TIMEOUT_MS = 10_000;

export class PluginActivationTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = 'PluginActivationTimeoutError';
  }
}

/**
 * Bound a promise by `timeoutMs`. The AbortSignal is handed to `work` so
 * abort-aware callees can bail early; IPC calls that ignore it are simply
 * abandoned — the timeout still unblocks activation either way.
 */
export async function withTimeout<T>(
  label: string,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new PluginActivationTimeoutError(label, timeoutMs));
    }, timeoutMs);
  });
  try {
    return await Promise.race([work(controller.signal), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
