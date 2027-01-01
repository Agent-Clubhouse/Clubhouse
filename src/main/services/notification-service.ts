import { NOTIFICATION_SETTINGS_FILENAME, NOTIFICATION_SETTINGS_DEFAULTS } from '../../shared/remote-notification-settings';
import { app, BrowserWindow, nativeImage, NativeImage, Notification } from 'electron';
import { NotificationSettings } from '../../shared/types';
import { IPC } from '../../shared/ipc-channels';
import { createSettingsStore } from './settings-store';
import { broadcastToAllWindows } from '../util/ipc-broadcast';

/**
 * Lazily resolved icon for Windows toast notifications.
 * Windows notifications need an explicit icon; on macOS the app icon is used automatically.
 * We extract it from the running exe so it works in both dev and packaged builds.
 */
let iconResolved = false;
let cachedIcon: NativeImage | undefined;
function getNotificationIcon(): NativeImage | undefined {
  if (process.platform !== 'win32') return undefined;
  if (iconResolved) return cachedIcon;
  iconResolved = true;
  try {
    const icon = nativeImage.createFromPath(app.getPath('exe'));
    cachedIcon = icon.isEmpty() ? undefined : icon;
  } catch {
    // telemetry-exempt: no exe icon falls back to the default notification icon.
    cachedIcon = undefined;
  }
  return cachedIcon;
}

const store = createSettingsStore<NotificationSettings>(NOTIFICATION_SETTINGS_FILENAME, { ...NOTIFICATION_SETTINGS_DEFAULTS }, undefined, { audit: { key: 'notifications' } });

export const getSettings = store.get;
export const saveSettings = store.save;

/** Auto-dismiss timeout in milliseconds */
const DISMISS_TIMEOUT_MS = 5_000;

/**
 * Active notifications keyed by `agentId:projectId`.
 * Each entry holds the Notification instance and its auto-dismiss timer.
 */
const activeNotifications = new Map<string, { notification: Notification; timer: ReturnType<typeof setTimeout> }>();

function notificationKey(agentId: string, projectId: string): string {
  return `${agentId}:${projectId}`;
}

/** Stop tracking a notification that is gone from the screen. */
function forgetEntry(key: string): void {
  clearTimeout(activeNotifications.get(key)?.timer);
  activeNotifications.delete(key);
}

function clearEntry(key: string): void {
  activeNotifications.get(key)?.notification.close();
  forgetEntry(key);
}

export function sendNotification(
  title: string,
  body: string,
  silent: boolean,
  agentId?: string,
  projectId?: string,
  requestKey?: string,
): void {
  if (!Notification.isSupported()) return;

  // If there's already a notification for this agent, close it first
  const key = agentId && projectId ? notificationKey(agentId, projectId) : undefined;
  if (key) clearEntry(key);

  const icon = getNotificationIcon();
  const n = new Notification({ title, body, silent, ...(icon ? { icon } : {}) });
  n.on('click', () => {
    // Focus the first available window to bring the app to the foreground
    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    // Broadcast navigation event to ALL windows so pop-outs stay in sync
    if (key) {
      if (requestKey === undefined) broadcastToAllWindows(IPC.APP.NOTIFICATION_CLICKED, agentId, projectId);
      else broadcastToAllWindows(IPC.APP.NOTIFICATION_CLICKED, agentId, projectId, requestKey);
      forgetEntry(key);
    }
  });

  n.on('close', () => {
    // Clean up tracking when OS dismisses the notification
    if (key) forgetEntry(key);
  });

  n.show();

  // Track and auto-dismiss
  if (key) {
    activeNotifications.set(key, { notification: n, timer: setTimeout(() => clearEntry(key), DISMISS_TIMEOUT_MS) });
  } else {
    // Notifications without agent context still auto-dismiss
    setTimeout(() => n.close(), DISMISS_TIMEOUT_MS);
  }
}

/**
 * Programmatically close any active notification for a given agent.
 * Called from the renderer when the user navigates to the agent view.
 */
export function closeNotification(agentId: string, projectId: string): void {
  clearEntry(notificationKey(agentId, projectId));
}
