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
import { chatTranscriptHead, listChatSessions, readChatTranscriptPage } from './agent-runtime/chat-transcript';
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

const CONTROLLER_CACHE_MAX_EVENTS = 2001;
interface CachedTail { events: ChatEvent[]; complete: boolean; lastSeq: number; at: number }
interface ControllerTranscriptResult {
  sessionId: string | null;
  lastSeq: number;
  eligible: ChatEvent[];
  context: ChatEvent[];
  reachedStart: boolean;
}

const readRates = new Map<string, { tokens: number; at: number }>();
const transcripts = new Map<string, CachedTail>();
/** Lifecycle cleanup also keeps test fixtures from sharing cached transcripts or rate budgets. */
export function resetControllerChatReads(): void { readRates.clear(); transcripts.clear(); }

function saveTailCache(key: string, entry: CachedTail): void {
  transcripts.delete(key);
  transcripts.set(key, entry);
  while (transcripts.size > 2) transcripts.delete(transcripts.keys().next().value!);
}

function admitRead(machine: string, now = Date.now()): boolean {
  for (const [key, value] of readRates) if (now - value.at > 60_000) readRates.delete(key);
  const previous = readRates.get(machine);
  if (!previous && readRates.size >= 128) return false;
  const tokens = previous ? Math.min(20, previous.tokens + (now - previous.at) / 1000) : 20;
  readRates.set(machine, { tokens: Math.max(0, tokens - 1), at: now });
  return tokens >= 1;
}

async function syncTailCache(
  agentId: string,
  sessionId: string,
  headLastSeq: number,
  cached: CachedTail,
  now: number,
): Promise<CachedTail | undefined> {
  const delta = headLastSeq - cached.lastSeq;
  if (delta <= 0) return cached;
  if (delta > CONTROLLER_CACHE_MAX_EVENTS) return undefined;
  const page = await readChatTranscriptPage(agentId, { sessionId, limit: delta });
  let added = page.events;
  let reachedStart = added.length <= delta;
  while (!reachedStart && added.length > 0 && added[0].seq > cached.lastSeq && added.length < CONTROLLER_CACHE_MAX_EVENTS) {
    const cursor = added[0].seq;
    const step = Math.min(CONTROLLER_CACHE_MAX_EVENTS - added.length, Math.max(1, cursor - cached.lastSeq));
    const older = await readChatTranscriptPage(agentId, { sessionId, beforeSeq: cursor, limit: step });
    if (!older.events.length) { reachedStart = true; break; }
    reachedStart = older.events.length <= step;
    added = [...older.events, ...added];
    if (older.events[0].seq >= cursor) break;
  }
  if (!reachedStart && added.length > 0 && added[0].seq > cached.lastSeq) return undefined;
  const merged = [...cached.events, ...added.filter((event) => event.seq > cached.lastSeq)];
  const trimmed = merged.length > CONTROLLER_CACHE_MAX_EVENTS;
  const events = trimmed ? merged.slice(-CONTROLLER_CACHE_MAX_EVENTS) : merged;
  return {
    events,
    complete: cached.complete && !trimmed,
    lastSeq: page.lastSeq ?? events[events.length - 1]?.seq ?? 0,
    at: now,
  };
}

/** Ranged forward catch-up (`afterSeq`) built over `readChatTranscriptPage` without reading the whole file. */
async function readEventsAfter(
  agentId: string,
  sessionId: string,
  headLastSeq: number,
  after: number,
  limit: number,
): Promise<ControllerTranscriptResult> {
  const remaining = headLastSeq - after;
  if (remaining <= limit) {
    const want = Math.max(1, remaining);
    const page = await readChatTranscriptPage(agentId, { sessionId, limit: want });
    let events = page.events;
    let reachedStart = events.length <= want;
    const lastSeq = page.lastSeq ?? headLastSeq;
    while (!reachedStart && events.length > 0 && events[0].seq > after) {
      const cursor = events[0].seq;
      const step = Math.min(2000, Math.max(limit, cursor - after));
      const older = await readChatTranscriptPage(agentId, { sessionId, beforeSeq: cursor, limit: step });
      if (!older.events.length) { reachedStart = true; break; }
      reachedStart = older.events.length <= step;
      events = [...older.events, ...events];
      if (older.events[0].seq >= cursor) break;
    }
    return { sessionId, lastSeq, eligible: events.filter((e) => e.seq > after), context: events, reachedStart };
  }
  const need = limit + 1;
  let low = after;
  let span = need;
  let lastSeq = headLastSeq;
  let collected: ChatEvent[] = [];
  let context: ChatEvent[] = [];
  let reachedStart = false;
  while (collected.length < need) {
    const high = low + span + 1;
    const atEnd = high > headLastSeq;
    const readLimit = Math.min(2000, Math.max(need, span));
    const page = await readChatTranscriptPage(agentId, {
      sessionId,
      ...(atEnd ? {} : { beforeSeq: high }),
      limit: readLimit,
    });
    lastSeq = page.lastSeq ?? lastSeq;
    let chunk = page.events;
    let chunkReachedStart = chunk.length <= readLimit;
    while (!chunkReachedStart && chunk.length > 0 && chunk[0].seq > low) {
      const cursor = chunk[0].seq;
      const step = Math.min(2000, Math.max(need, cursor - low));
      const older = await readChatTranscriptPage(agentId, { sessionId, beforeSeq: cursor, limit: step });
      if (!older.events.length) { chunkReachedStart = true; break; }
      chunkReachedStart = older.events.length <= step;
      const combined = [...older.events, ...chunk];
      const aboveLow = combined.filter((e) => e.seq > low);
      chunk = aboveLow.length > need
        ? [...combined.filter((e) => e.seq <= low), ...aboveLow.slice(0, need)]
        : combined;
      if (older.events[0].seq >= cursor) break;
    }
    if (!context.length) {
      context = chunk;
      reachedStart = chunkReachedStart;
    } else {
      const prevLast = context[context.length - 1]?.seq ?? -Infinity;
      context = [...context, ...chunk.filter((e) => e.seq > prevLast)];
    }
    collected = [...collected, ...chunk.filter((e) => e.seq > low)];
    if (atEnd) break;
    low = high - 1;
    span = Math.min(Math.max(1, headLastSeq - low), span * 2);
  }
  return { sessionId, lastSeq, eligible: collected, context, reachedStart };
}

/** Bounded tail cache plus ranged reads via `readChatTranscriptPage` (#4449). Never reads a whole transcript. */
async function controllerTranscript(
  agentId: string,
  sessionId: string | undefined,
  opts: { before?: number; after?: number; limit: number },
): Promise<ControllerTranscriptResult> {
  const head = await chatTranscriptHead(agentId, sessionId);
  if (!head.sessionId) return { sessionId: null, lastSeq: 0, eligible: [], context: [], reachedStart: true };
  const { before, after, limit } = opts;
  const now = Date.now();
  for (const [key, value] of transcripts) if (now - value.at > 120_000) transcripts.delete(key);
  const key = `${agentId}:${head.sessionId}`;
  let cached = transcripts.get(key);
  if (cached && head.lastSeq < cached.lastSeq) {
    transcripts.delete(key);
    cached = undefined;
  }
  if (after !== undefined && after >= head.lastSeq) {
    if (cached && head.lastSeq === cached.lastSeq) {
      cached.at = now;
      saveTailCache(key, cached);
    }
    return { sessionId: head.sessionId, lastSeq: head.lastSeq, eligible: [], context: [], reachedStart: true };
  }
  if (cached && head.lastSeq > cached.lastSeq) {
    cached = await syncTailCache(agentId, head.sessionId, head.lastSeq, cached, now);
    if (cached) saveTailCache(key, cached);
    else transcripts.delete(key);
  }
  if (cached && head.lastSeq === cached.lastSeq) {
    cached.at = now;
    saveTailCache(key, cached);
    if (after === undefined && before === undefined && (cached.complete || cached.events.length >= limit + 1)) {
      return { sessionId: head.sessionId, lastSeq: cached.lastSeq, eligible: cached.events, context: cached.events, reachedStart: cached.complete };
    }
    if (before !== undefined) {
      const eligible = cached.events.filter((e) => e.seq < before);
      if (cached.complete || eligible.length >= limit + 1) {
        return { sessionId: head.sessionId, lastSeq: cached.lastSeq, eligible, context: cached.events, reachedStart: cached.complete };
      }
    }
    if (after !== undefined && (cached.complete || (cached.events.length > 0 && cached.events[0].seq <= after))) {
      return { sessionId: head.sessionId, lastSeq: cached.lastSeq, eligible: cached.events.filter((e) => e.seq > after), context: cached.events, reachedStart: cached.complete };
    }
  }
  if (after !== undefined) {
    return readEventsAfter(agentId, head.sessionId, head.lastSeq, after, limit);
  }
  const page = await readChatTranscriptPage(agentId, {
    sessionId: head.sessionId,
    ...(before !== undefined && { beforeSeq: before }),
    limit,
  });
  const reachedStart = page.events.length <= limit;
  const lastSeq = page.lastSeq ?? page.events[page.events.length - 1]?.seq ?? 0;
  if (before === undefined) {
    const trimmed = page.events.length > CONTROLLER_CACHE_MAX_EVENTS;
    saveTailCache(key, {
      events: trimmed ? page.events.slice(-CONTROLLER_CACHE_MAX_EVENTS) : page.events,
      complete: reachedStart && !trimmed,
      lastSeq,
      at: now,
    });
  }
  return { sessionId: head.sessionId, lastSeq, eligible: page.events, context: page.events, reachedStart };
}

function resetsControllerProjection(event: ChatEvent): boolean {
  if (event.type === 'agent_message' || event.type === 'agent_thought') return true;
  if (event.type === 'tool_call') return true;
  if (event.type === 'tool_call_update' && event.data.contentMode !== 'append' && event.data.content !== undefined) return true;
  return false;
}

function unresolvedProjectionKeys(contextEvents: ChatEvent[], wanted: ReadonlySet<number>): Set<string> {
  const newest = new Map<string, number>();
  for (const event of contextEvents) {
    if (!wanted.has(event.seq)) continue;
    const key = controllerEventKey(event);
    if (key) newest.set(key, Math.max(newest.get(key) ?? -Infinity, event.seq));
  }
  const unresolved = new Set(newest.keys());
  for (const event of contextEvents) {
    const key = controllerEventKey(event);
    if (!key || !unresolved.has(key)) continue;
    if (event.seq <= newest.get(key)! && resetsControllerProjection(event)) unresolved.delete(key);
  }
  return unresolved;
}

/** When a page starts mid-stream or mid-tool-output, page backwards only until those keys reset. */
async function loadProjectionContext(
  agentId: string,
  sessionId: string,
  context: ChatEvent[],
  wanted: ReadonlySet<number>,
): Promise<ChatEvent[]> {
  if (!context.length || !wanted.size) return context;
  const unresolved = unresolvedProjectionKeys(context, wanted);
  if (!unresolved.size) return context;
  let cursor = context[0].seq;
  const prefix: ChatEvent[] = [];
  while (unresolved.size > 0 && cursor > 0) {
    const older = await readChatTranscriptPage(agentId, { sessionId, beforeSeq: cursor, limit: 2000 });
    if (!older.events.length) break;
    const reachedBeginning = older.events.length <= 2000;
    const collected: ChatEvent[] = [];
    for (let i = older.events.length - 1; i >= 0; i--) {
      const event = older.events[i];
      const key = controllerEventKey(event);
      if (!key || !unresolved.has(key)) continue;
      collected.push(event);
      if (resetsControllerProjection(event)) unresolved.delete(key);
    }
    collected.reverse();
    prefix.unshift(...collected);
    if (reachedBeginning) break;
    const nextCursor = older.events[0].seq;
    if (nextCursor >= cursor) break;
    cursor = nextCursor;
  }
  return prefix.length ? [...prefix, ...context] : context;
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
    const transcript = agentId
      ? await controllerTranscript(agentId, sessionId, { before, after, limit })
      : { sessionId: null, lastSeq: 0, eligible: [], context: [], reachedStart: true };
    const selected = transcript.sessionId;
    const eligible = transcript.eligible;
    // Like the Annex chat page, initial/history reads walk back from the tail. Live catch-up walks
    // forward so a burst larger than a page cannot silently skip events. Events are never summarized.
    const candidates = after === undefined ? [...eligible].reverse() : eligible;
    const batch = candidates.slice(0, limit);
    const wanted = new Set(batch.map((e) => e.seq));
    const projectionContext = agentId && selected && !transcript.reachedStart && batch.length
      ? await loadProjectionContext(agentId, selected, transcript.context, wanted)
      : transcript.context;
    const projections = controllerEventProjection(projectionContext, wanted);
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
      version: 1, agentId, sessionId: selected, currentSessionId, events: page, readOnly: true,
      lastSeq: transcript.lastSeq,
      nextBeforeSeq: first !== undefined && eligible.some((e) => e.seq < first) ? first : null,
      nextAfterSeq: last !== undefined && eligible.some((e) => e.seq > last) ? last : null,
    };
    return allowed() ? { status: 200, body } : denied;
  } catch {
    // telemetry-exempt: neither transcript content nor filesystem errors leave in logs.
    return { status: 500, body: { error: 'controller_chat_failed' } };
  }
}
