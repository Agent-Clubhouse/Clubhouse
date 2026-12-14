/** Session transcripts and a small per-agent index. Legacy agent logs are kept after migration, while the agent exists. */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { app } from 'electron';
import { appLog } from '../log-service';
import { isChatEvent, messageDisplay, type ChatEvent, type ChatSessionSummary } from '../../../shared/chat';
import type { RuntimeTranscriptPage, RuntimeTranscriptPageOptions } from '../../../shared/chat/runtime';
import { SESSION_FOLD_TYPES, chatSessionFold, cloneChatSessionFold, foldChatSession, type ChatSessionFold } from '../../../shared/chat/session-folds';

function transcriptDir(): string {
  return path.join(app.getPath('userData'), 'agent-logs', 'chat');
}
/** The folder holding every agent's transcript folder. */
export function chatTranscriptRoot(): string {
  return transcriptDir();
}
function segment(id: string): string {
  return encodeURIComponent(id).replace(/\./g, '%2E');
}
function sessionDir(agentId: string): string {
  return path.join(transcriptDir(), segment(agentId));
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
    ? path.join(transcriptDir(), `${agentId.replace(/[^A-Za-z0-9._-]/g, '_')}.jsonl`)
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
interface AgentState {
  agentId: string;
  index: SessionIndex;
  /** Sizes of files this process has checked or written. Each ends with a line break. */
  sizes: Map<string, number>;
  /** The index has changes not yet saved. After a crash, the repair pass rebuilds them. */
  dirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** An index change waits this long before it is saved, so a burst of appends shares one write. */
const INDEX_SAVE_DELAY_MS = 1_000;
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
      const entries = await fsp.readdir(transcriptDir(), { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && /\.migrating-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entry.name)) {
          await fsp.rm(path.join(transcriptDir(), entry.name), { recursive: true, force: true });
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
  await serialized(dir, async () => {
    const current = states.get(dir);
    if (current) await saveDirtyIndex(current);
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
async function readText(file: string): Promise<string> {
  try { return await fsp.readFile(file, 'utf-8'); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw err; }
}
async function readBytes(file: string): Promise<Buffer> {
  try { return await fsp.readFile(file); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return Buffer.alloc(0); throw err; }
}
async function readRange(file: string, start: number, end: number): Promise<Buffer> {
  const handle = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    const { bytesRead } = await handle.read(buf, 0, buf.length, start);
    return buf.subarray(0, bytesRead);
  } finally { await handle.close(); }
}
async function saveIndex(dir: string, index: SessionIndex): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
  const temp = path.join(dir, 'index.json.tmp');
  await fsp.writeFile(temp, JSON.stringify(index), 'utf-8');
  await fsp.rename(temp, path.join(dir, 'index.json'));
}
/**
 * Writes a file and flushes it to disk before returning. On macOS,
 * FileHandle.sync() already issues F_FULLFSYNC: libuv's fsync falls back to
 * F_BARRIERFSYNC, then fsync(), only when the filesystem rejects it.
 */
async function writeDurable(file: string, content: string): Promise<void> {
  const handle = await fsp.open(file, 'w');
  try {
    await handle.writeFile(content, 'utf-8');
    await handle.sync();
  } finally { await handle.close(); }
}
/** Flushes a directory's entries to disk. POSIX only: Windows can't open a directory to sync it. */
async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  try {
    const handle = await fsp.open(dir, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  } catch (error) {
    // telemetry-exempt: some filesystems reject directory sync; the file contents are already synced.
    appLog('core:chat', 'debug', 'Could not sync chat transcript folder', { meta: { dir, error: String(error) } });
  }
}
/** Size of a file and the separator needed before appending, so a crash-torn last line stays separate. */
async function lineEnd(file: string): Promise<{ size: number | undefined; prefix: string }> {
  try {
    const handle = await fsp.open(file, 'r');
    try {
      const { size } = await handle.stat();
      if (!size) return { size, prefix: '' };
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, size - 1);
      return { size, prefix: last[0] === 10 ? '' : '\n' };
    } finally { await handle.close(); }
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
function record(index: SessionIndex, event: ChatEvent): SessionEntry {
  let entry = index.sessions.find((s) => s.sessionId === event.sessionId);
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
    entry.title = (display.from === 'you' ? display.text : display.parts[0].text).slice(0, 120);
  }
  selectCurrent(index);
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
    for (const event of legacy) record(index, event);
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
    await syncDirectory(transcriptDir());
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
    let size: number;
    try { size = (await fsp.stat(legacyFile)).size; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      index.legacyBytes = 0;
      return;
    }
    const recorded = index.legacyBytes;
    if (recorded === size) return;
    // Unknown (split by a build that didn't record it) or shrunk (replaced):
    // compare the whole log. Duplicates are skipped below.
    const start = recorded !== undefined && recorded < size ? recorded : 0;
    const events = parseEvents((await readRange(legacyFile, start, size)).toString('utf-8'));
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
  states.delete(dir);
}

async function loadState(agentId: string): Promise<AgentState> {
  await cleanupTranscriptStaging();
  const dir = sessionDir(agentId);
  const cached = states.get(dir);
  if (cached && fs.existsSync(dir)) return cached;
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
  const migrated = !fs.existsSync(dir) && await migrateLegacy(agentId, index);
  await fsp.mkdir(dir, { recursive: true });
  if (!migrated) await importLegacyGrowth(state);
  // Repair an interrupted append or an index saved before its latest appends,
  // once per process. Unchanged transcripts aren't parsed; normal reads and
  // resume use only the index.
  for (const name of await fsp.readdir(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const file = path.join(dir, name);
    const size = (await fsp.stat(file)).size;
    const entry = index.sessions.find((s) => `${segment(s.sessionId)}.jsonl` === name);
    if (entry?.bytes === size) continue;
    const handle = await openTranscript(file);
    if (!handle) continue;
    try {
      // Replay in file order without retaining the transcript. As before, a
      // valid final event counts even if the process died before writing LF.
      let first: SessionEntry | undefined;
      await scanLines(handle, 0, size, (line) => {
        const event = parseEvent(line);
        if (!event) return;
        const recorded = record(index, event);
        first ??= recorded;
      }, 'repair');
      if (first) first.bytes = size;
    } finally {
      await handle.close();
    }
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
  if (!state.dirty || states.get(dir) !== state) return;
  if (!fs.existsSync(dir)) { discardState(dir); return; }
  state.dirty = false;
  try {
    await saveIndex(dir, state.index);
  } catch (error) {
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
    // Until the split is published, the legacy log remains authoritative.
    // Append there on migration failure so a later attempt includes new events.
    // Once published, each session file is authoritative even without an index.
    const published = state !== undefined || fs.existsSync(dir);
    const file = published ? transcriptPath(event.agentId, event.sessionId) : transcriptPath(event.agentId);
    const size = await appendLines(file, JSON.stringify(event) + '\n', state?.sizes);
    if (!state) return;
    const entry = record(state.index, event);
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
    for (const state of states.values()) {
      if (state.dirty || state.timer) void flushTranscript(state.agentId);
    }
    while (chains.size) await Promise.allSettled([...chains.values()]);
  } while ([...states.values()].some((state) => state.timer));
}

/**
 * Removes an entry of the transcript root, and only from there. A link is
 * refused rather than followed or removed, as is anything that isn't the
 * expected kind. False when it was refused; a missing entry is already removed.
 */
async function removeFromRoot(target: string, kind: 'folder' | 'file'): Promise<boolean> {
  if (path.dirname(path.resolve(target)) !== path.resolve(transcriptDir())) return false;
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(target);
  } catch (error) {
    // telemetry-exempt: nothing there is already removed; anything else is the caller's to report.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
  if (kind === 'folder' ? !stat.isDirectory() : !stat.isFile()) return false;
  await fsp.rm(target, { recursive: kind === 'folder', force: true, maxRetries: 3 });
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
  try {
    return (await fsp.lstat(sessionDir(agentId))).isDirectory();
  } catch (error) {
    // telemetry-exempt: no folder has nothing to protect; anything else is the caller's to report.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

/**
 * Removes a deleted agent's transcript folder (media included) and its legacy
 * log (#4485). Waits for the agent's queued writes first, and drops any later
 * ones. Never throws: a failure is logged and the agent is still deleted.
 */
export async function removeAgentTranscripts(agentId: string): Promise<void> {
  try {
    const dir = sessionDir(agentId);
    await serialized(dir, async () => {
      if (!await isRemovableAgentFolder(agentId)) {
        appLog('core:chat', 'warn', 'Not removing chat transcripts: the agent id isn\'t a plain name, or its folder isn\'t an ordinary folder', { meta: { agentId } });
        return;
      }
      // Set here, in the queue: only what was queued after the removal is
      // fenced off, so a start queued before it can't lift the fence.
      removedDirs.add(dir);
      discardState(dir);
      migrationRetryAt.delete(dir);
      const refused: string[] = [];
      if (!await removeFromRoot(dir, 'folder')) refused.push('folder');
      // The legacy name replaces other characters, so it is only this agent's
      // when nothing was replaced.
      const legacy = transcriptPath(agentId);
      if (path.basename(legacy) === `${agentId}.jsonl` && !await removeFromRoot(legacy, 'file')) refused.push('legacy log');
      if (refused.length) {
        appLog('core:chat', 'warn', 'Left a deleted agent\'s chat transcripts that aren\'t ordinary files', { meta: { agentId, refused } });
      }
    });
  } catch (error) {
    // telemetry-exempt: best-effort cleanup; the agent is deleted either way.
    appLog('core:chat', 'warn', 'Could not remove a deleted agent\'s chat transcripts', { meta: { agentId, error: error instanceof Error ? error.message : String(error) } });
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

export interface ReadTranscriptOptions {
  /** Omitted means the most recently started or resumed session. */
  sessionId?: string;
  afterSeq?: number;
  tail?: number;
}

/** Bytes read per step when reading a tail from the end of the file. */
const TAIL_CHUNK_BYTES = 64 * 1024;

/**
 * Read only enough of the end of the file for `tail` lines, so frequent
 * pollers (MCP read_output) don't parse the whole transcript each time.
 */
async function readTailText(file: string, tail: number): Promise<string> {
  const handle = await fsp.open(file, 'r');
  try {
    const { size } = await handle.stat();
    let position = size;
    const chunks: Buffer[] = [];
    let newlines = 0;
    while (position > 0 && newlines <= tail) {
      const length = Math.min(TAIL_CHUNK_BYTES, position);
      position -= length;
      const buf = Buffer.alloc(length);
      await handle.read(buf, 0, length, position);
      chunks.unshift(buf);
      // Keep exactly the same 64 KiB window, including surplus rows that
      // can fill in for torn, foreign or filtered events in the last chunk.
      for (let nl = buf.indexOf(10); nl !== -1; nl = buf.indexOf(10, nl + 1)) {
        if (++newlines > tail) break;
      }
    }
    let text = (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)).toString('utf-8');
    // Drop a partial first line when we stopped mid-file (it may also split a UTF-8 sequence).
    if (position > 0) text = text.slice(text.indexOf('\n') + 1);
    return text;
  } finally {
    await handle.close();
  }
}

// Apply the same session and sequence filters before counting a row. Reading
// newest first avoids parsing hundreds of surplus events for a one-row poll.
function tailEvents(raw: string, id: string, tail: number, afterSeq?: number): ChatEvent[] {
  const events: ChatEvent[] = [];
  let end = raw.length;
  while (end > 0 && events.length < tail) {
    const nl = raw.lastIndexOf('\n', end - 1);
    if (nl + 1 < end) {
      const event = sessionEvent(raw.slice(nl + 1, end), id);
      if (event && (afterSeq === undefined || event.seq > afterSeq)) events.push(event);
    }
    end = nl;
  }
  return events.reverse();
}

export function readChatTranscript(agentId: string, opts: ReadTranscriptOptions = {}): Promise<ChatEvent[]> {
  return serialized(sessionDir(agentId), async () => {
    const index = await readIndex(agentId);
    const id = opts.sessionId ?? index.currentSessionId;
    if (!id) return [];
    const file = transcriptPath(agentId, id);
    let raw: string;
    try { raw = opts.tail ? await readTailText(file, opts.tail) : await readText(file); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; throw err; }
    if (opts.tail > 0 && Number.isSafeInteger(opts.tail)) return tailEvents(raw, id, opts.tail, opts.afterSeq);
    let events = parseEvents(raw).filter((e) => e.sessionId === id);
    if (opts.afterSeq !== undefined) events = events.filter((e) => e.seq > opts.afterSeq!);
    return opts.tail ? events.slice(-opts.tail) : events;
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
  dev: number;
  ino: number;
  mtimeMs: number;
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

async function readAt(handle: fsp.FileHandle, start: number, end: number): Promise<Buffer> {
  const buf = Buffer.alloc(Math.max(0, end - start));
  const { bytesRead } = await handle.read(buf, 0, buf.length, start);
  return buf.subarray(0, bytesRead);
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

/** The lines of [start, end), newest first, with where each starts. A range ending in a line break yields an empty last line. */
async function* linesBackward(handle: fsp.FileHandle, start: number, end: number): AsyncGenerator<{ text: string; start: number }> {
  let position = end;
  let parts: Buffer[] = [];
  while (position > start) {
    const length = Math.min(TAIL_CHUNK_BYTES, position - start);
    position -= length;
    const data = await readAt(handle, position, position + length);
    let lineEnd = data.length;
    for (let nl = lineEnd > 0 ? data.lastIndexOf(10, lineEnd - 1) : -1; nl !== -1; nl = lineEnd > 0 ? data.lastIndexOf(10, lineEnd - 1) : -1) {
      parts.unshift(data.subarray(nl + 1, lineEnd));
      yield { text: Buffer.concat(parts).toString('utf-8'), start: position + nl + 1 };
      parts = [];
      lineEnd = nl;
    }
    parts.unshift(data.subarray(0, lineEnd));
  }
  yield { text: Buffer.concat(parts).toString('utf-8'), start };
}

/** This file's scan, brought up to its current end. Rebuilt when the file was replaced, cut or rewritten. */
async function currentScan(handle: fsp.FileHandle, file: string, id: string, stat: fs.Stats): Promise<TranscriptScan> {
  let scan = scans.get(file);
  if (scan && (scan.sessionId !== id || scan.dev !== stat.dev || scan.ino !== stat.ino || stat.size < scan.scanned
    || (stat.size === scan.scanned && stat.mtimeMs !== scan.mtimeMs)
    || !(await readAt(handle, scan.scanned - scan.boundary.length, scan.scanned)).equals(scan.boundary))) scan = undefined;
  if (!scan) {
    scan = { sessionId: id, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, scanned: 0, boundary: Buffer.alloc(0), blocks: [], fold: chatSessionFold(), queued: [] };
  }
  // Out of the cache while it grows: a read that fails partway must not leave it half updated.
  scans.delete(file);
  if (stat.size > scan.scanned) {
    const target = scan;
    target.scanned = await scanLines(handle, target.scanned, stat.size, (text, start, end) => scanLine(target, text, start, end));
    target.boundary = await readAt(handle, Math.max(0, target.scanned - BOUNDARY_BYTES), target.scanned);
  }
  scan.mtimeMs = stat.mtimeMs;
  scans.delete(file);
  scans.set(file, scan);
  while (scans.size > SCAN_CACHE_MAX) scans.delete(scans.keys().next().value!);
  return scan;
}

async function openTranscript(file: string): Promise<fsp.FileHandle | undefined> {
  try { return await fsp.open(file, 'r'); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw err; }
}

/**
 * Part of a session, for a chat page: what `readChatTranscript` would return,
 * filtered by `shown` and `beforeSeq`, cut to what a page of `limit` can use.
 * Reads the end of the file, or with `beforeSeq` only blocks that can hold an
 * eligible seq. With `whole`, the fold covers every event of the session.
 */
export function readChatTranscriptPage(agentId: string, opts: RuntimeTranscriptPageOptions): Promise<RuntimeTranscriptPage> {
  return serialized(sessionDir(agentId), async () => {
    const index = await readIndex(agentId);
    const id = opts.sessionId ?? index.currentSessionId;
    const page: RuntimeTranscriptPage = { sessionId: id ?? null, lastSeq: undefined, events: [], ...(opts.whole && { fold: chatSessionFold() }) };
    if (!id) return page;
    const handle = await openTranscript(transcriptPath(agentId, id));
    if (!handle) return page;
    try {
      const stat = await handle.stat();
      const before = opts.beforeSeq;
      const scan = opts.whole || before !== undefined ? await currentScan(handle, transcriptPath(agentId, id), id, stat) : undefined;
      // Newest first. Without a scan, the file from its end.
      const all: Array<[number, number]> = scan
        ? [[scan.scanned, stat.size], ...scan.blocks.map((b): [number, number] => [b.start, b.end]).reverse()] : [[0, stat.size]];
      const eligibleIn = scan && before !== undefined
        ? [all[0], ...scan.blocks.filter((b) => b.minSeq < before).map((b): [number, number] => [b.start, b.end]).reverse()] : all;
      const tail: ChatEvent[] = [];
      let tailStart = stat.size;
      const want = opts.limit + 1;
      walk: for (const [start, end] of eligibleIn) {
        for await (const line of linesBackward(handle, start, end)) {
          const event = sessionEvent(line.text, id);
          if (!event) continue;
          if (before === undefined) page.lastSeq ??= event.seq;
          const shown = opts.shown ? opts.shown(event) : event;
          if (!shown || (before !== undefined && !(shown.seq < before))) continue;
          tail.push(shown);
          tailStart = line.start;
          if (tail.length >= want) break walk;
        }
      }
      tail.reverse();
      if (before !== undefined) {
        last: for (const [start, end] of all) {
          for await (const line of linesBackward(handle, start, end)) {
            const event = sessionEvent(line.text, id);
            if (event) { page.lastSeq = event.seq; break last; }
          }
        }
      }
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
      if (scan && opts.whole) {
        const fold = cloneChatSessionFold(scan.fold);
        if (stat.size > scan.scanned) {
          const event = sessionEvent((await readAt(handle, scan.scanned, stat.size)).toString('utf-8'), id);
          if (event && SESSION_FOLD_TYPES.has(event.type)) foldChatSession(fold, event);
        }
        page.fold = fold;
      }
      return page;
    } finally {
      await handle.close();
    }
  });
}

export interface ReadTranscriptAfterOptions {
  /** Omitted means the most recently started or resumed session. */
  sessionId?: string;
  /** Only events with a strictly greater seq. */
  afterSeq: number;
  /** Maximum number of eligible events to return, in file order. */
  limit: number;
}

export interface ReadTranscriptAfterPage {
  /** The session read, or null when there is none. */
  sessionId: string | null;
  /** The seq of the session's last valid event in file order; undefined when it has none. */
  lastSeq: number | undefined;
  /** Up to `limit` eligible events (`seq > afterSeq`), in file order. Empty when `afterSeq >= (lastSeq ?? 0)`. */
  events: ChatEvent[];
  /** True iff an eligible event exists after `events` with `seq < min(events)`. */
  hasOlder: boolean;
  /** True iff an eligible event exists after `events` with `seq > max(events)`. */
  hasNewer: boolean;
  /** True iff no session event precedes `events[0]` in the file. */
  reachedStart: boolean;
  /** True iff disorder or a duplicate at/below `max(events)` occurs after `events[0]`, requiring full-file parity. */
  hasDisorderOrBoundaryDup: boolean;
}

/**
 * Forward ranged read for `afterSeq` (#4449): returns the first `limit` eligible
 * events (`seq > afterSeq`) in file order using the validated block scan, plus
 * evidence of distinct older/newer eligible rows and boundary disorder/duplicates.
 * Verifies the file-backed `lastSeq` from the tail before scanning so unchanged
 * polls do not scan the whole file.
 */
export function readChatTranscriptAfter(agentId: string, opts: ReadTranscriptAfterOptions): Promise<ReadTranscriptAfterPage> {
  return serialized(sessionDir(agentId), async () => {
    const index = await readIndex(agentId);
    const id = opts.sessionId ?? index.currentSessionId;
    const empty: ReadTranscriptAfterPage = {
      sessionId: id ?? null, lastSeq: undefined, events: [],
      hasOlder: false, hasNewer: false, reachedStart: true, hasDisorderOrBoundaryDup: false,
    };
    if (!id) return empty;
    const file = transcriptPath(agentId, id);
    const handle = await openTranscript(file);
    if (!handle) return empty;
    try {
      const stat = await handle.stat();
      let lastSeq: number | undefined;
      for await (const line of linesBackward(handle, 0, stat.size)) {
        const event = sessionEvent(line.text, id);
        if (event) { lastSeq = event.seq; break; }
      }
      if (lastSeq === undefined || opts.afterSeq >= lastSeq) {
        return { ...empty, lastSeq };
      }
      const scan = await currentScan(handle, file, id, stat);
      const allRanges: LineBlock[] = [
        ...scan.blocks,
        ...(stat.size > scan.scanned ? [{ start: scan.scanned, end: stat.size, minSeq: -Infinity, maxSeq: Infinity }] : []),
      ];
      const events: ChatEvent[] = [];
      let minCollected = Infinity;
      let maxCollected = -Infinity;
      let prevCollected = -Infinity;
      let hasOlder = false;
      let hasNewer = false;
      let hasDisorderOrBoundaryDup = false;
      let sawEarlierEvent = false;
      let started = false;
      let doneCollecting = opts.limit <= 0;
      for (const range of allRanges) {
        if (!doneCollecting) {
          if (!started && range.maxSeq <= opts.afterSeq) {
            if (range.minSeq <= range.maxSeq) sawEarlierEvent = true;
            continue;
          }
          if (started && range.maxSeq <= opts.afterSeq) {
            if (!hasDisorderOrBoundaryDup) {
              for (const text of (await readAt(handle, range.start, range.end)).toString('utf-8').split('\n')) {
                if (sessionEvent(text, id)) { hasDisorderOrBoundaryDup = true; break; }
              }
            }
            continue;
          }
          for (const text of (await readAt(handle, range.start, range.end)).toString('utf-8').split('\n')) {
            const event = sessionEvent(text, id);
            if (!event) continue;
            if (!doneCollecting) {
              if (event.seq <= opts.afterSeq) {
                if (started) hasDisorderOrBoundaryDup = true;
                else sawEarlierEvent = true;
                continue;
              }
              started = true;
              if (event.seq < prevCollected) hasDisorderOrBoundaryDup = true;
              prevCollected = event.seq;
              events.push(event);
              if (event.seq < minCollected) minCollected = event.seq;
              if (event.seq > maxCollected) maxCollected = event.seq;
              if (events.length >= opts.limit) {
                doneCollecting = true;
                if (maxCollected < lastSeq) hasNewer = true;
              }
            } else {
              if (event.seq <= maxCollected) hasDisorderOrBoundaryDup = true;
              if (event.seq > opts.afterSeq) {
                if (event.seq < minCollected) hasOlder = true;
                if (event.seq > maxCollected) hasNewer = true;
              }
              if (hasOlder && hasNewer && hasDisorderOrBoundaryDup) break;
            }
          }
        } else {
          if (hasOlder && hasNewer && hasDisorderOrBoundaryDup) break;
          const canOlder = !hasOlder && range.maxSeq > opts.afterSeq && range.minSeq < minCollected;
          const canNewer = !hasNewer && range.maxSeq > maxCollected;
          const canDisorderOrDup = !hasDisorderOrBoundaryDup && range.minSeq <= maxCollected;
          if (!canOlder && !canNewer && !canDisorderOrDup) continue;
          for (const text of (await readAt(handle, range.start, range.end)).toString('utf-8').split('\n')) {
            const event = sessionEvent(text, id);
            if (!event) continue;
            if (event.seq <= maxCollected) hasDisorderOrBoundaryDup = true;
            if (event.seq > opts.afterSeq) {
              if (event.seq < minCollected) hasOlder = true;
              if (event.seq > maxCollected) hasNewer = true;
            }
            if (hasOlder && hasNewer && hasDisorderOrBoundaryDup) break;
          }
        }
      }
      return { sessionId: id, lastSeq, events, hasOlder, hasNewer, reachedStart: !sawEarlierEvent, hasDisorderOrBoundaryDup };
    } finally {
      await handle.close();
    }
  });
}

/**
 * The first event with this seq in a session, as `findFullEvent` finds it in
 * `readChatTranscript(agentId, { sessionId })`. Reads only blocks whose seq range
 * holds `seq`, and parses only their lines.
 */
export function readChatTranscriptEvent(agentId: string, opts: { sessionId?: string; eventSessionId: string; seq: number }): Promise<ChatEvent | undefined> {
  return serialized(sessionDir(agentId), async () => {
    const index = await readIndex(agentId);
    const id = opts.sessionId ?? index.currentSessionId;
    if (!id || id !== opts.eventSessionId) return undefined;
    const file = transcriptPath(agentId, id);
    const handle = await openTranscript(file);
    if (!handle) return undefined;
    try {
      const stat = await handle.stat();
      const scan = await currentScan(handle, file, id, stat);
      const ranges = scan.blocks.filter((b) => b.minSeq <= opts.seq && opts.seq <= b.maxSeq).map((b): [number, number] => [b.start, b.end]);
      if (stat.size > scan.scanned) ranges.push([scan.scanned, stat.size]);
      for (const [start, end] of ranges) {
        for (const text of (await readAt(handle, start, end)).toString('utf-8').split('\n')) {
          const event = sessionEvent(text, id);
          if (event?.seq === opts.seq) return event;
        }
      }
      return undefined;
    } finally {
      await handle.close();
    }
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
export async function lastSeqFor(agentId: string, sessionId: string): Promise<number> {
  return serialized(sessionDir(agentId), async () => (await readIndex(agentId)).sessions.find((s) => s.sessionId === sessionId)?.lastSeq ?? 0);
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
    if (!crash && state.dirty && fs.existsSync(dir)) fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(state.index));
  }
  states.clear();
  scans.clear();
  migrationRetryAt.clear();
  removedDirs.clear();
  stagingCleanup = undefined;
}
