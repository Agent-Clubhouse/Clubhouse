import { describe, expect, it } from 'vitest';
import type { ChatItem } from '../../../stores/chatStore';
import { voiceTranscript } from './voice-transcript';

const base = (id: string, ts: number) => ({ id, sessionId: 's', seq: ts, ts });
const spoken = (id: string, ts: number, text: string) => ({ ...base(id, ts), kind: 'user_message', messageId: id, content: [], text, source: 'voice', delivery: 'auto' }) as unknown as ChatItem;
const typed = (id: string, ts: number, text: string) => ({ ...base(id, ts), kind: 'user_message', messageId: id, content: [], text, source: 'user', delivery: 'auto' }) as unknown as ChatItem;
const note = (id: string, ts: number, code: string, message: string) => ({ ...base(id, ts), kind: 'notice', level: 'info', code, message }) as ChatItem;
const reply = (id: string, ts: number, text: string, subagentId?: string) => ({ ...base(id, ts), kind: 'agent_message', messageId: id, text, streaming: false, ...(subagentId && { subagentId }) }) as ChatItem;

describe('voiceTranscript', () => {
  it('keeps Dispatcher replies to spoken requests and hidden Clubhouse updates throughout a call', () => {
    const items = [
      reply('old', 5, 'Earlier reply'),
      spoken('m1', 20, 'Please check the build'),
      reply('a1', 21, 'Checking.'),
      reply('a2', 22, '[FROM:Clubhouse] The build passed (task_id=t_123abc).'),
      reply('nested', 23, 'Private helper work', 'subagent'),
      reply('a3', 24, 'The update is ready.'),
    ];
    expect(voiceTranscript(items, 10)).toEqual([
      { id: 'm1', speaker: 'person', text: 'Please check the build' },
      { id: 'a1', speaker: 'dispatcher', text: 'Checking.' },
      { id: 'a2', speaker: 'dispatcher', text: 'The build passed.' },
      { id: 'a3', speaker: 'dispatcher', text: 'The update is ready.' },
    ]);
  });

  it("is this call's spoken lines from both sides, without main's note prefixes, oldest first", () => {
    const items = [
      spoken('old', 5, 'from an earlier call'),
      spoken('m1', 20, 'what is running'),
      typed('t1', 21, 'typed, not spoken'),
      note('n1', 22, 'voice_reply', 'Voice: Two helpers are working.'),
      note('n2', 23, 'voice_heard', 'You (spoken): never mind'),
      note('n3', 24, 'context_compacted', 'Compacted'),
      note('n4', 25, 'voice_reply', 'Voice:   '),
    ];
    expect(voiceTranscript(items, 10)).toEqual([
      { id: 'm1', speaker: 'person', text: 'what is running' },
      { id: 'n1', speaker: 'dispatcher', text: 'Two helpers are working.' },
      { id: 'n2', speaker: 'person', text: 'never mind' },
    ]);
  });

  it('does not list the Clubhouse system request for call-start context as the person speaking', () => {
    const request = { ...typed('context', 20, 'Prepare call background'), source: 'system' } as ChatItem;
    expect(voiceTranscript([request], 10)).toEqual([]);
  });

  it('keeps only the latest lines', () => {
    const items = Array.from({ length: 5 }, (_, i) => spoken(`m${i}`, i + 1, `line ${i}`));
    expect(voiceTranscript(items, 0, [], 2).map((l) => l.id)).toEqual(['m3', 'm4']);
    expect(voiceTranscript(undefined, 0)).toEqual([]);
  });

  it('reads as one voice when heard turns are present: chat-model replies never appear as a second transcript line, while the voice reading does (#5252)', () => {
    const heard = [
      { seq: 0, speaker: 'person' as const, at: 20, text: ' Check the build ' },
      { seq: 1, speaker: 'voice' as const, at: 22, text: 'Checking.' },
      { seq: 2, speaker: 'voice' as const, at: 26, text: 'The build passed.' },
      { seq: 3, speaker: 'person' as const, at: 30, text: 'And the tests?' },
    ];
    const items = [
      reply('old', 5, 'Earlier reply'),
      spoken('m1', 21, 'Check the build'),
      reply('a1', 25, 'The **build** passed in `npm run build`.'),
    ];
    expect(voiceTranscript(items, 10, heard)).toEqual([
      { id: 'heard-0', speaker: 'person', text: 'Check the build' },
      { id: 'heard-1', speaker: 'voice', text: 'Checking.' },
      { id: 'heard-2', speaker: 'voice', text: 'The build passed.' },
      { id: 'heard-3', speaker: 'person', text: 'And the tests?' },
    ]);
    expect(voiceTranscript(undefined, 10, heard, 2).map((l) => l.id)).toEqual(['heard-2', 'heard-3']);
  });
});
