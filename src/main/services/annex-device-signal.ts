/**
 * Says the Annex device list may have changed (#3057). Peers, the client's
 * satellite connections and the server's sockets each call `devicesChanged`;
 * listeners hear once per burst, so a reconnect storm sends one update.
 */
import { listenerSet } from '../util/listener-set';

const DEBOUNCE_MS = 50;

export type DeviceChange = 'topology' | 'last-seen';

const listeners = listenerSet<[change: DeviceChange]>();
const presenceListeners = listenerSet();
let pendingChange: DeviceChange = 'last-seen';
let timer: ReturnType<typeof setTimeout> | null = null;

/** Timestamp refreshes still reach Settings and presence, but do not change topology. */
export function devicesChanged(change: DeviceChange = 'topology'): void {
  if (change === 'topology') pendingChange = 'topology';
  presenceListeners.emitToCurrent();
  if (listeners.size() === 0) { pendingChange = 'last-seen'; return; }
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    const change = pendingChange;
    pendingChange = 'last-seen';
    listeners.emitToCurrent(change);
  }, DEBOUNCE_MS);
  timer.unref?.();
}

/** Presence observes every transition, including ones within a Settings update burst. */
export const onDevicePresenceChanged = presenceListeners.on;

export const onDevicesChanged = listeners.on;

/** Test helper: forget listeners and any pending update. */
export function resetDeviceSignalForTests(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  pendingChange = 'last-seen';
  listeners.clear();
  presenceListeners.clear();
}
