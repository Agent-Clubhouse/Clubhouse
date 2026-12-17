/**
 * The only way voice reaches the Dispatcher. Its bounded operations are:
 *
 * - request call-start context as an app-owned system message, without
 *   consuming pending person context, and remove only that request if queued;
 * - send what the person said to the Dispatcher's chat agent, as an ordinary
 *   chat message with source 'voice' (the same runtime.sendMessage the
 *   composer uses, never 'user');
 * - accept live display notes without forwarding them to the chat model;
 *   the call log supplies a summary and saved transcript pointer at call end;
 * - say whether anything is waiting on a person (a permission or question in
 *   either Dispatcher agent, a grant request, a remote approval), and whether
 *   the Dispatcher asked it, without reading it;
 * - say whether a Dispatcher chat turn carries a given message;
 * - say the Dispatcher's name, so the voice speaks as it;
 * - pass on the Dispatcher agents' chat events;
 * - list the requests waiting on the person, with fixed app-written lines and
 *   which card answers each, and say when that list may have changed.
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
import { dispatcherDisplayName, getDispatcherPersonality, getDispatcherAgentId, getDispatcherChatAgentId, isDispatcherEnabled } from '../dispatcher/dispatcher-service';
import { listPersonAsks, onPersonAsksChanged, type PersonAsk } from '../person-asks';
import { personWaitingCount, type PersonWaitingItem, type PersonWaitingSnapshot } from '../person-waiting';

export type { PersonAsk, PersonWaitingItem, PersonWaitingSnapshot };

/** A call as its log names it (voice-call-log followCall): its id and the start the log carries. */
export interface VoiceCallRef {
  callId: string;
  startedAt: string;
}

export type DispatcherRole = 'chat' | 'controller';
export type PersonWaiting = 'dispatcher' | 'elsewhere' | null;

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
  /** The name the person gave the Dispatcher (cleaned), or its default name. Read-only; the voice speaks as it. */
  displayName(): string;
  /** The Dispatcher chat agent's id, for its picture (#5639); null before it exists. Optional for test ports. */
  chatAgentId?(): string | null;
  /**
   * The personality the person set for the Dispatcher: its preset, and the
   * text it is told (the person's own words for Custom). Read-only; Test this
   * voice speaks in it.
   */
  personality(): { preset: string; text: string };
  /**
   * Send the person's words to the Dispatcher's chat agent. Queued behind the
   * current turn, never steered into it, while a turn runs or anything waits
   * on a person.
   */
  sendVoiceMessage(text: string): Promise<VoiceSendOutcome>;
  /** App-generated call setup, never a person's message. Cancellation can
   * remove only this request from its original runtime's queue. */
  sendCallContextRequest(text: string): { sent: Promise<VoiceSendOutcome>; cancel: () => void };
  /**
   * Keep voice talk for the Dispatcher's chat agent: 'said' for what the
   * voice model said, 'heard' for words of the person's that went to nobody.
   * Nothing shows in the chat. The words are kept whole, in memory, and go to
   * the agent once as labelled context in front of the next message a person
   * sends it (typed, spoken, from Annex); they start no turn and answer
   * nothing.
   */
  addVoiceNote(kind: 'said' | 'heard', text: string, call?: VoiceCallRef): Promise<void>;
  /**
   * Whether anything waits on a person: 'dispatcher' when either Dispatcher
   * agent asked (its permission or question, a grant or remote approval it
   * requested), 'elsewhere' when only other agents did, null when nothing does.
   */
  waitingOnPerson(): PersonWaiting;
  /**
   * Read-only live snapshot of identifiable items waiting on the person (#5270).
   * Returns `{ status: 'unknown' }` if the projection is unavailable or fails.
   */
  waitingItems(): PersonWaitingSnapshot;
  /**
   * Read-only: every request waiting on the person, from any agent (#5206, #5207).
   * Null when it can't be read, so nothing is taken as resolved.
   */
  listAsks(): readonly PersonAsk[] | null;
  /** Told when listAsks may answer differently. */
  onAsksChanged(listener: () => void): () => void;
  /** Whether the Dispatcher chat's turn carries this message (it started the turn, or joined it). */
  turnCarries(turnId: string, messageId: string): boolean;
  /**
   * Whether a Dispatcher chat turn is news to someone on a voice call: it
   * carries messages, and none can be the person's own (typed, spoken, from
   * Annex, a mission or a shoulder tap): a helper or agent reporting in, an
   * Action, a group project. Read-only.
   */
  turnIsNews(turnId: string): boolean;
  onDispatcherEvent(listener: (event: ChatEvent, role: DispatcherRole) => void): () => void;
}

/**
 * Message sources that can be the person's own, so a turn carrying one is
 * never news. 'user', 'voice' and 'annex' always are. A mission is theirs
 * when it carries no tag, and a shoulder tap is theirs when it came from the
 * Clubhouse UI (message-routing.ts shows both as "you"). A turn input carries
 * only the source, not the text that tells them apart, so every mission and
 * every shoulder tap counts as theirs: it errs on the side of not reading
 * the person's own words back. Shoulder taps are only replayed from saved
 * queues now; new ones arrive as group project messages.
 */
// System inputs are app-generated setup/control work, not call news.
const NON_NEWS_SOURCES: ReadonlySet<string> = new Set(['user', 'voice', 'annex', 'mission', 'shoulder_tap', 'system']);
/** Spaces and the invisible characters (zero-width and bidi marks) that could hide a leading slash. */
const LEADING_BLANKS = /^[\s\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]+/;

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

export function createDispatcherPort(options: { stillAllowed?: () => void } = {}): VoiceDispatcherPort {
  const stillAllowed = options.stillAllowed ?? (() => {});
  const port: VoiceDispatcherPort = {
    available() {
      return isDispatcherEnabled() && !!chatRuntime(getDispatcherChatAgentId());
    },
    displayName() {
      return dispatcherDisplayName('chat');
    },
    chatAgentId() {
      return getDispatcherChatAgentId();
    },
    personality() {
      const { preset, text } = getDispatcherPersonality();
      return { preset, text };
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
      const busy = port.waitingOnPerson() === 'dispatcher' || !!runtime.getPendingSnapshot?.()?.hasActiveTurn;
      const result = await runtime.sendMessage(content, { source: 'voice', delivery: busy ? 'queued' : 'auto', stillAllowed });
      return { kind: 'sent', messageId: result?.messageId, delivery: result?.delivery };
    },
    sendCallContextRequest(text) {
      const chatId = getDispatcherChatAgentId();
      const runtime = isDispatcherEnabled() ? chatRuntime(chatId) : undefined;
      let cancelled = false;
      let messageId: string | undefined;
      const remove = () => {
        if (runtime && messageId) {
          // telemetry-exempt: cleanup is bounded to this generated request;
          // failure cannot authorize anything or reopen the context deadline.
          void runtime.removeQueued?.([messageId]).catch(() => {});
        }
      };
      const sent = (async (): Promise<VoiceSendOutcome> => {
        if (!runtime || !chatId || !runtime.removeQueued) return { kind: 'unavailable' };
        if (await isRevertRunning(chatId)) return { kind: 'reverting' };
        if (cancelled) return { kind: 'unavailable' };
        if (port.waitingOnPerson() === 'dispatcher') return { kind: 'unavailable' };
        // Always request a removable client queue: idle dispatch becomes a
        // prompt, while a racing turn can never steer or queue at the provider.
        const result = await runtime.sendMessage([{ type: 'text', text }], { source: 'system', delivery: 'queued', clientQueue: true });
        messageId = result.messageId;
        if (cancelled || result.delivery === 'queued') {
          remove();
          return { kind: 'unavailable' };
        }
        return { kind: 'sent', messageId, delivery: result.delivery };
      })();
      return { sent, cancel: () => { cancelled = true; remove(); } };
    },
    async addVoiceNote() {
      // Live call talk stays with voice. The call log supplies call-end context.
    },
    waitingOnPerson() {
      const chatId = getDispatcherChatAgentId();
      const coordinatorId = getDispatcherAgentId();
      if (waiting(chatId) || waiting(coordinatorId)) return 'dispatcher';
      const count = personWaitingCount([chatId, coordinatorId].filter((id): id is string => !!id));
      return count.mine > 0 ? 'dispatcher' : count.others > 0 ? 'elsewhere' : null;
    },
    waitingItems() {
      try {
        const chatId = getDispatcherChatAgentId();
        const coordinatorId = getDispatcherAgentId();
        const count = personWaitingCount([chatId, coordinatorId].filter((id): id is string => !!id));
        if (!Array.isArray(count.items)) return { status: 'unknown' };
        return {
          status: 'fresh',
          capturedAt: performance.now(),
          items: count.items,
        };
      } catch {
        // telemetry-exempt: unavailable snapshot must fail closed to 'unknown' without fallback speech.
        return { status: 'unknown' };
      }
    },
    listAsks() {
      try {
        return listPersonAsks();
      } catch {
        // telemetry-exempt: an unreadable list is 'unknown' (null), never an empty one that would clear a notice.
        return null;
      }
    },
    onAsksChanged(listener) {
      return onPersonAsksChanged(listener);
    },
    turnCarries(turnId, messageId) {
      const inputs = chatRuntime(getDispatcherChatAgentId())?.getTurnInputs?.(turnId) ?? [];
      return inputs.some((input) => input.messageId === messageId);
    },
    turnIsNews(turnId) {
      const runtime = chatRuntime(getDispatcherChatAgentId());
      const inputs = runtime?.getTurnInputs?.(turnId) ?? [];
      // The person's messages and app-owned system setup are never call news.
      return inputs.length > 0 && inputs.every((input) => !NON_NEWS_SOURCES.has(input.source));
    },
    onDispatcherEvent(listener) {
      return onChatEvent((event) => {
        const chatId = getDispatcherChatAgentId();
        const coordinatorId = getDispatcherAgentId();
        if (chatId && event.agentId === chatId) listener(event, 'chat');
        else if (coordinatorId && event.agentId === coordinatorId) listener(event, 'controller');
      });
    },
  };
  return port;
}
