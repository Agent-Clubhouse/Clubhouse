/**
 * Lightweight event hub notifying listeners (such as `PluginBroker`) when safe
 * mode is activated, without introducing a circular dependency between
 * `safe-mode.ts` and `plugin-broker.ts` or disturbing `safe-mode` test mocks.
 */
import { listenerSet } from '../util/listener-set';

const listeners = listenerSet();

export const onSafeModeActivated = listeners.on;

export function emitSafeModeActivated(): void {
  listeners.emitToCurrent();
}
