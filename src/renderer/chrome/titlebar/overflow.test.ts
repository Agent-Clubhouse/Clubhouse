import { describe, it, expect } from 'vitest';
import { touchMru } from './overflow';

describe('touchMru', () => {
  it('moves a tab to the front and caps the list', () => {
    expect(touchMru(['a', 'b', 'c'], 'c')).toEqual(['c', 'a', 'b']);
    expect(touchMru(['a', 'b', 'c'], 'd', 3)).toEqual(['d', 'a', 'b']);
  });
});
