import { describe, expect, it } from 'vitest';
import { cutText, VOICE_ANSWER_MAX_CHARS } from './backend';

describe('voice answer limits', () => {
  it('keeps an exact fit and cuts a longer answer without adding a suffix', () => {
    expect(VOICE_ANSWER_MAX_CHARS).toBe(2_000);
    const answer = ' ' + 'x'.repeat(1_999);
    expect(cutText(answer, VOICE_ANSWER_MAX_CHARS)).toBe(answer);
    expect(cutText(answer + ' more', VOICE_ANSWER_MAX_CHARS)).toBe(answer);
  });

  it.each([
    ['first', '\ud800\udc00'],
    ['last', '\udbff\udfff'],
  ])('keeps both halves of the %s UTF-16 surrogate pair or neither', (_, pair) => {
    expect(cutText('a' + pair + 'b', 2)).toBe('a');
    expect(cutText('a' + pair + 'b', 3)).toBe('a' + pair);
  });

  it('keeps the preceding BMP unit and leaves even malformed exact fits untouched', () => {
    expect(cutText('\ud7ffx', 1)).toBe('\ud7ff');
    expect(cutText('a\ud800', 2)).toBe('a\ud800');
  });

  it('handles empty input and zero room', () => {
    expect(cutText('', 10)).toBe('');
    expect(cutText('answer', 0)).toBe('');
  });

  it('currently treats a negative limit as an end-relative slice offset', () => {
    expect(cutText('answer', -2)).toBe('answ');
  });
});
