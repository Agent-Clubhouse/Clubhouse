/**
 * The call's transcript for the call screen, from two places:
 *
 * - the call's own words, both sides, as main hears them. Most of them never
 *   reach the Dispatcher chat (only what the voice hands on does), so the
 *   chat alone would leave the screen standing still while the call goes on.
 * - the Dispatcher's written replies in its chat, including replies to
 *   Clubhouse updates.
 *
 * Without the call's words, the person's side is their spoken messages in the
 * chat. For display only: nothing here acts on the words.
 */
import type { ChatItem } from '../../../stores/chatStore';
import { groupChatReply, isSubagentWork } from '../../../../shared/dispatcher-group-chat';
import type { VoiceTranscriptTurn } from '../../../../shared/voice';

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
  /** 'voice' is what was said aloud for the Dispatcher; 'dispatcher' what it wrote in its chat. */
  speaker: 'person' | 'voice' | 'dispatcher';
  text: string;
}

/** The overlay shows at most this many lines, the latest ones. */
export const TRANSCRIPT_MAX_LINES = 40;

/** Lines from this call: its words `heard`, and chat items at or after `since` (ms), oldest first. */
export function voiceTranscript(
  items: readonly ChatItem[] | undefined, since: number, heard: readonly VoiceTranscriptTurn[] = [], max = TRANSCRIPT_MAX_LINES,
): TranscriptLine[] {
  const lines: (TranscriptLine & { at: number })[] = [];
  for (const turn of heard) {
    const text = turn.text.trim();
    if (text) lines.push({ id: `heard-${turn.seq}`, speaker: turn.speaker, text, at: turn.at });
  }
  // With the call's own words, the person's are already here: their messages in the chat would say them twice.
  const fromChat = lines.length === 0;
  for (const item of items ?? []) {
    if (item.ts < since) continue;
    if (item.kind === 'user_message' && item.source === 'voice' && item.text.trim()) {
      if (fromChat) lines.push({ id: item.id, speaker: 'person', text: item.text.trim(), at: item.ts });
    } else if (item.kind === 'agent_message' && !isSubagentWork(item)) {
      // Replies to spoken requests and Clubhouse news are ordinary assistant
      // messages. Context-only voice notes no longer produce notice rows.
      const text = groupChatReply(item.text, item.streaming);
      if (text) lines.push({ id: item.id, speaker: 'dispatcher', text, at: item.ts });
    } else if (item.kind === 'notice' && (item.code === HEARD_CODE || item.code === SAID_CODE)) {
      const text = withoutPrefix(item.message);
      if (text) lines.push({ id: item.id, speaker: item.code === HEARD_CODE ? 'person' : 'dispatcher', text, at: item.ts });
    }
  }
  // A stable sort: lines from one place that share a time keep their order.
  return lines.sort((a, b) => a.at - b.at).slice(-max).map(({ id, speaker, text }) => ({ id, speaker, text }));
}
