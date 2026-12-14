/** Desktop-only controller conversation reads. Never invoked by a phone route or command. */
import type { ChatEvent, ToolCallContent } from '../../shared/chat';
import { formatAgentAddress } from '../../shared/agent-address';
import { CONTROLLER_CHAT_MAX_BYTES, controllerEventKey, type ControllerChatPage } from '../../shared/controller-chat';
import { isSecretKey, redactSecretValues, REDACTED } from '../telemetry/diag-redaction';
import { getDispatcherAgentId } from './dispatcher/dispatcher-service';
import { remoteFederationController } from './dispatcher-federation';
import { isNetworkComputer } from './annex-agent-calls';
import { decideGrant } from './clubhouse-mcp/grant-check';
import { getAgentRuntime } from './agent-runtime';
import { listChatSessions, readChatTranscript, readChatTranscriptAfter, readChatTranscriptPage } from './agent-runtime/chat-transcript';
import { remoteChatEvent } from './annex-chat-echo';
import { boundChatEvent } from './annex-chat-bounds';

/** Best-effort known secret patterns and secret-named string fields, without cutting chat text. */
export function redactControllerChat<T>(value: T): T {
  if (typeof value === 'string') return redactSecretValues(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactControllerChat(v)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, v]) => [
    redactSecretValues(key), isSecretKey(key) && typeof v === 'string' ? REDACTED : redactControllerChat(v),
  ])) as T;
  return value;
}

/** Same host-side read grant as federated configuration reads; Ask first grants do not authorize reads. */
export function controllerChatAllowed(machine: string): boolean {
  if (!isNetworkComputer(machine)) return false;
  const caller = remoteFederationController(machine);
  const target = getDispatcherAgentId();
  if (!caller?.enabled || !target) return false;
  return decideGrant(formatAgentAddress({ agentId: caller.agentId, machine }), 'agent.read', {
    kind: 'agent', agentId: target,
  }, true).outcome === 'allow';
}

export interface ControllerChatResponse { status: number; body: unknown }

const readRates = new Map<string, { tokens: number; at: number }>();
/** Lifecycle cleanup also keeps test fixtures from sharing rate budgets. */
export function resetControllerChatReads(): void { readRates.clear(); }

function admitRead(machine: string, now = Date.now()): boolean {
  for (const [key, value] of readRates) if (now - value.at > 60_000) readRates.delete(key);
  const previous = readRates.get(machine);
  if (!previous && readRates.size >= 128) return false;
  const tokens = previous ? Math.min(20, previous.tokens + (now - previous.at) / 1000) : 20;
  readRates.set(machine, { tokens: Math.max(0, tokens - 1), at: now });
  return tokens >= 1;
}

function isMonotonic(events: readonly ChatEvent[]): boolean {
  for (let i = 1; i < events.length; i++) {
    if (events[i].seq < events[i - 1].seq) return false;
  }
  return true;
}

/** Matches `controllerEventProjection`: only an event that replaces prior text/content resets the fold. */
function resetsControllerProjection(event: ChatEvent): boolean {
  if (event.type === 'agent_message' || event.type === 'agent_thought') return true;
  if (event.type === 'tool_call') return event.data.content !== undefined;
  if (event.type === 'tool_call_update') return event.data.contentMode !== 'append' && event.data.content !== undefined;
  return false;
}

/** Keys of wanted events whose folded content depends on events earlier than `contextEvents[startIndex]`. */
function unresolvedProjectionKeys(
  contextEvents: readonly ChatEvent[],
  wanted: ReadonlySet<number>,
  startIndex = 0,
): Set<string> {
  const newestIdx = new Map<string, number>();
  for (let i = 0; i < contextEvents.length; i++) {
    const event = contextEvents[i];
    if (!wanted.has(event.seq)) continue;
    const key = controllerEventKey(event);
    if (key) newestIdx.set(key, i);
  }
  const unresolved = new Set(newestIdx.keys());
  for (const [key, endIdx] of newestIdx) {
    if (endIdx < startIndex) continue;
    for (let i = endIdx; i >= startIndex; i--) {
      const event = contextEvents[i];
      if (controllerEventKey(event) !== key) continue;
      if (resetsControllerProjection(event)) {
        unresolved.delete(key);
        break;
      }
    }
  }
  return unresolved;
}

/**
 * Bounded backward context walk for unresolved streamed messages or tool outputs (#4449).
 * Residual fallback: if a key remains unresolved past this budget (e.g. a >4000-chunk stream
 * with no earlier replacement), or if disorder or a single-seq page prevents advancing a
 * strict `beforeSeq` cursor without skipping duplicates, returns `null` so the caller falls
 * back to the whole-transcript read (`readChatTranscript`).
 */
const MAX_PROJECTION_CONTEXT_PAGES = 2;
const PROJECTION_CONTEXT_STEP = 2000;

async function loadProjectionContext(
  agentId: string,
  sessionId: string,
  context: ChatEvent[],
  wanted: ReadonlySet<number>,
  after: number | undefined,
): Promise<ChatEvent[] | null> {
  if (!context.length || !wanted.size) return context;
  if (!unresolvedProjectionKeys(context, wanted).size) return context;
  let cut = 0;
  let cursor: number;
  if (after !== undefined) {
    // Forward read with no disorder/boundary dup: every earlier row in the file has seq <= after.
    cursor = after + 1;
  } else {
    // Strict `beforeSeq` skips duplicates of `context[0].seq`; advance to the first strictly
    // greater seq so the backward walk re-reads the entire `context[0].seq` group intact.
    const firstSeq = context[0].seq;
    cut = context.findIndex((e) => e.seq > firstSeq);
    if (cut === -1) return null;
    cursor = context[cut].seq;
  }
  const suffix = cut > 0 ? context.slice(cut) : context;
  const unresolved = unresolvedProjectionKeys(context, wanted, cut);
  const prefix: ChatEvent[] = [];
  for (let step = 0; step < MAX_PROJECTION_CONTEXT_PAGES && unresolved.size > 0; step++) {
    const older = await readChatTranscriptPage(agentId, {
      sessionId,
      beforeSeq: cursor,
      limit: PROJECTION_CONTEXT_STEP,
    });
    if (!older.events.length) return [...prefix, ...suffix];
    if (!isMonotonic(older.events)) return null;
    const reachedBeginning = older.events.length <= PROJECTION_CONTEXT_STEP;
    let keepFrom = 0;
    let nextCursor = cursor;
    if (!reachedBeginning) {
      const olderFirstSeq = older.events[0].seq;
      keepFrom = older.events.findIndex((e) => e.seq > olderFirstSeq);
      if (keepFrom === -1) return null;
      nextCursor = older.events[keepFrom].seq;
    }
    const collected: ChatEvent[] = [];
    for (let i = older.events.length - 1; i >= keepFrom; i--) {
      const event = older.events[i];
      const key = controllerEventKey(event);
      const neededKey = Boolean(key && unresolved.has(key));
      if (!neededKey && !wanted.has(event.seq)) continue;
      collected.push(event);
      if (neededKey && resetsControllerProjection(event)) unresolved.delete(key!);
    }
    collected.reverse();
    prefix.unshift(...collected);
    if (reachedBeginning || !unresolved.size) return [...prefix, ...suffix];
    if (nextCursor >= cursor) return null;
    cursor = nextCursor;
  }
  return unresolved.size ? null : [...prefix, ...suffix];
}

/** Fold streamed text before redacting: a credential can straddle two provider chunks.
 * Replacement events use the normal chat protocol, retain their seq, and also make a
 * page starting midway through a message/tool output meaningful to the desktop reader. */
function controllerEventProjection(events: ChatEvent[], wanted: ReadonlySet<number>): Map<number, ChatEvent> {
  if (!wanted.size) return new Map();
  const lastWanted = Math.max(...wanted);
  const newest = new Map<string, number>();
  for (const event of events) {
    const key = controllerEventKey(event);
    if (key && wanted.has(event.seq)) newest.set(key, event.seq);
  }
  const text = new Map<string, string>();
  const tools = new Map<string, ToolCallContent[]>();
  const out = new Map<number, ChatEvent>();
  for (const event of events) {
    if (event.seq > lastWanted) break;
    let projected = event;
    if (event.type === 'agent_message_chunk' || event.type === 'agent_thought_chunk'
      || event.type === 'agent_message' || event.type === 'agent_thought') {
      const thought = event.type === 'agent_thought_chunk' || event.type === 'agent_thought';
      const key = `${thought}:${event.data.messageId}`;
      const chunk = event.type.endsWith('_chunk');
      const whole = (chunk ? text.get(key) ?? '' : '') + event.data.text;
      text.set(key, whole);
      projected = { ...event, type: thought ? 'agent_thought' : 'agent_message', data: { ...event.data,
        text: newest.get(controllerEventKey(event)!) === event.seq ? whole : '',
      } } as ChatEvent;
    } else if (event.type === 'tool_call' || event.type === 'tool_call_update') {
      const previous = tools.get(event.data.toolCallId) ?? [];
      const content = event.type === 'tool_call_update' && event.data.contentMode === 'append'
        ? [...previous, ...(event.data.content ?? [])] : event.data.content ?? previous;
      const merged: ToolCallContent[] = [];
      for (const block of content) {
        const last = merged[merged.length - 1];
        if (last?.type === 'text' && block.type === 'text') merged[merged.length - 1] = { ...last, text: last.text + block.text };
        else if (last?.type === 'terminal' && block.type === 'terminal'
          && (block.command === undefined || block.command === last.command)
          && (block.cwd === undefined || block.cwd === last.cwd)) merged[merged.length - 1] = { ...last, ...block, output: last.output + block.output };
        else merged.push(block);
      }
      tools.set(event.data.toolCallId, merged);
      const latest = newest.get(controllerEventKey(event)!) === event.seq;
      projected = { ...event, data: { ...event.data, content: latest ? merged : [],
        ...(!latest && event.type === 'tool_call_update' && { rawOutput: undefined }),
        ...(event.type === 'tool_call_update' && { contentMode: 'replace' }),
      } } as ChatEvent;
    }
    if (wanted.has(event.seq)) out.set(event.seq, projected);
  }
  return out;
}

async function buildControllerPage(params: {
  agentId: string | null;
  sessionId: string | null;
  currentSessionId: string | null;
  lastSeq: number;
  batch: ChatEvent[];
  projectionContext: ChatEvent[];
  hasBefore: (first: number) => Promise<boolean> | boolean;
  hasAfter: (last: number) => Promise<boolean> | boolean;
}): Promise<ControllerChatResponse> {
  const { agentId, sessionId, currentSessionId, lastSeq, batch, projectionContext, hasBefore, hasAfter } = params;
  const projections = controllerEventProjection(projectionContext, new Set(batch.map((e) => e.seq)));
  const page: ChatEvent[] = [];
  let bytes = 4096; // envelope room
  for (const event of batch) {
    const redacted = redactControllerChat(remoteChatEvent(projections.get(event.seq)!));
    const projected = redacted.type === 'tool_call' || redacted.type === 'tool_call_update'
      ? boundChatEvent(redacted, Buffer.byteLength(JSON.stringify(redacted)), { appendNote: false }) : redacted;
    const size = Buffer.byteLength(JSON.stringify(projected)) + 1;
    if (bytes + size > CONTROLLER_CHAT_MAX_BYTES) {
      if (!page.length) return { status: 413, body: { error: 'event_too_large' } };
      break;
    }
    bytes += size;
    page.push(projected);
  }
  page.sort((a, b) => a.seq - b.seq);
  const first = page[0]?.seq;
  const last = page[page.length - 1]?.seq;
  const body: ControllerChatPage = {
    version: 1, agentId, sessionId, currentSessionId, events: page, readOnly: true,
    lastSeq,
    nextBeforeSeq: first !== undefined && await hasBefore(first) ? first : null,
    nextAfterSeq: last !== undefined && await hasAfter(last) ? last : null,
  };
  return { status: 200, body };
}

function emptyControllerPage(agentId: string | null, sessionId: string | null, currentSessionId: string | null, lastSeq: number): ControllerChatResponse {
  const body: ControllerChatPage = {
    version: 1, agentId, sessionId, currentSessionId, events: [], readOnly: true,
    lastSeq, nextBeforeSeq: null, nextAfterSeq: null,
  };
  return { status: 200, body };
}

/** Whole-transcript fallback used when bounded ranged reads cannot prove parity (disorder, boundary duplicates, or long unresolved chunk streams). */
async function readWholeControllerPage(
  agentId: string,
  selected: string,
  currentSessionId: string | null,
  opts: { before?: number; after?: number; limit: number },
): Promise<ControllerChatResponse> {
  const current = await readChatTranscript(agentId, { sessionId: selected });
  const lastSeq = current[current.length - 1]?.seq ?? 0;
  const { before, after, limit } = opts;
  const eligible = after !== undefined && after >= lastSeq ? []
    : current.filter((e) => (before === undefined || e.seq < before) && (after === undefined || e.seq > after));
  // Like the Annex chat page, initial/history reads walk back from the tail. Live catch-up walks
  // forward so a burst larger than a page cannot silently skip events. Events are never summarized.
  const candidates = after === undefined ? [...eligible].reverse() : eligible;
  const batch = candidates.slice(0, limit);
  return buildControllerPage({
    agentId, sessionId: selected, currentSessionId, lastSeq, batch, projectionContext: current,
    hasBefore: (first) => eligible.some((e) => e.seq < first),
    hasAfter: (last) => eligible.some((e) => e.seq > last),
  });
}

async function readRangedControllerPage(
  agentId: string | null,
  sessionId: string | undefined,
  currentSessionId: string | null,
  opts: { before?: number; after?: number; limit: number },
): Promise<ControllerChatResponse> {
  if (!agentId) return emptyControllerPage(agentId, null, currentSessionId, 0);
  const { before, after, limit } = opts;
  if (after !== undefined) {
    const ranged = await readChatTranscriptAfter(agentId, { sessionId, afterSeq: after, limit });
    if (!ranged.sessionId || ranged.lastSeq === undefined || !ranged.events.length) {
      return emptyControllerPage(agentId, ranged.sessionId, currentSessionId, ranged.lastSeq ?? 0);
    }
    // Residual fallback: disorder or a duplicate seq at/below max(events) after the first
    // eligible row can alter projection winners or eligible ordering across blocks.
    if (ranged.hasDisorderOrBoundaryDup) {
      return readWholeControllerPage(agentId, ranged.sessionId, currentSessionId, opts);
    }
    const batch = ranged.events;
    const wanted = new Set(batch.map((e) => e.seq));
    const projectionContext = ranged.reachedStart
      ? batch
      : await loadProjectionContext(agentId, ranged.sessionId, batch, wanted, after);
    if (!projectionContext) {
      return readWholeControllerPage(agentId, ranged.sessionId, currentSessionId, opts);
    }
    return buildControllerPage({
      agentId, sessionId: ranged.sessionId, currentSessionId, lastSeq: ranged.lastSeq,
      batch, projectionContext,
      hasBefore: (first) => ranged.events.some((e) => e.seq < first) || ranged.hasOlder,
      hasAfter: (last) => ranged.events.some((e) => e.seq > last) || ranged.hasNewer,
    });
  }
  const initial = await readChatTranscriptPage(agentId, {
    sessionId,
    ...(before !== undefined && { beforeSeq: before }),
    limit,
  });
  if (!initial.sessionId || initial.lastSeq === undefined) {
    return emptyControllerPage(agentId, initial.sessionId, currentSessionId, initial.lastSeq ?? 0);
  }
  const selected = initial.sessionId;
  const reachedStart = initial.events.length <= limit;
  // When an unscoped tail read reaches byte 0, initial.events is the entire session transcript.
  if (before === undefined && reachedStart) {
    const batch = [...initial.events].reverse().slice(0, limit);
    return buildControllerPage({
      agentId, sessionId: selected, currentSessionId, lastSeq: initial.lastSeq,
      batch, projectionContext: initial.events,
      hasBefore: (first) => initial.events.some((e) => e.seq < first),
      hasAfter: (last) => initial.events.some((e) => e.seq > last),
    });
  }
  if (!isMonotonic(initial.events)) {
    return readWholeControllerPage(agentId, selected, currentSessionId, opts);
  }
  const batch = [...initial.events].reverse().slice(0, limit);
  const wanted = new Set(batch.map((e) => e.seq));
  const projectionContext = reachedStart || !batch.length
    ? initial.events
    : await loadProjectionContext(agentId, selected, initial.events, wanted, undefined);
  if (!projectionContext) {
    return readWholeControllerPage(agentId, selected, currentSessionId, opts);
  }
  return buildControllerPage({
    agentId, sessionId: selected, currentSessionId, lastSeq: initial.lastSeq,
    batch, projectionContext,
    hasBefore: async (first) => {
      if (initial.events.some((e) => e.seq < first)) return true;
      if (reachedStart) return false;
      // All `limit + 1` rows in the window share seq >= first (e.g. duplicate tail [2,2,2]).
      // One strict `beforeSeq` probe proves whether any distinct older seq exists.
      const older = await readChatTranscriptPage(agentId, { sessionId: selected, beforeSeq: first, limit: 1 });
      return older.events.length > 0;
    },
    hasAfter: (last) => initial.events.some((e) => e.seq > last),
  });
}

/** The adapter supplies a pinned, active desktop membership check, rechecked with the grant after IO. */
export async function readControllerChat(machine: string, query: URLSearchParams, sessions: boolean, authorized: () => boolean): Promise<ControllerChatResponse> {
  const agentId = getDispatcherAgentId();
  const allowed = () => authorized() && getDispatcherAgentId() === agentId && controllerChatAllowed(machine);
  const denied = { status: 403, body: { error: 'agent_read_required' } };
  if (!allowed()) return denied;
  if (!admitRead(machine)) return { status: 429, body: { error: 'rate_limited', retryAfterMs: 1000 } };
  try {
    if (sessions) {
      const list = agentId ? await listChatSessions(agentId) : [];
      const body = redactControllerChat({ sessions: list });
      if (!allowed()) return denied;
      return Buffer.byteLength(JSON.stringify(body)) <= CONTROLLER_CHAT_MAX_BYTES
        ? { status: 200, body } : { status: 413, body: { error: 'session_index_too_large' } };
    }
    const sessionId = query.get('sessionId') ?? undefined;
    const before = query.has('beforeSeq') ? Number(query.get('beforeSeq')) : undefined;
    const after = query.has('afterSeq') ? Number(query.get('afterSeq')) : undefined;
    const limit = query.has('limit') ? Number(query.get('limit')) : 500;
    if ([...query.keys()].some((key) => !['sessionId', 'beforeSeq', 'afterSeq', 'limit'].includes(key) || query.getAll(key).length !== 1)
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 2000
      || before !== undefined && (!Number.isSafeInteger(before) || before < 1)
      || after !== undefined && (!Number.isSafeInteger(after) || after < 0)
      || before !== undefined && after !== undefined
      || sessionId !== undefined && (!sessionId || sessionId.length > 256)) return { status: 400, body: { error: 'invalid_query' } };
    const runtime = agentId ? getAgentRuntime(agentId) : undefined;
    const live = runtime?.kind === 'chat' && runtime.isRunning();
    const currentSessionId = live ? runtime.getSessionId?.() ?? null : null;
    const response = await readRangedControllerPage(agentId, sessionId, currentSessionId, { before, after, limit });
    return allowed() ? response : denied;
  } catch {
    // telemetry-exempt: neither transcript content nor filesystem errors leave in logs.
    return { status: 500, body: { error: 'controller_chat_failed' } };
  }
}
