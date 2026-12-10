import { describe, expect, it } from 'vitest';
import { GroupTranscript } from './group-transcript';

function make(max?: number) {
  let t = 0;
  const order: Record<string, number> = { a: 0, b: 1 };
  const tr = new GroupTranscript({ now: () => t, order: (id) => order[id] ?? 0, max });
  return { tr, at: (ms: number) => { t = ms; } };
}

const rows = (tr: GroupTranscript) => tr.view().map((e) => `${e.speaker}${e.final ? '' : '~'}: ${e.text}`);

describe('GroupTranscript', () => {
  it('merges two legs by start time, with leg order breaking ties', () => {
    const { tr, at } = make();
    at(5);
    tr.voiceWords('b', 'Nova', 'second');
    at(1);
    tr.voiceWords('a', 'Atlas', 'first');
    at(5);
    tr.personStarted('a');
    tr.personWords('a', 'me');
    expect(rows(tr)).toEqual(['Atlas: first', 'You~: me', 'Nova~: second']);
  });

  it('keeps one utterance\'s words together by id, even after a new one began', () => {
    const { tr, at } = make();
    at(1);
    tr.personStarted('a', 'u1');
    at(2);
    tr.personStarted('a', 'u2');
    tr.personWords('a', 'two', 'u2');
    tr.personWords('a', 'one', 'u1');
    expect(rows(tr)).toEqual(['You: one', 'You~: two']);
  });

  it('a reply finalizes what the person was saying (every leg hears them, one keeps their words); closing a leg finalizes all of it', () => {
    const { tr } = make();
    tr.personWords('a', 'hi');
    tr.personWords('b', 'there');
    tr.voiceWords('a', 'Atlas', 'hello');
    expect(rows(tr)).toEqual(['You: hi', 'You: there', 'Atlas~: hello']);
    tr.personWords('b', 'again');
    expect(rows(tr)).toContain('You~: again');
    tr.closeLeg('b');
    tr.closeVoice('a');
    expect(tr.view().every((e) => e.final)).toBe(true);
  });

  it('is bounded and can be cleared', () => {
    const { tr, at } = make(3);
    for (let i = 0; i < 5; i++) { at(i); tr.personStarted('a', `u${i}`); tr.personWords('a', `w${i}`, `u${i}`); }
    expect(tr.view().map((e) => e.text)).toEqual(['w2', 'w3', 'w4']);
    tr.personWords('a', 'late', 'u0');
    expect(tr.view()).toHaveLength(3);
    tr.clear();
    expect(tr.view()).toEqual([]);
  });
});
