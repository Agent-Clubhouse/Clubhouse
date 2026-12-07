/**
 * The only way voice reaches the Dispatcher. It can do four things:
 *
 * - send what the person said to the Dispatcher's chat agent, as an ordinary
 *   chat message with source 'voice' (the same runtime.sendMessage the
 *   composer uses, never 'user');
 * - write what the voice model said into that chat as a display-only notice;
 * - say whether anything is waiting on a person (a permission or question in
 *   either Dispatcher agent, a grant request, a remote approval), as a count,
 *   without reading it;
 * - pass on the Dispatcher agents' chat events.
 *
 * It can't answer anything. Permissions, questions, grants and every other
 * Needs-you item are answered only by a person clicking in Clubhouse; the
 * voice code has no call that reaches them. voice-approval-boundary.test.ts
 * and the ESLint block for src/main/services/voice/** hold that in place.
 */
import type { ChatEvent, ContentBlock, MessageDelivery } from '../../../shared/chat';
import { getAgentRuntime } from '../agent-runtime';
import { onChatEvent } from '../agent-runtime/chat-event-bus';
import { isRevertRunning } from '../agent-runtime/checkpoint-tracker';
import { getDispatcherAgentId, getDispatcherChatAgentId, isDispatcherEnabled } from '../dispatcher/dispatcher-service';
import { personWaitingCount } from '../person-waiting';

export type DispatcherRole = 'chat' | 'coordinator';

/** What came of sending the person's words. */
export type VoiceSendOutcome =
  | { kind: 'sent'; messageId?: string; delivery?: MessageDelivery }
  /** The Dispatcher is off or its chat isn't running. */
  | { kind: 'unavailable' }
  /** A slash command: those are typed, never spoken. */
  | { kind: 'slash' }
  /** A revert of the chat's changes is running; the typed composer waits too. */
  | { kind: 'reverting' };

export interface VoiceDispatcherPort {
  /** The Dispatcher is turned on and its chat agent is running. Voice won't start otherwise. */
  available(): boolean;
  /**
   * Send the person's words to the Dispatcher's chat agent. Queued behind the
   * current turn, never steered into it, while a turn runs or anything waits
   * on a person.
   */
  sendVoiceMessage(text: string): Promise<VoiceSendOutcome>;
  /**
   * Show voice talk in the Dispatcher chat: 'said' for what the voice model
   * said, 'heard' for words of the person's that went to nobody. Display
   * only: the agent never receives it.
   */
  addVoiceNote(kind: 'said' | 'heard', text: string): Promise<void>;
  /** Whether anything is waiting on a person: either Dispatcher agent's permission or question, a grant request or a remote approval. */
  waitingOnPerson(): boolean;
  onDispatcherEvent(listener: (event: ChatEvent, role: DispatcherRole) => void): () => void;
}

export const VOICE_NOTE_CODES = { said: 'voice_reply', heard: 'voice_heard' } as const;
const NOTE_PREFIX = { said: 'Voice: ', heard: 'You (spoken): ' } as const;
const NOTE_MAX_CHARS = 4_000;
/** Spaces and the invisible characters that could hide a leading slash. */
const LEADING_BLANKS = /^[\s\u200B-\u200D\u2060\uFEFF]+/;

function chatRuntime(agentId: string | null) {
  const runtime = agentId ? getAgentRuntime(agentId) : undefined;
  return runtime && runtime.kind === 'chat' ? runtime : undefined;
}

function waiting(agentId: string | null): boolean {
  const snapshot = chatRuntime(agentId)?.getPendingSnapshot?.();
  return !!snapshot && (snapshot.pendingPermissionIds.length > 0 || snapshot.pendingQuestionIds.length > 0);
}

/** A slash command, however it was spoken or transcribed (leading spaces, full-width slash). */
function isSlashCommand(text: string): boolean {
  const start = text.replace(LEADING_BLANKS, '');
  return start.startsWith('/') || start.startsWith('\uFF0F');
}

export function createDispatcherPort(): VoiceDispatcherPort {
  const port: VoiceDispatcherPort = {
    available() {
      return isDispatcherEnabled() && !!chatRuntime(getDispatcherChatAgentId());
    },
    async sendVoiceMessage(text) {
      // Checked on every message: the Dispatcher can be turned off mid-call.
      const chatId = getDispatcherChatAgentId();
      const runtime = isDispatcherEnabled() ? chatRuntime(chatId) : undefined;
      if (!runtime || !chatId) return { kind: 'unavailable' };
      if (isSlashCommand(text)) return { kind: 'slash' };
      // The same wait the typed composer has: the agent would edit files the revert is restoring.
      if (await isRevertRunning(chatId)) return { kind: 'reverting' };
      const content: ContentBlock[] = [{ type: 'text', text }];
      // The words wait for the current turn to end instead of joining it: a
      // new utterance is never dropped, and while a person is being asked
      // something it can't be taken as the answer.
      const busy = port.waitingOnPerson() || !!runtime.getPendingSnapshot?.()?.hasActiveTurn;
      const result = await runtime.sendMessage(content, { source: 'voice', delivery: busy ? 'queued' : 'auto' });
      return { kind: 'sent', messageId: result?.messageId, delivery: result?.delivery };
    },
    async addVoiceNote(kind, text) {
      const runtime = chatRuntime(getDispatcherChatAgentId());
      await runtime?.addNotice?.({ level: 'info', code: VOICE_NOTE_CODES[kind], message: `${NOTE_PREFIX[kind]}${text.slice(0, NOTE_MAX_CHARS)}` });
    },
    waitingOnPerson() {
      return waiting(getDispatcherChatAgentId()) || waiting(getDispatcherAgentId()) || personWaitingCount() > 0;
    },
    onDispatcherEvent(listener) {
      return onChatEvent((event) => {
        const chatId = getDispatcherChatAgentId();
        const coordinatorId = getDispatcherAgentId();
        if (chatId && event.agentId === chatId) listener(event, 'chat');
        else if (coordinatorId && event.agentId === coordinatorId) listener(event, 'coordinator');
      });
    },
  };
  return port;
}
