import { describe, expect, it } from 'vitest';
import {
  CONTROLLER_LINK_STATE_LABELS, isPublishedDispatcherState, PUBLISHED_DISPATCHER_STATES,
  REMOTE_DISPATCHER_STATE_LABELS, remoteDispatcherLabel,
} from './dispatcher-presence';

describe('Dispatcher presence', () => {
  it('accepts only the three states a peer can publish', () => {
    const published = ['online', 'working', 'asleep'];
    expect(PUBLISHED_DISPATCHER_STATES).toStrictEqual(published);
    for (const state of published) expect(isPublishedDispatcherState(state)).toBe(true);
    for (const invalid of ['offline', 'off', 'unknown', 'Online', ' online ', null, undefined, true, 1, ['online']]) {
      expect(isPublishedDispatcherState(invalid)).toBe(false);
    }
  });

  it('trims only the Dispatcher name and preserves the machine name verbatim', () => {
    expect(remoteDispatcherLabel('  Night Shift\t', 'Studio Mac ')).toBe('Night Shift on Studio Mac ');
  });

  it.each(['', ' \t ', null, undefined])('uses the default name for %j', name => {
    expect(remoteDispatcherLabel(name, 'Laptop')).toBe('Dispatcher on Laptop');
  });

  it('distinguishes remote status from controller link status, including legacy tripped links', () => {
    expect(REMOTE_DISPATCHER_STATE_LABELS).toStrictEqual({
      online: 'Online', working: 'Working', asleep: 'Asleep',
      offline: 'Offline', off: 'Turned off', unknown: 'Not known yet',
    });
    expect(CONTROLLER_LINK_STATE_LABELS).toStrictEqual({
      active: 'Connection active', paused: 'Connection paused',
      tripped: 'Connection tripped', unavailable: 'Connection unavailable',
    });
  });
});
