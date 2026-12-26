import { describe, expect, it } from 'vitest';
import { AGENT_CARD_FIELD_MAX, cleanCardEdit } from './dispatcher-agent-card';

describe('cleanCardEdit', () => {
  it('ignores empty and non-object edits, even functions with card properties', () => {
    const callable = Object.assign(() => 'run', { purpose: 'ignored' });
    for (const raw of [null, undefined, 0, 42, true, 'text', callable, {}]) {
      expect(cleanCardEdit(raw)).toStrictEqual({});
    }
  });

  it('keeps only the editable fields and leaves the original edit untouched', () => {
    const raw = Object.freeze({
      purpose: ' triage ', contactWhen: ' build fails ', owns: ' CI ', state: 'ready', extra: 'discard',
    });
    expect(cleanCardEdit(raw)).toStrictEqual({ purpose: 'triage', contactWhen: 'build fails', owns: 'CI' });
  });

  it('omits non-string fields without dropping neighboring edits', () => {
    expect(cleanCardEdit({ purpose: 123, contactWhen: null, owns: ['CI'] })).toStrictEqual({});
    expect(cleanCardEdit({ purpose: false, contactWhen: ' on request ', owns: {} }))
      .toStrictEqual({ contactWhen: 'on request' });
  });

  it('preserves explicit clears, including whitespace-only edits', () => {
    expect(cleanCardEdit({ purpose: '', owns: ' \t\r\n \n ' })).toStrictEqual({ purpose: '', owns: '' });
  });

  it('folds every line break with its surrounding whitespace and preserves other spacing', () => {
    expect(cleanCardEdit({ purpose: '\tfirst  line \t\r\n \n\tsecond\nthird\tpart  ' }))
      .toStrictEqual({ purpose: 'first  line second third\tpart' });
  });

  it('folds and trims before applying the 600-character limit to each field', () => {
    expect(AGENT_CARD_FIELD_MAX).toBe(600);
    const full = 'a'.repeat(600);
    const tail = 'z'.repeat(598);
    expect(cleanCardEdit({ purpose: `   ${full}`, contactWhen: `${full}!`, owns: `x \r\n  ${tail}!` }))
      .toStrictEqual({ purpose: full, contactWhen: full, owns: `x ${tail}` });
  });
});
