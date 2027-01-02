/** Session transcripts and a small per-agent index. Legacy agent logs are kept after migration, while the agent exists. */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { replaceFile } from '../../util/atomic-file';
import { orIfMissing } from '../../util/missing-file';
import { readAt, withOpenFile, writeDurable } from '../../util/open-file';
import { randomUUID } from 'crypto';
import { app } from 'electron';
import { appLog } from '../log-service';
import { noteDeleteReviewProgress } from '../delete-review-guard';
import { logFailure } from '../log-failure';
import { isChatEvent, isHumanArtifactPart, messageDisplay, type ChatEvent, type ChatSessionSummary } from '../../../shared/chat';
import type { RuntimeTranscriptPage, RuntimeTranscriptPageOptions } from '../../../shared/chat/runtime';
import { SESSION_FOLD_TYPES, chatSessionFold, cloneChatSessionFold, foldChatSession, type ChatSessionFold } from '../../../shared/chat/session-folds';

/** The folder holding every agent's transcript folder. */
export function chatTranscriptRoot(): string {
  return path.join(app.getPath('userData'), 'agent-logs', 'chat');
}
function segment(id: string): string {
  return encodeURIComponent(id).replace(/\./g, '%2E');
}
function sessionDir(agentId: string): string {
  return path.join(chatTranscriptRoot(), segment(agentId));
}
/**
 * The agent's rich-content media folder, inside its transcript folder. Only
 * written once that folder exists (the transcript created it), so media can't
 * make an unmigrated legacy log look migrated.
 */
export function agentMediaDir(agentId: string): string {
  return path.join(sessionDir(agentId), 'media');
}
/** Without a session id, returns the legacy path (read-only after migration). */
export function transcriptPath(agentId: string, sessionId?: string): string {
  return sessionId === undefined
    ? path.join(chatTranscriptRoot(), `${agentId.replace(/[^A-Za-z0-9._-]/g, '_')}.jsonl`)
    : path.join(sessionDir(agentId), `${segment(sessionId)}.jsonl`);
}
interface SessionEntry extends ChatSessionSummary { bytes: number; lastStartedAt?: number }
interface SessionIndex {
  version: 1;
  currentSessionId: string | null;
  sessions: SessionEntry[];
  /**
   * Size of the legacy log already split into session files. If the log grows
   * later (an older build appended to it), the new part is imported on load.
   */
  legacyBytes?: number;
}
interface PendingDeltaWrites {
  file: string;
  entry: SessionEntry;
  chunks: string[];
  bytes: number;
  timer?: ReturnType<typeof setTimeout>;
}
interface AgentState {
  agentId: string;
  index: SessionIndex;
  /** Sizes of files this process has checked or written. Each ends with a line break. */
  sizes: Map<string, number>;
  /** The index has changes not yet saved. After a crash, the repair pass rebuilds them. */
  dirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** Buffered streaming delta lines awaiting a batched append. */
  pendingWrites?: PendingDeltaWrites;
}

/** An index change waits this long before it is saved, so a burst of appends shares one write. */
const INDEX_SAVE_DELAY_MS = 1_000;
/** Streaming text/thought deltas buffer briefly to coalesce per-token disk syscalls. */
const STREAMING_DELTA_TYPES = new Set<ChatEvent['type']>(['agent_message_chunk', 'agent_thought_chunk']);
const DELTA_FLUSH_DELAY_MS = 50;
const DELTA_FLUSH_MAX_BYTES = 64 * 1024;
/** After a failed migration or index load, appends skip retrying it for this long. */
const MIGRATION_RETRY_MS = 10_000;

const chains = new Map<string, Promise<unknown>>();
const states = new Map<string, AgentState>();
const migrationRetryAt = new Map<string, number>();
/** Folders removed with their deleted agent. A late write or read must not bring one back. */
const removedDirs = new Set<string>();
let stagingCleanup: Promise<void> | undefined;

/** Run once at startup, before any migration can create a new staging folder. */
export function cleanupTranscriptStaging(): Promise<void> {
  return stagingCleanup ??= (async () => {
    try {
      const entries = await fsp.readdir(chatTranscriptRoot(), { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && /\.migrating-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entry.name)) {
          await fsp.rm(path.join(chatTranscriptRoot(), entry.name), { recursive: true, force: true });
        }
      }
    } catch (error) {
      // telemetry-exempt: best-effort startup cleanup; failures are logged locally.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        appLog('core:chat', 'warn', 'Could not clean up chat migration staging folders', { meta: { error: String(error) } });
      }
    }
  })();
}

function selectCurrent(index: SessionIndex): void {
  // An old session can finish after its replacement starts. Only a start (or
  // the first known event when no start marker exists) establishes recency.
  index.currentSessionId = [...index.sessions].reverse().sort((a, b) =>
    (b.lastStartedAt ?? b.startedAt) - (a.lastStartedAt ?? a.startedAt))[0]?.sessionId ?? null;
}

/** Reads, migration and appends share the lock, including writes to the index. */
function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).catch((): void => undefined).then(work);
  chains.set(key, next);
  void next.finally(() => { if (chains.get(key) === next) chains.delete(key); }).catch((): void => undefined);
  return next;
}
/** Waits for the agent's queued work and saves any pending index change. */
export async function flushTranscript(agentId: string): Promise<void> {
  const dir = sessionDir(agentId);
  const state = states.get(dir);
  if (state?.timer) { clearTimeout(state.timer); state.timer = undefined; }
  if (state?.pendingWrites?.timer) { clearTimeout(state.pendingWrites.timer); state.pendingWrites.timer = undefined; }
  await serialized(dir, async () => {
    const current = states.get(dir);
    if (current?.pendingWrites) await flushPendingWrites(current);
    const latest = states.get(dir);
    if (latest) await saveDirtyIndex(latest);
  });
}
function parseEvent(line: string): ChatEvent | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isChatEvent(value) ? value : undefined;
  } catch {
    // telemetry-exempt: recover valid events around crash-torn or foreign lines.
    return undefined;
  }
}

function parseEvents(raw: string): ChatEvent[] {
  const events: ChatEvent[] = [];
  for (const line of raw.split('\n')) {
    const event = parseEvent(line);
    if (event) events.push(event);
  }
  return events;
}
const readText = (file: string): Promise<string> => orIfMissing(fsp.readFile(file, 'utf-8'), '');
const readBytes = (file: string): Promise<Buffer> => orIfMissing<Buffer>(fsp.readFile(file), Buffer.alloc(0));
const isEnoent = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
async function pathExists(target: string): Promise<boolean> {
  try {
    await fsp.access(target);
    return true;
  } catch {
    // telemetry-exempt: async existence probe matching fs.existsSync without blocking the event loop.
    return false;
  }
}
/** `work` on an open session file, or `missing` when there is none. */
const readingFile = <T>(file: string, missing: T, work: (handle: fsp.FileHandle) => Promise<T>): Promise<T> =>
  orIfMissing(withOpenFile(file, 'r', work), missing);
async function saveIndex(dir: string, index: SessionIndex): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
  await replaceFile(path.join(dir, 'index.json'), JSON.stringify(index), undefined);
}
/** Flushes a directory's entries to disk. POSIX only: Windows can't open a directory to sync it. */
export async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  try {
    await withOpenFile(dir, 'r', (handle) => handle.sync());
  } catch (error) {
    // telemetry-exempt: some filesystems reject directory sync; the file contents are already synced.
    appLog('core:chat', 'debug', 'Could not sync chat transcript folder', { meta: { dir, error: String(error) } });
  }
}
/** Size of a file and the separator needed before appending, so a crash-torn last line stays separate. */
async function lineEnd(file: string): Promise<{ size: number | undefined; prefix: string }> {
  try {
    return await withOpenFile(file, 'r', async (handle) => {
      const { size } = await handle.stat();
      if (!size) return { size, prefix: '' };
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, size - 1);
      return { size, prefix: last[0] === 10 ? '' : '\n' };
    });
  } catch (error) {
    // telemetry-exempt: writing can still succeed when reading is denied.
    // Separate a possibly torn line without requiring access to read it.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { size: 0, prefix: '' };
    return { size: undefined, prefix: '\n' };
  }
}
/**
 * Appends whole lines. A file's end is checked the first time this process
 * writes it; after that its size is tracked, so an append is a single write.
 * Returns the new size, if known.
 */
async function appendLines(file: string, text: string, sizes?: Map<string, number>): Promise<number | undefined> {
  let size = sizes?.get(file);
  let prefix = '';
  if (size === undefined) {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    ({ size, prefix } = await lineEnd(file));
  }
  const data = prefix + text;
  try {
    await fsp.appendFile(file, data, 'utf-8');
  } catch (error) {
    // A partial write leaves the end unknown; check it again next time.
    sizes?.delete(file);
    throw error;
  }
  if (size === undefined) return undefined;
  const next = size + Buffer.byteLength(data);
  sizes?.set(file, next);
  return next;
}
/** Rows are only appended. Consecutive events can keep using the first matching row. */
function record(index: SessionIndex, event: ChatEvent, previous?: SessionEntry): SessionEntry {
  let entry = previous?.sessionId === event.sessionId ? previous : index.sessions.find((s) => s.sessionId === event.sessionId);
  if (!entry) {
    entry = { sessionId: event.sessionId, startedAt: event.ts, lastActiveAt: event.ts, lastSeq: 0, bytes: 0 };
    index.sessions.push(entry);
  }
  entry.lastSeq = Math.max(entry.lastSeq, event.seq);
  entry.lastActiveAt = Math.max(entry.lastActiveAt, event.ts);
  if (event.type === 'session_started') {
    entry.lastStartedAt = Math.max(entry.lastStartedAt ?? 0, event.ts);
    entry.driver = event.data.driver;
    entry.provider = event.data.provider;
    delete entry.endedAt;
  }
  if ((event.type === 'session_started' || event.type === 'session_info') && event.data.nativeSessionId) {
    entry.nativeSessionId = event.data.nativeSessionId;
  }
  if (event.type === 'session_ended') entry.endedAt = event.ts;
  if (event.type === 'user_message' && !entry.title) {
    // The history list shows this: the message, not its routing text.
    const text = event.data.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ');
    const display = messageDisplay({ source: event.data.source, text, routed: event.data.routed });
    const title = display.from === 'you' ? display.text : (display.parts.find(isHumanArtifactPart) ?? display.parts[0]).text;
    entry.title = title.slice(0, 120);
  }
  return entry;
}
/** A live reader can see each append. Bulk imports and repairs select once at the end. */
function recordAppend(state: AgentState, event: ChatEvent): SessionEntry {
  const { index } = state;
  const count = index.sessions.length;
  const entry = record(index, event, state.pendingWrites?.entry);
  // Only a new row or a start marker can change startedAt / lastStartedAt.
  if (index.sessions.length !== count || event.type === 'session_started') selectCurrent(index);
  return entry;
}
function groupBySession(events: ChatEvent[]): Map<string, ChatEvent[]> {
  const grouped = new Map<string, ChatEvent[]>();
  for (const event of events) {
    const list = grouped.get(event.sessionId) ?? [];
    list.push(event);
    grouped.set(event.sessionId, list);
  }
  return grouped;
}

/**
 * Splits the legacy log in a staging folder. Only a verified, complete split
 * that has reached the disk is published; the original is never changed or
 * deleted. Returns false when there is nothing to migrate.
 */
async function migrateLegacy(agentId: string, index: SessionIndex): Promise<boolean> {
  const raw = await readBytes(transcriptPath(agentId));
  const legacy = parseEvents(raw.toString('utf-8'));
  if (!legacy.length) return false;
  const dir = sessionDir(agentId);
  const staging = `${dir}.migrating-${randomUUID()}`;
  await fsp.mkdir(staging, { recursive: true });
  try {
    let previous: SessionEntry | undefined;
    for (const event of legacy) previous = record(index, event, previous);
    selectCurrent(index);
    for (const [id, events] of groupBySession(legacy)) {
      const file = path.join(staging, `${segment(id)}.jsonl`);
      const content = events.map((e) => JSON.stringify(e) + '\n').join('');
      await writeDurable(file, content);
      if (await readText(file) !== content) throw new Error('Chat transcript migration verification failed');
      index.sessions.find((s) => s.sessionId === id)!.bytes = Buffer.byteLength(content);
    }
    index.legacyBytes = raw.length;
    await writeDurable(path.join(staging, 'index.json'), JSON.stringify(index));
    // A published folder is never migrated again, so its files must be on disk
    // before the rename: after a power loss it must not hold empty files.
    await syncDirectory(staging);
    await fsp.rename(staging, dir);
    await syncDirectory(chatTranscriptRoot());
  } finally { await fsp.rm(staging, { recursive: true, force: true }); }
  return true;
}

/**
 * Imports events an older build appended to the legacy log after migration.
 * Events already in a session file are skipped, so an import interrupted
 * before the index recorded it can safely run again. So are events at or
 * below the session's last seq: the chat view drops those, so they would sit
 * on disk unseen. The legacy log keeps them.
 */
async function importLegacyGrowth(state: AgentState): Promise<void> {
  const { agentId, index } = state;
  const legacyFile = transcriptPath(agentId);
  try {
    const size = (await orIfMissing(fsp.stat(legacyFile), undefined))?.size;
    if (size === undefined) {
      index.legacyBytes = 0;
      return;
    }
    const recorded = index.legacyBytes;
    if (recorded === size) return;
    // Unknown (split by a build that didn't record it) or shrunk (replaced):
    // compare the whole log. Duplicates are skipped below.
    const start = recorded !== undefined && recorded < size ? recorded : 0;
    const events = parseEvents((await withOpenFile(legacyFile, 'r', (handle) => readAt(handle, start, size))).toString('utf-8'));
    let imported = 0;
    let skipped = 0;
    for (const [id, list] of groupBySession(events)) {
      const file = transcriptPath(agentId, id);
      const current = parseEvents(await readText(file));
      const existing = new Set(current.map((e) => JSON.stringify(e)));
      // The file is checked too: a crash can leave the index behind it.
      let lastSeq = Math.max(index.sessions.find((s) => s.sessionId === id)?.lastSeq ?? 0, ...current.map((e) => e.seq));
      const missing: ChatEvent[] = [];
      for (const event of list) {
        if (existing.has(JSON.stringify(event))) continue;
        if (event.seq <= lastSeq) { skipped++; continue; }
        lastSeq = event.seq;
        missing.push(event);
      }
      if (!missing.length) continue;
      await appendLines(file, missing.map((e) => JSON.stringify(e) + '\n').join(''), state.sizes);
      imported += missing.length;
    }
    index.legacyBytes = size;
    if (imported) {
      appLog('core:chat', 'info', 'Imported chat events added to the legacy log after migration', { meta: { agentId, imported } });
    }
    if (skipped) {
      appLog('core:chat', 'warn', 'Skipped legacy chat events at or below their session\'s last seq; they remain in the legacy log', { meta: { agentId, skipped, legacyFile } });
    }
  } catch (error) {
    // telemetry-exempt: the legacy log is untouched and the import runs again on the next load.
    appLog('core:chat', 'warn', 'Could not import chat events added to the legacy log', { meta: { agentId, error: String(error) } });
  }
}

function discardState(dir: string): void {
  forgetScans(dir);
  const state = states.get(dir);
  if (state?.timer) clearTimeout(state.timer);
  if (state?.pendingWrites?.timer) clearTimeout(state.pendingWrites.timer);
  states.delete(dir);
}

/** Flush buffered streaming delta lines for `state` inside its serialized queue. */
async function flushPendingWrites(state: AgentState): Promise<void> {
  const pending = state.pendingWrites;
  if (!pending) return;
  if (pending.timer) { clearTimeout(pending.timer); pending.timer = undefined; }
  state.pendingWrites = undefined;
  if (!pending.chunks.length) return;
  const dir = sessionDir(state.agentId);
  const payload = pending.chunks.join('');
  let targetState = state;
  let targetEntry: SessionEntry | undefined = pending.entry;
  let size: number | undefined;
  try {
    size = await appendLines(pending.file, payload, state.sizes);
  } catch (error) {
    // Discard cached state so advanced in-memory lastSeq cannot be persisted to index.json without the failed chunk bytes on disk.
    discardState(dir);
    if (!isEnoent(error) || removedDirs.has(dir)) throw error;
    // The session folder was removed underneath a cached state: recreate cleanly and retry once.
    try {
      targetState = await loadState(state.agentId);
      size = await appendLines(pending.file, payload, targetState.sizes);
    } catch (retryError) {
      discardState(dir);
      throw retryError;
    }
    targetEntry = undefined;
    for (const chunk of pending.chunks) {
      const event = parseEvent(chunk);
      if (event) targetEntry = recordAppend(targetState, event);
    }
  }
  if (targetEntry) {
    try {
      targetEntry.bytes = size ?? (await fsp.stat(pending.file)).size;
    } catch (error) {
      // telemetry-exempt: the events are saved; the next load rebuilds this entry from the file.
      discardState(dir);
      appLog('core:chat', 'warn', 'Chat events saved; index update will be retried', { meta: { agentId: state.agentId, error: String(error) } });
      return;
    }
  }
  if (targetState !== state) scheduleIndexSave(targetState);
}

async function drainAgentWrites(agentId: string): Promise<void> {
  const state = states.get(sessionDir(agentId));
  if (state?.pendingWrites) await flushPendingWrites(state);
}

/** Match the original first row for each file, including rows added during repair. */
function sessionFileLookup(index: SessionIndex): (name: string) => SessionEntry | undefined {
  const byName = new Map<string, SessionEntry>();
  let next = 0;
  return (name) => {
    while (!byName.has(name) && next < index.sessions.length) {
      const entry = index.sessions[next++];
      const file = `${segment(entry.sessionId)}.jsonl`;
      if (!byName.has(file)) byName.set(file, entry);
    }
    return byName.get(name);
  };
}

async function loadState(agentId: string): Promise<AgentState> {
  await cleanupTranscriptStaging();
  const dir = sessionDir(agentId);
  const cached = states.get(dir);
  if (cached) return cached;
  discardState(dir);
  const raw = await readText(path.join(dir, 'index.json'));
  let index: SessionIndex = { version: 1, currentSessionId: null, sessions: [] };
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as SessionIndex;
      if (parsed.version !== 1 || !Array.isArray(parsed.sessions) || !parsed.sessions.every((s) => s
        && typeof s.sessionId === 'string' && Number.isFinite(s.bytes) && Number.isFinite(s.lastSeq)
        && Number.isFinite(s.startedAt) && Number.isFinite(s.lastActiveAt))) throw new Error('Invalid chat index');
      if (parsed.legacyBytes !== undefined && !Number.isFinite(parsed.legacyBytes)) delete parsed.legacyBytes;
      index = parsed;
    } catch {
      // telemetry-exempt: rebuild damaged metadata from the authoritative session files below.
    }
  }
  const state: AgentState = { agentId, index, sizes: new Map(), dirty: false };
  const migrated = !(await pathExists(dir)) && await migrateLegacy(agentId, index);
  await fsp.mkdir(dir, { recursive: true });
  if (!migrated) await importLegacyGrowth(state);
  // Repair an interrupted append or an index saved before its latest appends,
  // once per process. Unchanged transcripts aren't parsed; normal reads and
  // resume use only the index.
  const entryForFile = sessionFileLookup(index);
  for (const name of await fsp.readdir(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const file = path.join(dir, name);
    const size = (await fsp.stat(file)).size;
    const entry = entryForFile(name);
    if (entry?.bytes === size) continue;
    await readingFile<void>(file, undefined, async (handle) => {
      // Replay in file order without retaining the transcript. As before, a
      // valid final event counts even if the process died before writing LF.
      let first: SessionEntry | undefined;
      let previous: SessionEntry | undefined;
      await scanLines(handle, 0, size, (line) => {
        const event = parseEvent(line);
        if (!event) return;
        previous = record(index, event, previous);
        first ??= previous;
      }, 'repair');
      if (first) first.bytes = size;
    });
  }
  selectCurrent(index);
  await saveIndex(dir, index);
  states.set(dir, state);
  migrationRetryAt.delete(dir);
  return state;
}

/** The agent's index, without creating anything for an agent whose transcripts were removed. */
async function readIndex(agentId: string): Promise<SessionIndex> {
  if (removedDirs.has(sessionDir(agentId))) return { version: 1, currentSessionId: null, sessions: [] };
  return (await loadState(agentId)).index;
}

async function saveDirtyIndex(state: AgentState): Promise<void> {
  const dir = sessionDir(state.agentId);
  if (states.get(dir) !== state) return;
  if (state.pendingWrites) await flushPendingWrites(state);
  if (!state.dirty || states.get(dir) !== state) return;
  if (state.timer) { clearTimeout(state.timer); state.timer = undefined; }
  state.dirty = false;
  try {
    await replaceFile(path.join(dir, 'index.json'), JSON.stringify(state.index), undefined);
  } catch (error) {
    if (isEnoent(error)) {
      // telemetry-exempt: the session folder was removed underneath; do not resurrect it with a stale index.
      discardState(dir);
      return;
    }
    // telemetry-exempt: the events are saved; the next save or load rebuilds the index from them.
    state.dirty = true;
    appLog('core:chat', 'warn', 'Chat events saved; index update will be retried', { meta: { agentId: state.agentId, error: String(error) } });
  }
}
/** Saving the index is deferred: a stale index is repaired from the session files on load. */
function scheduleIndexSave(state: AgentState): void {
  state.dirty = true;
  if (state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    void serialized(sessionDir(state.agentId), () => saveDirtyIndex(state));
  }, INDEX_SAVE_DELAY_MS);
  state.timer.unref?.();
}

export function appendChatEvent(event: ChatEvent): Promise<void> {
  const dir = sessionDir(event.agentId);
  return serialized(dir, async () => {
    if (removedDirs.has(dir)) {
      // A new session means the agent is running again. Anything else is the
      // removed one's last words.
      if (event.type !== 'session_started') return;
      removedDirs.delete(dir);
    }
    let state: AgentState | undefined;
    // After a failure, don't retry the whole migration on every event: the
    // event is saved below, and the next attempt includes it.
    if (Date.now() >= (migrationRetryAt.get(dir) ?? 0)) {
      try { state = await loadState(event.agentId); }
      catch (error) {
        // telemetry-exempt: persistence recovers below; the retry reason is logged locally.
        discardState(dir);
        migrationRetryAt.set(dir, Date.now() + MIGRATION_RETRY_MS);
        appLog('core:chat', 'warn', 'Chat migration/index unavailable; persisting events before retry', { meta: { agentId: event.agentId, retryInMs: MIGRATION_RETRY_MS, error: String(error) } });
      }
    }
    if (state && STREAMING_DELTA_TYPES.has(event.type)) {
      const file = transcriptPath(event.agentId, event.sessionId);
      if (state.pendingWrites && state.pendingWrites.file !== file) {
        await flushPendingWrites(state);
        state = states.get(dir);
      }
      if (state) {
        const line = JSON.stringify(event) + '\n';
        const entry = recordAppend(state, event);
        const pending = state.pendingWrites ?? (state.pendingWrites = {
          file,
          entry,
          chunks: [],
          bytes: 0,
        });
        pending.chunks.push(line);
        pending.bytes += Buffer.byteLength(line);
        if (pending.bytes >= DELTA_FLUSH_MAX_BYTES) {
          await flushPendingWrites(state);
          state = states.get(dir);
          if (!state) return;
        } else if (!pending.timer) {
          pending.timer = setTimeout(() => {
            pending.timer = undefined;
            void serialized(dir, async () => {
              const current = states.get(dir);
              if (current?.pendingWrites === pending) await flushPendingWrites(current);
            }).catch((err: unknown) => {
              // telemetry-exempt: logged locally; retry/repair runs on next load.
              appLog('core:chat', 'warn', 'Deferred chat delta flush failed', { meta: { agentId: event.agentId, error: String(err) } });
            });
          }, DELTA_FLUSH_DELAY_MS);
          pending.timer.unref?.();
        }
        scheduleIndexSave(state);
        return;
      }
    }
    if (state?.pendingWrites) {
      await flushPendingWrites(state);
      state = states.get(dir);
    }
    // Until the split is published, the legacy log remains authoritative.
    // Append there on migration failure so a later attempt includes new events.
    // Once published, each session file is authoritative even without an index.
    const published = state !== undefined || await pathExists(dir);
    const file = published ? transcriptPath(event.agentId, event.sessionId) : transcriptPath(event.agentId);
    const line = JSON.stringify(event) + '\n';
    let size: number | undefined;
    try {
      size = await appendLines(file, line, state?.sizes);
    } catch (error) {
      if (!state || !isEnoent(error) || removedDirs.has(dir)) throw error;
      // The session folder was removed underneath a cached state: recreate cleanly and retry once.
      discardState(dir);
      try {
        state = await loadState(event.agentId);
        size = await appendLines(file, line, state.sizes);
      } catch (retryError) {
        discardState(dir);
        throw retryError;
      }
    }
    if (!state) return;
    const entry = recordAppend(state, event);
    try {
      entry.bytes = size ?? (await fsp.stat(file)).size;
    } catch (error) {
      // telemetry-exempt: the event is saved; the next load rebuilds this entry from the file.
      // Reporting failure here could cause a caller to retry the same event.
      discardState(dir);
      appLog('core:chat', 'warn', 'Chat event saved; index update will be retried', { meta: { agentId: event.agentId, error: String(error) } });
      return;
    }
    scheduleIndexSave(state);
  });
}

/**
 * Resolves when every agent's queued transcript work is done: appends, index
 * writes and migrations, which share the lock, including work queued while
 * waiting. Pending index changes are saved. Entries leave the map once
 * settled. For shutdown (#2053).
 */
export async function flushAllTranscripts(): Promise<void> {
  do {
    const flushes: Promise<void>[] = [];
    for (const state of states.values()) {
      if (state.dirty || state.timer || state.pendingWrites) flushes.push(flushTranscript(state.agentId));
    }
    if (flushes.length) await Promise.allSettled(flushes);
    while (chains.size) await Promise.allSettled([...chains.values()]);
  } while ([...states.values()].some((state) => state.timer || state.pendingWrites));
}

/**
 * Removes an entry of the transcript root, and only from there. A link is
 * refused rather than followed or removed, as is anything that isn't the
 * expected kind. False when it was refused; a missing entry is already removed.
 */
async function removeFromRoot(
  target: string, kind: 'folder' | 'file', check?: () => void, afterInspection?: () => void,
): Promise<boolean> {
  try {
    if (path.dirname(path.resolve(target)) !== path.resolve(chatTranscriptRoot())) return false;
    const stat = await orIfMissing(fsp.lstat(target), undefined);
    if (!stat) return true;
    if (kind === 'folder' ? !stat.isDirectory() : !stat.isFile()) return false;
  } finally {
    // The transcript fence also applies when an entry is missing or inspection fails.
    afterInspection?.();
  }
  check?.();
  await fsp.rm(target, { recursive: kind === 'folder', force: true, maxRetries: 3 });
  noteDeleteReviewProgress('transcripts');
  return true;
}

/**
 * Whether anything of this agent's may be removed: its id is a plain name, and
 * its folder is an ordinary folder or isn't there. A linked folder is refused,
 * since removing anything inside it would remove it from wherever it points.
 * Check this before removing any of the agent's files.
 */
export async function isRemovableAgentFolder(agentId: string): Promise<boolean> {
  if (!agentId || agentId === '.' || agentId === '..' || /[\\/\0]/.test(agentId)) return false;
  const folder = await orIfMissing(fsp.lstat(sessionDir(agentId)), undefined);
  return !folder || folder.isDirectory();
}

/**
 * Removes a deleted agent's transcript folder (media included) and its legacy
 * log (#4485). Waits for the agent's queued writes first, and drops any later
 * ones. I/O failures are logged. A refusal from the optional review check
 * is passed back to the caller.
 */
export async function removeAgentTranscripts(agentId: string, check?: () => void): Promise<void> {
  let reviewRefused = false;
  const checkCurrent = check && (() => {
    try { check(); } catch (error) { reviewRefused = true; throw error; }
  });
  try {
    const dir = sessionDir(agentId);
    await serialized(dir, async () => {
      const removable = await isRemovableAgentFolder(agentId);
      checkCurrent?.();
      if (!removable) {
        appLog('core:chat', 'warn', 'Not removing chat transcripts: the agent id isn\'t a plain name, or its folder isn\'t an ordinary folder', { meta: { agentId } });
        return;
      }
      const refused: string[] = [];
      if (!await removeFromRoot(dir, 'folder', checkCurrent, () => {
        checkCurrent?.();
        // Fence later work in the queue once the folder inspection finishes.
        removedDirs.add(dir);
        discardState(dir);
        migrationRetryAt.delete(dir);
      })) refused.push('folder');
      // The legacy name replaces other characters, so it is only this agent's
      // when nothing was replaced.
      const legacy = transcriptPath(agentId);
      if (path.basename(legacy) === `${agentId}.jsonl` && !await removeFromRoot(legacy, 'file', checkCurrent)) refused.push('legacy log');
      if (refused.length) {
        appLog('core:chat', 'warn', 'Left a deleted agent\'s chat transcripts that aren\'t ordinary files', { meta: { agentId, refused } });
      }
    });
  } catch (error) {
    if (reviewRefused) throw error;
    // telemetry-exempt: best-effort cleanup; the agent is deleted either way.
    logFailure('core:chat', 'Could not remove a deleted agent\'s chat transcripts', error, { agentId });
  }
}

/**
 * Removes one transcript folder the one-time cleanup found no agent for. Left
 * alone when this run has used it, or when it is no longer an ordinary folder.
 */
export function removeOrphanTranscripts(agentId: string): Promise<boolean> {
  const dir = sessionDir(agentId);
  return serialized(dir, async () => !states.has(dir) && removeFromRoot(dir, 'folder'));
}

/**
 * Removes the transcripts of an agent that is gone once `keep` has kept them
 * elsewhere: it gets the agent's folder and its legacy log, those that are
 * there. Left alone, and false, when this run has used them, when they aren't
 * ordinary files, or when `keep` says no; also when it throws, which this does too.
 */
export function moveAgentTranscripts(agentId: string, keep: (folder: string | undefined, legacyLog: string | undefined) => Promise<boolean>): Promise<boolean> {
  const dir = sessionDir(agentId);
  const legacy = transcriptPath(agentId);
  return serialized(dir, async () => {
    if (states.has(dir) || !await isRemovableAgentFolder(agentId) || path.basename(legacy) !== `${agentId}.jsonl`) return false;
    const folder = await orIfMissing(fsp.lstat(dir), undefined), log = await orIfMissing(fsp.lstat(legacy), undefined);
    if (log && !log.isFile()) return false;
    if (!await keep(folder && dir, log && legacy)) return false;
    // A later read must not make an empty chat in its place.
    removedDirs.add(dir);
    return await removeFromRoot(dir, 'folder') && await removeFromRoot(legacy, 'file');
  });
}

export interface ReadTranscriptOptions {
  /** Omitted means the most recently started or resumed session. */
  sessionId?: string;
  afterSeq?: number;
  tail?: number;
}

/** Bytes read per step when reading a tail from the end of the file. */
const TAIL_CHUNK_BYTES = 64 * 1024;

/**
 * Visit session events newest first until the visitor returns true.
 * For a tail, read whole 64 KiB chunks until we pass the newline budget.
 * Surplus rows in the last chunk can replace torn, foreign or filtered rows.
 */
async function visitNewest(
  handle: fsp.FileHandle, id: string, start: number, end: number,
  visit: (event: ChatEvent, at: number) => boolean, tail?: number,
): Promise<boolean> {
  let parts: Buffer[] = [];
  const accept = (data: Buffer, from: number, to: number) => {
    let text: string;
    if (parts.length) {
      parts.push(data.subarray(from, to));
      text = Buffer.concat(parts.reverse()).toString('utf8');
      parts = [];
    } else {
      text = data.toString('utf8', from, to);
    }
    const event = text && sessionEvent(text, id);
    return !!event && visit(event, end + from);
  };
  let remaining = tail ?? Infinity;
  while (end > start && remaining >= 0) {
    const length = Math.min(TAIL_CHUNK_BYTES, end - start);
    end -= length;
    const data = Buffer.alloc(length);
    const { bytesRead } = await handle.read(data, 0, length, end);
    // Preserve the tail reader's zero padding on short reads.
    let to = tail === undefined ? bytesRead : length;
    while (to > 0) {
      const nl = data.lastIndexOf(10, to - 1);
      if (nl < 0) break;
      if (accept(data, nl + 1, to)) return true;
      remaining--;
      to = nl;
    }
    if (end === start) return accept(data, 0, to);
    if (to) parts.push(data.subarray(0, to));
  }
  return false;
}

export function readChatTranscript(agentId: string, opts: ReadTranscriptOptions = {}): Promise<ChatEvent[]> {
  return serialized(sessionDir(agentId), async () => {
    await drainAgentWrites(agentId);
    const index = await readIndex(agentId);
    const id = opts.sessionId ?? index.currentSessionId;
    if (!id) return [];
    const file = transcriptPath(agentId, id);
    const { afterSeq, tail } = opts;
    const matches = (event: ChatEvent) => afterSeq === undefined || event.seq > afterSeq;
    if (!tail) return parseEvents(await readText(file)).filter((event) => event.sessionId === id && matches(event));
    return readingFile(file, [], async (handle) => {
      const events: ChatEvent[] = [];
      const count = Math.trunc(tail) || Infinity; // Same count as slice(-tail).
      await visitNewest(handle, id, 0, (await handle.stat()).size, (event) => {
        if (matches(event)) events.push(event);
        return events.length >= count;
      }, tail);
      return events.reverse();
    });
  });
}
// ── Ranged reads (#4449) ──────────────────────────────────────────────
// A chat page or one event is served from part of the file. A scan of each
// file is kept: its lines grouped into blocks, each with the lowest and
// highest seq it can hold, and the session's pending requests, controls and
// slash commands folded from it. A later read scans only the bytes added since.

/** Bytes per read when scanning a file forwards. */
const SCAN_CHUNK_BYTES = 1024 * 1024;
/** Lines are grouped into blocks of about this many bytes. */
const BLOCK_BYTES = 256 * 1024;
/** Files whose scan is kept. A scan holds a few numbers per block, the fold and queued-row positions. */
const SCAN_CACHE_MAX = 16;
/** Bytes before the scanned end compared on each read, so a replaced file isn't taken for a grown one. */
const BOUNDARY_BYTES = 64;

/**
 * Every seq-like number on a line. Lines are written with JSON.stringify, so an
 * event's own seq is among them; nested ones only widen a block's range.
 */
const SEQ_TEXT = /"seq"\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
/** A line that may be an event a fold reads. Others are never parsed by a scan. */
const FOLD_TEXT = new RegExp(`"type"\\s*:\\s*"(?:${[...SESSION_FOLD_TYPES].join('|')})"`);
const USER_MESSAGE_TEXT = /"type"\s*:\s*"user_message"/;
const QUEUED_TEXT = /"delivery"\s*:\s*"queued"/;

interface LineBlock { start: number; end: number; minSeq: number; maxSeq: number }
interface TranscriptScan {
  sessionId: string;
  /** Exact: Windows file ids are 64-bit, and as Numbers two different files can round to the same one. */
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  /** Bytes through the last line break. A last line without one is read again each time. */
  scanned: number;
  boundary: Buffer;
  blocks: LineBlock[];
  fold: ChatSessionFold;
  /** Where each user message sent as queued is, for a live page's queued rows. */
  queued: Array<{ start: number; end: number }>;
}
const scans = new Map<string, TranscriptScan>();

function forgetScans(dir: string): void {
  for (const file of scans.keys()) if (path.dirname(file) === dir) scans.delete(file);
}

/** One line as `readChatTranscript` keeps it: a chat event of this session, else undefined. */
function sessionEvent(text: string, id: string): ChatEvent | undefined {
  const event = parseEvent(text);
  return event?.sessionId === id ? event : undefined;
}

function seqRange(text: string): [number, number] | undefined {
  let min = Infinity;
  let max = -Infinity;
  for (const match of text.matchAll(SEQ_TEXT)) {
    const seq = Number(match[1]);
    if (seq < min) min = seq;
    if (seq > max) max = seq;
  }
  if (min <= max) return [min, max];
  // Not as JSON.stringify writes it, or not an event: the line decides.
  try {
    const value: unknown = JSON.parse(text);
    if (isChatEvent(value)) return [value.seq, value.seq];
  } catch {
    // telemetry-exempt: not an event, so no seq to record.
  }
  return undefined;
}

function scanLine(scan: TranscriptScan, text: string, start: number, end: number): void {
  let block = scan.blocks[scan.blocks.length - 1];
  if (!block || block.end - block.start >= BLOCK_BYTES) {
    block = { start, end, minSeq: Infinity, maxSeq: -Infinity };
    scan.blocks.push(block);
  }
  block.end = end;
  const range = seqRange(text);
  if (range) {
    block.minSeq = Math.min(block.minSeq, range[0]);
    block.maxSeq = Math.max(block.maxSeq, range[1]);
  }
  const folds = FOLD_TEXT.test(text);
  if (!folds && !(USER_MESSAGE_TEXT.test(text) && QUEUED_TEXT.test(text))) return;
  const event = sessionEvent(text, scan.sessionId);
  if (!event) return;
  if (SESSION_FOLD_TYPES.has(event.type)) foldChatSession(scan.fold, event);
  if (event.type === 'user_message' && event.data.delivery === 'queued') scan.queued.push({ start, end });
}

/** Calls `onLine` for each whole line in [from, to), without its line break. Returns where the last one ended. */
async function scanLines(
  handle: fsp.FileHandle, from: number, to: number,
  onLine: (text: string, start: number, end: number) => void,
  mode: 'complete-lines' | 'repair' = 'complete-lines',
): Promise<number> {
  let position = from;
  let lineStart = from;
  let parts: Buffer[] = [];
  while (position < to) {
    const data = await readAt(handle, position, Math.min(to, position + SCAN_CHUNK_BYTES));
    if (!data.length) {
      if (mode === 'repair') throw new Error('Transcript shortened during index repair');
      break;
    }
    let next = 0;
    for (let nl = data.indexOf(10); nl !== -1; nl = data.indexOf(10, next)) {
      const piece = data.subarray(next, nl);
      const text = parts.length ? Buffer.concat([...parts, piece]).toString('utf-8') : piece.toString('utf-8');
      parts = [];
      const end = position + nl + 1;
      onLine(text, lineStart, end);
      lineStart = end;
      next = nl + 1;
    }
    if (next < data.length) parts.push(data.subarray(next));
    position += data.length;
  }
  if (mode === 'repair' && parts.length) onLine(Buffer.concat(parts).toString('utf-8'), lineStart, position);
  return lineStart;
}

/** This file's scan, brought up to its current end. Rebuilt when the file was replaced, cut or rewritten. */
async function currentScan(handle: fsp.FileHandle, file: string, id: string, stat: fs.BigIntStats): Promise<TranscriptScan> {
  const size = Number(stat.size);
  let scan = scans.get(file);
  if (scan && (scan.sessionId !== id || scan.dev !== stat.dev || scan.ino !== stat.ino || size < scan.scanned
    || (size === scan.scanned && stat.mtimeNs !== scan.mtimeNs)
    || !(await readAt(handle, scan.scanned - scan.boundary.length, scan.scanned)).equals(scan.boundary))) scan = undefined;
  if (!scan) {
    scan = { sessionId: id, dev: stat.dev, ino: stat.ino, mtimeNs: stat.mtimeNs, scanned: 0, boundary: Buffer.alloc(0), blocks: [], fold: chatSessionFold(), queued: [] };
  }
  // Out of the cache while it grows: a read that fails partway must not leave it half updated.
  scans.delete(file);
  if (size > scan.scanned) {
    const target = scan;
    target.scanned = await scanLines(handle, target.scanned, size, (text, start, end) => scanLine(target, text, start, end));
    target.boundary = await readAt(handle, Math.max(0, target.scanned - BOUNDARY_BYTES), target.scanned);
  }
  scan.mtimeNs = stat.mtimeNs;
  scans.delete(file);
  scans.set(file, scan);
  while (scans.size > SCAN_CACHE_MAX) scans.delete(scans.keys().next().value!);
  return scan;
}

/** A copy of the scan's fold, with a last line that has no line break yet. */
async function foldThrough(handle: fsp.FileHandle, scan: TranscriptScan, size: number): Promise<ChatSessionFold> {
  const fold = cloneChatSessionFold(scan.fold);
  if (size > scan.scanned) {
    const event = sessionEvent((await readAt(handle, scan.scanned, size)).toString('utf-8'), scan.sessionId);
    if (event && SESSION_FOLD_TYPES.has(event.type)) foldChatSession(fold, event);
  }
  return fold;
}

/**
 * Part of a session, for a chat page: what `readChatTranscript` would return,
 * filtered by `shown` and `beforeSeq`, cut to what a page of `limit` can use.
 * Reads the end of the file, or with `beforeSeq` only blocks that can hold an
 * eligible seq. With `whole`, the fold covers every event of the session.
 */
export function readChatTranscriptPage(agentId: string, opts: RuntimeTranscriptPageOptions): Promise<RuntimeTranscriptPage> {
  return serialized(sessionDir(agentId), async () => {
    await drainAgentWrites(agentId);
    const index = await readIndex(agentId);
    const id = opts.sessionId ?? index.currentSessionId;
    const page: RuntimeTranscriptPage = { sessionId: id ?? null, lastSeq: undefined, events: [], ...(opts.whole && { fold: chatSessionFold() }) };
    if (!id) return page;
    const file = transcriptPath(agentId, id);
    return readingFile(file, page, async (handle) => {
      const stat = await handle.stat({ bigint: true });
      const size = Number(stat.size);
      const before = opts.beforeSeq;
      const scan = opts.whole || before !== undefined ? await currentScan(handle, file, id, stat) : undefined;
      const tail: ChatEvent[] = [];
      let tailStart = size;
      const want = opts.limit + 1;
      const collect = (event: ChatEvent, at: number) => {
        page.lastSeq ??= event.seq;
        const shown = opts.shown ? opts.shown(event) : event;
        if (!shown || (before !== undefined && !(shown.seq < before))) return false;
        tail.push(shown);
        tailStart = at;
        return tail.length >= want;
      };
      const full = await visitNewest(handle, id, scan?.scanned ?? 0, size, collect);
      if (!full && scan) {
        for (let i = scan.blocks.length - 1; i >= 0; i--) {
          const { start, end, minSeq } = scan.blocks[i];
          if (before === undefined || minSeq < before) {
            if (await visitNewest(handle, id, start, end, collect)) break;
          } else if (page.lastSeq === undefined) {
            // Even a block with no eligible rows may hold the session's last event.
            await visitNewest(handle, id, start, end, (event) => {
              page.lastSeq = event.seq;
              return true;
            });
          }
        }
      }
      tail.reverse();
      const older: ChatEvent[] = [];
      if (scan && opts.whole && tail.length >= want) {
        for (const row of scan.queued) {
          if (row.start >= tailStart) break;
          const event = sessionEvent((await readAt(handle, row.start, row.end - 1)).toString('utf-8'), id);
          const shown = event && (opts.shown ? opts.shown(event) : event);
          if (shown && (before === undefined || shown.seq < before)) older.push(shown);
        }
      }
      page.events = older.length ? [...older, ...tail] : tail;
      if (scan && opts.whole) page.fold = await foldThrough(handle, scan, size);
      return page;
    });
  });
}

/** A session's pending requests, controls and slash commands: `readChatTranscript` folded, reading only the bytes added since the last scan. */
export function readChatSessionFold(agentId: string, sessionId?: string): Promise<ChatSessionFold> {
  return serialized(sessionDir(agentId), async () => {
    await drainAgentWrites(agentId);
    const id = sessionId ?? (await readIndex(agentId)).currentSessionId;
    if (!id) return chatSessionFold();
    const file = transcriptPath(agentId, id);
    return readingFile(file, chatSessionFold(), async (handle) => {
      const stat = await handle.stat({ bigint: true });
      return foldThrough(handle, await currentScan(handle, file, id, stat), Number(stat.size));
    });
  });
}

/**
 * The first event with this seq in a session, as `findFullEvent` finds it in
 * `readChatTranscript(agentId, { sessionId })`. Reads only blocks whose seq range
 * holds `seq`, and parses only their lines.
 */
export function readChatTranscriptEvent(agentId: string, opts: { sessionId?: string; eventSessionId: string; seq: number }): Promise<ChatEvent | undefined> {
  return serialized(sessionDir(agentId), async () => {
    await drainAgentWrites(agentId);
    const index = await readIndex(agentId);
    const id = opts.sessionId ?? index.currentSessionId;
    if (!id || id !== opts.eventSessionId) return undefined;
    const file = transcriptPath(agentId, id);
    return readingFile<ChatEvent | undefined>(file, undefined, async (handle) => {
      const stat = await handle.stat({ bigint: true });
      const size = Number(stat.size);
      const scan = await currentScan(handle, file, id, stat);
      const ranges = scan.blocks.filter((b) => b.minSeq <= opts.seq && opts.seq <= b.maxSeq).map((b): [number, number] => [b.start, b.end]);
      if (size > scan.scanned) ranges.push([scan.scanned, size]);
      for (const [start, end] of ranges) {
        for (const text of (await readAt(handle, start, end)).toString('utf-8').split('\n')) {
          const event = sessionEvent(text, id);
          if (event?.seq === opts.seq) return event;
        }
      }
      return undefined;
    });
  });
}
export function listChatSessions(agentId: string): Promise<ChatSessionSummary[]> {
  return serialized(sessionDir(agentId), async () => (await readIndex(agentId)).sessions
    .map(({ bytes: _bytes, lastStartedAt: _lastStartedAt, ...entry }) => entry).sort((a, b) => b.lastActiveAt - a.lastActiveAt));
}
/** Cached index metadata, without reading or parsing transcript lines. */
export function chatTranscriptHead(agentId: string, sessionId?: string): Promise<{ sessionId: string | null; lastSeq: number }> {
  return serialized(sessionDir(agentId), async () => {
    const index = await readIndex(agentId);
    const id = sessionId ?? index.currentSessionId;
    return { sessionId: id, lastSeq: index.sessions.find((s) => s.sessionId === id)?.lastSeq ?? 0 };
  });
}
export function transcriptExists(agentId: string): boolean {
  return fs.existsSync(transcriptPath(agentId)) || (fs.existsSync(sessionDir(agentId))
    && fs.readdirSync(sessionDir(agentId)).some((name) => name.endsWith('.jsonl')));
}
/**
 * Simulate a process restart in storage tests. A normal quit saves pending
 * index changes; `crash` drops them, as a power loss or kill would.
 */
export function resetTranscriptCache({ crash = false }: { crash?: boolean } = {}): void {
  for (const [dir, state] of states) {
    if (state.timer) clearTimeout(state.timer);
    if (state.pendingWrites?.timer) clearTimeout(state.pendingWrites.timer);
    if (!crash && state.pendingWrites?.chunks.length && fs.existsSync(dir)) {
      fs.appendFileSync(state.pendingWrites.file, state.pendingWrites.chunks.join(''), 'utf-8');
      state.pendingWrites.entry.bytes = fs.statSync(state.pendingWrites.file).size;
    }
    if (!crash && state.dirty && fs.existsSync(dir)) fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(state.index));
  }
  states.clear();
  scans.clear();
  migrationRetryAt.clear();
  removedDirs.clear();
  stagingCleanup = undefined;
}
