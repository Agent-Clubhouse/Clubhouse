import { describe, expect, it } from 'vitest';
import { NOTIFICATION_SETTINGS_DEFAULTS, NOTIFICATION_SETTING_KEYS, projectNotificationSnapshot, isRemoteNotificationSnapshot } from './remote-notification-settings';

describe('passive notification snapshot contract', () => {
  it('shares exactly the existing seven defaults and distinguishes missing, partial, saved false and saved default', () => {
    expect(Object.keys(NOTIFICATION_SETTINGS_DEFAULTS)).toEqual([...NOTIFICATION_SETTING_KEYS]);
    const missing = projectNotificationSnapshot(null, true);
    expect(isRemoteNotificationSnapshot(missing)).toBe(true);
    expect(missing).toMatchObject({ state: 'available', primary: 'missing', fields: { enabled: { stored: null, effective: true, source: 'default' } } });
    const present = projectNotificationSnapshot({ enabled: false, permissionNeeded: true });
    expect(present).toMatchObject({ state: 'available', primary: 'present', fields: {
      enabled: { stored: false, effective: false, source: 'saved' }, permissionNeeded: { stored: true, effective: true, source: 'saved' },
      agentIdle: { stored: null, effective: false, source: 'default' },
    } });
    expect(isRemoteNotificationSnapshot(present)).toBe(true);
  });
  it.each([null, [], false, 'PRIVATE', { enabled: 'false' }, { playSound: null }, { enabled: 0 }])('never invents values from invalid known settings (%j)', value => {
    expect(projectNotificationSnapshot(value)).toEqual({ version: 1, state: 'unavailable', reason: 'invalid' });
  });
  it('rejects newer versions and never projects unknown fields, secrets or prototype values', () => {
    expect(projectNotificationSnapshot({ version: 2 })).toEqual({ version: 1, state: 'unavailable', reason: 'unsupported_version' });
    const projected = projectNotificationSnapshot({ version: 1, password: 'PRIVATE_TOKEN', extra: { enabled: false } });
    expect(isRemoteNotificationSnapshot(projected)).toBe(true); expect(JSON.stringify(projected)).not.toContain('PRIVATE_TOKEN');
    expect(projectNotificationSnapshot(Object.create({ enabled: false }))).toMatchObject({ fields: { enabled: { effective: true, source: 'default' } } });
  });
  it('refuses extra output, missing fields, contradictory provenance and false default claims', () => {
    const source = projectNotificationSnapshot({ enabled: false });
    if (source.state !== 'available') throw new Error('fixture unavailable');
    for (const value of [{ ...source, file: '/private' }, { ...source, fields: {} }, { ...source, primary: 'missing' },
      { ...source, fields: { ...source.fields, enabled: { stored: true, effective: false, source: 'saved' } } },
      { ...source, fields: { ...source.fields, enabled: { stored: null, effective: false, source: 'default' } } },
      { version: 1, state: 'unavailable', reason: 'PRIVATE_NATIVE_ERROR' }, { version: 1, state: 'unavailable', reason: 'invalid', fields: source.fields }]) {
      expect(isRemoteNotificationSnapshot(value)).toBe(false);
    }
  });
});
