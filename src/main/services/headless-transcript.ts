/** A headless run's transcript: written to its file as it comes, and read back whole or by the page. */
import { app } from 'electron';
import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as path from 'path';
import { createInterface } from 'readline';
import { closingTranscriptByAgent, closingTranscripts, type HeadlessSession, runFinalizationStep, sessions } from './headless-session';
import { StreamJsonEvent } from './jsonl-parser';
import { appLog } from './log-service';
import { settleWithin } from './timing';
import { readTranscriptChunk, type TranscriptChunk, type TranscriptOpener } from './transcript-cursor';

/** Maximum in-memory transcript size in bytes before old events are evicted to reclaim memory. */
export let maxTranscriptBytes = 10 * 1024 * 1024; // 10 MB

/** Change the in-memory transcript cap. Primarily for testing. */
export function setMaxTranscriptBytes(bytes: number): void {
  maxTranscriptBytes = bytes;
}
/** How long a read of a just-ended run waits for its transcript to be written. */
export const TRANSCRIPT_SETTLE_WAIT_MS = 3_000;

/** End a run's transcript stream, tracking it until its writes are flushed (or failed). */
export function endTranscript(logStream: fs.WriteStream, agentId: string): void {
  let finish!: () => void;
  const flushed = new Promise<void>((resolve) => { finish = resolve; });
  closingTranscripts.add(flushed);
  closingTranscriptByAgent.set(agentId, flushed);
  void flushed.then(() => {
    closingTranscripts.delete(flushed);
    if (closingTranscriptByAgent.get(agentId) === flushed) closingTranscriptByAgent.delete(agentId);
  });
  try {
    logStream.end(finish);
  } catch (error) {
    finish();
    runFinalizationStep(agentId, 'transcript destroy', () => { logStream.destroy(); });
    throw error; // Let the finalizer diagnose synchronous end failures too.
  }
}

// Resolved lazily: index.ts may redirect userData (CLUBHOUSE_USER_DATA) after
// this module is imported, and transcripts must follow the isolated profile.
export function getLogsDir(): string {
  return path.join(app.getPath('userData'), 'agent-logs');
}
/** Where run records are kept: the root the remote run route anchors its reads to (#4668). */
export const headlessLogsDir = getLogsDir;

export async function ensureLogsDir(): Promise<void> {
  await fsPromises.mkdir(getLogsDir(), { recursive: true });
}

/**
 * Evict oldest events from the in-memory transcript to stay under the memory cap.
 * Events are already persisted to disk via the log stream, so no data is lost.
 */
export function evictOldEvents(session: HeadlessSession): void {
  const target = Math.floor(maxTranscriptBytes * 0.75);
  let removeBytes = 0;
  let removeCount = 0;

  while (
    removeCount < session.transcriptEventSizes.length &&
    (session.transcriptBytes - removeBytes) > target
  ) {
    removeBytes += session.transcriptEventSizes[removeCount];
    removeCount++;
  }

  if (removeCount > 0) {
    // Use splice (in-place) instead of slice — the spawnHeadless closure
    // captures local references to these arrays, so replacing them would
    // cause new events to be pushed to a stale reference.
    session.transcript.splice(0, removeCount);
    session.transcriptLines.splice(0, removeCount);
    session.transcriptEventSizes.splice(0, removeCount);
    session.transcriptBytes -= removeBytes;

    if (!session.transcriptEvicted) {
      session.transcriptEvicted = true;
      appLog('core:headless', 'warn', `Transcript memory cap reached, evicting old events`, {
        meta: {
          agentId: session.agentId,
          evictedCount: removeCount,
          remaining: session.transcript.length,
          bytesFreed: removeBytes,
        },
      });
    }
  }
}

/**
 * Append a single event to the session transcript and persist it to disk.
 *
 * Each event is stamped with `_ts` (epoch ms received) unless it already
 * carries a numeric one: stream-json events have no time of their own, and
 * the run monitor needs step times and durations from the persisted JSONL.
 */
export function appendTranscriptEvent(
  session: HeadlessSession,
  event: StreamJsonEvent,
  logStream: fs.WriteStream,
): void {
  if (typeof event === 'object' && event !== null && !Array.isArray(event) && typeof event._ts !== 'number') {
    event._ts = Date.now();
  }
  const serialized = JSON.stringify(event);
  const eventBytes = Buffer.byteLength(serialized, 'utf-8');

  session.transcript.push(event);
  session.transcriptLines.push(serialized);
  session.transcriptEventSizes.push(eventBytes);
  session.transcriptBytes += eventBytes;
  session.totalTranscriptEvents++;
  // Disk write is serialized + newline
  session.totalTranscriptBytesWritten += eventBytes + 1;

  logStream.write(serialized + '\n');
}

/**
 * With `open` (the remote run route's guarded opener, #4668), every disk read
 * below goes through the descriptor it returns. Without it, reads are as before.
 */
async function readWhole(open: TranscriptOpener | undefined, filePath: string): Promise<string> {
  if (!open) return fsPromises.readFile(filePath, 'utf-8');
  const fh = await open(filePath);
  try { return await fh.readFile('utf-8'); } finally { await fh.close(); }
}
async function openLines(open: TranscriptOpener | undefined, filePath: string): Promise<{ stream(): NodeJS.ReadableStream; size(): Promise<number>; close(): Promise<void> }> {
  if (!open) return { stream: () => fs.createReadStream(filePath, { encoding: 'utf-8' }), size: async () => (await fsPromises.stat(filePath)).size, close: async () => {} };
  const fh = await open(filePath);
  return { stream: () => fh.createReadStream({ encoding: 'utf-8', autoClose: false }), size: async () => (await fh.stat()).size, close: () => fh.close() };
}

export async function readTranscript(agentId: string, open?: TranscriptOpener): Promise<string | null> {
  // First check in-memory session
  const session = sessions.get(agentId);
  if (session) {
    // When old events have been evicted, disk has the complete transcript
    if (session.transcriptEvicted) {
      try {
        return await readWhole(open, session.transcriptPath);
      } catch { /* telemetry-exempt: preserve the existing best-effort cleanup or partial transcript fallback */
        // Fall through to partial in-memory transcript
      }
    }
    return session.transcriptLines.join('\n');
  }

  // A run that just ended may still be writing its transcript: the exit is
  // reported at once, before the file is complete. Wait for it, briefly; on a
  // timeout read what is there, as before.
  const closing = closingTranscriptByAgent.get(agentId);
  if (closing) {
    await settleWithin(closing, TRANSCRIPT_SETTLE_WAIT_MS);

  }

  // Fall back to disk for completed sessions
  const transcriptPath = path.join(getLogsDir(), `${agentId}.jsonl`);
  try {
    return await readWhole(open, transcriptPath);
  } catch { /* telemetry-exempt: preserve the existing best-effort cleanup or partial transcript fallback */
    return null;
  }
}

export interface TranscriptInfo {
  totalEvents: number;
  fileSizeBytes: number;
}

export interface TranscriptPage {
  events: StreamJsonEvent[];
  totalEvents: number;
}

/**
 * Return metadata about a transcript without loading event data.
 * For active sessions, returns O(1) running counters maintained as events
 * are appended — no file I/O required even when old events have been evicted.
 * For completed sessions (no in-memory session), falls back to disk.
 */
export async function getTranscriptInfo(agentId: string, open?: TranscriptOpener): Promise<TranscriptInfo | null> {
  // Active session — use running counters (O(1), no file I/O)
  const session = sessions.get(agentId);
  if (session) {
    return {
      totalEvents: session.totalTranscriptEvents,
      fileSizeBytes: session.totalTranscriptBytesWritten,
    };
  }

  // Completed session — stream from disk
  const transcriptPath = path.join(getLogsDir(), `${agentId}.jsonl`);
  let lines: Awaited<ReturnType<typeof openLines>> | undefined;
  try {
    lines = await openLines(open, transcriptPath);
    const stat = { size: await lines.size() };
    const rl = createInterface({ input: lines.stream(), crlfDelay: Infinity });

    let lineCount = 0;
    for await (const line of rl) {
      if (line.trim()) lineCount++;
    }

    return { totalEvents: lineCount, fileSizeBytes: stat.size };
  } catch { /* telemetry-exempt: preserve the existing best-effort cleanup or partial transcript fallback */
    return null;
  } finally {
    await lines?.close().catch(() => {}); // telemetry-exempt: closing a read-only descriptor
  }
}

/**
 * Read transcript events from a byte cursor (see transcript-cursor.ts). The
 * run monitor pages with this: it never re-reads the file, never consumes a
 * line that's still being written, and steps over malformed lines.
 */
export async function readTranscriptFrom(agentId: string, cursor: number, open?: TranscriptOpener): Promise<TranscriptChunk | null> {
  const transcriptPath = sessions.get(agentId)?.transcriptPath ?? path.join(getLogsDir(), `${agentId}.jsonl`);
  return readTranscriptChunk(transcriptPath, cursor, { open });
}

/**
 * Return a page of parsed transcript events.
 * `offset` is the 0-based event index; `limit` is the max events to return.
 * Events are returned in chronological order.
 *
 * Streams the JSONL file line-by-line so that only the lines within the
 * requested page window are JSON-parsed. Lines before `offset` and after
 * `offset + limit` are counted but not parsed, avoiding the O(N) parse cost
 * of the previous read-everything-then-slice approach.
 */
export async function readTranscriptPage(
  agentId: string,
  offset: number,
  limit: number,
  open?: TranscriptOpener,
): Promise<TranscriptPage | null> {
  // In-memory session (not evicted)
  const session = sessions.get(agentId);
  if (session && !session.transcriptEvicted) {
    const total = session.transcript.length;
    const events = session.transcript.slice(offset, offset + limit);
    return { events, totalEvents: total };
  }

  // Disk: stream lines to avoid loading the entire file into memory and
  // only JSON.parse the lines within the requested page window.
  const transcriptPath = session?.transcriptPath ?? path.join(getLogsDir(), `${agentId}.jsonl`);
  let lines: Awaited<ReturnType<typeof openLines>> | undefined;
  try {
    lines = await openLines(open, transcriptPath);
    const stream = lines.stream();
    const rl = createInterface({ input: stream, crlfDelay: Infinity });

    let lineIndex = 0;
    const events: StreamJsonEvent[] = [];

    for await (const line of rl) {
      if (!line.trim()) continue;

      // Only parse lines within the requested page window
      if (lineIndex >= offset && events.length < limit) {
        try { events.push(JSON.parse(line) as StreamJsonEvent); } catch { /* telemetry-exempt: preserve the existing best-effort cleanup or partial transcript fallback */ /* skip malformed */ }
      }

      lineIndex++;
    }

    return { events, totalEvents: lineIndex };
  } catch { /* telemetry-exempt: preserve the existing best-effort cleanup or partial transcript fallback */
    return null;
  } finally {
    await lines?.close().catch(() => {}); // telemetry-exempt: closing a read-only descriptor
  }
}
