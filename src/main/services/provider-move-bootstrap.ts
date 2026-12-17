/**
 * Deterministic, token-free continuity bootstrap and owned private queued-message preservation
 * for Dispatcher-driven provider moves (#4765).
 *
 * - Never makes an LLM/model call.
 * - Strictly bounds transcript excerpts, queue chunks, turn count, and per-item length.
 * - Sanitizes control characters and redacts recognized credentials before persistence or delivery.
 * - Enforces trusted-root parent-chain verification, exclusive 0600 temp files with fsync + atomic
 *   rename, and descriptor dev/ino/nlink/uid verification on read and unlink.
 * - Never logs prompts, transcripts, or secrets.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { app } from 'electron';
import { MESSAGE_SOURCES, type ChatEvent, type MessageSource, type PreservedQueuedMessage } from '../../shared/chat';
import type { ProviderMoveProvenance } from '../../shared/types';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { chatTranscriptHead, chatTranscriptRoot, readChatTranscript, transcriptPath } from './agent-runtime/chat-transcript';
import {
  DEFAULT_MAX_HANDOFF_WAKE_CHARS,
  formatMoveHandoffForWake,
  readMoveHandoff,
  type ProviderMoveHandoff,
} from './provider-move-handoff';

export const DEFAULT_MAX_BOOTSTRAP_CHARS = 8_000;
export const DEFAULT_MAX_QUEUE_CHUNK_CHARS = 8_000;
export const DEFAULT_MAX_BOOTSTRAP_TURNS = 12;
export const DEFAULT_MAX_EVENT_CHARS = 800;
const TAIL_EVENTS_TO_READ = 250;
const MAX_PRESERVED_MESSAGE_CHARS = 1_000;
export const MAX_PRESERVED_FILE_BYTES = 32 * 1024;
const PRESERVED_QUEUE_FILENAME = 'preserved-queue.json';
// Every source, so none is rewritten to 'user' (a spoken message stays 'voice').
const VALID_SOURCES: ReadonlySet<string> = new Set(MESSAGE_SOURCES);

// eslint-disable-next-line no-control-regex -- Bootstrap transcript text must strip terminal escapes and nonprinting controls before redaction.
const ANSI_AND_CONTROL = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export interface ProviderMoveBootstrapOptions {
  maxChars?: number;
  maxQueueChars?: number;
  maxHandoffChars?: number;
  maxTurns?: number;
  maxEventChars?: number;
  moveHandoff?: ProviderMoveHandoff | null;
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

function isOwnedByCurrentUser(st: fs.BigIntStats): boolean {
  if (typeof process.getuid !== 'function') return true;
  return st.uid === BigInt(process.getuid());
}

function sameInode(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function assertOwnedRegularFile(lst: fs.BigIntStats, fst: fs.BigIntStats): void {
  if (!lst.isFile() || lst.isSymbolicLink() || !fst.isFile()) {
    throw new Error('Refusing non-regular preserved queue file');
  }
  if (!sameInode(lst, fst)) {
    throw new Error('Preserved queue file identity changed during check');
  }
  if (lst.nlink !== 1n || fst.nlink !== 1n) {
    throw new Error('Refusing hard-linked preserved queue file');
  }
  if (!isOwnedByCurrentUser(lst) || !isOwnedByCurrentUser(fst)) {
    throw new Error('Refusing preserved queue file not owned by current user');
  }
}

interface VerifiedDirChain {
  dir: string;
  entries: Array<{ path: string; stat: fs.BigIntStats }>;
}

function chainSegmentsForAgent(agentId: string): { userData: string; segments: string[] } | null {
  if (!isSafeAgentId(agentId)) return null;
  const userData = path.resolve(app.getPath('userData'));
  const transcriptRoot = path.resolve(chatTranscriptRoot());
  const rel = path.relative(userData, transcriptRoot);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const rootParts = rel ? rel.split(path.sep).filter(Boolean) : [];
  return { userData, segments: [...rootParts, segment(agentId)] };
}

async function verifyOwnedDirChain(agentId: string, createMissing: boolean): Promise<VerifiedDirChain | null> {
  const spec = chainSegmentsForAgent(agentId);
  if (!spec) {
    if (createMissing) throw new Error('Unsafe agent ID or transcript root');
    return null;
  }

  let trustedRoot: string;
  try {
    trustedRoot = await fsp.realpath(spec.userData);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && createMissing) {
      await fsp.mkdir(spec.userData, { recursive: true, mode: 0o700 });
      trustedRoot = await fsp.realpath(spec.userData);
    } else if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    } else {
      throw err;
    }
  }

  const rootStat = await fsp.lstat(trustedRoot, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !isOwnedByCurrentUser(rootStat)) {
    if (createMissing) throw new Error('Refusing unsafe userData directory');
    return null;
  }

  const entries: Array<{ path: string; stat: fs.BigIntStats }> = [{ path: trustedRoot, stat: rootStat }];
  let current = trustedRoot;
  for (const part of spec.segments) {
    current = path.join(current, part);
    let st: fs.BigIntStats;
    try {
      st = await fsp.lstat(current, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (!createMissing) return null;
        try {
          await fsp.mkdir(current, { mode: 0o700 });
        } catch (mkdirErr) {
          if ((mkdirErr as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirErr;
        }
        st = await fsp.lstat(current, { bigint: true });
      } else {
        throw err;
      }
    }
    if (!st.isDirectory() || st.isSymbolicLink() || !isOwnedByCurrentUser(st)) {
      if (createMissing) throw new Error('Refusing symlinked or unsafe parent directory');
      return null;
    }
    entries.push({ path: current, stat: st });
  }

  if (await fsp.realpath(current) !== current) {
    if (createMissing) throw new Error('Refusing redirected agent transcript directory');
    return null;
  }

  return { dir: current, entries };
}

async function assertDirChainUnchanged(chain: VerifiedDirChain): Promise<void> {
  for (const entry of chain.entries) {
    const st = await fsp.lstat(entry.path, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink() || !isOwnedByCurrentUser(st) || !sameInode(st, entry.stat)) {
      throw new Error('Parent directory chain changed during preserved queue operation');
    }
  }
}

async function syncDirectoryBestEffort(dir: string, expectedStat: fs.BigIntStats): Promise<void> {
  if (process.platform === 'win32') return;
  let dirHandle: fsp.FileHandle | undefined;
  try {
    dirHandle = await fsp.open(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    const st = await dirHandle.stat({ bigint: true });
    if (sameInode(st, expectedStat)) await dirHandle.sync();
  } catch {
    // telemetry-exempt: directory fsync is best-effort on filesystems that disallow it.
  } finally {
    await dirHandle?.close().catch((): void => undefined);
  }
}

export async function savePreservedQueue(agentId: string, messages: readonly PreservedQueuedMessage[]): Promise<number> {
  if (!messages.length) return 0;
  const bounded: PreservedQueuedMessage[] = [];
  for (const item of messages) {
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

  const chain = await verifyOwnedDirChain(agentId, true);
  if (!chain) throw new Error('Could not verify owned directory for preserved queue');

  const file = path.join(chain.dir, PRESERVED_QUEUE_FILENAME);
  // Refuse overwriting an existing symlink, hard link, non-regular file, or foreign-owned file.
  try {
    const existing = await fsp.lstat(file, { bigint: true });
    if (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1n || !isOwnedByCurrentUser(existing)) {
      throw new Error('Refusing unsafe existing preserved queue destination');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const tmp = path.join(chain.dir, `${PRESERVED_QUEUE_FILENAME}.${process.pid}.${crypto.randomBytes(12).toString('hex')}.tmp`);
  let handle: fsp.FileHandle | undefined;
  let tmpStat: fs.BigIntStats | undefined;
  let renamed = false;
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    handle = await fsp.open(tmp, flags, 0o600);
    tmpStat = await handle.stat({ bigint: true });
    if (!tmpStat.isFile() || tmpStat.nlink !== 1n || !isOwnedByCurrentUser(tmpStat)) {
      throw new Error('Refusing unexpected temp file descriptor');
    }
    if (process.platform !== 'win32') await handle.chmod(0o600);
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
    await assertDirChainUnchanged(chain);
    const tmpLinkStat = await fsp.lstat(tmp, { bigint: true });
    assertOwnedRegularFile(tmpLinkStat, tmpStat);
    await handle.close();
    handle = undefined;

    await fsp.rename(tmp, file);
    renamed = true;
    await syncDirectoryBestEffort(chain.dir, chain.entries[chain.entries.length - 1].stat);
    return bounded.length;
  } finally {
    if (handle) await handle.close().catch((): void => undefined);
    if (!renamed && tmpStat) {
      try {
        const cur = await fsp.lstat(tmp, { bigint: true });
        if (cur.isFile() && !cur.isSymbolicLink() && cur.nlink === 1n && sameInode(cur, tmpStat)) {
          await fsp.unlink(tmp);
        }
      } catch {
        // telemetry-exempt: temp cleanup best-effort.
      }
    }
  }
}

export async function readPreservedQueue(agentId: string): Promise<PreservedQueuedMessage[]> {
  let handle: fsp.FileHandle | undefined;
  try {
    const chain = await verifyOwnedDirChain(agentId, false);
    if (!chain) return [];
    const file = path.join(chain.dir, PRESERVED_QUEUE_FILENAME);
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    handle = await fsp.open(file, flags);
    const [lst, fst] = await Promise.all([
      fsp.lstat(file, { bigint: true }),
      handle.stat({ bigint: true }),
    ]);
    assertOwnedRegularFile(lst, fst);
    await assertDirChainUnchanged(chain);
    if (fst.size > BigInt(MAX_PRESERVED_FILE_BYTES)) return [];
    const parsed = JSON.parse(await handle.readFile('utf8')) as { version?: unknown; messages?: unknown };
    if (parsed?.version !== 1 || !Array.isArray(parsed.messages)) return [];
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
  } catch {
    // telemetry-exempt: missing, unreadable, or unsafe preserved queue degrades cleanly to empty.
    return [];
  } finally {
    await handle?.close().catch((): void => undefined);
  }
}

export async function clearPreservedQueue(agentId: string): Promise<void> {
  let handle: fsp.FileHandle | undefined;
  try {
    const chain = await verifyOwnedDirChain(agentId, false);
    if (!chain) return;
    const file = path.join(chain.dir, PRESERVED_QUEUE_FILENAME);
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    handle = await fsp.open(file, flags);
    const [lst, fst] = await Promise.all([
      fsp.lstat(file, { bigint: true }),
      handle.stat({ bigint: true }),
    ]);
    assertOwnedRegularFile(lst, fst);
    await assertDirChainUnchanged(chain);
    await handle.close();
    handle = undefined;

    const preUnlink = await fsp.lstat(file, { bigint: true });
    assertOwnedRegularFile(preUnlink, fst);
    await assertDirChainUnchanged(chain);
    await fsp.unlink(file);
    await syncDirectoryBestEffort(chain.dir, chain.entries[chain.entries.length - 1].stat);
  } catch {
    // telemetry-exempt: already removed, missing, or refused as unsafe.
  } finally {
    await handle?.close().catch((): void => undefined);
  }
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

export function formatPreservedQueuePrompt(messages: readonly PreservedQueuedMessage[], maxChars = DEFAULT_MAX_QUEUE_CHUNK_CHARS): string {
  return formatPreservedQueueChunk(messages, maxChars).text;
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
  const maxQueueChars = Math.max(256, options.maxQueueChars ?? DEFAULT_MAX_QUEUE_CHUNK_CHARS);
  const maxHandoffChars = Math.max(512, options.maxHandoffChars ?? DEFAULT_MAX_HANDOFF_WAKE_CHARS);
  const maxTurns = Math.max(1, options.maxTurns ?? DEFAULT_MAX_BOOTSTRAP_TURNS);
  const maxEventChars = Math.max(64, options.maxEventChars ?? DEFAULT_MAX_EVENT_CHARS);

  let resolvedHandoff: ProviderMoveHandoff | null = null;
  if (options.moveHandoff !== undefined) {
    if (
      options.moveHandoff
      && options.moveHandoff.agentId === agentId
      && (!provenance.handoffId || options.moveHandoff.handoffId === provenance.handoffId)
    ) {
      resolvedHandoff = options.moveHandoff;
    }
  } else if (provenance.handoffId) {
    const onDisk = await readMoveHandoff(agentId);
    if (onDisk && onDisk.handoffId === provenance.handoffId) {
      resolvedHandoff = onDisk;
    }
  }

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
  const noticeLines = [
    '[PROVIDER MOVE CONTINUITY BOOTSTRAP]',
    `Notice: Your provider was switched from ${provenance.previousProvider} to ${provenance.targetProvider} (reason: ${sanitizeText(provenance.reason, 128).text}, moved at: ${provenance.movedAt}${resetsLine}).`,
    `Native provider session continuity was reset: you are starting a fresh native session on ${provenance.targetProvider} and prior native context was not transferred automatically.`,
    'Your agent identity, role, managed setup, worktree, branch, and prior session history are preserved intact.',
  ];
  const pointerLines = [
    'Full saved transcript pointer:',
    `- Session ID: ${sessionId ?? 'none recorded'}`,
    `- Transcript file: ${filePointer ?? 'no saved chat transcript found'}`,
  ];
  const headerLines = resolvedHandoff
    ? pointerLines
    : [...noticeLines, '', ...pointerLines];

  const handoffText = resolvedHandoff ? formatMoveHandoffForWake(resolvedHandoff, maxHandoffChars) : '';
  const handoffTruncated = resolvedHandoff
    ? (handoffText.includes('…[truncated]') || handoffText.includes('omitted for size'))
    : false;

  // Bound the transcript excerpt strictly within `maxChars`, completely separate from move handoff and preserved queue chunks.
  const buildExcerptText = (slice: readonly FoldedItem[], isTruncated: boolean): string => {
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
  const queueChunk = preservedQueued.length > 0
    ? formatPreservedQueueChunk(
        preservedQueued,
        maxQueueChars,
        ['## Preserved Queued Messages (Untrusted Input Captured Before Sleep)'],
      )
    : { text: '', deliveredIds: [], remainingCount: 0, truncated: false };

  const primaryText = resolvedHandoff
    ? `${noticeLines.join('\n')}\n\n${handoffText}\n\n${excerptText}`
    : excerptText;
  const text = queueChunk.text ? `${primaryText}\n\n${queueChunk.text}` : primaryText;
  const routedSummary = resolvedHandoff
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
