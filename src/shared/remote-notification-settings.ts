import type { NotificationSettings } from './types';

export const NOTIFICATION_SETTINGS_FILENAME = 'notification-settings.json';
export const NOTIFICATION_SETTINGS_DEFAULTS: Readonly<NotificationSettings> = Object.freeze({
  enabled: true, permissionNeeded: true, agentIdle: false, agentStopped: false,
  agentError: false, agentRequestedAttention: true, playSound: true,
});
export const NOTIFICATION_SETTING_KEYS = ['enabled', 'permissionNeeded', 'agentIdle', 'agentStopped', 'agentError', 'agentRequestedAttention', 'playSound'] as const;
export const NOTIFICATION_SNAPSHOT_LIMITS = { primaryBytes: 64 * 1024 } as const;
export type NotificationSettingValue = { stored: boolean | null; effective: boolean; source: 'saved' | 'default' };
export type RemoteNotificationSnapshot =
  | { version: 1; state: 'available'; primary: 'missing' | 'present'; fields: Record<keyof NotificationSettings, NotificationSettingValue> }
  | { version: 1; state: 'unavailable'; reason: 'unreadable' | 'invalid' | 'unsupported_version' | 'too_large' };
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const keys = (value: Record<string, unknown>, allowed: readonly string[]) => Object.keys(value).every(key => allowed.includes(key));

/** Unknown fields stay private. Invalid known values never become invented Off/default values. */
export function projectNotificationSnapshot(primary: unknown, missing = false): RemoteNotificationSnapshot {
  if (!missing && !object(primary)) return { version: 1, state: 'unavailable', reason: 'invalid' };
  const raw = missing ? {} : primary as Record<string, unknown>;
  if (raw.version !== undefined && raw.version !== 1) return { version: 1, state: 'unavailable', reason: 'unsupported_version' };
  if (NOTIFICATION_SETTING_KEYS.some(key => Object.prototype.hasOwnProperty.call(raw, key) && typeof raw[key] !== 'boolean')) return { version: 1, state: 'unavailable', reason: 'invalid' };
  const fields = Object.fromEntries(NOTIFICATION_SETTING_KEYS.map(key => {
    const saved = Object.prototype.hasOwnProperty.call(raw, key);
    return [key, { stored: saved ? raw[key] : null, effective: saved ? raw[key] : NOTIFICATION_SETTINGS_DEFAULTS[key], source: saved ? 'saved' : 'default' }];
  })) as Record<keyof NotificationSettings, NotificationSettingValue>;
  return { version: 1, state: 'available', primary: missing ? 'missing' : 'present', fields };
}

export function isRemoteNotificationSnapshot(value: unknown): value is RemoteNotificationSnapshot {
  if (!object(value) || value.version !== 1) return false;
  if (value.state === 'unavailable') return keys(value, ['version', 'state', 'reason']) && ['unreadable', 'invalid', 'unsupported_version', 'too_large'].includes(value.reason as string);
  if (value.state !== 'available' || !keys(value, ['version', 'state', 'primary', 'fields']) || !['missing', 'present'].includes(value.primary as string)
    || !object(value.fields) || Object.keys(value.fields).length !== NOTIFICATION_SETTING_KEYS.length || !keys(value.fields, NOTIFICATION_SETTING_KEYS)) return false;
  return NOTIFICATION_SETTING_KEYS.every(key => {
    const row = (value.fields as Record<string, unknown>)[key];
    return object(row) && keys(row, ['stored', 'effective', 'source']) && typeof row.effective === 'boolean'
      && (row.source === 'saved' ? typeof row.stored === 'boolean' && row.effective === row.stored && value.primary === 'present'
        : row.source === 'default' && row.stored === null && row.effective === NOTIFICATION_SETTINGS_DEFAULTS[key]);
  });
}
