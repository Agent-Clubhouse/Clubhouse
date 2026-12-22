import type { AgentRuntime, ChatEvent } from '../../shared/chat';
import { chatSessionFold, foldChatSession, pendingOf, SESSION_FOLD_TYPES, type ChatSessionFold } from '../../shared/chat/session-folds';
import { CHAT_PAGE_MAX_BYTES, projectChatPageEvent } from './annex-chat-pages';

const MAX_EVENTS = 500;
let tails = new WeakMap<AgentRuntime, AnnexChatTail>();
type PhoneChatProjection = (event: ChatEvent) => ChatEvent | null;
let phoneChatEvent: PhoneChatProjection = event => event;

/** Annex owns this projection. Chat runtime startup must not load the Dispatcher through the tail. */
export function configureAnnexChatTailProjection(project: PhoneChatProjection): void {
  if (project === phoneChatEvent) return;
  phoneChatEvent = project;
  // A tail built before Annex loaded may contain events the Dispatcher hides.
  tails = new WeakMap();
}

/** Only an active runtime owns one, so replacing the runtime also replaces its cursor and fold. */
export function resetAnnexChatTail(runtime: AgentRuntime, sessionId: string, lastSeq = 0, fold = chatSessionFold()): void {
  const tail = new AnnexChatTail(sessionId, lastSeq, fold);
  if (tail.foldFits()) tails.set(runtime, tail);
}

export function clearAnnexChatTail(runtime: AgentRuntime): void {
  tails.delete(runtime);
}

export function annexChatTail(runtime: AgentRuntime): AnnexChatTail | undefined {
  return tails.get(runtime);
}

export function appendAnnexChatTail(runtime: AgentRuntime, event: ChatEvent): void {
  const tail = tails.get(runtime);
  if (!tail || tail.sessionId !== event.sessionId) return;
  try {
    if (!tail.append(event)) tails.delete(runtime);
  } catch { /* telemetry-exempt: the runtime still publishes the event and Annex uses transcript reads. */
    tails.delete(runtime);
  }
}

class AnnexChatTail {
  private readonly ring: Array<{ seq: number; json: string; bytes: number } | undefined> = new Array(MAX_EVENTS);
  private head = 0;
  private size = 0;
  private bytes = 0;
  queue = { queuedMessageIds: [] as string[], queueStateSeq: 0 };
  lastSeq: number;
  /** A cursor here has all the events that have been left behind. */
  evictedThrough: number;

  constructor(readonly sessionId: string, lastSeq: number, readonly fold: ChatSessionFold) {
    this.lastSeq = lastSeq;
    this.evictedThrough = lastSeq;
  }

  foldFits(): boolean {
    const { pending, controls, commands } = this.fold;
    return Buffer.byteLength(JSON.stringify([pendingOf(pending), controls, commands])) <= CHAT_PAGE_MAX_BYTES;
  }

  append(event: ChatEvent): boolean {
    if (SESSION_FOLD_TYPES.has(event.type)) {
      foldChatSession(this.fold, event);
      if (!this.foldFits()) return false;
    }
    if (event.type === 'queue_state') this.queue = { queuedMessageIds: [...event.data.queuedMessageIds], queueStateSeq: event.seq };
    this.lastSeq = event.seq;
    const shown = phoneChatEvent(event);
    if (!shown) return true;
    const json = JSON.stringify(projectChatPageEvent(shown));
    const bytes = Buffer.byteLength(json);
    while (this.size > 0 && (this.size === MAX_EVENTS || this.bytes + bytes > CHAT_PAGE_MAX_BYTES)) {
      const oldest = this.ring[this.head]!;
      this.ring[this.head] = undefined;
      this.head = (this.head + 1) % MAX_EVENTS;
      this.size--;
      this.bytes -= oldest.bytes;
      this.evictedThrough = oldest.seq;
    }
    if (bytes > CHAT_PAGE_MAX_BYTES) {
      this.evictedThrough = event.seq;
      return true;
    }
    this.ring[(this.head + this.size) % MAX_EVENTS] = { seq: event.seq, json, bytes };
    this.size++;
    this.bytes += bytes;
    return true;
  }

  hasEvents(): boolean { return this.size > 0; }

  recentEvents(limit: number): ChatEvent[] {
    const oldest = Math.max(0, this.size - limit);
    const cursor = this.ring[(this.head + oldest) % MAX_EVENTS]?.seq;
    return cursor === undefined ? [] : this.eventsAfter(cursor - 1, limit);
  }

  eventsAfter(afterSeq: number, limit = MAX_EVENTS): ChatEvent[] {
    const events: ChatEvent[] = [];
    for (let i = 0; i < this.size && events.length < limit; i++) {
      const entry = this.ring[(this.head + i) % MAX_EVENTS]!;
      if (entry.seq > afterSeq) events.push(JSON.parse(entry.json) as ChatEvent);
    }
    return events;
  }
}
