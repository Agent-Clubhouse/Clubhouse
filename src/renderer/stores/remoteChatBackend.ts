/**
 * Chat for an agent on another desktop (#2390).
 *
 * A connected machine's agents have namespaced ids (`remote||<machine>||<id>`,
 * remoteProjectStore). For those, the chat store reads and acts through the
 * Annex client instead of the local chat runtime: the satellite's chat page
 * (transcript, state, pending prompts) and its chat commands, the same pinned
 * routes its phones use. Nothing here ever calls a local `window.clubhouse.chat`.
 */
import type { PermissionResponseExtras, ChatEvent, MessageDelivery, PermissionLevel, RuntimeSendResult } from '../../shared/chat';
import { parseNamespacedId, namespacedAgentId } from './remoteProjectStore';
import { isRemoteSessionHistoryBinding, type RemoteSessionHistoryBinding } from '../../shared/remote-session-history';

export interface RemoteChatTarget {
  satelliteId: string;
  agentId: string;
}

/** The satellite and its own agent id, for a namespaced id; null for a local agent. */
export function remoteChatTarget(agentId: string): RemoteChatTarget | null {
  return parseNamespacedId(agentId);
}

interface ChatPage {
  epoch?: string;
  agentId?: string;
  events?: ChatEvent[];
  pendingPermissions?: ChatEvent[];
  pendingQuestions?: ChatEvent[];
  queuedMessageIds?: string[];
  state?: string | null;
  sessionId?: string | null;
  displayRunId?: string | null;
  /** True when no chat session runs the agent now (the satellite still answers a state, `sleeping`). */
  readOnly?: boolean;
  /** Earlier events were left out (count or size); `nextBeforeSeq` reads them. */
  truncated?: boolean;
  nextBeforeSeq?: number | null;
  historyBinding?: RemoteSessionHistoryBinding;
  capabilities?: Record<string, unknown>;
  chatControls?: Record<string, unknown>;
  slashCommands?: unknown[];
}

/** What a cut page says about the session that its events may no longer carry. */
export interface RemoteChatMeta {
  sessionId?: string | null;
  capabilities?: Record<string, unknown>;
  chatControls?: Record<string, unknown>;
  slashCommands?: unknown[];
}

/** An event from the satellite, keyed by the namespaced id here. */
export function localizeRemoteEvent(satelliteId: string, event: ChatEvent): ChatEvent {
  return { ...event, agentId: namespacedAgentId(satelliteId, event.agentId) } as ChatEvent;
}

const reviewed = new Map<string, string>();
const reviewKey = (nsId: string, sessionId: string, requestId: string) => JSON.stringify([nsId, sessionId, requestId]);
const fullReviews = new Map<string, { preview: string; digest: string; event: ChatEvent; bytes: number }>();
let fullReviewBytes = 0;
/** Fetch only a pending preview; failure keeps the preview unapprovable. */
async function completePermission(nsId: string, event: ChatEvent, epoch?: string): Promise<ChatEvent> {
  if (event.type !== 'permission_request' || !('truncated' in event.data)) return event;
  const target = remoteChatTarget(nsId);
  if (!target) return event;
  const cacheKey = JSON.stringify([nsId, event.sessionId, event.seq, epoch]);
  const preview = JSON.stringify(event);
  const cached = fullReviews.get(cacheKey);
  if (cached?.preview === preview) {
    reviewed.set(reviewKey(nsId, event.sessionId, event.data.requestId), cached.digest);
    return cached.event;
  }
  try {
    const full = await window.clubhouse.annexClient.chatPage(target.satelliteId, target.agentId, { fullEventSeq: event.seq, sessionId: event.sessionId }) as { event?: ChatEvent; digest?: string };
    if (!full.event || full.event.type !== event.type || full.event.agentId !== target.agentId || full.event.sessionId !== event.sessionId || full.event.seq !== event.seq || full.event.data.requestId !== event.data.requestId || typeof full.digest !== 'string') return event;
    const key = reviewKey(nsId, event.sessionId, event.data.requestId);
    reviewed.delete(key); reviewed.set(key, full.digest);
    if (reviewed.size > 256) reviewed.delete(reviewed.keys().next().value!);
    const bytes = JSON.stringify(full.event).length * 2;
    if (cached) { fullReviewBytes -= cached.bytes; fullReviews.delete(cacheKey); }
    if (bytes <= 32 * 1024 * 1024) {
      while (fullReviews.size && (fullReviewBytes + bytes > 32 * 1024 * 1024 || fullReviews.size >= 32)) {
        const oldest = fullReviews.keys().next().value!;
        fullReviewBytes -= fullReviews.get(oldest)!.bytes; fullReviews.delete(oldest);
      }
      fullReviews.set(cacheKey, { preview, digest: full.digest, event: full.event, bytes });
      fullReviewBytes += bytes;
    }
    return full.event;
  } catch { /* telemetry-exempt: original preview stays visible, with no approval controls. */ return event; }
}

/**
 * The agent's transcript as the satellite has it (newest `tail`, at most 2000),
 * pending prompts included, and whether a chat session is running it now.
 */
export async function readRemoteTranscript(nsId: string, tail?: number): Promise<{ events: ChatEvent[]; live: boolean | undefined; state: string | null; truncated: boolean; displayRunId: string | null; nextBeforeSeq?: number | null; historyBinding?: RemoteSessionHistoryBinding; meta: RemoteChatMeta }> {
  const target = remoteChatTarget(nsId);
  if (!target) return { events: [], live: undefined, state: null, truncated: false, displayRunId: null, meta: {} };
  const page = (await window.clubhouse.annexClient.chatPage(target.satelliteId, target.agentId, { limit: Math.min(tail ?? 2000, 2000) })) as ChatPage;
  // A cut page lists what's pending separately; folding them in by seq keeps nothing twice.
  const bySeq = new Map<string, ChatEvent>();
  for (const event of [...(page.events ?? []), ...(page.pendingPermissions ?? []), ...(page.pendingQuestions ?? [])]) {
    bySeq.set(`${event.sessionId}:${event.seq}`, localizeRemoteEvent(target.satelliteId, event));
  }
  const pending = new Set<string>();
  for (const event of [...bySeq.values()].sort((a, b) => a.seq - b.seq)) {
    if (event.type === 'permission_request') pending.add(event.data.requestId);
    if (event.type === 'permission_resolved') pending.delete(event.data.requestId);
  }
  for (const [key, event] of bySeq) {
    if (event.type === 'permission_request' && pending.has(event.data.requestId)) {
      const raw = { ...event, agentId: target.agentId } as ChatEvent;
      bySeq.set(key, localizeRemoteEvent(target.satelliteId, await completePermission(nsId, raw, page.epoch)));
    }
  }
  // One session's page (the current one): seq orders it.
  const events = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return {
    events,
    live: page.readOnly === undefined ? undefined : !page.readOnly,
    state: typeof page.state === 'string' ? page.state : null,
    truncated: page.truncated === true,
    displayRunId: typeof page.displayRunId === 'string' && page.displayRunId.length <= 512 ? page.displayRunId : null,
    nextBeforeSeq: page.truncated === false && page.nextBeforeSeq === null ? null
      : page.truncated === true && Number.isSafeInteger(page.nextBeforeSeq) && page.nextBeforeSeq! >= 1 ? page.nextBeforeSeq : undefined,
    ...(isRemoteSessionHistoryBinding(page.historyBinding) && page.agentId === target.agentId && page.historyBinding.agentId === target.agentId
      && page.historyBinding.sessionId === page.sessionId && page.historyBinding.displayRunId === page.displayRunId ? { historyBinding: page.historyBinding } : {}),
    meta: { sessionId: typeof page.sessionId === 'string' && page.sessionId.length <= 512 ? page.sessionId : null, capabilities: page.capabilities, chatControls: page.chatControls, slashCommands: page.slashCommands },
  };
}

interface Receipt {
  status?: string;
  result?: Record<string, unknown>;
  error?: { code?: string; message?: string };
}

/** Sends a chat command for a satellite's agent; resolves with its result, throws with its message when refused. */
async function command(nsId: string, type: string, fields: Record<string, unknown>): Promise<Record<string, unknown>> {
  const target = remoteChatTarget(nsId);
  if (!target) throw new Error('Not an agent on another computer');
  const input = { type, agentId: target.agentId, ...fields };
  const receipt = (await (type === 'chat.permission' || type === 'chat.question'
    ? window.clubhouse.annexClient.chatAnswer(target.satelliteId, input)
    : window.clubhouse.annexClient.chatCommand(target.satelliteId, input))) as Receipt;
  if (receipt?.status !== 'completed') throw new Error(refusalMessage(receipt?.error));
  return receipt.result ?? {};
}

/** Refusals in words: the satellite's message is often just its code. */
const REFUSALS: Record<string, string> = {
  session_mismatch: 'That chat has moved on to a new session. Try again.',
  pending_request_not_found: 'That request was already answered, or has ended.',
  not_chat: "That agent isn't running in Chat on the other computer.",
  agent_not_found: "That agent isn't on the other computer any more.",
  incomplete_representation: 'This request is too large to answer from another computer. Answer it on the computer it runs on.',
  command_capacity: 'The other computer is busy. Try again in a moment.',
  epoch_mismatch: 'The other computer restarted. Try again.',
  authorization_revoked: 'This computer is no longer paired with that one.',
  voice_call_active: 'Dispatcher Chat is paused while a voice call is active. End the voice call to send messages here.',
};

function refusalMessage(error: { code?: string; message?: string } | undefined): string {
  if (error?.code && REFUSALS[error.code]) return REFUSALS[error.code];
  if (error?.message && error.message !== error.code) return error.message;
  return 'The other computer refused the request.';
}

/** The session the commands act on: the satellite checks it, so a stale one is refused there. */
function needSession(sessionId: string | null | undefined): string {
  if (!sessionId) throw new Error('This chat has not loaded yet. Try again in a moment.');
  return sessionId;
}

export const remoteChat = {
  async send(nsId: string, sessionId: string | null | undefined, text: string, delivery?: 'auto' | MessageDelivery, attachmentIds?: string[]): Promise<RuntimeSendResult> {
    const result = await command(nsId, 'chat.send', {
      sessionId: needSession(sessionId), text,
      ...(delivery && { delivery }),
      ...(attachmentIds?.length && { attachmentIds }),
    });
    return { delivery: (result.delivery as MessageDelivery) ?? 'prompt', ...(typeof result.messageId === 'string' && { messageId: result.messageId }) };
  },
  async interrupt(nsId: string, sessionId: string | null | undefined): Promise<void> {
    await command(nsId, 'chat.interrupt', { sessionId: needSession(sessionId) });
  },
  async removeQueued(nsId: string, sessionId: string | null | undefined, messageIds: string[]): Promise<string[]> {
    if (messageIds.length === 0) return [];
    const result = await command(nsId, 'chat.queue.remove', { sessionId: needSession(sessionId), messageIds });
    return Array.isArray(result.removed) ? (result.removed as string[]) : [];
  },
  async respondPermission(nsId: string, sessionId: string | null | undefined, requestId: string, optionId: string, reviewedDigest?: string, extras?: PermissionResponseExtras): Promise<void> {
    const digest = reviewedDigest ?? reviewed.get(reviewKey(nsId, needSession(sessionId), requestId));
    // The local UI builds a complete plan input; only the edited text crosses
    // Annex. The host reconstructs the rest from its current reviewed request.
    let wireExtras: { message?: string; updatedInput?: { plan: string } } | undefined;
    if (extras) {
      wireExtras = extras.message === undefined ? {} : { message: extras.message };
      if (extras.updatedInput !== undefined) {
        const input = extras.updatedInput as { plan?: unknown } | null;
        if (!input || typeof input !== 'object' || typeof input.plan !== 'string') throw new Error('Only plan text can be edited in a remote approval.');
        wireExtras.updatedInput = { plan: input.plan };
      }
    }
    await command(nsId, 'chat.permission', { sessionId: needSession(sessionId), requestId, optionId, ...(digest !== undefined && { reviewedDigest: digest }), ...(wireExtras && { extras: wireExtras }) });
  },
  async answerQuestion(nsId: string, sessionId: string | null | undefined, requestId: string, answers: unknown): Promise<void> {
    await command(nsId, 'chat.question', { sessionId: needSession(sessionId), requestId, answers });
  },
  async setLevel(nsId: string, sessionId: string | null | undefined, level: PermissionLevel): Promise<void> {
    await command(nsId, 'chat.setLevel', { sessionId: needSession(sessionId), level });
  },
  async setModel(nsId: string, sessionId: string | null | undefined, model: string, effort?: string | null): Promise<void> {
    // null is the provider's default; left out, the effort stays as it is.
    await command(nsId, 'chat.setModel', { sessionId: needSession(sessionId), model, ...(effort !== undefined && { effort }) });
  },
  /** Effort alone: chat.setModel without a model, for an agent that offers no model choice. */
  async setEffort(nsId: string, sessionId: string | null | undefined, effort: string | null): Promise<void> {
    await command(nsId, 'chat.setModel', { sessionId: needSession(sessionId), effort });
  },
};
