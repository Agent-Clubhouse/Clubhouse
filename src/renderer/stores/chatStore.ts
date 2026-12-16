import { isContextRequest, type ContextRequest } from '../../shared/chat/context-request';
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

import type { ContextLimits } from '../../shared/context-window';
import { addTokenUsage } from '../../shared/provider-usage';
import { readProviderSkills, type ChatProviderSkills } from '../../shared/chat/provider-skills';
import { useMemo } from 'react';
import { localizeRemoteEvent, readRemoteTranscript, remoteChat, remoteChatTarget, type RemoteChatMeta } from './remoteChatBackend';
import { satellitePrefix } from './remoteProjectStore';
import { CHAT_TRANSCRIPT_TAIL } from './chatTranscriptTail';
import { onRemoteChatEvent, onSatelliteSnapshot, useAnnexClientStore } from './annexClientStore';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { COMPACTION_SETTLED, COMPACTION_STARTED, MINIMAL_CHAT_CAPABILITIES, coalesceUpdateContent, isFencedAfterDeliveryUnknown, normalizeQueueTransition, parseRoutedText } from '../../shared/chat';
import { VOICE_CALL_CARD_CODE } from '../../shared/chat/events';
import type {
  AvailableCommand,
  ChatCapabilities,
  ChatRuntimeSessionMeta,
  ChatModelOption,
  ChatMcpServer,
  ChatDriverId,
  ChatEvent,
  ChatEventDataMap,
  ChatImage,
  ChatQuestion,
  ChatQuestionAnswers,
  ChatSessionState,
  ContentBlock,
  MessageDelivery,
  MessageSource,
  PermissionLevel,
  PermissionResponseExtras,
  PlanEntry,
  RuntimeSendResult,
  TokenUsage,
  TurnStopReason,
  ToolCallContent,
  ToolCallLocation,
  ToolCallStatus,
  ToolKind,
  UsageLimit,
  RoutedMessagePart,
} from '../../shared/chat';

// ── View model ──────────────────────────────────────────────────────────────

interface ChatItemBase {
  /** Stable key for rendering; unique within an agent's item list. */
  id: string;
  sessionId: string;
  turnId?: string;
  /** seq of the event that created the item. */
  seq: number;
  ts: number;
}

export interface UserMessageItem extends ChatItemBase {
  kind: 'user_message';
  messageId: string;
  content: ContentBlock[];
  /** Concatenated text blocks, for display and queue matching. */
  text: string;
  source: MessageSource;
  delivery: MessageDelivery;
  /** Who sent it and the message without routing text. */
  routed?: RoutedMessagePart[];
  /**
   * Left a queue without word that it got through: `sending` while the runtime
   * sends it, `not_delivered` once the send failed or the session ended first,
   * `delivery_unknown` when the runtime can't tell whether it reached the agent
   * (terminal: no later status changes it, #5187). Absent for every other message.
   */
  sendState?: 'sending' | 'not_delivered' | 'delivery_unknown';
  /** `false` while a `delivery_unknown` has no saved record (the runtime's save failed, timed out or is still running). */
  sendDurable?: false;
}

export interface AgentMessageItem extends ChatItemBase {
  kind: 'agent_message';
  messageId: string;
  text: string;
  /** True while chunks are still arriving (no final agent_message yet). */
  streaming: boolean;
  /** Set when the text comes from a subagent. */
  subagentId?: string;
}

export interface ThoughtItem extends ChatItemBase {
  kind: 'thought';
  messageId: string;
  text: string;
  streaming: boolean;
  durationMs?: number;
  subagentId?: string;
}

export interface ToolCallItem extends ChatItemBase {
  kind: 'tool_call';
  toolCallId: string;
  toolKind: ToolKind;
  title: string;
  status: ToolCallStatus;
  toolName?: string;
  rawInput?: unknown;
  locations?: ToolCallLocation[];
  content: ToolCallContent[];
  /** Images the call returned (rich chat content), by media reference or remote link. */
  media?: ChatImage[];
  /** The call only carries its images (a generated image). */
  mediaOnly?: boolean;
  subagentId?: string;
  rawOutput?: unknown;
  durationMs?: number;
  error?: string;
}

export interface NoticeItem extends ChatItemBase {
  kind: 'notice';
  level: 'info' | 'warn';
  code: string;
  message: string;
  actionSummary?: ChatEventDataMap['notice']['actionSummary'];
  /** A voice call's card (VOICE_CALL_CARD_CODE). */
  voiceCall?: ChatEventDataMap['notice']['voiceCall'];
  /** Still in progress (a context compaction that hasn't finished). */
  running?: boolean;
}

export interface ErrorItem extends ChatItemBase {
  kind: 'error';
  code: string;
  message: string;
  fatal: boolean;
  willRetry?: boolean;
  toolCallId?: string;
}

export interface PlanDocumentItem extends ChatItemBase {
  kind: 'plan_document';
  planId: string;
  markdown: string;
  status: 'streaming' | 'ready';
  toolCallId?: string;
  /** Set when the permission request for this plan's tool call was answered. */
  decision?: 'approved' | 'rejected';
}

/** Permission prompts remain in the transcript after their dock card clears. */
export interface PermissionItem extends ChatItemBase {
  kind: 'permission';
  request: PendingPermission;
  decision?: ChatEventDataMap['permission_resolved']['decision'];
  /** Who answered it: 'voice' is a spoken approval on a call (#5680). */
  by?: ChatEventDataMap['permission_resolved']['by'];
}

/** A question the agent asked, kept in the transcript with its answer once given. */
export interface QuestionItem extends ChatItemBase {
  kind: 'question';
  requestId: string;
  questions: ChatQuestion[];
  /** The tool call the question rides on (e.g. Claude's AskUserQuestion), shown as this row instead. */
  toolCallId?: string;
  answers?: ChatQuestionAnswers;
  cancelled?: boolean;
  /** Never answered: its turn or session ended first (e.g. the app quit while it waited). */
  expired?: boolean;
}

/** Closes a turn: drives the turn footer (duration, usage) and turn-failure states. */
export interface TurnEndItem extends ChatItemBase {
  kind: 'turn_end';
  stopReason: TurnStopReason;
  durationMs?: number;
  usage?: TokenUsage;
  costUsd?: number;
  costIsEstimate?: boolean;
}

export type ChatItem =
  | UserMessageItem
  | AgentMessageItem
  | ThoughtItem
  | ToolCallItem
  | NoticeItem
  | ErrorItem
  | PlanDocumentItem
  | QuestionItem
  | PermissionItem
  | TurnEndItem;

export type PendingPermission = ChatEventDataMap['permission_request'] & { turnId?: string; ts: number };
export type PendingQuestion = ChatEventDataMap['question'] & { turnId?: string; ts: number };
export type SubagentInfo = ChatEventDataMap['subagent'];

export interface QueuedMessage {
  messageId: string;
  content: ContentBlock[];
  text: string;
  source: MessageSource;
  sessionId: string;
  seq: number;
  ts: number;
  /** Each message's content when several MCP messages share this item (#2414); `content` is them combined. */
  parts?: ContentBlock[][];
  /** Who sent it and the message without routing text. */
  routed?: RoutedMessagePart[];
  /** A queue_state named it: the runtime holds it and says when it leaves, so turn_started says nothing about it. */
  runtimeOwned?: boolean;
}

export interface UsageSnapshot {
  tokens?: TokenUsage;
  costUsd?: number;
  costIsEstimate?: boolean;
}

export interface ChatUsage {
  /** Latest completed (or reporting) turn. */
  turn: UsageSnapshot | null;
  /** Running session total. */
  session: UsageSnapshot | null;
  /** Plan / rate-limit windows; account-wide, so kept across sessions. */
  limits: UsageLimit[];
  context: { used: number; size: number; window?: 'input' | 'total' } | null;
  /** Every completed turn's tokens summed, for drivers that send no session total. */
  turnTotal: TokenUsage | null;
}

export interface ChatViewState {
  agentId: string;
  /** Current Clubhouse chat session id (null before any event). */
  sessionId: string | null;
  sessionStartedAt: number | null;
  state: ChatSessionState | null;
  capabilities: ChatCapabilities | null;
  driver: ChatDriverId | null;
  provider: string | null;
  cliVersion: string | null;
  level: PermissionLevel | null;
  model: string | null;
  /**
   * The first model this session reported (#2790). A model that differs from
   * it was changed in the session, which isn't saved for the next start.
   */
  startModel: string | null;
  /**
   * The session said it runs the provider's default but doesn't know which
   * model that is yet (session_info `model: null`, #2293). Shown as "Default
   * model" until model_changed names it.
   */
  modelUnknown: boolean;
  effort: string | null;
  /** The effort is the provider's default rather than one chosen in the session (model_changed). */
  effortIsDefault: boolean;
  /**
   * The session has reported its model and effort (model_changed). Until then
   * `effort` is unknown, not the default, so the effort chip waits.
   */
  effortReported: boolean;
  nativeSessionId: string | null;
  /** Last applied seq, per session id. Used to drop duplicates. */
  lastSeq: Record<string, number>;
  /** Turn in progress, if any. */
  turnId: string | null;
  /** ts of the running turn's turn_started, for the elapsed timer. */
  turnStartedAt: number | null;
  items: ChatItem[];
  pendingPermissions: PendingPermission[];
  pendingQuestions: PendingQuestion[];
  plan: PlanEntry[];
  subagents: Record<string, SubagentInfo>;
  usage: ChatUsage;
  /** What the session reports beyond its usage's context: compaction point and reserve (#2660). */
  contextRequest: ContextRequest | null;
  contextLimits: ContextLimits | null;
  commands: AvailableCommand[];
  /** Model choices from session_info (empty: no model menu). */
  models: ChatModelOption[];
  /** Effort choices from session_info, in the provider's order. */
  efforts: string[];
  /** The provider's own name for each live level. */
  levelNames: Partial<Record<PermissionLevel, string>>;
  /** MCP servers the CLI reported at session start; null when it doesn't report them. */
  mcpServers: ChatMcpServer[] | null;
  /** A passive snapshot, bound to the exact chat run; not proof of execution. */
  providerSkills: (ChatProviderSkills & { sessionId: string; reportedAt: number }) | null;
  queued: QueuedMessage[];
  /** Native messages the driver didn't recognize (protocol drift), by name. */
  protocolUnknown: Record<string, number>;
  /** Bumped when the agent changes the workspace's git state (commit, push, …): views of its changes re-read. */
  workspaceRevision: number;
  /** Latest metadata/usage/subagent report, for passive Details freshness. */
  providerReportSeq?: number;
  /** Item id of the running "Compacting context…" notice, while a compaction runs. */
  compactionItemId: string | null;
  /**
   * "Newer than tested" CLI note. CLIs release faster than chat is retested,
   * so this isn't a transcript item; the view shows it only next to a real
   * problem (unrecognized messages or a fatal error).
   */
  untestedCliNote: string | null;
  /**
   * Each CLI run of this conversation, oldest first (#3242): a wake that
   * resumes it is a new run. The Dispatcher controller view draws a boundary at
   * each one and tells errors of an ended run from the active one's.
   */
  runs: ChatRun[];
}

/**
 * An agent's chat session without its transcript: what status surfaces, the
 * header, the composer and the details panel read. A streamed chunk changes
 * only `items` and `lastSeq`, so a view of this stays the same object (#4463).
 */
export type ChatSessionView = Omit<ChatViewState, 'items' | 'lastSeq'>;

/** One CLI run of a conversation: from session_started to session_ended. */
export interface ChatRun {
  startedAt: number;
  /** Null while it runs, or when it ended without saying (the app quit). */
  endedAt: number | null;
  /** It continued an earlier native conversation. */
  resumed: boolean;
  nativeSessionId: string | null;
}

/** How many runs a view keeps. */
const MAX_CHAT_RUNS = 100;

export function createChatViewState(agentId: string): ChatViewState {
  return {
    agentId,
    sessionId: null,
    sessionStartedAt: null,
    state: null,
    capabilities: null,
    driver: null,
    provider: null,
    cliVersion: null,
    level: null,
    model: null,
    startModel: null,
    modelUnknown: false,
    effort: null,
    effortIsDefault: false,
    effortReported: false,
    nativeSessionId: null,
    lastSeq: {},
    turnId: null,
    turnStartedAt: null,
    items: [],
    pendingPermissions: [],
    pendingQuestions: [],
    plan: [],
    subagents: {},
    usage: { turn: null, session: null, limits: [], context: null, turnTotal: null },
    contextRequest: null,
    contextLimits: null,
    commands: [],
    models: [],
    efforts: [],
    levelNames: {},
    mcpServers: null,
    providerSkills: null,
    queued: [],
    protocolUnknown: {},
    workspaceRevision: 0,
    compactionItemId: null,
    untestedCliNote: null,
    runs: [],
  };
}

// ── Reducer helpers ─────────────────────────────────────────────────────────

function blocksToText(content: ContentBlock[]): string {
  return content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

function itemBase(event: ChatEvent, id: string): ChatItemBase {
  const base: ChatItemBase = { id, sessionId: event.sessionId, seq: event.seq, ts: event.ts };
  if (event.turnId) base.turnId = event.turnId;
  return base;
}

function findItemIndex(items: ChatItem[], id: string): number {
  // A fold looks its own array up by id: a new item's id isn't there, which a search would find out only at the start.
  if (foldDraft && foldDraft.owned === items) {
    if (!foldDraft.index) foldDraft.index = new Map(items.map((item, i) => [item.id, i]));
    return foldDraft.index.get(id) ?? -1;
  }
  // Updates almost always target recent items, so search from the end.
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].id === id) return i;
  }
  return -1;
}

/** A call's images plus new ones; a stored image or link already there isn't added twice. */
function mergeMedia(existing: ChatImage[] | undefined, added: ChatImage[]): ChatImage[] {
  // An unavailable image keys by its asset id, else its place in the update, so a resent update adds nothing.
  const key = (m: ChatImage, i: number) => m.mediaRef ?? m.uri ?? (m.unavailable ? `unavailable:${m.assetId ?? i}` : '');
  const seen = new Set((existing ?? []).map(key));
  const fresh = added.filter((m, i) => { const k = key(m, i); if (!k || seen.has(k)) return false; seen.add(k); return true; });
  return fresh.length ? [...(existing ?? []), ...fresh] : existing ?? [];
}

/**
 * While `foldChatEvents` replays a list of events, the items array it made
 * itself. Nothing outside the fold has seen that array yet, so each event
 * changes it in place instead of copying it: a replay is linear in its
 * events, not events x items (#4463). Outside a fold this is null and every
 * change copies, so a live state is never changed under a view that holds it.
 */
let foldDraft: {
  owned: ChatItem[] | null;
  /** Item id to index in `owned`, built on first lookup. */
  index: Map<string, number> | null;
  /** Indices in `owned` of live items (isLiveItem), built on first use. */
  live: Set<number> | null;
} | null = null;

/**
 * An item a later event can still change without naming it by id: a message
 * or thought still streaming, a question not yet settled, a message with a
 * send state, or a plan. The passes that settle these
 * (mapLiveItems) change nothing else.
 */
function isLiveItem(item: ChatItem): boolean {
  switch (item.kind) {
    case 'agent_message':
    case 'thought':
      return item.streaming;
    case 'question':
      return !item.answers && !item.cancelled && !item.expired;
    case 'user_message':
      return item.sendState !== undefined;
    case 'plan_document':
      return true;
    default:
      return false;
  }
}

function liveIndices(items: ChatItem[]): Set<number> {
  const draft = foldDraft!;
  if (!draft.live) {
    const live = new Set<number>();
    items.forEach((item, i) => { if (isLiveItem(item)) live.add(i); });
    draft.live = live;
  }
  return draft.live;
}

/** Note a write to the fold's own array, keeping its lookups current. */
function noteItem(items: ChatItem[], i: number): void {
  if (!foldDraft || foldDraft.owned !== items) return;
  foldDraft.index?.set(items[i].id, i);
  if (foldDraft.live) {
    if (isLiveItem(items[i])) foldDraft.live.add(i);
    else foldDraft.live.delete(i);
  }
}

/** `items` to change: itself when the running fold owns it, else a copy (which the fold then owns). */
function writableItems(items: ChatItem[]): ChatItem[] {
  if (foldDraft && foldDraft.owned === items) return items;
  const copy = items.slice();
  if (foldDraft) { foldDraft.owned = copy; foldDraft.index = null; foldDraft.live = null; }
  return copy;
}

function setItem(items: ChatItem[], i: number, item: ChatItem): ChatItem[] {
  const next = writableItems(items);
  next[i] = item;
  noteItem(next, i);
  return next;
}

function appendItems(items: ChatItem[], ...added: ChatItem[]): ChatItem[] {
  const next = writableItems(items);
  for (const item of added) {
    next.push(item);
    noteItem(next, next.length - 1);
  }
  return next;
}

/**
 * `items` with `change` applied to each live item (isLiveItem): `change` must
 * return every other item unchanged. The same array when nothing changed. In a
 * fold that owns the array it visits only the live items and changes them in
 * place, so settling a turn doesn't cost a pass over the whole transcript.
 */
function mapLiveItems(items: ChatItem[], change: (item: ChatItem) => ChatItem): ChatItem[] {
  const owned = !!foldDraft && foldDraft.owned === items;
  const visit = owned ? [...liveIndices(items)] : items.keys();
  let next: ChatItem[] | null = null;
  for (const i of visit) {
    const changed = change(items[i]);
    if (changed === items[i]) continue;
    next = setItem(next ?? items, i, changed);
  }
  return next ?? items;
}

/** Whether a live item matches `test`. */
function someLiveItem(items: ChatItem[], test: (item: ChatItem) => boolean): boolean {
  if (foldDraft && foldDraft.owned === items) {
    for (const i of liveIndices(items)) if (test(items[i])) return true;
    return false;
  }
  return items.some(test);
}

/** Insert `item` or update the existing item with the same id via `update`. */
function upsertItem<T extends ChatItem>(
  items: ChatItem[],
  id: string,
  create: () => T,
  update: (existing: T) => T,
): ChatItem[] {
  const idx = findItemIndex(items, id);
  if (idx === -1) return appendItems(items, create());
  return setItem(items, idx, update(items[idx] as T));
}

/**
 * Settle a running compaction: swap its row for the notice that finished it,
 * or drop the row when the turn or session ended without one.
 */
function settleCompaction(state: ChatViewState, replacement?: NoticeItem): ChatViewState {
  if (state.compactionItemId === null) return state;
  const idx = findItemIndex(state.items, state.compactionItemId);
  if (idx === -1) {
    return { ...state, items: replacement ? appendItems(state.items, replacement) : state.items, compactionItemId: null };
  }
  // In place, so the result reads where compaction began.
  if (replacement) return { ...state, items: setItem(state.items, idx, { ...replacement, id: state.items[idx].id }), compactionItemId: null };
  const items = writableItems(state.items);
  items.splice(idx, 1);
  if (foldDraft) { foldDraft.index = null; foldDraft.live = null; }
  return { ...state, items, compactionItemId: null };
}

/** The runs with the last one (the active or latest) changed. */
function withLastRun(runs: ChatRun[], change: Partial<ChatRun>): ChatRun[] {
  const last = runs[runs.length - 1];
  return last ? [...runs.slice(0, -1), { ...last, ...change }] : runs;
}

/** A different session is a different conversation, never an extension of its predecessor. */
function startSession(state: ChatViewState, event: ChatEvent): ChatViewState {
  return {
    ...createChatViewState(event.agentId),
    sessionId: event.sessionId,
    sessionStartedAt: event.ts,
    lastSeq: state.lastSeq,
    usage: { ...createChatViewState(event.agentId).usage, limits: state.usage.limits },
    contextRequest: null,
    contextLimits: null,
  };
}

/** A usage's total: `input` already includes cache reads and writes (TokenUsage), so they aren't added again. */
export const totalOf = (t: TokenUsage): number => t.total ?? (t.input ?? 0) + (t.output ?? 0);

function addTokens(a: TokenUsage | null, b: TokenUsage): TokenUsage {
  const out: TokenUsage = { ...(a ?? {}), ...addTokenUsage(a ?? {}, b) };
  // A turn without a total still counts toward it.
  out.total = (a ? totalOf(a) : 0) + totalOf(b);
  return out;
}

function mergeLimits(current: UsageLimit[], next: UsageLimit[]): UsageLimit[] {
  const byWindow = new Map(current.map((l) => [l.window, l]));
  // Field by field: a status-only event keeps the utilization get_usage supplied.
  for (const l of next) byWindow.set(l.window, { ...byWindow.get(l.window), ...l });
  return [...byWindow.values()];
}

function usageSnapshot(data: { tokens?: TokenUsage; usage?: TokenUsage; costUsd?: number; costIsEstimate?: boolean }): UsageSnapshot {
  const snap: UsageSnapshot = {};
  const tokens = data.tokens ?? data.usage;
  if (tokens) snap.tokens = tokens;
  if (data.costUsd !== undefined) snap.costUsd = data.costUsd;
  if (data.costIsEstimate !== undefined) snap.costIsEstimate = data.costIsEstimate;
  return snap;
}

/** A prompt explicitly owned by `itemTurn` retires when that exact turn ends (#5261). */
function retiredByTurn(itemTurn: string | undefined, ended: string | undefined): boolean {
  return itemTurn !== undefined && ended !== undefined && itemTurn === ended;
}

/**
 * Mark unanswered questions matching `which` expired: their turn or session
 * is over, so nobody is waiting for the answer any more.
 */
function expireQuestions(items: ChatItem[], which: (q: QuestionItem) => boolean): ChatItem[] {
  return mapLiveItems(items, (item) => (item.kind !== 'question' || item.answers || item.cancelled || item.expired || !which(item) ? item : { ...item, expired: true }));
}

/**
 * Settle a restored transcript whose session no longer runs (the app quit or
 * crashed mid-turn): open questions expire, nothing is left awaiting an
 * answer, and the session reads as sleeping. A transcript cut off without
 * session_ended otherwise keeps its last state, idle or running, which status
 * surfaces would show over a terminal the agent now runs in (#2208). Messages
 * it still held never went (#2647).
 */
export function settleDeadSession(state: ChatViewState): ChatViewState {
  const open = state.pendingQuestions.length > 0 || state.pendingPermissions.length > 0
    || state.items.some((i) => i.kind === 'question' && !i.answers && !i.cancelled && !i.expired);
  const asleep = state.state === 'sleeping' && state.turnId === null && state.turnStartedAt === null;
  const unqueued = abandonQueued(state);
  if (!open && asleep && unqueued === state) return state;
  const settled: ChatViewState = { ...unqueued, state: 'sleeping', turnId: null, turnStartedAt: null };
  return open ? { ...settled, items: expireQuestions(unqueued.items, () => true), pendingQuestions: [], pendingPermissions: [] } : settled;
}

function stopStreaming(items: ChatItem[], turnId: string | undefined): ChatItem[] {
  return mapLiveItems(items, (item) => ((item.kind === 'agent_message' || item.kind === 'thought') && item.streaming
    && (turnId === undefined || item.turnId === undefined || item.turnId === turnId) ? { ...item, streaming: false } : item));
}

function queuedToItem(q: QueuedMessage, event: Pick<ChatEvent, 'ts' | 'turnId'>, sendState?: UserMessageItem['sendState'], sendDurable?: false): UserMessageItem {
  const item: UserMessageItem = {
    id: `user:${q.sessionId}:${q.messageId}`,
    sessionId: q.sessionId,
    seq: q.seq,
    ts: event.ts,
    kind: 'user_message',
    messageId: q.messageId,
    content: q.content,
    text: q.text,
    source: q.source,
    delivery: 'queued',
    ...(q.routed && { routed: q.routed }),
    ...(sendState && { sendState }),
    ...(sendState === 'delivery_unknown' && sendDurable === false && { sendDurable }),
  };
  if (event.turnId) item.turnId = event.turnId;
  return item;
}

/**
 * The run that held these messages is over. A runtime's queue is in memory and
 * a CLI's dies with it, so a message still waiting goes into the timeline as not
 * delivered, and so does one whose send never reported back. The queue list
 * would otherwise promise "sent when this turn ends" for a turn that won't come.
 */
function abandonQueued(state: ChatViewState, event?: ChatEvent): ChatViewState {
  const sending = someLiveItem(state.items, (i) => i.kind === 'user_message' && i.sendState === 'sending');
  if (state.queued.length === 0 && !sending) return state;
  const items = mapLiveItems(state.items, (i): ChatItem => (i.kind === 'user_message' && i.sendState === 'sending' ? { ...i, sendState: 'not_delivered' } : i));
  return {
    ...state,
    queued: [],
    items: appendItems(items, ...state.queued.map((q) => queuedToItem(q, event ?? { ts: q.ts }, 'not_delivered'))),
  };
}

// ── Reducer ─────────────────────────────────────────────────────────────────

/**
 * Fold one chat event into an agent's view state. Pure: returns the same
 * object when the event is ignored (duplicate seq or unknown type).
 */
export function reduceChatEvent(prev: ChatViewState | undefined, event: ChatEvent): ChatViewState {
  const base = prev ?? createChatViewState(event.agentId);
  const last = base.lastSeq[event.sessionId];
  if (last !== undefined && event.seq <= last) return base;

  if (event.type === 'session_info' && event.data.providerSkills !== undefined) {
    const report = readProviderSkills(event.data.providerSkills);
    // A passive report cannot create/reactivate a shared session or change its
    // provider/driver. A root init can authoritatively change the native id
    // within that current shared session (e.g. resume fallback).
    if (!report || base.sessionId !== event.sessionId || base.provider !== report.provider
      || base.driver !== report.driver || !Number.isFinite(event.ts) || Math.abs(event.ts) > 8.64e15
      || event.ts < (base.sessionStartedAt ?? 0)
      || event.data.nativeSessionId !== report.nativeSessionId) return base;
  }

  if (base.sessionId !== null && base.sessionId !== event.sessionId) {
    // A late end/message from a retired session must not replace the live view.
    // A fresh start can reactivate a previously seen session when resuming it.
    const startsSession = event.type === 'session_started' || (last === undefined && event.seq === 1 && event.type !== 'session_ended');
    if (!startsSession || event.ts < (base.sessionStartedAt ?? 0)) return base;
  }

  let state: ChatViewState = { ...base, lastSeq: { ...base.lastSeq, [event.sessionId]: event.seq } };

  // A different session id means a new conversation (clearContext, or a
  // transcript spanning several sessions). Start with an empty view.
  if (state.sessionId !== event.sessionId) {
    state = startSession(state, event);
  }

  const sid = event.sessionId;
  if (['session_started', 'session_info', 'model_changed', 'mode_changed', 'usage', 'turn_ended', 'subagent'].includes(event.type)) state = { ...state, providerReportSeq: event.seq };

  switch (event.type) {
    case 'session_started': {
      const d = event.data;
      state = abandonQueued(state, event);
      return {
        ...state,
        sessionStartedAt: Math.max(state.sessionStartedAt ?? 0, event.ts),
        driver: d.driver,
        provider: d.provider,
        capabilities: d.capabilities,
        cliVersion: d.cliVersion ?? state.cliVersion,
        nativeSessionId: d.nativeSessionId ?? state.nativeSessionId,
        model: d.model ?? state.model,
        startModel: d.model ?? null,
        // A new run says again whether its model is known.
        modelUnknown: false,
        level: d.level ?? state.level,
        // A new session (or another driver) sends its own picker lists in session_info.
        contextRequest: null,
        contextLimits: null,
        usage: { ...state.usage, context: null },
        models: [],
        efforts: [],
        levelNames: {},
        mcpServers: null,
        providerSkills: null,
        state: 'idle',
        // A new run: whatever the last one left open (the app quit mid-turn,
        // with no session_ended) is over. Nothing still streams or waits.
        turnId: null,
        turnStartedAt: null,
        items: expireQuestions(stopStreaming(state.items, undefined), () => true),
        pendingPermissions: [],
        pendingQuestions: [],
        // Unrecognized messages are counted per CLI run, not over the whole history.
        protocolUnknown: {},
        runs: [
          // A run the app quit in the middle of ended no later than this one started.
          ...state.runs.map((r) => (r.endedAt === null ? { ...r, endedAt: event.ts } : r)),
          { startedAt: event.ts, endedAt: null, resumed: d.resumed, nativeSessionId: d.nativeSessionId ?? null },
        ].slice(-MAX_CHAT_RUNS),
      };
    }
    case 'session_info': {
      // Late session metadata (e.g. the native session id once the CLI reports it).
      const d = event.data;
      return {
        ...state,
        nativeSessionId: d.nativeSessionId ?? state.nativeSessionId,
        // null: not known yet, so the last run's model doesn't stand in for it.
        model: d.model !== undefined ? d.model : state.model,
        startModel: state.startModel ?? d.model ?? null,
        modelUnknown: d.model !== undefined ? d.model === null : state.modelUnknown,
        cliVersion: d.cliVersion ?? state.cliVersion,
        // Picker lists: present replaces (empty clears), absent leaves unchanged.
        models: d.models ?? state.models,
        efforts: d.efforts ?? state.efforts,
        // Effort reported without a model id (an agent with no model choice).
        // A reported effort is a chosen one; null (none reported) leaves whether it's the default as it was.
        ...(d.effort !== undefined && { effort: d.effort, ...(d.effort !== null && { effortIsDefault: false }), effortReported: true }),
        // The CLI's handshake level (#4357); older transcripts sent it on a second session_started.
        level: d.level ?? state.level,
        levelNames: d.levelNames ?? state.levelNames,
        mcpServers: d.mcpServers ?? state.mcpServers,
        providerSkills: d.providerSkills !== undefined
          ? { ...readProviderSkills(d.providerSkills)!, sessionId: event.sessionId, reportedAt: event.ts }
          : d.nativeSessionId !== undefined && d.nativeSessionId !== state.nativeSessionId ? null : state.providerSkills,
        contextRequest: d.contextRequest !== undefined ? (isContextRequest(d.contextRequest) ? d.contextRequest : null) : state.contextRequest,
        contextLimits: d.contextLimits ?? state.contextLimits,
        capabilities: d.capabilities
          ? { ...(state.capabilities ?? MINIMAL_CHAT_CAPABILITIES), ...d.capabilities }
          : state.capabilities,
        runs: d.nativeSessionId ? withLastRun(state.runs, { nativeSessionId: d.nativeSessionId }) : state.runs,
      };
    }
    case 'session_state':
      return { ...state, state: event.data.state };
    case 'session_ended':
      state = abandonQueued(settleCompaction(state), event);
      return {
        ...state,
        state: event.data.reason === 'error' ? 'error' : 'sleeping',
        turnId: null,
        turnStartedAt: null,
        runs: withLastRun(state.runs, { endedAt: event.ts }),
        items: expireQuestions(stopStreaming(state.items, undefined), (q) => q.sessionId === sid),
        pendingQuestions: [],
        pendingPermissions: [],
      };

    case 'turn_started': {
      // A native queue (and an older transcript) reports no dispatch, so a new
      // turn delivers the oldest message no queue_state has named. A 'system'
      // turn is the agent's own work (/compact, a permission or question with
      // no turn open, an agent starting on its own) and delivers nothing.
      const next = event.data.trigger === 'system' ? -1 : state.queued.findIndex((q) => !q.runtimeOwned);
      const delivered = state.queued[next];
      return {
        ...state,
        turnId: event.turnId ?? null,
        turnStartedAt: event.ts,
        state: 'running',
        // usage.turn describes the running turn from here on.
        usage: { ...state.usage, turn: null },
        queued: delivered ? state.queued.filter((_, i) => i !== next) : state.queued,
        items: delivered ? appendItems(state.items, queuedToItem(delivered, event)) : state.items,
      };
    }
    case 'turn_ended': {
      // A compaction the turn didn't see finish (cancelled, failed) is over too.
      state = settleCompaction(state);
      const d = event.data;
      const hasUsage = d.usage !== undefined || d.costUsd !== undefined;
      const durationMs = d.durationMs ?? (state.turnStartedAt !== null ? event.ts - state.turnStartedAt : undefined);
      const end: TurnEndItem = { ...itemBase(event, `turn_end:${sid}:${event.turnId ?? event.seq}`), kind: 'turn_end', stopReason: d.stopReason };
      if (durationMs !== undefined) end.durationMs = durationMs;
      // Drivers may report a turn's usage in a scope 'turn' usage event instead of on turn_ended.
      const turnUsage = state.usage.turn;
      const tokens = d.usage ?? turnUsage?.tokens;
      const costUsd = d.costUsd ?? turnUsage?.costUsd;
      if (tokens !== undefined) end.usage = tokens;
      if (costUsd !== undefined) end.costUsd = costUsd;
      if (turnUsage?.costIsEstimate !== undefined) end.costIsEstimate = turnUsage.costIsEstimate;
      // Only retire permissions and questions explicitly proven to belong to this ended turn; preserve all other active prompts (#5261).
      const pendingPermissions = state.pendingPermissions.filter((p) => !retiredByTurn(p.turnId, event.turnId));
      const pendingQuestions = state.pendingQuestions.filter((q) => !retiredByTurn(q.turnId, event.turnId));
      const nextState: ChatSessionState = pendingPermissions.length > 0
        ? 'waiting_permission'
        : pendingQuestions.length > 0
          ? 'waiting_input'
          : d.stopReason === 'error' ? 'error' : 'idle';
      return {
        ...state,
        turnId: null,
        turnStartedAt: null,
        state: nextState,
        // A question explicitly owned by the ended turn will never be answered.
        items: appendItems(expireQuestions(stopStreaming(state.items, event.turnId), (q) => q.sessionId === sid && retiredByTurn(q.turnId, event.turnId)), end),
        pendingPermissions,
        pendingQuestions,
        usage: {
          ...state.usage,
          ...(hasUsage && { turn: usageSnapshot(d) }),
          ...(tokens !== undefined && { turnTotal: addTokens(state.usage.turnTotal, tokens) }),
        },
      };
    }

    case 'user_message': {
      const d = event.data;
      const text = blocksToText(d.content);
      if (d.delivery === 'queued') {
        // An MCP message that joined a queued item updates that row (#2414).
        const joined = d.queuedWith ? state.queued.findIndex((q) => q.messageId === d.queuedWith) : -1;
        if (joined !== -1) {
          const target = state.queued[joined];
          const parts = [...(target.parts ?? [target.content]), d.content];
          const content = coalesceUpdateContent(parts);
          const routed = [...(target.routed ?? parseRoutedText(target.text)), ...(d.routed ?? parseRoutedText(text))];
          const merged: QueuedMessage = { ...target, parts, content, text: blocksToText(content), routed };
          return { ...state, queued: state.queued.map((q, i) => (i === joined ? merged : q)) };
        }
        // A join whose item was cut off (a transcript read from its tail)
        // takes the item's id, so later joins and the delivery still find one row.
        const q: QueuedMessage = {
          messageId: d.queuedWith ?? d.messageId, content: d.content, text, source: d.source,
          sessionId: sid, seq: event.seq, ts: event.ts,
          ...(d.routed && { routed: d.routed }),
        };
        return { ...state, queued: [...state.queued, q] };
      }
      // By id only: every send gets its own id, so the same text sent again is another message (#2647).
      const queued = state.queued.filter((q) => q.messageId !== d.messageId);
      const item: UserMessageItem = {
        ...itemBase(event, `user:${sid}:${d.messageId}`),
        kind: 'user_message',
        messageId: d.messageId,
        content: d.content,
        text,
        source: d.source,
        delivery: d.delivery,
        ...(d.routed && { routed: d.routed }),
      };
      return { ...state, queued, items: appendItems(state.items, item) };
    }

    case 'queue_removed': {
      const removed = new Set(event.data.messageIds);
      const queued = state.queued.filter((q) => !removed.has(q.messageId));
      return queued.length === state.queued.length ? state : { ...state, queued };
    }

    case 'queue_state': {
      const { queuedMessageIds } = event.data;
      // An older peer's form of a terminal unknown (`failed` + reason) folds as the unknown it is (#5187).
      const { messageIds, status, durable } = normalizeQueueTransition(event.data.transition);
      const named = new Set([...queuedMessageIds, ...messageIds]);
      const transitioned = new Set(messageIds);
      // Fence: a message already `delivery_unknown` never goes back to sending, delivered or failed.
      // Only another unknown gets through, and it can only make a non-durable one durable (below).
      if (isFencedAfterDeliveryUnknown(status)) {
        someLiveItem(state.items, (i) => {
          if (i.kind === 'user_message' && i.sendState === 'delivery_unknown') transitioned.delete(i.messageId);
          return false;
        });
      }
      const queued = state.queued.map((q) => (named.has(q.messageId) ? { ...q, runtimeOwned: true } : q));
      if (status === 'queued') return { ...state, queued };
      const remaining = queued.filter((q) => !transitioned.has(q.messageId));
      if (status === 'removed') return { ...state, queued: remaining };
      if (transitioned.size === 0) return { ...state, queued };
      const sendState = status === 'delivered' ? undefined
        : status === 'failed' ? 'not_delivered'
          : status === 'delivery_unknown' ? 'delivery_unknown' : 'sending';
      // The row normally left at `dispatching`: a later status only updates it.
      const items = mapLiveItems(state.items, (i): ChatItem => {
        if (i.kind !== 'user_message' || !i.sendState || !transitioned.has(i.messageId)) return i;
        if (i.sendState === 'delivery_unknown') {
          // Already unknown: a durable record replaces a missing one, never the reverse.
          if (i.sendDurable !== false || durable === false) return i;
          const saved: UserMessageItem = { ...i };
          delete saved.sendDurable;
          return saved;
        }
        const updated: UserMessageItem = { ...i };
        if (sendState === 'delivery_unknown' && durable === false) updated.sendDurable = false;
        if (sendState) updated.sendState = sendState;
        else delete updated.sendState;
        return updated;
      });
      const left = queued.filter((q) => transitioned.has(q.messageId)).map((q) => queuedToItem(q, event, sendState, durable));
      return { ...state, queued: remaining, items: left.length ? appendItems(items, ...left) : items };
    }

    case 'agent_message_chunk':
    case 'agent_message': {
      const d = event.data;
      const final = event.type === 'agent_message';
      const id = `msg:${sid}:${d.messageId}`;
      const items = upsertItem<AgentMessageItem>(
        state.items,
        id,
        () => ({
          ...itemBase(event, id), kind: 'agent_message', messageId: d.messageId, text: d.text, streaming: !final,
          ...(d.subagentId !== undefined && { subagentId: d.subagentId }),
        }),
        (existing) => ({
          ...existing, text: final ? d.text : existing.text + d.text, streaming: !final,
          ...(d.subagentId !== undefined && { subagentId: d.subagentId }),
        }),
      );
      return { ...state, items };
    }

    case 'agent_thought_chunk':
    case 'agent_thought': {
      const d = event.data;
      const final = event.type === 'agent_thought';
      const durationMs = event.type === 'agent_thought' ? event.data.durationMs : undefined;
      const id = `thought:${sid}:${d.messageId}`;
      const items = upsertItem<ThoughtItem>(
        state.items,
        id,
        () => {
          const item: ThoughtItem = { ...itemBase(event, id), kind: 'thought', messageId: d.messageId, text: d.text, streaming: !final };
          if (durationMs !== undefined) item.durationMs = durationMs;
          if (d.subagentId !== undefined) item.subagentId = d.subagentId;
          return item;
        },
        (existing) => {
          const item: ThoughtItem = { ...existing, text: final ? d.text : existing.text + d.text, streaming: !final };
          if (durationMs !== undefined) item.durationMs = durationMs;
          if (d.subagentId !== undefined) item.subagentId = d.subagentId;
          return item;
        },
      );
      return { ...state, items };
    }

    case 'tool_call': {
      const d = event.data;
      const id = `tool:${sid}:${d.toolCallId}`;
      const fields = {
        toolKind: d.kind,
        title: d.title,
        status: d.status,
        ...(d.toolName !== undefined && { toolName: d.toolName }),
        ...(d.rawInput !== undefined && { rawInput: d.rawInput }),
        ...(d.locations !== undefined && { locations: d.locations }),
        ...(d.subagentId !== undefined && { subagentId: d.subagentId }),
        ...(d.mediaOnly && { mediaOnly: true }),
      };
      const items = upsertItem<ToolCallItem>(
        state.items,
        id,
        () => ({ ...itemBase(event, id), kind: 'tool_call', toolCallId: d.toolCallId, content: d.content ?? [], ...fields, ...(d.media?.length && { media: d.media }) }),
        (existing) => ({ ...existing, ...fields, content: d.content ?? existing.content, ...(d.media?.length && { media: mergeMedia(existing.media, d.media) }) }),
      );
      return { ...state, items };
    }
    case 'tool_call_update': {
      const d = event.data;
      const id = `tool:${sid}:${d.toolCallId}`;
      const apply = (existing: ToolCallItem): ToolCallItem => {
        const next: ToolCallItem = { ...existing };
        if (d.status !== undefined) next.status = d.status;
        if (d.title !== undefined) next.title = d.title;
        if (d.content !== undefined) {
          next.content = d.contentMode === 'append' ? [...existing.content, ...d.content] : d.content;
        }
        if (d.media?.length) next.media = mergeMedia(existing.media, d.media);
        if (d.rawOutput !== undefined) next.rawOutput = d.rawOutput;
        if (d.durationMs !== undefined) next.durationMs = d.durationMs;
        if (d.error !== undefined) next.error = d.error;
        return next;
      };
      const items = upsertItem<ToolCallItem>(
        state.items,
        id,
        // An update for a call we never saw (e.g. a tail-limited transcript):
        // render a placeholder rather than dropping it.
        () => apply({
          ...itemBase(event, id), kind: 'tool_call', toolCallId: d.toolCallId,
          toolKind: 'other', title: d.title ?? d.toolCallId, status: d.status ?? 'in_progress', content: [],
        }),
        apply,
      );
      return { ...state, items };
    }

    case 'permission_request': {
      const req: PendingPermission = { ...event.data, ts: event.ts };
      if (event.turnId) req.turnId = event.turnId;
      const pendingPermissions = state.pendingPermissions.filter((p) => p.requestId !== req.requestId);
      const id = `permission:${sid}:${req.requestId}`;
      const items = upsertItem<PermissionItem>(state.items, id,
        () => ({ ...itemBase(event, id), kind: 'permission', request: req }),
        (existing) => ({ ...existing, request: req }));
      return { ...state, items, pendingPermissions: [...pendingPermissions, req] };
    }
    case 'permission_resolved': {
      // Its row, by id: every item belongs to the current session (a new one starts the items over).
      const row = findItemIndex(state.items, `permission:${sid}:${event.data.requestId}`);
      if (row !== -1) state = { ...state, items: setItem(state.items, row, { ...(state.items[row] as PermissionItem), decision: event.data.decision, ...(event.data.by !== undefined && { by: event.data.by }) }) };
      const resolved = state.pendingPermissions.find((p) => p.requestId === event.data.requestId);
      const pendingPermissions = state.pendingPermissions.filter((p) => p.requestId !== event.data.requestId);
      // A plan approval (or denial) settles the plan card for that tool call.
      const decision = event.data.decision === 'allow' ? 'approved' : event.data.decision === 'deny' ? 'rejected' : undefined;
      const toolCallId = resolved?.toolCallId;
      if (!decision || !toolCallId) return { ...state, pendingPermissions };
      if (!someLiveItem(state.items, (item) => item.kind === 'plan_document' && item.toolCallId === toolCallId)) {
        return { ...state, pendingPermissions };
      }
      const items = mapLiveItems(state.items, (item): ChatItem =>
        item.kind === 'plan_document' && item.toolCallId === toolCallId ? { ...item, decision } : item);
      return { ...state, pendingPermissions, items };
    }
    case 'question': {
      const q: PendingQuestion = { ...event.data, ts: event.ts };
      if (event.turnId) q.turnId = event.turnId;
      const pendingQuestions = state.pendingQuestions.filter((p) => p.requestId !== q.requestId);
      const id = `question:${sid}:${event.data.requestId}`;
      const items = upsertItem<QuestionItem>(
        state.items,
        id,
        () => {
          const item: QuestionItem = { ...itemBase(event, id), kind: 'question', requestId: event.data.requestId, questions: event.data.questions };
          if (event.data.toolCallId !== undefined) item.toolCallId = event.data.toolCallId;
          return item;
        },
        (existing) => ({ ...existing, questions: event.data.questions }),
      );
      return { ...state, items, pendingQuestions: [...pendingQuestions, q] };
    }
    case 'question_resolved': {
      const id = `question:${sid}:${event.data.requestId}`;
      const idx = findItemIndex(state.items, id);
      const pendingQuestions = state.pendingQuestions.filter((p) => p.requestId !== event.data.requestId);
      if (idx === -1) return { ...state, pendingQuestions };
      const answered: QuestionItem = { ...(state.items[idx] as QuestionItem), answers: event.data.answers };
      if (event.data.cancelled) answered.cancelled = true;
      delete answered.expired;
      const items = setItem(state.items, idx, answered);
      return { ...state, items, pendingQuestions };
    }

    case 'plan':
      return { ...state, plan: event.data.entries };
    case 'plan_document': {
      const d = event.data;
      const id = `plan:${sid}:${d.planId}`;
      const items = upsertItem<PlanDocumentItem>(
        state.items,
        id,
        () => {
          const item: PlanDocumentItem = { ...itemBase(event, id), kind: 'plan_document', planId: d.planId, markdown: d.markdown, status: d.status };
          if (d.toolCallId !== undefined) item.toolCallId = d.toolCallId;
          return item;
        },
        (existing) => ({ ...existing, markdown: d.markdown, status: d.status, ...(d.toolCallId !== undefined && { toolCallId: d.toolCallId }) }),
      );
      return { ...state, items };
    }
    case 'subagent': {
      const d = event.data;
      const prev = state.subagents[d.subagentId];
      // A driver that has forgotten the name sends the generic one: the name already known stays.
      const next = prev?.name && d.name === 'subagent' ? { ...prev, ...d, name: prev.name } : { ...prev, ...d };
      return { ...state, subagents: { ...state.subagents, [d.subagentId]: next } };
    }

    case 'usage': {
      const d = event.data;
      const usage: ChatUsage = { ...state.usage };
      if (d.tokens !== undefined || d.costUsd !== undefined) {
        usage[d.scope] = usageSnapshot(d);
      }
      // A driver may report one window at a time (Claude's rate_limit_event): replace by window, keep the rest.
      if (d.limits) usage.limits = mergeLimits(state.usage.limits, d.limits);
      if (d.context) usage.context = d.context;
      return { ...state, usage };
    }
    case 'mode_changed':
      return { ...state, level: event.data.level };
    case 'model_changed':
      // Some drivers name the opening model this way too (Codex), so the first one is the start.
      return { ...state, model: event.data.modelId, startModel: state.startModel ?? event.data.modelId, modelUnknown: false, effort: event.data.effort ?? null, effortIsDefault: event.data.effortIsDefault === true, effortReported: true };
    case 'commands_available':
      return { ...state, commands: event.data.commands };

    case 'notice': {
      const d = event.data;
      if (d.code === 'untested_cli_version') return { ...state, untestedCliNote: d.message };
      const item: NoticeItem = {
        ...itemBase(event, `notice:${sid}:${event.seq}`), kind: 'notice', level: d.level, code: d.code, message: d.message,
        ...(d.actionSummary && { actionSummary: d.actionSummary }), ...(d.voiceCall && { voiceCall: d.voiceCall }),
      };
      if (d.code === VOICE_CALL_CARD_CODE && d.voiceCall) {
        // One card per call: its summary replaces the "Summary pending" card where it stands.
        const callId = d.voiceCall.callId;
        let at = -1;
        for (let i = state.items.length - 1; i >= 0; i--) {
          const existing = state.items[i];
          if (existing.kind === 'notice' && existing.voiceCall?.callId === callId) { at = i; break; }
        }
        if (at >= 0) return { ...state, items: setItem(state.items, at, { ...item, id: state.items[at].id }) };
      }
      if (d.code === COMPACTION_STARTED) {
        // One running row per compaction, however often the provider repeats it.
        if (state.compactionItemId !== null) return state;
        return { ...state, items: appendItems(state.items, { ...item, running: true }), compactionItemId: item.id };
      }
      if (COMPACTION_SETTLED.includes(d.code) && state.compactionItemId !== null) return settleCompaction(state, item);
      return { ...state, items: appendItems(state.items, item) };
    }
    case 'error': {
      const d = event.data;
      const item: ErrorItem = { ...itemBase(event, `error:${sid}:${event.seq}`), kind: 'error', code: d.code, message: d.message, fatal: d.fatal };
      if (d.willRetry !== undefined) item.willRetry = d.willRetry;
      if (d.toolCallId !== undefined) item.toolCallId = d.toolCallId;
      // A fatal error ends whatever was running, compaction included.
      if (d.fatal) state = settleCompaction(state);
      return { ...state, items: appendItems(state.items, item) };
    }

    case 'workspace_changed':
      return { ...state, workspaceRevision: state.workspaceRevision + 1 };

    case 'protocol_unknown': {
      // Diagnostics: counted so the view can say the CLI sent something this build doesn't understand.
      const name = `${event.data.kind}:${event.data.name}`;
      return { ...state, protocolUnknown: { ...state.protocolUnknown, [name]: (state.protocolUnknown[name] ?? 0) + 1 } };
    }
    default:
      // An event type newer than this build: track seq, render nothing.
      return state;
  }
}

/**
 * Fold a list of events (e.g. a transcript) into a view state. The same
 * result as `reduceChatEvent` one event at a time, in time linear in the
 * events: the items array this fold creates is changed in place until it
 * returns (`foldDraft`). The state passed in is never changed.
 */
export function foldChatEvents(state: ChatViewState | undefined, agentId: string, events: readonly ChatEvent[]): ChatViewState {
  let next = state ?? createChatViewState(agentId);
  const outer = foldDraft;
  foldDraft = { owned: null, index: null, live: null };
  try {
    for (const event of events) {
      if (event.agentId !== agentId) continue;
      next = reduceChatEvent(next, event);
    }
  } finally {
    foldDraft = outer;
  }
  return next;
}

// ── Store ───────────────────────────────────────────────────────────────────

interface ChatStoreState {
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
  settleLocalView: (agentId: string, state: 'ended' | 'sleeping' | 'error') => void;

  loadTranscript: (agentId: string, tail?: number, refresh?: 'scoped-remount') => Promise<void>;
  applyEvent: (event: ChatEvent) => void;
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
  useChatStore.setState((state) => {
    const receipts = { ...state.remoteReadReceipts }; delete receipts[agentId];
    return { remoteReadReceipts: receipts };
  });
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

/** Mounted views (and summaries) that read each agent's items. */
const itemHolders = new Map<string, number>();

/** Agents a view held most recently, newest first, at most KEPT_UNVIEWED_TRANSCRIPTS. */
let recentlyViewed: string[] = [];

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
    const loaded = { ...st.loaded };
    const partial = { ...st.partial };
    const remoteReadReceipts = { ...st.remoteReadReceipts };
    for (const id of drop) {
      if (!agents[id]) continue;
      agents[id] = { ...agents[id], items: NO_ITEMS };
      delete loaded[id];
      delete partial[id];
      // A receipt claims a loaded transcript, which this window no longer holds.
      delete remoteReadReceipts[id];
    }
    return { agents, loaded, partial, remoteReadReceipts };
  });
}

/** For tests: forget every holder and the recently viewed list. */
export function resetChatItemHolders(): void {
  itemHolders.clear();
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
    return { live: undefined };
  }
}

function answerKey(agentId: string, requestId: string): string {
  return `${agentId}:${requestId}`;
}

export const useChatStore = create<ChatStoreState>((set, get) => {
  /**
   * Send an answer once: a second click, in this view or another one showing
   * the same agent, while the first is in flight is ignored.
   */
  const answerOnce = async (agentId: string, requestId: string, send: () => Promise<void>): Promise<void> => {
    const key = answerKey(agentId, requestId);
    if (get().answering[key]) return;
    set((s) => ({ answering: { ...s.answering, [key]: true } }));
    try {
      await send();
    } catch (error) {
      if (error instanceof Error && error.message.includes('This request was already answered or has ended.')) throw new Error('That request was already answered or has ended.');
      throw error;
    } finally {
      set((s) => {
        const answering = { ...s.answering };
        delete answering[key];
        return { answering };
      });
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

    settleLocalView: (agentId, terminal) => {
      // Invalidate the stale read, but keep live events already delivered to this
      // window. Fold them once, with the usual session/seq dedupe, before settling.
      const buffered = pendingLive.get(agentId) ?? [];
      pendingLive.delete(agentId);
      set(s => {
        const loading = { ...s.loading };
        delete loading[agentId];
        const previous = foldChatEvents(s.agents[agentId], agentId, buffered);
        const settled = settleDeadSession(settleCompaction(previous));
        const state: ChatSessionState = terminal === 'error' ? 'error' : 'sleeping';
        return {
          loading, live: { ...s.live, [agentId]: false },
          agents: { ...s.agents, [agentId]: { ...settled, state, items: stopStreaming(settled.items, undefined) } },
        };
      });
    },

    loadTranscript: async (agentId, tail, refresh) => {
      if (get().loading[agentId] && !refresh) return;
      lastLoadTail.set(agentId, tail);
      // A read begun before the view left may still report a running turn.
      // Preserve its deliveries in the cache, then give the new read its own
      // buffer. Only events after this point can supersede its runtime query.
      const prior = refresh && pendingLive.get(agentId);
      const pending: ChatEvent[] = [];
      pendingLive.set(agentId, pending);
      set((s) => ({
        loading: { ...s.loading, [agentId]: true },
        ...(prior?.length ? { agents: { ...s.agents, [agentId]: foldChatEvents(s.agents[agentId], agentId, prior) } } : {}),
      }));
      let events: ChatEvent[] | null = null;
      // An agent on another desktop is read from there (#2390), never from this machine's chat runtime.
      const remote = remoteChatTarget(agentId);
      const remoteRevision = remoteTranscriptRevisions.get(agentId) ?? 0;
      const remoteSnapshot = remote ? useAnnexClientStore.getState().satellites.find((s) => s.id === remote.satelliteId)?.snapshot : undefined;
      if (remote) remoteTranscriptRevisions.set(agentId, remoteRevision);
      let remoteLive: boolean | undefined;
      let remoteState: string | null = null;
      let remoteCut = false;
      let displayRunId: string | null = null;
      let nextBeforeSeq: number | null | undefined;
      let historyBinding: import('../../shared/remote-session-history').RemoteSessionHistoryBinding | undefined;
      let remoteMeta: RemoteChatMeta = {};
      // Whether a chat runtime runs this agent now; asked alongside the read.
      const live = remote ? Promise.resolve(undefined) : localRuntimeInfo(agentId);
      let remoteNotFound = false;
      try {
        if (remote) {
          const read = await readRemoteTranscript(agentId, tail);
          events = read.events;
          remoteLive = read.live;
          remoteState = read.state;
          remoteCut = read.truncated;
          displayRunId = read.displayRunId;
          nextBeforeSeq = read.nextBeforeSeq;
          historyBinding = read.historyBinding;
          remoteMeta = read.meta;
        } else {
          events = (await window.clubhouse.chat.readTranscript(agentId, tail)) ?? [];
        }
      } catch (err) {
        // Unreadable right now: handled below by keeping what this window has.
        // Evict disposed/deleted remote agents on 404 so subsequent snapshots stop refetching them (#4722).
        if (remote && err instanceof Error && /\bHTTP 404\b/.test(err.message)) {
          remoteNotFound = true;
        }
      }
      const localInfo = remote ? undefined : await live;
      const runtimeLive = remote ? remoteLive : localInfo?.live;
      if (pendingLive.get(agentId) !== pending) return; // Reset/replaced while the read was in flight.
      const refreshPending = remote !== null && remoteTranscriptRevisions.get(agentId) !== remoteRevision;
      const buffered = pending;
      pendingLive.delete(agentId);
      // Even if history is unreadable, an authoritative stopped runtime can
      // settle the scoped cache unless newer live output arrived during the read.
      if (refresh && events === null && runtimeLive === false && !buffered.length) {
        get().settleLocalView(agentId, 'sleeping');
        return;
      }
      // Live events that arrived during the read are newer than main's answer.
      if (runtimeLive !== undefined && buffered.length === 0) get().setRuntimeLive(agentId, runtimeLive);
      if (events === null) {
        if (remoteNotFound) {
          remoteTranscriptRevisions.delete(agentId);
        }
        // Keep the state this window already had, with the live events that
        // arrived meanwhile, and leave it marked not loaded so the next view
        // that mounts tries again (#2150 review).
        set((s) => {
          const loading = { ...s.loading };
          delete loading[agentId];
          return { agents: { ...s.agents, [agentId]: foldChatEvents(s.agents[agentId], agentId, buffered) }, loading };
        });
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
      if (remote) fromTranscript = withRemoteMeta(fromTranscript, remoteMeta);
      else if (runtimeLive) fromTranscript = withLocalSessionMeta(fromTranscript, localInfo?.session);
      // A tail that came back full may have cut earlier events off; a page from another desktop says so itself.
      const transcriptCut = remote ? remoteCut : tail !== undefined && events.length >= tail;
      // ...including the model_changed that reported the effort: show what's known.
      if (transcriptCut) fromTranscript = { ...fromTranscript, effortReported: true };
      const next = foldChatEvents(fromTranscript, agentId, buffered);
      const changedSession = next.sessionId !== fromTranscript.sessionId;
      const cut = !changedSession && transcriptCut;
      set((s) => {
        const loading = { ...s.loading };
        delete loading[agentId];
        return {
          agents: { ...s.agents, [agentId]: next },
          loading,
          partial: { ...s.partial, [agentId]: cut },
          loaded: { ...s.loaded, [agentId]: true },
          ...(remote && !refreshPending ? { remoteReadReceipts: { ...s.remoteReadReceipts, [agentId]: { revision: remoteRevision, snapshot: remoteSnapshot, sessionId: next.sessionId, live: remoteLive ?? null, state: remoteState, truncated: cut, displayRunId, nextBeforeSeq, historyBinding } } } : {}),
        };
      });
      // Read for an agent no view holds now (a reconnect re-reading it): don't keep it.
      releaseUnviewedChatItems();
      // A resume that arrived during the read needs that session's earlier
      // events too, not just the live session_started buffered above.
      if (refreshPending || (changedSession && buffered.some((e) => e.sessionId === next.sessionId && e.type === 'session_started' && e.data.resumed))) {
        await get().loadTranscript(agentId, tail);
      }
    },

    applyEvent: (event) => {
      const previous = get().agents[event.agentId];
      if (previous && (event.seq <= (previous.lastSeq[event.sessionId] ?? -1)
        || (event.type === 'session_ended' && previous.sessionId !== event.sessionId))) return;
      if (previous && event.type === 'session_started' && previous.sessionId !== event.sessionId
        && event.ts >= (previous?.sessionStartedAt ?? 0) && event.seq > (previous?.lastSeq[event.sessionId] ?? -1)) {
        set((s) => ({ agents: { ...s.agents, [event.agentId]: { ...(s.agents[event.agentId] ?? createChatViewState(event.agentId)), pendingPermissions: [], pendingQuestions: [] } } }));
      }
      liveEventCounts.set(event.agentId, chatEventCount(event.agentId) + 1);
      get().setRuntimeLive(event.agentId, event.type !== 'session_ended');
      const buffer = pendingLive.get(event.agentId);
      if (buffer) {
        buffer.push(event);
        return;
      }
      const prev = get().agents[event.agentId];
      let next = reduceChatEvent(prev, event);
      if (next === prev) return;
      const changedSession = prev?.sessionId !== next.sessionId;
      // An agent no view shows keeps its session only; its next view reads the transcript.
      const released = itemReleaseOn && next.items.length > 0 && !keepsItems(event.agentId, next, false);
      if (released) next = { ...next, items: NO_ITEMS };
      set((s) => ({
        agents: { ...s.agents, [event.agentId]: next },
        ...(released && (s.loaded[event.agentId] || s.partial[event.agentId] || s.remoteReadReceipts[event.agentId]) ? {
          loaded: Object.fromEntries(Object.entries(s.loaded).filter(([id]) => id !== event.agentId)),
          partial: Object.fromEntries(Object.entries(s.partial).filter(([id]) => id !== event.agentId)),
          remoteReadReceipts: Object.fromEntries(Object.entries(s.remoteReadReceipts).filter(([id]) => id !== event.agentId)),
        } : {}),
        ...(remoteChatTarget(event.agentId) && event.type === 'session_started' ? { remoteReadReceipts: Object.fromEntries(Object.entries(s.remoteReadReceipts).filter(([id]) => id !== event.agentId)) } : {}),
        ...(changedSession && prev ? {
          partial: { ...s.partial, [event.agentId]: false },
          loaded: { ...s.loaded, [event.agentId]: !released && event.seq === 1 },
        } : {}),
      }));
      if (changedSession && event.type === 'session_started' && event.data.resumed) void get().loadTranscript(event.agentId, resumeReloadTail(event.agentId));
    },

    reset: (agentId) => {
      remoteTranscriptRevisions.delete(agentId);
      pendingLive.delete(agentId);
      liveEventCounts.delete(agentId);
      lastLoadTail.delete(agentId);
      recentlyViewed = recentlyViewed.filter((id) => id !== agentId);
      set((s) => {
        const agents = { ...s.agents };
        const loading = { ...s.loading };
        const partial = { ...s.partial };
        const loaded = { ...s.loaded };
        delete agents[agentId];
        delete loading[agentId];
        delete partial[agentId];
        delete loaded[agentId];
        const live = { ...s.live };
        const remoteReadReceipts = { ...s.remoteReadReceipts };
        delete remoteReadReceipts[agentId];
        delete live[agentId];
        return { agents, loading, partial, loaded, live, remoteReadReceipts };
      });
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
      answerOnce(agentId, requestId, () => (remoteChatTarget(agentId)
        ? remoteChat.respondPermission(agentId, get().agents[agentId]?.sessionId, requestId, optionId, undefined, extras)
        : window.clubhouse.chat.respondPermission(agentId, requestId, optionId, extras))),
    answerQuestion: (agentId, requestId, answers) =>
      answerOnce(agentId, requestId, async () => {
        const expectedSessionId = get().agents[agentId]?.sessionId;
        const result = remoteChatTarget(agentId)
          ? await remoteChat.answerQuestion(agentId, get().agents[agentId]?.sessionId, requestId, answers)
          : expectedSessionId ? await window.clubhouse.chat.answerQuestion(agentId, requestId, answers, expectedSessionId)
            : await window.clubhouse.chat.answerQuestion(agentId, requestId, answers);
        if (result && result.status === 'rejected') throw new Error(result.message);
      }),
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

/** True while an answer to this request is in flight from any view. */
export function useAnswering(agentId: string, requestId: string): boolean {
  return useChatStore((s) => !!s.answering[answerKey(agentId, requestId)]);
}

/**
 * Each live chat agent's session state and running turn's start, for status
 * surfaces such as the sidebar. Agents no chat runtime runs now are left out
 * (#2208). Re-renders only when one of them changes, not on every streamed chunk.
 */
export function useChatStatuses(): Record<string, { state: ChatSessionState | null; turnStartedAt: number | null }> {
  const states = useChatStore(useShallow((s) => mapAgents(liveAgents(s), (a) => a.state)));
  const turns = useChatStore(useShallow((s) => mapAgents(liveAgents(s), (a) => a.turnStartedAt)));
  return useMemo(() => mapAgents(states, (state, id) => ({ state, turnStartedAt: turns[id] ?? null })), [states, turns]);
}

/** Pending chat permissions for each live chat agent (empty entries omitted), selector-safe across streamed chunks (#5261). */
export function useLiveChatPendingPermissions(): Record<string, PendingPermission[]> {
  return useChatStore(useShallow((s) => {
    const out: Record<string, PendingPermission[]> = {};
    for (const [id, a] of Object.entries(s.agents)) {
      if (s.live[id] === true && a.pendingPermissions.length > 0) out[id] = a.pendingPermissions;
    }
    return out;
  }));
}

/** Live questions for exact request selection in Needs you and call cards. */
export function useLiveChatPendingQuestions(): Record<string, PendingQuestion[]> {
  return useChatStore(useShallow((s) => {
    const out: Record<string, PendingQuestion[]> = {};
    for (const [id, a] of Object.entries(s.agents)) {
      if (s.live[id] === true && a.pendingQuestions.length) out[id] = a.pendingQuestions;
    }
    return out;
  }));
}

/** The chat view state of agents a chat runtime runs now (ChatStoreState.live). */
export function liveChatAgent(s: Pick<ChatStoreState, 'agents' | 'live'>, agentId: string): ChatViewState | undefined {
  return s.live[agentId] === true ? s.agents[agentId] : undefined;
}

function liveAgents(s: Pick<ChatStoreState, 'agents' | 'live'>): Record<string, ChatViewState> {
  const out: Record<string, ChatViewState> = {};
  for (const [id, a] of Object.entries(s.agents)) if (s.live[id] === true) out[id] = a;
  return out;
}

function mapAgents<T, U>(record: Record<string, T>, fn: (value: T, id: string) => U): Record<string, U> {
  const out: Record<string, U> = {};
  for (const [id, value] of Object.entries(record)) out[id] = fn(value, id);
  return out;
}

/** Subscribe the store to live chat events from the main process. Returns the unsubscribe. */
export function initChatEventListener(): () => void {
  const offLocal = window.clubhouse.chat.onEvent((event) => {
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
    const state = useChatStore.getState();
    const prefix = satellitePrefix(satelliteId);
    for (const [id, revision] of remoteTranscriptRevisions) {
      if (!id.startsWith(prefix)) continue;
      remoteTranscriptRevisions.set(id, revision + 1);
      useChatStore.setState((s) => {
        const receipts = { ...s.remoteReadReceipts }; delete receipts[id];
        return { remoteReadReceipts: receipts };
      });
      void state.loadTranscript(id);
    }
  });
  return () => { offLocal(); offRemote(); offSnapshot(); };
}
