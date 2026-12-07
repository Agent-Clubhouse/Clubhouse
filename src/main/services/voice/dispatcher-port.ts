/**
 * The only way voice reaches the Dispatcher. It can do four things:
 *
 * - send what the person said to the Dispatcher's chat agent, as an ordinary
 *   chat message with source 'voice' (the same runtime.sendMessage the
 *   composer uses, never 'user');
 * - write what the voice model said into that chat as a display-only notice;
 * - say whether either Dispatcher agent is waiting on a person (a permission
 *   or a question), without reading it;
 * - pass on the Dispatcher agents' chat events.
 *
 * It can't answer anything. Permissions, questions, grants and every other
 * Needs-you item are answered only by a person clicking in Clubhouse; the
 * voice code has no call that reaches them. voice-approval-boundary.test.ts
 * and the ESLint block for src/main/services/voice/** hold that in place.
 */
import type { ChatEvent, ContentBlock } from '../../../shared/chat';
import { getAgentRuntime } from '../agent-runtime';
import { onChatEvent } from '../agent-runtime/chat-event-bus';
import { getDispatcherAgentId, getDispatcherChatAgentId, isDispatcherEnabled } from '../dispatcher/dispatcher-service';

export type DispatcherRole = 'chat' | 'coordinator';

export interface VoiceDispatcherPort {
  /** The Dispatcher is turned on and its chat agent is running. Voice won't start otherwise. */
  available(): boolean;
  /**
   * Send the person's words to the Dispatcher's chat agent. Queued behind the
   * current turn, never steered into it, while a turn runs or anything waits
   * on a person.
   */
  sendVoiceMessage(text: string): Promise<'sent' | 'unavailable'>;
  /**
   * Show voice talk in the Dispatcher chat: 'said' for what the voice model
   * said, 'heard' for words of the person's that went to nobody. Display
   * only: the agent never receives it.
   */
  addVoiceNote(kind: 'said' | 'heard', text: string): Promise<void>;
  /** Whether either Dispatcher agent has a permission or question waiting on a person. */
  waitingOnPerson(): boolean;
  onDispatcherEvent(listener: (event: ChatEvent, role: DispatcherRole) => void): () => void;
}

export const VOICE_NOTE_CODES = { said: 'voice_reply', heard: 'voice_heard' } as const;
const NOTE_PREFIX = { said: 'Voice: ', heard: 'You (spoken): ' } as const;
const NOTE_MAX_CHARS = 4_000;

function chatRuntime(agentId: string | null) {
  const runtime = agentId ? getAgentRuntime(agentId) : undefined;
  return runtime && runtime.kind === 'chat' ? runtime : undefined;
}

function waiting(agentId: string | null): boolean {
  const snapshot = chatRuntime(agentId)?.getPendingSnapshot?.();
  return !!snapshot && (snapshot.pendingPermissionIds.length > 0 || snapshot.pendingQuestionIds.length > 0);
}

export function createDispatcherPort(): VoiceDispatcherPort {
  const port: VoiceDispatcherPort = {
    available() {
      return isDispatcherEnabled() && !!chatRuntime(getDispatcherChatAgentId());
    },
    async sendVoiceMessage(text) {
      const runtime = chatRuntime(getDispatcherChatAgentId());
      if (!runtime) return 'unavailable';
      const content: ContentBlock[] = [{ type: 'text', text }];
      // The words wait for the current turn to end instead of joining it: a
      // new utterance is never dropped, and while a person is being asked
      // something it can't be taken as the answer.
      const busy = port.waitingOnPerson() || !!runtime.getPendingSnapshot?.()?.hasActiveTurn;
      await runtime.sendMessage(content, { source: 'voice', delivery: busy ? 'queued' : 'auto' });
      return 'sent';
    },
    async addVoiceNote(kind, text) {
      const runtime = chatRuntime(getDispatcherChatAgentId());
      await runtime?.addNotice?.({ level: 'info', code: VOICE_NOTE_CODES[kind], message: `${NOTE_PREFIX[kind]}${text.slice(0, NOTE_MAX_CHARS)}` });
    },
    waitingOnPerson() {
      return waiting(getDispatcherChatAgentId()) || waiting(getDispatcherAgentId());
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
