/** Folding a chat's events into what it shows. */
import {
  type ChatEvent, type ChatImage, type ChatSessionState, coalesceUpdateContent, COMPACTION_SETTLED, COMPACTION_STARTED, type ContentBlock,
  isFencedAfterDeliveryUnknown, MINIMAL_CHAT_CAPABILITIES, normalizeQueueTransition, parseRoutedText, type TokenUsage, type UsageLimit,
} from '../../shared/chat';
import { isContextRequest } from '../../shared/chat/context-request';
import { VOICE_CALL_CARD_CODE } from '../../shared/chat/events';
import { readProviderSkills } from '../../shared/chat/provider-skills';
import { addTokenUsage } from '../../shared/provider-usage';
import { sameReset } from '../../shared/quota-pace';
import { appendItems, appendToolOutput, findItemIndex, foldDraft, mapLiveItems, setItem, someLiveItem, upsertItem, withFoldDraft, writableItems } from './chatItems';
import {
  type AgentMessageItem, type ChatItem, type ChatItemBase, type ChatRun, type ChatUsage, type ChatViewState, createChatViewState, type ErrorItem,
  MAX_CHAT_RUNS, type NoticeItem, type PendingPermission, type PendingQuestion, type PermissionItem, type PlanDocumentItem, type QuestionItem,
  type QueuedMessage, type ThoughtItem, type ToolCallItem, type TurnEndItem, type UsageSnapshot, type UserMessageItem,
} from './chatViewState';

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

/** A call's images plus new ones; a stored image or link already there isn't added twice. */
function mergeMedia(existing: ChatImage[] | undefined, added: ChatImage[]): ChatImage[] {
  // An unavailable image keys by its asset id, else its place in the update, so a resent update adds nothing.
  const key = (m: ChatImage, i: number) => m.mediaRef ?? m.uri ?? (m.unavailable ? `unavailable:${m.assetId ?? i}` : '');
  const seen = new Set((existing ?? []).map(key));
  const fresh = added.filter((m, i) => { const k = key(m, i); if (!k || seen.has(k)) return false; seen.add(k); return true; });
  return fresh.length ? [...(existing ?? []), ...fresh] : existing ?? [];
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

function mergeLimits(current: UsageLimit[], next: UsageLimit[], at: number): UsageLimit[] {
  const byWindow = new Map(current.map((l) => [l.window, l]));
  // Field by field: a status-only event keeps the utilization get_usage supplied.
  for (const l of next) {
    const prev = { ...byWindow.get(l.window) };
    // A status ends with its window: a reading names a later reset, or its own has passed (#6830).
    if (prev.resetsAt !== undefined && (prev.resetsAt <= at || (l.resetsAt !== undefined && l.resetsAt > prev.resetsAt && !sameReset(prev.resetsAt, l.resetsAt)))) delete prev.status;
    byWindow.set(l.window, { ...prev, ...l });
  }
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
      const fields = { streaming: !final, ...(d.subagentId !== undefined && { subagentId: d.subagentId }) };
      const items = upsertItem<AgentMessageItem>(
        state.items,
        id,
        () => ({ ...itemBase(event, id), kind: 'agent_message', messageId: d.messageId, text: d.text, ...fields }),
        (existing) => ({ ...existing, text: final ? d.text : existing.text + d.text, ...fields }),
      );
      return { ...state, items };
    }

    case 'agent_thought_chunk':
    case 'agent_thought': {
      const d = event.data;
      const final = event.type === 'agent_thought';
      const id = `thought:${sid}:${d.messageId}`;
      const fields = {
        streaming: !final,
        ...(event.type === 'agent_thought' && event.data.durationMs !== undefined && { durationMs: event.data.durationMs }),
        ...(d.subagentId !== undefined && { subagentId: d.subagentId }),
      };
      const items = upsertItem<ThoughtItem>(
        state.items,
        id,
        () => ({ ...itemBase(event, id), kind: 'thought', messageId: d.messageId, text: d.text, ...fields }),
        (existing) => ({ ...existing, text: final ? d.text : existing.text + d.text, ...fields }),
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
          next.content = d.contentMode === 'append' ? appendToolOutput(existing.content, d.content) : d.content;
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
        () => ({
          ...itemBase(event, id), kind: 'question', requestId: event.data.requestId, questions: event.data.questions,
          ...(event.data.toolCallId !== undefined && { toolCallId: event.data.toolCallId }),
        }),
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
      const fields = { markdown: d.markdown, status: d.status, ...(d.toolCallId !== undefined && { toolCallId: d.toolCallId }) };
      const items = upsertItem<PlanDocumentItem>(
        state.items,
        id,
        () => ({ ...itemBase(event, id), kind: 'plan_document', planId: d.planId, ...fields }),
        (existing) => ({ ...existing, ...fields }),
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
      if (d.limits) usage.limits = mergeLimits(state.usage.limits, d.limits, event.ts);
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
  withFoldDraft(() => {
    for (const event of events) {
      if (event.agentId !== agentId) continue;
      next = reduceChatEvent(next, event);
    }
  });
  return next;
}
