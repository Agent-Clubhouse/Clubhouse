import { describe, expect, it } from 'vitest';
import {
  normalizeWelcomeTourState,
  WELCOME_TOUR_DEFAULTS,
  WELCOME_TOUR_VERSION,
  type WelcomeTourState,
} from './welcome-tour';

const fresh: WelcomeTourState = { seenVersion: 0, variant: null, variantVersion: 0 };

describe('welcome tour', () => {
  it('starts at version one with no previous visit or audience', () => {
    expect(WELCOME_TOUR_VERSION).toBe(1);
    expect(WELCOME_TOUR_DEFAULTS).toStrictEqual(fresh);
  });
});

describe('normalizeWelcomeTourState', () => {
  it.each([null, undefined, false, true, 0, 1, '', 'new', 1n, Symbol('tour')])(
    'returns independent copies of the defaults for %o',
    (raw) => {
      const state = normalizeWelcomeTourState(raw);
      expect(state).toStrictEqual(fresh);
      expect(state).not.toBe(WELCOME_TOUR_DEFAULTS);
      expect(normalizeWelcomeTourState(raw)).not.toBe(state);
    },
  );

  it('ignores state fields attached to a function', () => {
    const raw = Object.assign(() => 1, { seenVersion: 2, variant: 'new', variantVersion: 3 });
    expect(normalizeWelcomeTourState(raw)).toStrictEqual(fresh);
  });

  it('defaults missing fields without inferring an audience from the version', () => {
    expect(normalizeWelcomeTourState({})).toStrictEqual(fresh);
    expect(normalizeWelcomeTourState({ variantVersion: 4 })).toStrictEqual(fresh);
    expect(normalizeWelcomeTourState({ variant: 'new' })).toStrictEqual({ ...fresh, variant: 'new' });
  });

  it.each(['new', 'upgrade'])('keeps only the known fields for the %s audience', (variant) => {
    const known = { seenVersion: 2, variant, variantVersion: 5 };
    const raw = { ...known, extra: 'ignore' };
    expect(normalizeWelcomeTourState(raw)).toStrictEqual(known);
    expect(raw.extra).toBe('ignore');
  });

  it.each(['other', 'NEW', null, undefined, 1, true, { toString: () => 'new' }])(
    'discards the audience version for an unrecognized variant of %o',
    (variant) => {
      expect(normalizeWelcomeTourState({ seenVersion: 3, variant, variantVersion: 4 }))
        .toStrictEqual({ ...fresh, seenVersion: 3 });
    },
  );

  it('preserves nonnegative integers including signed zero and integers beyond the safe range', () => {
    const state = { seenVersion: -0, variant: 'upgrade', variantVersion: Number.MAX_SAFE_INTEGER + 1 };
    expect(normalizeWelcomeTourState(state)).toStrictEqual(state);
  });

  it.each([-1, 1.5, NaN, Infinity, '1', null, undefined, true])(
    'resets only the invalid version field for %o',
    (invalid) => {
      const state = { seenVersion: 2, variant: 'new', variantVersion: 5 };
      expect(normalizeWelcomeTourState({ ...state, seenVersion: invalid }))
        .toStrictEqual({ ...state, seenVersion: 0 });
      expect(normalizeWelcomeTourState({ ...state, variantVersion: invalid }))
        .toStrictEqual({ ...state, variantVersion: 0 });
    },
  );
});
