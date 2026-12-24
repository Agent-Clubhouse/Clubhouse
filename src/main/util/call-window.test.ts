import { describe, expect, it } from 'vitest';
import { CallWindow } from './call-window';

describe('CallWindow', () => {
  it('admits up to the limit per key and again once a call leaves the window', () => {
    const window = new CallWindow(2, 1000, 10);
    expect([window.admit('a', 0), window.admit('a', 500), window.admit('a', 999)]).toEqual([true, true, false]);
    expect(window.admit('b', 999)).toBe(true);
    // The refused call was not counted, so only the one at 500 is still inside.
    expect([window.admit('a', 1000), window.admit('a', 1001)]).toEqual([true, false]);
  });

  it('refuses a new key while the bound of keys is full, and drops idle keys first', () => {
    const window = new CallWindow(5, 1000, 2);
    expect([window.admit('a', 0), window.admit('b', 500), window.admit('c', 999)]).toEqual([true, true, false]);
    expect(window.admit('b', 999)).toBe(true);
    expect(window.admit('c', 1000)).toBe(true);
  });

  it('ignores times ahead of a clock that was set back, and forgets everything on clear', () => {
    const window = new CallWindow(1, 1000, 1);
    expect(window.admit('a', 5000)).toBe(true);
    expect([window.admit('a', 100), window.admit('a', 101)]).toEqual([true, false]);
    window.clear();
    expect(window.admit('b', 101)).toBe(true);
  });
});
