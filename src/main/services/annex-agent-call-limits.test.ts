import { beforeEach, describe, expect, it } from 'vitest';
import { hit, limits, LOOP_LIMIT, pairKey } from './annex-agent-call-limits';

beforeEach(() => { limits.clear(); });

describe('limits on agent calls between computers', () => {
  it('allows the set number inside the window, and counts again once the first has left it', () => {
    expect([0, 1, 2].map((at) => hit('k', 100, 2, at))).toEqual([true, true, false]);
    // The refused call isn't counted, so one place is free as soon as the first call is 100 ms old.
    expect(hit('k', 100, 2, 100)).toBe(true);
    expect(hit('k', 100, 2, 100)).toBe(false);
  });

  it('gives two agents one key, whichever of them sends', () => {
    const a = { machine: 'm1', agentId: 'x' }, b = { machine: 'm2', agentId: 'y' };
    expect(pairKey(a, b)).toBe(pairKey(b, a));
    expect(pairKey(a, b)).not.toBe(pairKey(a, { machine: 'm2', agentId: 'z' }));
  });

  it('forgets quiet connections once there are more than 500, and keeps the ones in use', () => {
    for (let i = 0; i < 500; i++) hit(`quiet${i}`, 1_000, 5, 0);
    hit('busy', LOOP_LIMIT.windowMs, 5, LOOP_LIMIT.windowMs - 1);
    expect(limits.size).toBe(501);
    hit('new', 1_000, 5, LOOP_LIMIT.windowMs);
    expect([...limits.keys()]).toEqual(['busy', 'new']);
  });
});
