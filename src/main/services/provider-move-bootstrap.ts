/**
 * Deterministic, token-free continuity bootstrap and private queued-message preservation
 * for Dispatcher-driven provider moves (#4765).
 *
 * - Never makes an LLM/model call.
 * - Strictly bounds output size, turn count, and per-item length.
 * - Sanitizes control characters and redacts recognized credentials before persistence or delivery.
 * - Never logs prompts, transcripts, or secrets.
 */
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { ChatEvent, MessageSource, PreservedQueuedMessage } from '../../shared/chat';
import type { ProviderMoveProvenance } from '../../shared/types';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { chatTranscriptHead, chatTranscriptRoot, readChatTranscript, transcriptPath } from './agent-runtime/chat-transcript';

export const DEFAULT_MAX_BOOTSTRAP_CHARS = 8_000;
export const DEFAULT_MAX_BOOTSTRAP_TURNS = 12;
export const DEFAULT_MAX_EVENT_CHARS = 800;
const TAIL_EVENTS_TO_READ = 250;
const MAX_PRESERVED_MESSAGES = 20;
const MAX_PRESERVED_MESSAGE_CHARS = 1_000;
const MAX_PRESERVED_FILE_BYTES = 32 * 1024;
const VALID_SOURCES: ReadonlySet<string> = new Set(['user', 'mission', 'mcp', 'shoulder_tap', 'group_project', 'annex', 'system', 'action']);

// eslint-disable-next-line no-control-regex
const ANSI_AND_CONTROL = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export interface ProviderMoveBootstrapOptions {
  maxChars?: number;
  maxTurns?: number;
  maxEventChars?: number;
}

export interface ProviderMoveBootstrapResult {
  text: string;
  routedSummary: string;
  sessionId: string | null;
  itemCount: number;
  preservedQueuedCount: number;
  truncated: boolean;
}

function sanitizeText(raw: string, maxChars: number): { text: string; truncated: boolean } {
  const cleaned = redactSecretValues(raw.replace(ANSI_AND_CONTROL, '')).trim();
  if (cleaned.length <= maxChars) return { text: cleaned, truncated: false };
  const cut = Math.max(0, maxChars - 12);
  return { text: `${cleaned.slice(0, cut)}…[truncated]`, truncated: true };
}

function isSafeAgentId(agentId: string): boolean {
  return !!agentId && agentId !== '.' && agentId !== '..' && !/[\\/\0]/.test(agentId);
}

function segment(id: string): string {
  return encodeURIComponent(id).replace(/\./g, '%2E');
}

function preservedQueuePath(agentId: string): string | null {
  if (!isSafeAgentId(agentId)) return null;
  const root = path.resolve(chatTranscriptRoot());
  const dir = path.resolve(root, segment(agentId));
  if (path.dirname(dir) !== root) return null;
  return path.join(dir, 'preserved-queue.json');
}

async function assertNotSymlink(target: string): Promise<void> {
  try {
    const st = await fsp.lstat(target);
    if (st.isSymbolicLink()) throw new Error('Refusing symlink in transcript directory');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
}

export async function savePreservedQueue(agentId: string, messages: readonly PreservedQueuedMessage[]): Promise<number> {
  const file = preservedQueuePath(agentId);
  if (!file || !messages.length) return 0;
  const bounded: PreservedQueuedMessage[] = [];
  for (const item of messages.slice(-MAX_PRESERVED_MESSAGES)) {
    const clean = sanitizeText(item.text, MAX_PRESERVED_MESSAGE_CHARS).text;
    if (!clean) continue;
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
    payload = JSON.stringify({ version: 1, messages: bounded });
  }
  if (!bounded.length) return 0;
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await assertNotSymlink(dir);
  await assertNotSymlink(file);
  const tmp = `${file}.tmp`;
  await assertNotSymlink(tmp);
  await fsp.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
  await fsp.rename(tmp, file);
  return bounded.length;
}

export async function readPreservedQueue(agentId: string): Promise<PreservedQueuedMessage[]> {
  const file = preservedQueuePath(agentId);
  if (!file) return [];
  try {
    const st = await fsp.lstat(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_PRESERVED_FILE_BYTES) return [];
    const parsed = JSON.parse(await fsp.readFile(file, 'utf8')) as { version?: unknown; messages?: unknown };
    if (parsed?.version !== 1 || !Array.isArray(parsed.messages)) return [];
    const out: PreservedQueuedMessage[] = [];
    for (const raw of parsed.messages.slice(0, MAX_PRESERVED_MESSAGES)) {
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
  } catch {
    // telemetry-exempt: missing or unreadable preserved queue degrades cleanly to empty.
    return [];
  }
}

export async function clearPreservedQueue(agentId: string): Promise<void> {
  const file = preservedQueuePath(agentId);
  if (!file) return;
  try {
    const st = await fsp.lstat(file);
    if (st.isFile() && !st.isSymbolicLink()) await fsp.rm(file, { force: true });
  } catch {
    // telemetry-exempt: already removed or inaccessible.
  }
}

export function formatPreservedQueuePrompt(messages: readonly PreservedQueuedMessage[], maxChars = DEFAULT_MAX_BOOTSTRAP_CHARS): string {
  const lines = [
    '[PRESERVED QUEUED MESSAGES]',
    'The following messages were queued before the previous session stopped and were preserved for this wake:',
  ];
  for (const item of messages.slice(0, MAX_PRESERVED_MESSAGES)) {
    const clean = sanitizeText(item.text, MAX_PRESERVED_MESSAGE_CHARS).text;
    if (!clean) continue;
    lines.push(`- [${item.source}] ${clean}`);
  }
  const combined = lines.join('\n');
  return combined.length <= maxChars ? combined : `${combined.slice(0, Math.max(0, maxChars - 12))}…[truncated]`;
}

interface FoldedItem {
  kind: 'user' | 'assistant' | 'tool' | 'error';
  text: string;
}

function foldTranscriptEvents(events: readonly ChatEvent[], maxEventChars: number): { items: FoldedItem[]; truncated: boolean } {
  const items: FoldedItem[] = [];
  const assistantIndex = new Map<string, number>();
  const assistantBuffers = new Map<string, string>();
  const toolIndex = new Map<string, number>();
  const toolMeta = new Map<string, { title: string; status: string; error?: string }>();
  let truncated = false;

  const pushSanitized = (kind: FoldedItem['kind'], raw: string): number => {
    const s = sanitizeText(raw, maxEventChars);
    if (s.truncated) truncated = true;
    items.push({ kind, text: s.text });
    return items.length - 1;
  };

  for (const event of events) {
    switch (event.type) {
      case 'user_message': {
        const raw = event.data.content
          .map((c) => (c.type === 'text' ? c.text : c.type === 'file' ? `[file: ${c.name || c.path}]` : ''))
          .filter(Boolean)
          .join('\n');
        if (raw.trim()) pushSanitized('user', raw);
        break;
      }
      case 'agent_message_chunk': {
        const id = event.data.messageId;
        const next = (assistantBuffers.get(id) ?? '') + event.data.text;
        assistantBuffers.set(id, next);
        const s = sanitizeText(next, maxEventChars);
        if (s.truncated) truncated = true;
        const idx = assistantIndex.get(id);
        if (idx !== undefined) items[idx] = { kind: 'assistant', text: s.text };
        else assistantIndex.set(id, pushSanitized('assistant', next));
        break;
      }
      case 'agent_message': {
        const id = event.data.messageId;
        assistantBuffers.set(id, event.data.text);
        const s = sanitizeText(event.data.text, maxEventChars);
        if (s.truncated) truncated = true;
        const idx = assistantIndex.get(id);
        if (idx !== undefined) items[idx] = { kind: 'assistant', text: s.text };
        else if (s.text) assistantIndex.set(id, pushSanitized('assistant', event.data.text));
        break;
      }
      case 'tool_call': {
        const id = event.data.toolCallId;
        const meta = { title: event.data.title || id, status: event.data.status };
        toolMeta.set(id, meta);
        toolIndex.set(id, pushSanitized('tool', `${meta.title} (${meta.status})`));
        break;
      }
      case 'tool_call_update': {
        const id = event.data.toolCallId;
        const prev = toolMeta.get(id) ?? { title: event.data.title || id, status: 'in_progress' };
        const meta = {
          title: event.data.title ?? prev.title,
          status: event.data.status ?? prev.status,
          error: event.data.error ?? prev.error,
        };
        toolMeta.set(id, meta);
        const line = `${meta.title} (${meta.status}${meta.error ? `: ${meta.error}` : ''})`;
        const s = sanitizeText(line, maxEventChars);
        if (s.truncated) truncated = true;
        const idx = toolIndex.get(id);
        if (idx !== undefined) items[idx] = { kind: 'tool', text: s.text };
        else toolIndex.set(id, pushSanitized('tool', line));
        break;
      }
      case 'error': {
        if (event.data.message?.trim()) pushSanitized('error', event.data.message);
        break;
      }
      default:
        break;
    }
  }

  return { items: items.filter((item) => item.text.length > 0), truncated };
}

export async function buildProviderMoveBootstrap(
  agentId: string,
  provenance: ProviderMoveProvenance,
  preservedQueued: readonly PreservedQueuedMessage[] = [],
  options: ProviderMoveBootstrapOptions = {},
): Promise<ProviderMoveBootstrapResult> {
  const maxChars = Math.max(512, options.maxChars ?? DEFAULT_MAX_BOOTSTRAP_CHARS);
  const maxTurns = Math.max(1, options.maxTurns ?? DEFAULT_MAX_BOOTSTRAP_TURNS);
  const maxEventChars = Math.max(64, options.maxEventChars ?? DEFAULT_MAX_EVENT_CHARS);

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
  let truncated = folded.truncated;
  let recent = folded.items;
  if (recent.length > maxTurns) {
    recent = recent.slice(-maxTurns);
    truncated = true;
  }

  const resetsLine = provenance.resetsAt ? `, previous provider quota resets at ${provenance.resetsAt}` : '';
  const headerLines = [
    '[PROVIDER MOVE CONTINUITY BOOTSTRAP]',
    `Notice: Your provider was switched from ${provenance.previousProvider} to ${provenance.targetProvider} (reason: ${sanitizeText(provenance.reason, 128).text}, moved at: ${provenance.movedAt}${resetsLine}).`,
    `Native provider session continuity was reset: you are starting a fresh native session on ${provenance.targetProvider} and prior native context was not transferred automatically.`,
    'Your agent identity, role, managed setup, worktree, branch, and prior session history are preserved intact.',
    '',
    'Full saved transcript pointer:',
    `- Session ID: ${sessionId ?? 'none recorded'}`,
    `- Transcript file: ${filePointer ?? 'no saved chat transcript found'}`,
  ];

  const queueLines: string[] = [];
  let preservedQueuedCount = 0;
  if (preservedQueued.length > 0) {
    queueLines.push('', '## Preserved Queued Messages (Untrusted Input Captured Before Sleep)');
    for (const item of preservedQueued.slice(0, MAX_PRESERVED_MESSAGES)) {
      const clean = sanitizeText(item.text, Math.min(maxEventChars, MAX_PRESERVED_MESSAGE_CHARS));
      if (clean.truncated) truncated = true;
      if (!clean.text) continue;
      queueLines.push(`- [${item.source}] ${clean.text}`);
      preservedQueuedCount++;
    }
  }

  const buildText = (slice: readonly FoldedItem[], isTruncated: boolean): string => {
    const excerptHeader = slice.length > 0
      ? ['', `## Recent Transcript Excerpt (${slice.length} recent item${slice.length === 1 ? '' : 's'}, deterministic, bounded, redacted${isTruncated ? ', truncated' : ''})`]
      : ['', '## Recent Transcript Excerpt', '- (no recent transcript items available)'];
    const excerptLines = slice.map((item) => `- [${item.kind}] ${item.text}`);
    return [...headerLines, ...excerptHeader, ...excerptLines, ...queueLines].join('\n');
  };

  const kept = [...recent];
  let text = buildText(kept, truncated);
  while (text.length > maxChars && kept.length > 1) {
    kept.shift();
    truncated = true;
    text = buildText(kept, true);
  }
  if (text.length > maxChars) {
    truncated = true;
    text = `${text.slice(0, Math.max(0, maxChars - 12))}…[truncated]`;
  }

  const routedSummary = `Provider moved from ${provenance.previousProvider} to ${provenance.targetProvider} (${sanitizeText(provenance.reason, 64).text}). Starting a fresh session with a deterministic transcript bootstrap.`;

  return {
    text,
    routedSummary,
    sessionId,
    itemCount: kept.length,
    preservedQueuedCount,
    truncated,
  };
}
