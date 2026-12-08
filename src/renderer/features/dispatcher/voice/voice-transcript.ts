/**
 * The call's transcript, as the Dispatcher chat already records it: what the
 * person said (their spoken messages, and heard words that went to nobody)
 * and the Dispatcher's replies, including replies to Clubhouse updates.
 * Read from the chat's items for display only:
 * nothing here acts on the words.
 */
import type { ChatItem } from '../../../stores/chatStore';
import { groupChatReply, isSubagentWork } from '../../../../shared/dispatcher-group-chat';

/** Legacy transcript notes, from before voice lines became model-only context. */
const HEARD_CODE = 'voice_heard';
const SAID_CODE = 'voice_reply';
/** The speaker prefix main puts on each note (dispatcher-port NOTE_PREFIX); the overlay names speakers itself. */
const NOTE_PREFIXES = ['You (spoken): ', 'Voice: '];

function withoutPrefix(text: string): string {
  const prefix = NOTE_PREFIXES.find((p) => text.startsWith(p));
  return (prefix ? text.slice(prefix.length) : text).trim();
}

export interface TranscriptLine {
  id: string;
  speaker: 'person' | 'dispatcher';
  text: string;
}

/** The overlay shows at most this many lines, the latest ones. */
export const TRANSCRIPT_MAX_LINES = 40;

/** Lines from this call: items at or after `since` (ms), oldest first. */
export function voiceTranscript(items: readonly ChatItem[] | undefined, since: number, max = TRANSCRIPT_MAX_LINES): TranscriptLine[] {
  if (!items) return [];
  const lines: TranscriptLine[] = [];
  for (const item of items) {
    if (item.ts < since) continue;
    if (item.kind === 'user_message' && item.source === 'voice' && item.text.trim()) {
      lines.push({ id: item.id, speaker: 'person', text: item.text.trim() });
    } else if (item.kind === 'agent_message' && !isSubagentWork(item)) {
      // Replies to spoken requests and Clubhouse news are ordinary assistant
      // messages. Context-only voice notes no longer produce notice rows.
      const text = groupChatReply(item.text, item.streaming);
      if (text) lines.push({ id: item.id, speaker: 'dispatcher', text });
    } else if (item.kind === 'notice' && (item.code === HEARD_CODE || item.code === SAID_CODE)) {
      const text = withoutPrefix(item.message);
      if (text) lines.push({ id: item.id, speaker: item.code === HEARD_CODE ? 'person' : 'dispatcher', text });
    }
  }
  return lines.slice(-max);
}
