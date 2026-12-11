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

  it('waits on fewer words that are in the reply', () => {
    expect(groupEchoVerdict('the tests', REPLY)).toBe('wait');
    expect(groupEchoVerdict('green', REPLY)).toBe('wait');
  });
});
