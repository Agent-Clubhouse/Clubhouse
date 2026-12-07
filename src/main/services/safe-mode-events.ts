/**
 * Lightweight event hub notifying listeners (such as `PluginBroker`) when safe
 * mode is activated, without introducing a circular dependency between
 * `safe-mode.ts` and `plugin-broker.ts` or disturbing `safe-mode` test mocks.
 */
type SafeModeActivatedListener = () => void;

const listeners = new Set<SafeModeActivatedListener>();

export function onSafeModeActivated(listener: SafeModeActivatedListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitSafeModeActivated(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // telemetry-exempt: listener failures must never interrupt safe-mode startup
    }
  }
}
