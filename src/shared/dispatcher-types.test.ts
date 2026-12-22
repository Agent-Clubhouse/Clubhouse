import { describe, expect, it } from 'vitest';
import { resolveDispatcherEnablement, type DispatcherOffReason } from './dispatcher-types';
import { isGraduatedFlagOn } from './graduated-flags';

type Row = [saved: boolean | undefined, experimental: boolean | undefined, savedOn: boolean, enabled: boolean, reason: DispatcherOffReason | null];

/** Every combination. Clubhouse MCP and the layout are never inputs: both are always on. */
const TABLE: Row[] = [
  // Nothing saved: on by default.
  [undefined, undefined, true, true, null],
  // A saved experimental true is no different from nothing saved.
  [undefined, true, true, true, null],
  // A saved experimental false with no explicit true means off.
  [undefined, false, false, false, 'experimental_off'],
  // An explicit true wins over the experimental flag.
  [true, undefined, true, true, null],
  [true, true, true, true, null],
  [true, false, true, true, null],
  // An explicit false wins over everything.
  [false, undefined, false, false, 'switch_off'],
  [false, true, false, false, 'switch_off'],
  [false, false, false, false, 'switch_off'],
];

describe('resolveDispatcherEnablement', () => {
  it('covers every combination', () => {
    expect(new Set(TABLE.map((r) => r.slice(0, 2).join())).size).toBe(3 * 3);
  });

  it.each(TABLE)('saved %s, experimental %s', (saved, experimental, savedOn, enabled, reason) => {
    const graduatedFlagOn = isGraduatedFlagOn(experimental === undefined ? {} : { dispatcher: experimental }, 'dispatcher');
    expect(resolveDispatcherEnablement({ saved, graduatedFlagOn })).toEqual({ savedOn, enabled, reason });
  });
});
