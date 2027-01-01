/**
 * Deterministic, token-free continuity bootstrap and owned private queued-message preservation
 * for Dispatcher-driven provider moves (#4765).
 *
 * - Never makes an LLM/model call.
 * - Strictly bounds transcript excerpts, queue chunks, turn count, and per-item length.
 * - Sanitizes control characters and redacts recognized credentials before persistence or delivery.
 * - Keeps queued messages in an agent-owned file (agent-owned-file.ts).
 * - Never logs prompts, transcripts, or secrets.
 */
import * as fsp from 'node:fs/promises';
import { hasAsciiControl } from '../../shared/ascii-control';
import { MESSAGE_SOURCES, type ChatEvent, type MessageSource, type PreservedQueuedMessage } from '../../shared/chat';
import type { OrchestratorId, ProviderMoveProvenance } from '../../shared/types';
import { agentOwnedFile, isSafeAgentId, type FileCommit } from './agent-owned-file';
import {
  chatTranscriptHead,
  listChatSessions,
  readChatTranscript,
  readChatTranscriptPage,
  transcriptPath,
} from './agent-runtime/chat-transcript';
import {
  DEFAULT_MAX_HANDOFF_WAKE_CHARS,
  formatMoveHandoffForWake,
  readMoveHandoff,
  sanitizeText,
  type ProviderMoveHandoff,
} from './provider-move-handoff';

export const DEFAULT_MAX_BOOTSTRAP_CHARS = 8_000;
export const DEFAULT_MAX_QUEUE_CHUNK_CHARS = 8_000;
export const DEFAULT_MAX_BOOTSTRAP_TURNS = 12;
export const DEFAULT_MAX_EVENT_CHARS = 800;
export const DEFAULT_MOVE_TRANSCRIPT_LIMIT = 20;
export const MAX_MOVE_TRANSCRIPT_LIMIT = 50;
export const DEFAULT_MOVE_TRANSCRIPT_MAX_CHARS = 8_000;
export const MIN_MOVE_TRANSCRIPT_MAX_CHARS = 512;
export const MAX_MOVE_TRANSCRIPT_MAX_CHARS = 16_000;
export const MIN_MOVE_TRANSCRIPT_EVENT_CHARS = 64;
export const MAX_MOVE_TRANSCRIPT_EVENT_CHARS = 2_000;
export const MAX_MOVE_TRANSCRIPT_SESSION_ID_CHARS = 128;
const TAIL_EVENTS_TO_READ = 250;
const READ_TRANSCRIPT_PAGE_MIN_RAW = 250;
const READ_TRANSCRIPT_PAGE_MAX_RAW = 4_000;
const MAX_PRESERVED_MESSAGE_CHARS = 1_000;
export const MAX_PRESERVED_FILE_BYTES = 32 * 1024;
const preservedQueue = agentOwnedFile('preserved-queue.json', 'preserved queue', MAX_PRESERVED_FILE_BYTES);
// Every source, so none is rewritten to 'user' (a spoken message stays 'voice').
const VALID_SOURCES: ReadonlySet<string> = new Set(MESSAGE_SOURCES);
const FOLDABLE_EVENT_TYPES: ReadonlySet<ChatEvent['type']> = new Set([
  'user_message',
  'agent_message_chunk',
  'agent_message',
  'tool_call',
  'tool_call_update',
  'error',
]);

export interface BuildProviderMoveProvenanceInput {
  previousProvider: OrchestratorId;
  targetProvider: OrchestratorId;
  reason: string;
  movedAt?: string | number;
  resetsAt?: string | null;
  previousModel?: string | null;
  previousEffort?: string | null;
  transcriptSessionId?: string | null;
  handoffId?: string | null;
  bootstrapPending?: boolean;
}

export interface PreserveQueuedMessagesResult {
  priorQueue: PreservedQueuedMessage[];
  savedCount: number;
  totalCount: number;
}

export interface MoveTranscriptItem {
  seq: number;
  kind: 'user' | 'assistant' | 'tool' | 'error';
  text: string;
}

export interface ReadMoveTranscriptPageOptions {
  sessionId?: string;
  beforeSeq?: number;
  limit?: number;
  maxChars?: number;
  maxEventChars?: number;
}

export interface ReadMoveTranscriptPageResult {
  sessionId: string | null;
  items: MoveTranscriptItem[];
  hasMore: boolean;
  nextBeforeSeq: number | null;
  truncated: boolean;
}

export interface ProviderMoveBootstrapOptions {
  maxChars?: number;
  maxQueueChars?: number;
  maxHandoffChars?: number;
  maxTurns?: number;
  maxEventChars?: number;
  moveHandoff?: ProviderMoveHandoff | null;
  /** The provider this session runs on when the recorded switch did not complete. */
  incompleteSwitchOn?: OrchestratorId;
}

export interface PreservedQueueChunkResult {
  text: string;
  deliveredIds: string[];
  remainingCount: number;
  truncated: boolean;
}

export interface ProviderMoveBootstrapResult {
  text: string;
  routedSummary: string;
  sessionId: string | null;
  handoffId?: string;
  handoffIncluded?: boolean;
  itemCount: number;
  preservedQueuedCount: number;
  deliveredQueuedIds: string[];
  remainingQueuedCount: number;
  truncated: boolean;
}

export function isValidMoveTranscriptSessionId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!value || value.length > MAX_MOVE_TRANSCRIPT_SESSION_ID_CHARS) return false;
  if (!value.trim() || hasAsciiControl(value)) return false;
  if (value === '.' || value === '..' || value.includes('..') || /[\\/]/.test(value)) return false;
  return true;
}

/**
 * Canonical builder for `ProviderMoveProvenance`, shared across automatic durable
 * Auto failover and Quota Action failover. Normalizes `previousModel` (ignoring
 * `'default'` and blanks), optional metadata, and defaults `bootstrapPending: true`.
 */
export function buildProviderMoveProvenance(input: BuildProviderMoveProvenanceInput): ProviderMoveProvenance {
  let movedAt: string;
  if (typeof input.movedAt === 'number' && Number.isFinite(input.movedAt)) {
    const parsed = new Date(input.movedAt);
    movedAt = Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
  } else if (typeof input.movedAt === 'string') {
    const cleaned = sanitizeText(input.movedAt, 64).text;
    movedAt = cleaned || new Date().toISOString();
  } else {
    movedAt = new Date().toISOString();
  }
  const reason = sanitizeText(input.reason, 128).text || 'provider_move';

  const rawModel = typeof input.previousModel === 'string' ? input.previousModel.trim() : '';
  const previousModel = rawModel && rawModel.toLowerCase() !== 'default'
    ? sanitizeText(rawModel, 128).text
    : '';
  const previousEffort = typeof input.previousEffort === 'string'
    ? sanitizeText(input.previousEffort, 64).text
    : '';
  const rawSession = typeof input.transcriptSessionId === 'string' ? input.transcriptSessionId.trim() : '';
  const transcriptSessionId = isValidMoveTranscriptSessionId(rawSession) ? rawSession : '';
  const resetsAt = typeof input.resetsAt === 'string' ? sanitizeText(input.resetsAt, 64).text : '';
  const handoffId = typeof input.handoffId === 'string' ? sanitizeText(input.handoffId, 128).text : '';

  return {
    previousProvider: input.previousProvider,
    targetProvider: input.targetProvider,
    reason,
    movedAt,
    ...(resetsAt && { resetsAt }),
    ...(previousModel && { previousModel }),
    ...(previousEffort && { previousEffort }),
    ...(transcriptSessionId && { transcriptSessionId }),
    ...(handoffId && { handoffId }),
    bootstrapPending: input.bootstrapPending ?? true,
  };
}

function buildPreservedQueuePayload(messages: readonly PreservedQueuedMessage[]): {
  bounded: PreservedQueuedMessage[];
  payload: string;
  droppedCount: number;
} {
  const bounded: PreservedQueuedMessage[] = [];
  let droppedCount = 0;
  for (const item of messages) {
    const clean = sanitizeText(item.text, MAX_PRESERVED_MESSAGE_CHARS).text;
    if (!clean) {
      droppedCount++;
      continue;
    }
    bounded.push({
      messageId: sanitizeText(String(item.messageId ?? ''), 128).text || `q_${bounded.length + 1}`,
      source: VALID_SOURCES.has(item.source) ? item.source : 'user',
      queuedAt: typeof item.queuedAt === 'number' && Number.isFinite(item.queuedAt) ? item.queuedAt : Date.now(),
      text: clean,
    });
  }
  let payload = JSON.stringify({ version: 1, messages: bounded });
  while (bounded.length > 0 && Buffer.byteLength(payload, 'utf8') > MAX_PRESERVED_FILE_BYTES) {
    bounded.shift();
    droppedCount++;
    payload = JSON.stringify({ version: 1, messages: bounded });
  }
  return { bounded, payload, droppedCount };
}

/**
 * Merge newly frozen queued messages with any existing preserved queue on disk,
 * deduplicating by `messageId` in order (`[...prior, ...newlyFrozen]`) and writing
 * bounded, credential-redacted messages back to disk.
 * When `strictCount` is true, validates byte budget and non-empty items BEFORE
 * writing to disk so an overflow never destroys existing preserved messages.
 */
export async function preserveQueuedMessagesForMove(
  agentId: string,
  newlyFrozen: readonly PreservedQueuedMessage[],
  options: { strictCount?: boolean } = {},
): Promise<PreserveQueuedMessagesResult> {
  const priorQueue = await readPreservedQueue(agentId, { strict: options.strictCount });
  if (!newlyFrozen.length) {
    return { priorQueue, savedCount: priorQueue.length, totalCount: priorQueue.length };
  }
  const seen = new Set<string>();
  const merged: PreservedQueuedMessage[] = [];
  for (const message of [...priorQueue, ...newlyFrozen]) {
    const id = typeof message.messageId === 'string' ? message.messageId.trim() : '';
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    merged.push(message);
  }
  const savedCount = await savePreservedQueue(agentId, merged, { strictCount: options.strictCount });
  return { priorQueue, savedCount, totalCount: merged.length };
}

/** Check the exact v1 representation and the whole formatted wake before replacing any file. */
export function validatePreservedQueue(messages: readonly PreservedQueuedMessage[]): void {
  const { bounded } = buildPreservedQueuePayload(messages);
  if (bounded.length !== messages.length || new Set(messages.map(m => m.messageId)).size !== messages.length
    || bounded.some((row, i) => {
      const input = messages[i];
      return row.messageId !== input.messageId || row.source !== input.source || row.queuedAt !== input.queuedAt
        || input.text.length > MAX_PRESERVED_MESSAGE_CHARS || sanitizeText(input.text, MAX_PRESERVED_MESSAGE_CHARS).truncated;
    })) throw new Error('Queued work exceeds what can be preserved safely.');
  const chunk = formatPreservedQueueChunk(bounded);
  if (chunk.truncated || chunk.deliveredIds.length !== messages.length) {
    throw new Error('The entire preserved queue must fit in one wake.');
  }
}

export async function savePreservedQueue(
  agentId: string,
  messages: readonly PreservedQueuedMessage[],
  options: { strictCount?: boolean; commit?: FileCommit } = {},
): Promise<number> {
  if (!messages.length) return 0;
  if (options.strictCount) validatePreservedQueue(messages);
  const { bounded, payload } = buildPreservedQueuePayload(messages);
  if (!bounded.length) return 0;

  await preservedQueue.write(agentId, payload, options.commit);
  return bounded.length;
}

export async function readPreservedQueue(agentId: string, options: { strict?: boolean } = {}): Promise<PreservedQueuedMessage[]> {
  try {
    const contents = await preservedQueue.read(agentId, options);
    if (contents === null) return [];
    const parsed = JSON.parse(contents) as { version?: unknown; messages?: unknown };
    if (parsed?.version !== 1 || !Array.isArray(parsed.messages)) throw new Error('Invalid preserved queue.');
    if (options.strict) {
      if (Object.keys(parsed).some(key => key !== 'version' && key !== 'messages')) throw new Error('Unknown preserved queue data.');
      if (parsed.messages.some(row => !row || typeof row !== 'object' || typeof row.messageId !== 'string'
        || typeof row.text !== 'string' || !Number.isFinite(row.queuedAt) || !VALID_SOURCES.has(row.source)
        || Object.keys(row).some(key => !['messageId', 'text', 'queuedAt', 'source'].includes(key))
        || sanitizeText(row.text, MAX_PRESERVED_MESSAGE_CHARS).text !== row.text)) throw new Error('Invalid preserved queue entry.');
      validatePreservedQueue(parsed.messages);
      return parsed.messages;
    }
    const out: PreservedQueuedMessage[] = [];
    for (const raw of parsed.messages) {
      if (!raw || typeof raw !== 'object') continue;
      const row = raw as Record<string, unknown>;
      if (typeof row.text !== 'string' || !row.text.trim()) continue;
      out.push({
        messageId: typeof row.messageId === 'string' ? row.messageId.slice(0, 128) : `q_${out.length + 1}`,
        source: typeof row.source === 'string' && VALID_SOURCES.has(row.source) ? row.source as MessageSource : 'user',
        queuedAt: typeof row.queuedAt === 'number' && Number.isFinite(row.queuedAt) ? row.queuedAt : 0,
        text: sanitizeText(row.text, MAX_PRESERVED_MESSAGE_CHARS).text,
      });
    }
    return out;
  } catch (error) {
    if (options.strict) {
      // JSON syntax errors may quote private text from a damaged queue.
      throw Object.assign(new Error('Could not verify the complete saved queue.'), { cause: error });
    }
    // telemetry-exempt: a preserved queue that can't be parsed is the same as none.
    return [];
  }
}

export async function clearPreservedQueue(agentId: string, options: { strict?: boolean; commit?: FileCommit } = {}): Promise<void> {
  await preservedQueue.remove(agentId, undefined, options);
}

/**
 * Remove only the exact message IDs that were confirmed delivered, keeping any undelivered
 * messages durably on disk. Unlinks the queue file once zero messages remain.
 */
export async function removePreservedQueueMessages(agentId: string, deliveredIds: readonly string[]): Promise<number> {
  if (!deliveredIds.length) return (await readPreservedQueue(agentId)).length;
  const current = await readPreservedQueue(agentId);
  if (!current.length) return 0;
  const delivered = new Set(deliveredIds);
  const remaining = current.filter((item) => !delivered.has(item.messageId));
  if (remaining.length === 0) {
    await clearPreservedQueue(agentId);
    return 0;
  }
  if (remaining.length === current.length) return current.length;
  await savePreservedQueue(agentId, remaining);
  return remaining.length;
}

/**
 * Format a single strictly bounded chunk of preserved queued messages, returning the exact
 * IDs included in `text` so callers never acknowledge or clear messages that did not fit.
 */
export function formatPreservedQueueChunk(
  messages: readonly PreservedQueuedMessage[],
  maxChars = DEFAULT_MAX_QUEUE_CHUNK_CHARS,
  heading?: readonly string[],
): PreservedQueueChunkResult {
  const budget = Math.max(256, maxChars);
  const headerLines = heading ? [...heading] : [
    '[PRESERVED QUEUED MESSAGES]',
    'The following messages were queued before the previous session stopped and were preserved for this wake:',
  ];

  const valid: Array<{ messageId: string; source: MessageSource; text: string; truncated: boolean }> = [];
  for (const item of messages) {
    const clean = sanitizeText(item.text, MAX_PRESERVED_MESSAGE_CHARS);
    if (!clean.text) continue;
    valid.push({ messageId: item.messageId, source: item.source, text: clean.text, truncated: clean.truncated });
  }
  if (!valid.length) {
    return { text: '', deliveredIds: [], remainingCount: 0, truncated: false };
  }

  const lines = [...headerLines];
  const deliveredIds: string[] = [];
  let truncated = false;
  const footerFor = (remaining: number): string =>
    remaining > 0 ? `\n(${remaining} additional preserved queued message(s) remain saved on disk for subsequent delivery.)` : '';

  for (let i = 0; i < valid.length; i++) {
    const item = valid[i];
    const remainingAfter = valid.length - (i + 1);
    const footer = footerFor(remainingAfter);
    const prefix = `- [${item.source}] `;
    const candidateLine = `${prefix}${item.text}`;
    const candidateText = `${[...lines, candidateLine].join('\n')}${footer}`;

    if (candidateText.length <= budget) {
      lines.push(candidateLine);
      deliveredIds.push(item.messageId);
      if (item.truncated) truncated = true;
      continue;
    }

    if (deliveredIds.length === 0) {
      // Guarantee progress of at least 1 message by clamping only this single item to fit the budget.
      const overhead = lines.join('\n').length + 1 + prefix.length + footer.length;
      const available = Math.max(24, budget - overhead);
      const clamped = sanitizeText(item.text, available);
      lines.push(`${prefix}${clamped.text}`);
      deliveredIds.push(item.messageId);
      truncated = true;
    }
    break;
  }

  const remainingCount = valid.length - deliveredIds.length;
  const text = `${lines.join('\n')}${footerFor(remainingCount)}`;
  return {
    text,
    deliveredIds,
    remainingCount,
    truncated: truncated || remainingCount > 0,
  };
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function isFoldableChatEvent(event: ChatEvent): ChatEvent | null {
  return FOLDABLE_EVENT_TYPES.has(event.type) ? event : null;
}

interface FoldedTranscriptItem extends MoveTranscriptItem {
  truncated: boolean;
}

interface RawFoldedEntry {
  seq: number;
  kind: MoveTranscriptItem['kind'];
  text?: string;
  assistantId?: string;
  toolCallId?: string;
}

function foldTranscriptEvents(
  events: readonly ChatEvent[],
  maxEventChars: number,
): { items: FoldedTranscriptItem[]; truncated: boolean } {
  const rawItems: RawFoldedEntry[] = [];
  const assistantIndex = new Map<string, number>();
  const assistantChunks = new Map<string, string[]>();
  const toolIndex = new Map<string, number>();
  const toolMeta = new Map<string, { title: string; status: string; error?: string }>();

  for (const event of events) {
    switch (event.type) {
      case 'user_message': {
        const raw = event.data.content
          .map((c) => (c.type === 'text' ? c.text : c.type === 'file' ? `[file: ${c.name || c.path}]` : ''))
          .filter(Boolean)
          .join('\n');
        if (raw.trim()) rawItems.push({ seq: event.seq, kind: 'user', text: raw });
        break;
      }
      case 'agent_message_chunk': {
        const id = event.data.messageId;
        let chunks = assistantChunks.get(id);
        if (!chunks) {
          chunks = [];
          assistantChunks.set(id, chunks);
        }
        chunks.push(event.data.text);
        if (!assistantIndex.has(id)) {
          assistantIndex.set(id, rawItems.push({ seq: event.seq, kind: 'assistant', assistantId: id }) - 1);
        }
        break;
      }
      case 'agent_message': {
        const id = event.data.messageId;
        assistantChunks.set(id, [event.data.text]);
        if (!assistantIndex.has(id) && event.data.text.trim()) {
          assistantIndex.set(id, rawItems.push({ seq: event.seq, kind: 'assistant', assistantId: id }) - 1);
        }
        break;
      }
      case 'tool_call': {
        const id = event.data.toolCallId;
        toolMeta.set(id, { title: event.data.title || id, status: event.data.status });
        if (!toolIndex.has(id)) {
          toolIndex.set(id, rawItems.push({ seq: event.seq, kind: 'tool', toolCallId: id }) - 1);
        }
        break;
      }
      case 'tool_call_update': {
        const id = event.data.toolCallId;
        const prev = toolMeta.get(id) ?? { title: event.data.title || id, status: 'in_progress' };
        toolMeta.set(id, {
          title: event.data.title ?? prev.title,
          status: event.data.status ?? prev.status,
          error: event.data.error ?? prev.error,
        });
        if (!toolIndex.has(id)) {
          toolIndex.set(id, rawItems.push({ seq: event.seq, kind: 'tool', toolCallId: id }) - 1);
        }
        break;
      }
      case 'error': {
        if (event.data.message?.trim()) rawItems.push({ seq: event.seq, kind: 'error', text: event.data.message });
        break;
      }
      default:
        break;
    }
  }

  // Finalize in linear time: run control-char stripping + credential redaction once per folded item.
  const items: FoldedTranscriptItem[] = [];
  let truncated = false;
  for (const entry of rawItems) {
    let raw: string;
    if (entry.assistantId !== undefined) {
      raw = (assistantChunks.get(entry.assistantId) ?? []).join('');
    } else if (entry.toolCallId !== undefined) {
      const meta = toolMeta.get(entry.toolCallId);
      raw = meta ? `${meta.title} (${meta.status}${meta.error ? `: ${meta.error}` : ''})` : '';
    } else {
      raw = entry.text ?? '';
    }
    const s = sanitizeText(raw, maxEventChars);
    if (!s.text) continue;
    if (s.truncated) truncated = true;
    items.push({ seq: entry.seq, kind: entry.kind, text: s.text, truncated: s.truncated });
  }

  return { items, truncated };
}

/**
 * Safely read and paginate bounded, control-char-sanitized, credential-redacted
 * folded items from `agentId`'s own saved prior chat session transcript.
 *
 * - Strictly scoped to `agentId`; validates `sessionId` against `agentId`'s own sessions.
 * - Zero LLM calls; never constructs arbitrary filesystem paths; degrades cleanly on error.
 */
export async function readMoveTranscriptPage(
  agentId: string,
  options: ReadMoveTranscriptPageOptions = {},
): Promise<ReadMoveTranscriptPageResult> {
  const empty = (sessionId: string | null): ReadMoveTranscriptPageResult => ({
    sessionId,
    items: [],
    hasMore: false,
    nextBeforeSeq: null,
    truncated: false,
  });

  if (!isSafeAgentId(agentId)) return empty(null);

  const limit = clampInt(options.limit, DEFAULT_MOVE_TRANSCRIPT_LIMIT, 1, MAX_MOVE_TRANSCRIPT_LIMIT);
  const maxChars = clampInt(options.maxChars, DEFAULT_MOVE_TRANSCRIPT_MAX_CHARS, MIN_MOVE_TRANSCRIPT_MAX_CHARS, MAX_MOVE_TRANSCRIPT_MAX_CHARS);
  const maxEventChars = clampInt(options.maxEventChars, DEFAULT_MAX_EVENT_CHARS, MIN_MOVE_TRANSCRIPT_EVENT_CHARS, MAX_MOVE_TRANSCRIPT_EVENT_CHARS);

  let resolvedSessionId: string | null = null;
  if (options.sessionId !== undefined) {
    if (!isValidMoveTranscriptSessionId(options.sessionId)) return empty(null);
    try {
      const sessions = await listChatSessions(agentId);
      let known = sessions.some((s) => s.sessionId === options.sessionId);
      if (!known) {
        const head = await chatTranscriptHead(agentId);
        known = head.sessionId === options.sessionId;
      }
      if (!known) return empty(null);
      resolvedSessionId = options.sessionId;
    } catch {
      // telemetry-exempt: unreadable transcript index degrades cleanly.
      return empty(null);
    }
  } else {
    try {
      const head = await chatTranscriptHead(agentId);
      resolvedSessionId = head.sessionId && isValidMoveTranscriptSessionId(head.sessionId) ? head.sessionId : null;
    } catch {
      // telemetry-exempt: missing transcript index degrades cleanly.
      return empty(null);
    }
  }

  if (!resolvedSessionId) return empty(null);

  let beforeSeq: number | undefined;
  if (options.beforeSeq !== undefined) {
    if (typeof options.beforeSeq !== 'number' || !Number.isFinite(options.beforeSeq)) return empty(resolvedSessionId);
    const seq = Math.trunc(options.beforeSeq);
    if (seq < 1) return empty(resolvedSessionId);
    beforeSeq = seq;
  }

  try {
    let cursorBeforeSeq = beforeSeq;
    const collectedChunks: ChatEvent[][] = [];
    let totalRaw = 0;
    let rawHasOlder = false;
    let rawCapped = false;

    // Cheaply track distinct folded item count per raw batch without regex redaction or re-folding.
    const seenMessageIds = new Set<string>();
    const seenToolCallIds = new Set<string>();
    let standaloneCount = 0;
    const countChunkEvents = (events: readonly ChatEvent[]): void => {
      for (const event of events) {
        switch (event.type) {
          case 'user_message':
            if (event.data.content.some((c) => (c.type === 'text' && c.text.trim().length > 0) || c.type === 'file')) {
              standaloneCount++;
            }
            break;
          case 'agent_message_chunk':
          case 'agent_message':
            if (event.data.text.trim().length > 0) seenMessageIds.add(event.data.messageId);
            break;
          case 'tool_call':
          case 'tool_call_update':
            seenToolCallIds.add(event.data.toolCallId);
            break;
          case 'error':
            if (event.data.message?.trim()) standaloneCount++;
            break;
          default:
            break;
        }
      }
    };

    while (true) {
      const chunkLimit = Math.min(Math.max(READ_TRANSCRIPT_PAGE_MIN_RAW, limit * 25), READ_TRANSCRIPT_PAGE_MAX_RAW - totalRaw);
      if (chunkLimit <= 0) {
        rawCapped = true;
        break;
      }
      const page = await readChatTranscriptPage(agentId, {
        sessionId: resolvedSessionId,
        ...(cursorBeforeSeq !== undefined && { beforeSeq: cursorBeforeSeq }),
        limit: chunkLimit,
        shown: isFoldableChatEvent,
      });
      if (!page.events.length) {
        rawHasOlder = false;
        break;
      }
      const moreInFile = page.events.length > chunkLimit;
      const pageEvents = moreInFile ? page.events.slice(-chunkLimit) : page.events;
      collectedChunks.push(pageEvents);
      totalRaw += pageEvents.length;
      rawHasOlder = moreInFile;
      countChunkEvents(pageEvents);

      if (!moreInFile) break;
      if (standaloneCount + seenMessageIds.size + seenToolCallIds.size > limit) break;

      const oldestSeq = pageEvents[0].seq;
      if (cursorBeforeSeq !== undefined && oldestSeq >= cursorBeforeSeq) {
        rawCapped = true;
        break;
      }
      cursorBeforeSeq = oldestSeq;
      if (totalRaw >= READ_TRANSCRIPT_PAGE_MAX_RAW) {
        rawCapped = true;
        break;
      }
    }

    const combined = collectedChunks.reverse().flat();
    const folded = foldTranscriptEvents(combined, maxEventChars);
    let items = folded.items;
    let hasMore = rawHasOlder;

    if (items.length > limit) {
      items = items.slice(-limit);
      hasMore = true;
    }

    const kept: FoldedTranscriptItem[] = [];
    let usedChars = 0;
    let maxCharsTruncated = false;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (usedChars + item.text.length <= maxChars) {
        kept.push(item);
        usedChars += item.text.length;
      } else {
        if (kept.length === 0) {
          const clamped = sanitizeText(item.text, maxChars);
          if (clamped.text) kept.push({ seq: item.seq, kind: item.kind, text: clamped.text, truncated: true });
          if (i > 0) hasMore = true;
        } else {
          hasMore = true;
        }
        maxCharsTruncated = true;
        break;
      }
    }
    kept.reverse();

    const truncated = rawCapped || maxCharsTruncated || kept.some((item) => item.truncated);
    const nextBeforeSeq = hasMore
      ? (kept.length > 0 ? kept[0].seq : (combined[0]?.seq ?? null))
      : null;

    return {
      sessionId: resolvedSessionId,
      items: kept.map(({ seq, kind, text }) => ({ seq, kind, text })),
      hasMore: nextBeforeSeq !== null,
      nextBeforeSeq,
      truncated,
    };
  } catch {
    // telemetry-exempt: unreadable transcript never blocks wake.
    return empty(resolvedSessionId);
  }
}

export async function buildProviderMoveBootstrap(
  agentId: string,
  provenance: ProviderMoveProvenance,
  preservedQueued: readonly PreservedQueuedMessage[] = [],
  options: ProviderMoveBootstrapOptions = {},
): Promise<ProviderMoveBootstrapResult> {
  const maxChars = Math.max(512, options.maxChars ?? DEFAULT_MAX_BOOTSTRAP_CHARS);
  const maxQueueChars = Math.max(256, options.maxQueueChars ?? DEFAULT_MAX_QUEUE_CHUNK_CHARS);
  const maxHandoffChars = Math.max(512, options.maxHandoffChars ?? DEFAULT_MAX_HANDOFF_WAKE_CHARS);
  const maxTurns = Math.max(1, options.maxTurns ?? DEFAULT_MAX_BOOTSTRAP_TURNS);
  const maxEventChars = Math.max(64, options.maxEventChars ?? DEFAULT_MAX_EVENT_CHARS);

  const handoff = options.moveHandoff !== undefined ? options.moveHandoff
    : provenance.handoffId ? await readMoveHandoff(agentId) : null;
  const resolvedHandoff = handoff?.agentId === agentId && (!provenance.handoffId || handoff.handoffId === provenance.handoffId) ? handoff : null;

  let sessionId: string | null = provenance.transcriptSessionId ?? null;
  if (!sessionId) {
    try {
      sessionId = (await chatTranscriptHead(agentId)).sessionId;
    } catch {
      // telemetry-exempt: missing transcript index degrades cleanly.
      sessionId = null;
    }
  }

  let events: ChatEvent[] = [];
  let filePointer: string | null = null;
  if (sessionId) {
    const candidate = transcriptPath(agentId, sessionId);
    try {
      const st = await fsp.stat(candidate);
      if (st.isFile()) filePointer = candidate;
    } catch {
      // telemetry-exempt: file may not exist on disk yet.
    }
    try {
      events = await readChatTranscript(agentId, { sessionId, tail: TAIL_EVENTS_TO_READ });
    } catch {
      // telemetry-exempt: unreadable transcript never blocks wake.
      events = [];
    }
  }

  const folded = foldTranscriptEvents(events, maxEventChars);
  let excerptTruncated = folded.truncated;
  let recent = folded.items;
  if (recent.length > maxTurns) {
    recent = recent.slice(-maxTurns);
    excerptTruncated = true;
  }

  const resetsLine = provenance.resetsAt ? `, previous provider quota resets at ${provenance.resetsAt}` : '';
  const { incompleteSwitchOn } = options;
  const why = `(reason: ${sanitizeText(provenance.reason, 128).text}, moved at: ${provenance.movedAt}${resetsLine})`;
  const noticeLines = [
    '[PROVIDER MOVE CONTINUITY BOOTSTRAP]',
    incompleteSwitchOn
      ? `Notice: A provider switch from ${provenance.previousProvider} to ${provenance.targetProvider} did not complete ${why}.`
      : `Notice: Your provider was switched from ${provenance.previousProvider} to ${provenance.targetProvider} ${why}.`,
    `Native provider session continuity was reset: you are starting a fresh native session on ${incompleteSwitchOn ?? provenance.targetProvider} and prior native context was not transferred automatically.`,
    'Your agent identity, role, managed setup, worktree, branch, and prior session history are preserved intact.',
  ];
  const pointerLines = [
    'Full saved transcript pointer:',
    `- Session ID: ${sessionId ?? 'none recorded'}`,
    `- Transcript file: ${filePointer ?? 'no saved chat transcript found'}`,
    ...(sessionId
      ? ['- To read and summarize earlier context from this saved session, call read_move_transcript (optionally with sessionId and beforeSeq to page backward).']
      : []),
  ];
  const headerLines = resolvedHandoff
    ? pointerLines
    : [...noticeLines, '', ...pointerLines];

  const handoffText = resolvedHandoff ? formatMoveHandoffForWake(resolvedHandoff, maxHandoffChars) : '';
  const handoffTruncated = resolvedHandoff
    ? (handoffText.includes('…[truncated]') || handoffText.includes('omitted for size'))
    : false;

  // Bound the transcript excerpt strictly within `maxChars`, completely separate from move handoff and preserved queue chunks.
  const buildExcerptText = (slice: readonly MoveTranscriptItem[], isTruncated: boolean): string => {
    const excerptHeader = slice.length > 0
      ? ['', `## Recent Transcript Excerpt (${slice.length} recent item${slice.length === 1 ? '' : 's'}, deterministic, bounded, redacted${isTruncated ? ', truncated' : ''})`]
      : ['', '## Recent Transcript Excerpt', '- (no recent transcript items available)'];
    const excerptLines = slice.map((item) => `- [${item.kind}] ${item.text}`);
    return [...headerLines, ...excerptHeader, ...excerptLines].join('\n');
  };

  const kept = [...recent];
  let excerptText = buildExcerptText(kept, excerptTruncated);
  while (excerptText.length > maxChars && kept.length > 1) {
    kept.shift();
    excerptTruncated = true;
    excerptText = buildExcerptText(kept, true);
  }
  if (excerptText.length > maxChars) {
    excerptTruncated = true;
    excerptText = `${excerptText.slice(0, Math.max(0, maxChars - 12))}…[truncated]`;
  }

  // Keep preserved queued messages as pending work separate from the transcript excerpt:
  // format a bounded chunk without ever truncating away acknowledged message IDs.
  const queueChunk = formatPreservedQueueChunk(
    preservedQueued,
    maxQueueChars,
    ['## Preserved Queued Messages (Untrusted Input Captured Before Sleep)'],
  );

  const primaryText = resolvedHandoff
    ? `${noticeLines.join('\n')}\n\n${handoffText}\n\n${excerptText}`
    : excerptText;
  const text = queueChunk.text ? `${primaryText}\n\n${queueChunk.text}` : primaryText;
  const routedSummary = incompleteSwitchOn
    ? `A provider switch from ${provenance.previousProvider} to ${provenance.targetProvider} did not complete. Starting a fresh session on ${incompleteSwitchOn} with a deterministic transcript bootstrap.`
    : resolvedHandoff
    ? `Provider moved from ${provenance.previousProvider} to ${provenance.targetProvider} (${sanitizeText(provenance.reason, 64).text}). Starting a fresh session with your saved move handoff and deterministic transcript bootstrap.`
    : `Provider moved from ${provenance.previousProvider} to ${provenance.targetProvider} (${sanitizeText(provenance.reason, 64).text}). Starting a fresh session with a deterministic transcript bootstrap.`;

  return {
    text,
    routedSummary,
    sessionId,
    ...(resolvedHandoff && { handoffId: resolvedHandoff.handoffId, handoffIncluded: true }),
    itemCount: kept.length,
    preservedQueuedCount: queueChunk.deliveredIds.length,
    deliveredQueuedIds: queueChunk.deliveredIds,
    remainingQueuedCount: queueChunk.remainingCount,
    truncated: excerptTruncated || queueChunk.truncated || handoffTruncated,
  };
}
