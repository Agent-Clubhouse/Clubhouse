import { describe, expect, it } from 'vitest';
import { nonceMatches } from './nonce-match';

const EXPECTED = 'fixture-nonce-0001';

describe('nonceMatches', () => {
  it('accepts only the exact value', () => {
    expect(nonceMatches(EXPECTED, EXPECTED)).toBe(true);
    expect(nonceMatches('fixture-nonce-0002', EXPECTED)).toBe(false);
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['shorter', EXPECTED.slice(0, -1)],
    ['longer', `${EXPECTED}1`],
    ['as many characters, more bytes', `${EXPECTED.slice(0, -1)}é`],
    ['a repeated header', [EXPECTED, EXPECTED]],
    ['a number', 1],
  ])('refuses a value that is %s, without throwing', (_case, received) => {
    expect(nonceMatches(received, EXPECTED)).toBe(false);
  });
});
