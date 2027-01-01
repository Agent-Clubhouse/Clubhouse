/**
 * Chat store: per-agent view state for the native chat runtime.
 *
 * The main process publishes normalized `ChatEvent`s (src/shared/chat) on the
 * chat event bus and appends them to the agent's transcript. This store folds
 * them into a render-ready `ChatViewState` per agent. The fold is a pure
 * reducer (`reduceChatEvent`) so it can be tested without zustand.
 *
 * Ordering and dedupe follow the contract: events are ordered by `seq`, which
 * is per chat session, and an event whose `seq` is at or below the last one
 * seen for its session is ignored. That makes it safe to fold the transcript
 * and live events that overlap it.
 */

import { localizeRemoteEvent, readRemoteTranscript, remoteChat, remoteChatTarget, type RemoteChatMeta } from './remoteChatBackend';
import { satellitePrefix } from './remoteProjectStore';
import { omitRecordKey, omitRecordKeys } from './agent/agentUtils';
import { CHAT_TRANSCRIPT_TAIL } from './chatTranscriptTail';
import { onRemoteChatEvent, onSatelliteSnapshot, useAnnexClientStore } from './annexClientStore';
import { create } from 'zustand';
import { MINIMAL_CHAT_CAPABILITIES } from '../../shared/chat';
import type {
  ChatRuntimeSessionMeta, ChatEvent, ChatQuestionAnswers, MessageDelivery, PermissionLevel, PermissionResponseExtras, RuntimeSendResult,
} from '../../shared/chat';
import { type ChatItem, type ChatViewState } from './chatViewState';
import { foldChatEvents, reduceChatEvent, settleDeadSession } from './chatFold';
import { replaceChatAgent } from './liveChatInputs';

export { foldChatEvents, reduceChatEvent, settleDeadSession, totalOf } from './chatFold';
export { liveChatAgent, useAnswering, useChatStatuses, useLiveChatPendingPermissions } from './chatHooks';

export { createChatViewState } from './chatViewState';
export type { AgentMessageItem, ChatItem, ChatRun, ChatSessionView, ChatUsage, ChatViewState, ErrorItem, NoticeItem, PendingPermission, PendingQuestion, PermissionItem, PlanDocumentItem, QuestionItem, QueuedMessage, SubagentInfo, ThoughtItem, ToolCallItem, TurnEndItem, UsageSnapshot, UserMessageItem } from './chatViewState';

// ── Store ───────────────────────────────────────────────────────────────────

export interface ChatStoreState {
  /** A successful remote hydration, tied to the exact requested refresh and host snapshot. */
  remoteReadReceipts: Record<string, { revision: number; snapshot: unknown; sessionId: string | null; live: boolean | null; state: string | null; truncated: boolean; displayRunId?: string | null; nextBeforeSeq?: number | null; historyBinding?: import('../../shared/remote-session-history').RemoteSessionHistoryBinding }>;
  /** View state keyed by agent id. */
  agents: Record<string, ChatViewState>;
  /** Agents whose transcript is being read. */
  loading: Record<string, boolean>;
  /** Agents whose state came from a tail of the transcript; earlier events weren't read. */
  partial: Record<string, boolean>;
  /**
   * Agents whose transcript has been read in this window. Live events alone
   * create an agent's state too (a running agent in a freshly opened window),
   * so having state doesn't mean the history is there (#2150).
   */
  loaded: Record<string, boolean>;
  /** Permission or question answers in flight, keyed `${agentId}:${requestId}`, so every view disables the card. */
  answering: Record<string, true>;
  /**
   * Whether a chat runtime runs the agent now, as far as this window knows:
   * from main (getAgentRuntime) and from live events (any event but
   * session_ended means it runs). Status surfaces overlay chat state only
   * when this is true, so state left from an earlier chat session never
   * overrides an agent now running in the terminal (#2208).
   */
  live: Record<string, boolean>;

  /** Record what main said about whether a chat runtime runs the agent. */
  setRuntimeLive: (agentId: string, live: boolean) => void;

  loadTranscript: (agentId: string, tail?: number) => Promise<void>;
  applyEvent: (event: ChatEvent) => void;
  applyEvents: (events: ChatEvent[]) => void;
  reset: (agentId: string) => void;

  /** `attachmentIds` are staged ids from window.clubhouse.chat.stageAttachment. */
  send: (agentId: string, text: string, delivery?: 'auto' | MessageDelivery, attachmentIds?: string[]) => Promise<RuntimeSendResult>;
  interrupt: (agentId: string) => Promise<void>;
  /** All queued messages when `messageIds` is omitted. Resolves with the ids main removed. */
  removeQueued: (agentId: string, messageIds?: string[]) => Promise<string[]>;
  respondPermission: (agentId: string, requestId: string, optionId: string, extras?: PermissionResponseExtras) => Promise<void>;
  answerQuestion: (agentId: string, requestId: string, answers: ChatQuestionAnswers) => Promise<void>;
  setLevel: (agentId: string, level: PermissionLevel, expectedSessionId?: string) => Promise<void>;
  setModel: (agentId: string, modelId: string, effort?: string | null) => Promise<void>;
  /** Effort alone, for an agent that offers no model choice. */
  setEffort: (agentId: string, effort: string | null) => Promise<void>;
}

/**
 * Live events that arrive while an agent's transcript is loading. They are
 * folded on top of the transcript once it resolves; seq dedupe drops overlap.
 */
const pendingLive = new Map<string, ChatEvent[]>();

/**
 * The tail each agent's last transcript read asked for (undefined: the whole
 * session, as "Show earlier" asks). A resumed session reloads with it (#5366).
 */
const lastLoadTail = new Map<string, number | undefined>();

/**
 * How much a resumed session reloads (#5366). The whole session could be
 * hundreds of thousands of events (a long-lived orchestrator's runs to 300 MB),
 * and reading, cloning over IPC and folding all of it held the renderer's
 * main thread for about 10 s. So it reloads what this window last read: the
 * view's tail, or everything only when the user asked for everything. An
 * agent no view has read gets a view's tail. A remote read is paged by its
 * host already, so it keeps its own limit.
 */
export function resumeReloadTail(agentId: string): number | undefined {
  if (remoteChatTarget(agentId)) return undefined;
  return lastLoadTail.has(agentId) ? lastLoadTail.get(agentId) : CHAT_TRANSCRIPT_TAIL;
}

/** Requested remote chats, including failed reads; snapshots invalidate in-flight reads. */
const remoteTranscriptRevisions = new Map<string, number>();

export function remoteTranscriptRevision(agentId: string): number { return remoteTranscriptRevisions.get(agentId) ?? 0; }

/** Invalidate retained evidence before a read; an older in-flight read must follow up. */
export function refreshRemoteTranscript(agentId: string): number {
  const revision = remoteTranscriptRevision(agentId) + 1;
  remoteTranscriptRevisions.set(agentId, revision);
  useChatStore.setState((state) => ({ remoteReadReceipts: omitRecordKey(state.remoteReadReceipts, agentId) }));
  void useChatStore.getState().loadTranscript(agentId);
  return revision;
}

/**
 * Live chat events seen per agent. Not state: nothing renders from it. A
 * caller that asks main which runtime runs the agent compares it before and
 * after, to tell whether chat events arrived while the answer was in flight
 * (an answer from before them is stale, #2218).
 */
const liveEventCounts = new Map<string, number>();

export function chatEventCount(agentId: string): number {
  return liveEventCounts.get(agentId) ?? 0;
}

// ── Releasing transcripts nobody shows (#4463) ─────────────────────────────

/** How many unviewed agents keep their transcript items: the most recently viewed ones. */
export const KEPT_UNVIEWED_TRANSCRIPTS = 8;

/**
 * How many live events a recently viewed agent may get while no view shows it.
 * Past this its items are released like any other's: the next view would read
 * only this many back, and a busy agent adds megabytes an hour.
 */
export const KEPT_UNVIEWED_EVENTS = CHAT_TRANSCRIPT_TAIL;

/** Mounted views (and summaries) that read each agent's items. */
const itemHolders = new Map<string, number>();

/** Agents a view held most recently, newest first, at most KEPT_UNVIEWED_TRANSCRIPTS. */
let recentlyViewed: string[] = [];

/** Live events each recently viewed agent got since a view last held it. */
const unviewedEvents = new Map<string, number>();

/** Counts live events for an agent no view holds; after KEPT_UNVIEWED_EVENTS it's no longer recently viewed. */
function noteUnviewedEvent(agentId: string, delta = 1): void {
  if (itemHolders.has(agentId) || !recentlyViewed.includes(agentId)) {
    unviewedEvents.delete(agentId);
    return;
  }
  const count = (unviewedEvents.get(agentId) ?? 0) + delta;
  if (count <= KEPT_UNVIEWED_EVENTS) {
    unviewedEvents.set(agentId, count);
    return;
  }
  unviewedEvents.delete(agentId);
  recentlyViewed = recentlyViewed.filter((id) => id !== agentId);
}

/** Whether this window releases items at all: initChatRelease (stores/chatRelease.ts) turns it on. */
let itemReleaseOn = false;

const NO_ITEMS: ChatItem[] = [];

/** Turn releasing on or off. Turning it on releases what nobody holds now. */
export function setChatItemRelease(on: boolean): void {
  itemReleaseOn = on;
  if (on) releaseUnviewedChatItems();
}

/**
 * Whether an agent's items stay in memory: a view holds them, it was viewed
 * recently, its transcript is loading, or a request in it waits for an answer
 * (the request's row is where it's answered in context).
 */
function keepsItems(agentId: string, state: ChatViewState | undefined, loading: boolean): boolean {
  if (itemHolders.has(agentId) || recentlyViewed.includes(agentId) || loading) return true;
  return !!state && (state.pendingPermissions.length > 0 || state.pendingQuestions.length > 0);
}

/**
 * A view or summary that reads this agent's transcript items holds them while
 * it's mounted. Returns the release. useChatTranscript holds for every chat view.
 */
export function holdChatItems(agentId: string): () => void {
  itemHolders.set(agentId, (itemHolders.get(agentId) ?? 0) + 1);
  unviewedEvents.delete(agentId);
  recentlyViewed = [agentId, ...recentlyViewed.filter((id) => id !== agentId)].slice(0, KEPT_UNVIEWED_TRANSCRIPTS);
  releaseUnviewedChatItems();
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const count = (itemHolders.get(agentId) ?? 1) - 1;
    if (count > 0) itemHolders.set(agentId, count);
    else itemHolders.delete(agentId);
    releaseUnviewedChatItems();
  };
}

/**
 * Drop the items of every agent nobody holds and nobody viewed recently. The
 * session (state, pending requests, usage, queue) stays, so status surfaces are
 * unchanged; the agent is marked not loaded, so the next view reads its
 * transcript again from main. Nothing on disk changes.
 */
export function releaseUnviewedChatItems(): void {
  if (!itemReleaseOn) return;
  const s = useChatStore.getState();
  const drop = Object.keys(s.agents).filter((id) => s.agents[id].items.length > 0 && !keepsItems(id, s.agents[id], !!s.loading[id]));
  if (drop.length === 0) return;
  useChatStore.setState((st) => {
    const agents = { ...st.agents };
    for (const id of drop) agents[id] = { ...agents[id], items: NO_ITEMS };
    const dropped = new Set(drop);
    return {
      agents,
      loaded: omitRecordKeys(st.loaded, dropped),
      partial: omitRecordKeys(st.partial, dropped),
      // A receipt claims a loaded transcript, which this window no longer holds.
      remoteReadReceipts: omitRecordKeys(st.remoteReadReceipts, dropped),
    };
  });
}

/** For tests: forget every holder and the recently viewed list. */
export function resetChatItemHolders(): void {
  itemHolders.clear();
  unviewedEvents.clear();
  recentlyViewed = [];
}

/**
 * Fills what a cut page from another desktop left out of the folded state:
 * capabilities and slash commands from before the page, and the picker lists.
 * What the events did carry wins.
 */
export function withRemoteMeta(state: ChatViewState, meta: RemoteChatMeta): ChatViewState {
  const controls = meta.chatControls ?? {};
  const next = { ...state };
  if (!state.sessionId && meta.sessionId) next.sessionId = meta.sessionId;
  // A page without session_started (driver unset) has at most session_info's capabilities merged over MINIMAL.
  if (meta.capabilities && (!state.capabilities || state.capabilities === MINIMAL_CHAT_CAPABILITIES || state.driver === null)) next.capabilities = meta.capabilities as unknown as ChatViewState['capabilities'];
  if (Array.isArray(meta.slashCommands) && (!state.commands || state.commands.length === 0)) next.commands = meta.slashCommands as ChatViewState['commands'];
  if (state.models.length === 0 && Array.isArray(controls.models)) next.models = controls.models as ChatViewState['models'];
  if (state.efforts.length === 0 && Array.isArray(controls.efforts)) next.efforts = controls.efforts as string[];
  if (Object.keys(state.levelNames).length === 0 && controls.levelNames && typeof controls.levelNames === 'object') next.levelNames = controls.levelNames as ChatViewState['levelNames'];
  if (state.level === null && typeof controls.level === 'string') next.level = controls.level as ChatViewState['level'];
  if (!state.model && typeof controls.model === 'string') next.model = controls.model;
  return next;
}

/**
 * Fills what a local page read from the end left out when it starts after
 * the session's start: main's live capabilities, level, pickers and slash
 * commands, for that session only. What the page's events carried wins,
 * except capabilities a page without the start only has partly.
 */
export function withLocalSessionMeta(state: ChatViewState, meta: ChatRuntimeSessionMeta | undefined): ChatViewState {
  if (!meta || !state.sessionId || meta.sessionId !== state.sessionId) return state;
  const next = { ...state };
  // No session_started in the page (driver unset): what it has is session_info merged over MINIMAL.
  if (meta.capabilities && (!state.capabilities || state.driver === null)) next.capabilities = meta.capabilities;
  if (state.level === null && meta.level) next.level = meta.level;
  if (Object.keys(state.levelNames).length === 0 && Object.keys(meta.levelNames).length > 0) next.levelNames = meta.levelNames;
  if (state.models.length === 0 && meta.models.length > 0) next.models = meta.models;
  if (state.efforts.length === 0 && meta.efforts.length > 0) next.efforts = meta.efforts;
  if (!state.model && meta.model) next.model = meta.model;
  if (state.commands.length === 0 && meta.commands.length > 0) next.commands = meta.commands;
  return next;
}

/**
 * Whether a chat runtime runs the agent (true or false when main can say,
 * undefined when it can't), and its live session's facts when it does.
 */
async function localRuntimeInfo(agentId: string): Promise<{ live: boolean | undefined; session?: ChatRuntimeSessionMeta }> {
  try {
    const info = await window.clubhouse.chat.getAgentRuntime?.(agentId);
    // `chat` alone also covers an agent still starting into chat; `live` is "running now".
    const live = info?.live ?? info?.chat;
    return { live: typeof live === 'boolean' ? live : undefined, ...(info?.session && { session: info.session }) };
  } catch {
    // telemetry-exempt: main cannot say: returned as unknown liveness
    return { live: undefined };
  }
}

export function answerKey(agentId: string, requestId: string): string {
  return `${agentId}:${requestId}`;
}

export const useChatStore = create<ChatStoreState>((set, get) => {
  /**
   * Send an answer once: a second click, in this view or another one showing
   * the same agent, while the first is in flight is ignored.
   */
  const answerOnce = async (agentId: string, requestId: string, send: () => Promise<void | { status: 'rejected'; message: string }>): Promise<void> => {
    const key = answerKey(agentId, requestId);
    if (get().answering[key]) return;
    set((s) => ({ answering: { ...s.answering, [key]: true } }));
    try {
      const result = await send();
      if (result && result.status === 'rejected') throw new Error(result.message);
    } catch (error) {
      if (error instanceof Error && error.message.includes('This request was already answered or has ended.')) throw new Error('That request was already answered or has ended.');
      throw error;
    } finally {
      set((s) => ({ answering: omitRecordKey(s.answering, key) }));
    }
  };

  return {
    agents: {},
    remoteReadReceipts: {},
    loading: {},
    partial: {},
    loaded: {},
    answering: {},
    live: {},

    setRuntimeLive: (agentId, live) => {
      if (get().live[agentId] === live) return;
      set((s) => ({ live: { ...s.live, [agentId]: live } }));
    },

    loadTranscript: async (agentId, tail) => {
      if (get().loading[agentId]) return;
      lastLoadTail.set(agentId, tail);
      const pending: ChatEvent[] = [];
      pendingLive.set(agentId, pending);
      set((s) => ({ loading: { ...s.loading, [agentId]: true } }));
      let events: ChatEvent[] | null = null;
      // An agent on another desktop is read from there (#2390), never from this machine's chat runtime.
      const remote = remoteChatTarget(agentId);
      const remoteRevision = remoteTranscriptRevision(agentId);
      const remoteSnapshot = remote ? useAnnexClientStore.getState().satellites.find((s) => s.id === remote.satelliteId)?.snapshot : undefined;
      if (remote) remoteTranscriptRevisions.set(agentId, remoteRevision);
      let read: Awaited<ReturnType<typeof readRemoteTranscript>> | undefined;
      // Whether a chat runtime runs this agent now; asked alongside the read.
      const live = remote ? Promise.resolve(undefined) : localRuntimeInfo(agentId);
      let remoteNotFound = false;
      try {
        if (remote) {
          read = await readRemoteTranscript(agentId, tail);
          events = read.events;
        } else {
          events = (await window.clubhouse.chat.readTranscript(agentId, tail)) ?? [];
        }
      } catch (err) {
        // telemetry-exempt: an unreadable transcript keeps what this window has, handled below
        // Unreadable right now: handled below by keeping what this window has.
        // Evict disposed/deleted remote agents on 404 so subsequent snapshots stop refetching them (#4722).
        if (remote && err instanceof Error && /\bHTTP 404\b/.test(err.message)) {
          remoteNotFound = true;
        }
      }
      const localInfo = remote ? undefined : await live;
      const runtimeLive = remote ? read?.live : localInfo?.live;
      if (pendingLive.get(agentId) !== pending) return; // Reset/replaced while the read was in flight.
      const refreshPending = remote !== null && remoteTranscriptRevisions.get(agentId) !== remoteRevision;
      const buffered = pending;
      pendingLive.delete(agentId);
      // Live events that arrived during the read are newer than main's answer.
      if (runtimeLive !== undefined && buffered.length === 0) get().setRuntimeLive(agentId, runtimeLive);
      if (events === null) {
        if (remoteNotFound) {
          remoteTranscriptRevisions.delete(agentId);
        }
        // Keep the state this window already had, with the live events that
        // arrived meanwhile, and leave it marked not loaded so the next view
        // that mounts tries again (#2150 review).
        set((s) => ({
          agents: { ...s.agents, [agentId]: foldChatEvents(s.agents[agentId], agentId, buffered) },
          loading: omitRecordKey(s.loading, agentId),
        }));
        if (refreshPending && !remoteNotFound) await get().loadTranscript(agentId, tail);
        return;
      }
      // The transcript is authoritative, so rebuild from it rather than merging
      // into whatever live state existed before the load started. That state
      // came from events main had already written to the transcript (it
      // appends before it broadcasts), so nothing seen live is lost, and seq
      // dedupe drops the buffered events the transcript already holds.
      let fromTranscript = foldChatEvents(undefined, agentId, events);
      // Nothing runs the transcript's session any more (the app quit or
      // crashed mid-turn): what it was waiting on can't be answered.
      if (runtimeLive === false) fromTranscript = settleDeadSession(fromTranscript);
      // What a cut page left out about the session (its start, its picker lists), from the page itself.
      if (read) fromTranscript = withRemoteMeta(fromTranscript, read.meta);
      else if (runtimeLive) fromTranscript = withLocalSessionMeta(fromTranscript, localInfo?.session);
      // A tail that came back full may have cut earlier events off; a page from another desktop says so itself.
      const transcriptCut = read ? read.truncated : tail !== undefined && events.length >= tail;
      // ...including the model_changed that reported the effort: show what's known.
      if (transcriptCut) fromTranscript = { ...fromTranscript, effortReported: true };
      const next = foldChatEvents(fromTranscript, agentId, buffered);
      const changedSession = next.sessionId !== fromTranscript.sessionId;
      const cut = !changedSession && transcriptCut;
      set((s) => ({
        agents: { ...s.agents, [agentId]: next },
        loading: omitRecordKey(s.loading, agentId),
        partial: { ...s.partial, [agentId]: cut },
        loaded: { ...s.loaded, [agentId]: true },
        ...(read && !refreshPending ? { remoteReadReceipts: { ...s.remoteReadReceipts, [agentId]: {
          revision: remoteRevision, snapshot: remoteSnapshot, sessionId: next.sessionId, live: read.live ?? null, state: read.state, truncated: cut,
          displayRunId: read.displayRunId, nextBeforeSeq: read.nextBeforeSeq, historyBinding: read.historyBinding,
        } } } : {}),
      }));
      // Read for an agent no view holds now (a reconnect re-reading it): don't keep it.
      releaseUnviewedChatItems();
      // A resume that arrived during the read needs that session's earlier
      // events too, not just the live session_started buffered above.
      if (refreshPending || (changedSession && buffered.some((e) => e.sessionId === next.sessionId && e.type === 'session_started' && e.data.resumed))) {
        await get().loadTranscript(agentId, tail);
      }
    },

    applyEvent: (event) => {
      get().applyEvents([event]);
    },

    applyEvents: (events) => {
      if (events.length === 0) return;
      // Group consecutive events by agentId (IPC batches are already per-agent) so
      // a whole frame folds in one pass with one Zustand `set()` per agent.
      let start = 0;
      while (start < events.length) {
        const agentId = events[start].agentId;
        let end = start + 1;
        while (end < events.length && events[end].agentId === agentId) end++;
        const group = start === 0 && end === events.length ? events : events.slice(start, end);
        start = end;

        liveEventCounts.set(agentId, chatEventCount(agentId) + group.length);
        const last = group[group.length - 1];
        get().setRuntimeLive(agentId, last.type !== 'session_ended');
        const buffer = pendingLive.get(agentId);
        if (buffer) {
          buffer.push(...group);
          continue;
        }
        noteUnviewedEvent(agentId, group.length);
        const prev = get().agents[agentId];
        let next = group.length === 1
          ? reduceChatEvent(prev, group[0])
          : foldChatEvents(prev, agentId, group);
        if (next === prev) continue;
        const changedSession = prev?.sessionId !== next.sessionId;
        // An agent no view shows keeps its session only; its next view reads the transcript.
        const released = itemReleaseOn && next.items.length > 0 && !keepsItems(agentId, next, false);
        if (released) next = { ...next, items: NO_ITEMS };
        const hasSessionStarted = group.some((e) => e.type === 'session_started');
        const firstForSession = group.find((e) => e.sessionId === next.sessionId);
        let startedCurrent: Extract<ChatEvent, { type: 'session_started' }> | undefined;
        for (let i = group.length - 1; i >= 0; i--) {
          const ev = group[i];
          if (ev.type === 'session_started' && ev.sessionId === next.sessionId) {
            startedCurrent = ev;
            break;
          }
        }
        set((s) => ({
          agents: replaceChatAgent(s, agentId, next),
          ...(released ? {
            loaded: omitRecordKey(s.loaded, agentId),
            partial: omitRecordKey(s.partial, agentId),
            remoteReadReceipts: omitRecordKey(s.remoteReadReceipts, agentId),
          } : {}),
          ...(remoteChatTarget(agentId) && hasSessionStarted ? { remoteReadReceipts: omitRecordKey(s.remoteReadReceipts, agentId) } : {}),
          ...(changedSession && prev ? {
            partial: { ...s.partial, [agentId]: false },
            loaded: { ...s.loaded, [agentId]: !released && firstForSession?.seq === 1 },
          } : {}),
        }));
        if (changedSession && startedCurrent?.type === 'session_started' && startedCurrent.data.resumed) {
          void get().loadTranscript(agentId, resumeReloadTail(agentId));
        }
      }
    },

    reset: (agentId) => {
      remoteTranscriptRevisions.delete(agentId);
      pendingLive.delete(agentId);
      liveEventCounts.delete(agentId);
      lastLoadTail.delete(agentId);
      unviewedEvents.delete(agentId);
      recentlyViewed = recentlyViewed.filter((id) => id !== agentId);
      set((s) => ({
        agents: omitRecordKey(s.agents, agentId),
        loading: omitRecordKey(s.loading, agentId),
        partial: omitRecordKey(s.partial, agentId),
        loaded: omitRecordKey(s.loaded, agentId),
        live: omitRecordKey(s.live, agentId),
        remoteReadReceipts: omitRecordKey(s.remoteReadReceipts, agentId),
      }));
    },

    // An agent on another desktop goes through that desktop's chat commands (#2390); the rest, this machine's runtime.
    send: (agentId, text, delivery, attachmentIds) => (remoteChatTarget(agentId)
      ? remoteChat.send(agentId, get().agents[agentId]?.sessionId, text, delivery, attachmentIds)
      : attachmentIds?.length
        ? window.clubhouse.chat.sendMessage(agentId, text, delivery, attachmentIds)
        : window.clubhouse.chat.sendMessage(agentId, text, delivery)),
    interrupt: (agentId) => (remoteChatTarget(agentId)
      ? remoteChat.interrupt(agentId, get().agents[agentId]?.sessionId)
      : window.clubhouse.chat.interrupt(agentId)),
    removeQueued: (agentId, messageIds) => (remoteChatTarget(agentId)
      ? remoteChat.removeQueued(agentId, get().agents[agentId]?.sessionId, messageIds ?? (get().agents[agentId]?.queued ?? []).map((q) => q.messageId))
      : messageIds
        ? window.clubhouse.chat.removeQueued(agentId, messageIds)
        : window.clubhouse.chat.removeQueued(agentId)),
    respondPermission: (agentId, requestId, optionId, extras) =>
      answerOnce(agentId, requestId, async () => (remoteChatTarget(agentId)
        ? remoteChat.respondPermission(agentId, get().agents[agentId]?.sessionId, requestId, optionId, undefined, extras)
        : window.clubhouse.chat.respondPermission(agentId, requestId, optionId, extras))),
    answerQuestion: (agentId, requestId, answers) =>
      answerOnce(agentId, requestId, async () => (remoteChatTarget(agentId)
        ? remoteChat.answerQuestion(agentId, get().agents[agentId]?.sessionId, requestId, answers)
        : window.clubhouse.chat.answerQuestion(agentId, requestId, answers))),
    setLevel: (agentId, level, expectedSessionId) => (remoteChatTarget(agentId)
      ? remoteChat.setLevel(agentId, expectedSessionId ?? get().agents[agentId]?.sessionId, level)
      : expectedSessionId === undefined ? window.clubhouse.chat.setLevel(agentId, level)
        : window.clubhouse.chat.setLevel(agentId, level, expectedSessionId)),
    setModel: (agentId, modelId, effort) => (remoteChatTarget(agentId)
      ? remoteChat.setModel(agentId, get().agents[agentId]?.sessionId, modelId, effort)
      : window.clubhouse.chat.setModel(agentId, modelId, effort)),
    setEffort: (agentId, effort) => (remoteChatTarget(agentId)
      ? remoteChat.setEffort(agentId, get().agents[agentId]?.sessionId, effort)
      : window.clubhouse.chat.setEffort(agentId, effort)),
  };
});

/** Subscribe the store to live chat events from the main process. Returns the unsubscribe. */
export function initChatEventListener(): () => void {
  const offLocal = typeof window.clubhouse.chat.onEventBatch === 'function'
    ? window.clubhouse.chat.onEventBatch((events) => {
      useChatStore.getState().applyEvents(events);
    })
    : window.clubhouse.chat.onEvent((event) => {
      useChatStore.getState().applyEvent(event);
    });
  // A connected desktop's chat agents, keyed by their namespaced ids (#2390).
  const offRemote = onRemoteChatEvent((satelliteId, event) => {
    const localized = localizeRemoteEvent(satelliteId, event);
    useChatStore.getState().applyEvent(localized);
    if (event.type === 'permission_request' && 'truncated' in event.data) {
      // A preview arriving during an older read needs a follow-up full review.
      refreshRemoteTranscript(localized.agentId);
    }
  });
  // A satellite's snapshot comes on every (re)connect: events sent while it was away aren't replayed,
  // so each requested chat is read again, including failed initial reads.
  // A read already in flight observes the revision and follows up once it settles.
  const offSnapshot = onSatelliteSnapshot((satelliteId) => {
    const prefix = satellitePrefix(satelliteId);
    for (const id of remoteTranscriptRevisions.keys()) {
      if (id.startsWith(prefix)) refreshRemoteTranscript(id);
    }
  });
  return () => { offLocal(); offRemote(); offSnapshot(); };
}
