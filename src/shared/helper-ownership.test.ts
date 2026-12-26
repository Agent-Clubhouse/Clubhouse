import { describe, expect, it } from 'vitest';
import { formatTimeInState, helperOwnershipLabel, helperStatusLine, type HelperOwnershipState } from './helper-ownership';

const minute = 60_000;
const hour = 60 * minute;
const now = 1_800_000_000_000;

describe('helperOwnershipLabel', () => {
  it.each<[HelperOwnershipState, string]>([
    ['working', 'Working'],
    ['waiting_permission', 'Waiting on a permission'],
    ['waiting_owner', 'Waiting on its owner'],
    ['stuck', 'Stuck'],
    ['idle', 'Idle'],
    ['asleep', 'Asleep'],
  ])('labels %s', (state, label) => {
    expect(helperOwnershipLabel(state)).toBe(label);
  });
});

describe('formatTimeInState', () => {
  it('omits unknown and future start times', () => {
    expect(formatTimeInState(null, now)).toBe('');
    expect(formatTimeInState(now + minute, now)).toBe('');
  });

  it('treats zero as a known start time', () => {
    expect(formatTimeInState(0, minute)).toBe('for 1 min');
  });

  it.each<[number, string]>([
    [minute - 1, ''],
    [minute, 'for 1 min'],
    [59 * minute, 'for 59 min'],
    [hour, 'for 1 h'],
    [47 * hour, 'for 47 h'],
    [48 * hour - 1, 'for 47 h'],
    [48 * hour, 'for 2 d'],
    [72 * hour - 1, 'for 2 d'],
    [72 * hour, 'for 3 d'],
  ])('formats %i elapsed milliseconds', (elapsed, expected) => {
    expect(formatTimeInState(now - elapsed, now)).toBe(expected);
  });
});

describe('helperStatusLine', () => {
  it.each<[number | null, number, string]>([
    [null, 0, 'Waiting on its owner'],
    [now - minute, 0, 'Waiting on its owner for 1 min'],
    [null, 1, 'Waiting on its owner, 1 tap waiting'],
    [now - 2 * hour, 2, 'Waiting on its owner for 2 h, 2 taps waiting'],
  ])('combines status since %s with %i pending taps', (since, pendingTaps, expected) => {
    const status = { state: 'waiting_owner' as const, since, taps: 7, pendingTaps };
    expect(helperStatusLine({ status }, now)).toBe(expected);
  });
});
