import { describe, expect, it } from 'vitest';
import type { VoiceEvent } from './backend';
import { VoiceQuietActivity } from './quiet-activity';

function transcript(speaker: 'person' | 'voice', delta: string): VoiceEvent {
  return { type: 'transcript', speaker, delta };
}

/** Count callbacks for one event at a time, keeping the same call open. */
function listen(requestsOut?: () => boolean) {
  let count = 0;
  const activity = new VoiceQuietActivity(() => { count++; }, requestsOut);
  return (event: VoiceEvent) => {
    count = 0;
    activity.heard(event);
    return count;
  };
}

describe('VoiceQuietActivity', () => {
  it('counts the person and each chunk of the answer, ignoring an unprompted greeting', () => {
    const hear = listen();
    expect(hear(transcript('voice', 'Hello'))).toBe(0);
    expect(hear(transcript('person', '  Hi  '))).toBe(1);
    expect(hear(transcript('person', '?'))).toBe(1);
    expect(hear(transcript('voice', 'How can'))).toBe(1);
    expect(hear(transcript('voice', ' I help?'))).toBe(1);
  });

  it('ignores blank transcripts without opening or closing an answer', () => {
    const hear = listen();
    for (const delta of ['', ' \t\n ']) {
      expect(hear(transcript('person', delta))).toBe(0);
      expect(hear(transcript('voice', delta))).toBe(0);
    }
    expect(hear(transcript('voice', 'Still there?'))).toBe(0);
    expect(hear(transcript('person', 'Yes'))).toBe(1);
    for (const delta of ['', ' \t\n ']) {
      expect(hear(transcript('person', delta))).toBe(0);
      expect(hear(transcript('voice', delta))).toBe(0);
    }
    expect(hear(transcript('voice', 'Great'))).toBe(1);
  });

  it('counts each delegation and keeps the answer open even without a transcript from the person', () => {
    const hear = listen();
    expect(hear({ type: 'delegation', id: 'first' })).toBe(1);
    expect(hear({ type: 'delegation', id: 'second' })).toBe(1);
    expect(hear(transcript('voice', 'Working on it'))).toBe(1);
  });

  it('does not open an answer on a speech start alone, even with a request outstanding', () => {
    for (const pending of [false, true]) {
      const hear = listen(() => pending);
      expect(hear({ type: 'speech_started' })).toBe(0);
      expect(hear(transcript('voice', 'Hello?'))).toBe(0);
    }
  });

  it('closes the answer on a speech start by default and waits for words to reopen it', () => {
    const hear = listen();
    expect(hear(transcript('person', 'Ready?'))).toBe(1);
    expect(hear({ type: 'speech_started' })).toBe(0);
    expect(hear(transcript('voice', 'Yes'))).toBe(0);
    expect(hear(transcript('person', 'Go'))).toBe(1);
    expect(hear(transcript('voice', 'Starting'))).toBe(1);
  });

  it('preserves the answer across a speech start only while a request is outstanding', () => {
    let pending = true;
    const hear = listen(() => pending);
    expect(hear({ type: 'delegation', id: 'request' })).toBe(1);
    expect(hear({ type: 'speech_started' })).toBe(0);
    expect(hear(transcript('voice', 'Done'))).toBe(1);
    pending = false;
    expect(hear({ type: 'speech_started' })).toBe(0);
    expect(hear(transcript('voice', 'Anything else?'))).toBe(0);
  });

  it('ignores other events both before and during an answer', () => {
    const hear = listen();
    const events: VoiceEvent[] = [
      { type: 'usage', seconds: 15 }, { type: 'mode', mode: 'standby' },
      { type: 'mode', mode: 'active' }, { type: 'voice_started' }, { type: 'error' },
    ];
    for (const event of events) expect(hear(event)).toBe(0);
    expect(hear(transcript('voice', 'Hello'))).toBe(0);
    expect(hear(transcript('person', 'Status?'))).toBe(1);
    for (const event of events) expect(hear(event)).toBe(0);
    expect(hear(transcript('voice', 'All good'))).toBe(1);
  });
});
