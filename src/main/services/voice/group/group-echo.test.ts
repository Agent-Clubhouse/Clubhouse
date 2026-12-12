import { describe, expect, it } from 'vitest';
import { GROUP_ECHO_MIN_WORDS, groupEchoVerdict } from './group-echo';

const REPLY = 'The build is green, and the tests passed.';

describe('groupEchoVerdict (#5640 D3)', () => {
  it('waits on no words', () => {
    expect(groupEchoVerdict('', REPLY)).toBe('wait');
    expect(groupEchoVerdict('  ,. ', REPLY)).toBe('wait');
  });

  it('reads words that are not in the heard reply as the person', () => {
    expect(groupEchoVerdict('stop', REPLY)).toBe('real');
    expect(groupEchoVerdict('what about the deploy', REPLY)).toBe('real');
    // In the reply, but not in its order.
    expect(groupEchoVerdict('green build the', REPLY)).toBe('real');
    // Anything said while no reply is known.
    expect(groupEchoVerdict('the build', '')).toBe('real');
  });

  it(`calls ${GROUP_ECHO_MIN_WORDS} or more words running inside the reply echo, ignoring case and punctuation`, () => {
    expect(groupEchoVerdict('the build is', REPLY)).toBe('echo');
    expect(groupEchoVerdict('Green and the tests', REPLY)).toBe('echo');
  });

  it('lets the last word be cut short mid-word, as deltas stream', () => {
    expect(groupEchoVerdict('the build is gre', REPLY)).toBe('echo');
    expect(groupEchoVerdict('the build is grey', REPLY)).toBe('real');
  });

  it('reads a curly apostrophe as a straight one', () => {
    expect(groupEchoVerdict('it\u2019s green now', "It's green now, and done.")).toBe('echo');
  });

  it('always reads one or two stop words as the person, even when the reply has them', () => {
    const reply = 'Please wait, or stop me and hold on to cancel.';
    for (const said of ['wait', 'Stop.', 'hold on', 'stop, stop', 'wait, cancel', 'enough', 'pause']) expect(groupEchoVerdict(said, reply)).toBe('real');
    // Three words that are in the reply are echo, stop words or not.
    expect(groupEchoVerdict('or stop me', reply)).toBe('echo');
  });

  it('reads a bare "hold" as words like any other: only "hold on" is a stop', () => {
    const reply = 'I will hold the release until the tests pass.';
    expect(groupEchoVerdict('hold', reply)).toBe('wait');
    expect(groupEchoVerdict('hold the release', reply)).toBe('echo');
    expect(groupEchoVerdict('hold on', reply)).toBe('real');
  });

  it('waits on fewer words that are in the reply', () => {
    expect(groupEchoVerdict('the tests', REPLY)).toBe('wait');
    expect(groupEchoVerdict('green', REPLY)).toBe('wait');
  });
});
