/**
 * The call's transcript for the call screen (#5252):
 *
 * - During a live call, the transcript comes exclusively from `heard` — the
 *   call's own words from both sides (person + voice), as main hears them.
 *   Delegated chat-model answers and Clubhouse updates are spoken back through
 *   the voice, so merging chat `agent_message` rows alongside `heard` would
 *   show two Dispatcher replies.
 * - Only when `heard` is empty (legacy/fallback callers) does it fall back to
 *   the Dispatcher chat's voice messages and replies at or after `since`.
 *
 * For display only: nothing here acts on the words.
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
  // When the call's own spoken turns (`heard`) are present, the transcript reads as one voice:
  // delegated chat-model replies come back through the voice, never as a second Dispatcher row (#5252).
  if (lines.length === 0) {
    for (const item of items ?? []) {
      if (item.ts < since) continue;
      if (item.kind === 'user_message' && item.source === 'voice' && item.text.trim()) {
        lines.push({ id: item.id, speaker: 'person', text: item.text.trim(), at: item.ts });
      } else if (item.kind === 'agent_message' && !isSubagentWork(item)) {
        const text = groupChatReply(item.text, item.streaming);
        if (text) lines.push({ id: item.id, speaker: 'dispatcher', text, at: item.ts });
      } else if (item.kind === 'notice' && (item.code === HEARD_CODE || item.code === SAID_CODE)) {
        const text = withoutPrefix(item.message);
        if (text) lines.push({ id: item.id, speaker: item.code === HEARD_CODE ? 'person' : 'dispatcher', text, at: item.ts });
      }
    }
  }
  // A stable sort: lines from one place that share a time keep their order.
  return lines.sort((a, b) => a.at - b.at).slice(-max).map(({ id, speaker, text }) => ({ id, speaker, text }));
}
