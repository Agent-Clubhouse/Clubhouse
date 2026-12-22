/** Passive fixed-file source only. No transport, SettingsStore load, or mutation authority. */
import * as path from 'path';
import { app } from 'electron';
import { capturePassive, readPassiveJsonFile } from './passive-json-file';
import { NOTIFICATION_SETTINGS_FILENAME, NOTIFICATION_SNAPSHOT_LIMITS, projectNotificationSnapshot, type RemoteNotificationSnapshot } from '../../shared/remote-notification-settings';

interface Observation { value: RemoteNotificationSnapshot; key: string | null }
const unavailable = (reason: Extract<RemoteNotificationSnapshot, { state: 'unavailable' }>['reason']): Observation => ({ value: { version: 1, state: 'unavailable', reason }, key: null });
const REASONS = { changed: 'unreadable', unreadable: 'unreadable', limit: 'too_large', invalid: 'invalid' } as const;
function observe(root: string): Observation {
  const file = readPassiveJsonFile([root], path.join(root, NOTIFICATION_SETTINGS_FILENAME), NOTIFICATION_SNAPSHOT_LIMITS.primaryBytes);
  if ('reason' in file) return unavailable(REASONS[file.reason]);
  // Without the data folder there is nothing to say about what is saved in it.
  return file.missing === 'folder' ? unavailable('unreadable') : { value: projectNotificationSnapshot(file.raw, file.missing === 'file'), key: file.key };
}

export interface RemoteNotificationSource {
  value: RemoteNotificationSnapshot;
  /** Synchronous final-publication witness. Once retired it cannot be resurrected. */
  current(): boolean;
}
export function captureRemoteNotificationSettings(): RemoteNotificationSource {
  const { original, current } = capturePassive(() => app.getPath('userData'), observe);
  return { value: (original ?? unavailable('unreadable')).value, current };
}
