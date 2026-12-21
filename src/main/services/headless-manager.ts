import { settleWithin } from './timing';
import { redactSpawnArgs, LogRedactor } from '../../shared/log-redaction';
import { spawn as cpSpawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { createInterface } from 'readline';
import { StringDecoder } from 'string_decoder';
import { app } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { JsonlParser, StreamJsonEvent } from './jsonl-parser';
import { getShellEnvironment, cleanSpawnEnv } from '../util/shell';
import { appLog } from './log-service';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import * as annexEventBus from './annex-event-bus';
import { broadcastAgentExit } from './agent-exit-broadcast';
import { HeadlessOutputKind } from '../orchestrators/types';
import { StaleSweeper } from './stale-sweeper';
import { claimTreeCleanupFailureLog, killStructuredChild, ownStructuredChildTree, resolveStructuredSpawn, StructuredTreeCleanupError, structuredTreeCleanupError, treeCleanupDiagnostics } from '../orchestrators/adapters/structured-spawn';
import { validateSpawnCwd } from './pty-manager';
import { readTranscriptChunk, type TranscriptChunk, type TranscriptOpener } from './transcript-cursor';
import { agentKillRequested, agentKillStage, agentOutput, agentRunStarted, agentSwept } from '../telemetry/agent-telemetry';
import type { HookEventKind, TurnOutcome } from '../../shared/types';
import { finishHeadlessTurn, publishFromHookEvent, startHeadlessTurn, type HeadlessTurn } from './app-event-bus';
import { knownQuickAgents, type QuickAgentRun } from './quick-agent-events';
import { HeadlessUsageAccumulator } from './headless-usage';
import { logHeadlessRunUsage } from './agent-runtime/usage-attribution-log';

/** Maximum in-memory transcript size in bytes before old events are evicted to reclaim memory. */
let maxTranscriptBytes = 10 * 1024 * 1024; // 10 MB

/** Maximum in-memory stderr buffer in bytes before old chunks are evicted. */
let maxStderrBytes = 64 * 1024; // 64 KB

/** Change the in-memory transcript cap. Primarily for testing. */
export function setMaxTranscriptBytes(bytes: number): void {
  maxTranscriptBytes = bytes;
}

/** Change the in-memory stderr cap. Primarily for testing. */
export function setMaxStderrBytes(bytes: number): void {
  maxStderrBytes = bytes;
}

interface HeadlessSession {
  logRedactor?: LogRedactor;
  process: ChildProcess;
  agentId: string;
  outputKind: HeadlessOutputKind;
  parser: JsonlParser | null;
  /** Provider-specific translation into stream-json; identity when absent. */
  normalizeEvent: ((raw: StreamJsonEvent) => StreamJsonEvent[]) | null;
  transcript: StreamJsonEvent[];
  /** Pre-serialized JSON string for each event, parallel to `transcript`. */
  transcriptLines: string[];
  /** Byte size of each serialized event, parallel to `transcript`. */
  transcriptEventSizes: number[];
  /** Total in-memory transcript size in bytes. */
  transcriptBytes: number;
  /** True once events have been evicted from the in-memory transcript. */
  transcriptEvicted: boolean;
  /** Total events ever written (including evicted). Used for O(1) metadata lookups. */
  totalTranscriptEvents: number;
  /** Total bytes written to the transcript file on disk. */
  totalTranscriptBytesWritten: number;
  transcriptPath: string;
  startedAt: number;
  turn: HeadlessTurn;
  quickRun?: QuickAgentRun;
  /** The run's token figures, kept as events arrive (headless-usage.ts). */
  usage: HeadlessUsageAccumulator;
  /** What the run was started with, from the spawn: the usage line's fallback when there's no quick-run record. */
  runSettings?: { provider: string; model?: string; effort?: string };
  resultOutcome?: TurnOutcome;
  processGroup?: boolean;
  requireSuccessfulResult?: boolean;
  /** Includes asynchronous Windows descendant cleanup before transcript completion. */
  finalization?: Promise<void>;
  textBuffer?: string;
  /** Timer for force-kill escalation in kill(). */
  killTimer?: ReturnType<typeof setTimeout>;
  /** kill() was called: an exit from here on is a stop. */
  stopRequested?: boolean;
  /** Registry callback, invoked by the session finalizer. */
  onExitCallback?: (agentId: string, exitCode: number) => void;
  /** Exit event time, or first observation of an exited process if that event was missed. */
  exitedAt?: number;
  /** Shared, idempotent finalization for close, error, and stale sweep. */
  finalize?: (code: number | null, signal: NodeJS.Signals | null, error?: Error) => void;
  /** Last stdout from the CLI, for diagnosing a run that looks stuck (#2813). */
  lastOutputAt?: number;
  /** When the first `result` event arrived. */
  resultSeenAt?: number;
  /** How many of each raw `type` the CLI emitted, before normalization. */
  rawEventTypes: Map<string, number>;
  /** Report a quiet run again once it has been quiet this long. */
  nextLiveReportMs: number;
}

const sessions = new Map<string, HeadlessSession>();

/** Transcript files still being written after their run exited; shutdown waits for them (#2053). */
const closingTranscripts = new Set<Promise<void>>();
/** Each agent's latest transcript still being written after its run exited, for readTranscript. */
const closingTranscriptByAgent = new Map<string, Promise<void>>();
/** How long a read of a just-ended run waits for its transcript to be written. */
export const TRANSCRIPT_SETTLE_WAIT_MS = 3_000;

/** End a run's transcript stream, tracking it until its writes are flushed (or failed). */
function endTranscript(logStream: fs.WriteStream, agentId: string): void {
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

/** A failed output or observer step must not strand the rest of finalization. */
function runFinalizationStep(agentId: string, step: string, action: () => void): void {
  try {
    action();
  } catch (error) {
    // telemetry-exempt: Diagnose locally even when telemetry is off; continue mandatory teardown.
    appLog('core:headless', 'error', 'Headless finalization step failed', {
      meta: { agentId, step, error: error instanceof Error ? error.message : String(error) },
    });
  }
}

/** Old output may finish its transcript, but must not change a replacement's status. */
function canEmitSessionHooks(session: HeadlessSession): boolean {
  return sessions.get(session.agentId) === session;
}

function cleanupHeadlessSession(agentId: string): void {
  const session = sessions.get(agentId);
  if (session?.killTimer) {
    clearTimeout(session.killTimer);
  }
  session?.logRedactor?.endRun();
  sessions.delete(agentId);
}

/** A live run is first reported after this long without output, then at each doubling. */
const LIVE_REPORT_QUIET_MS = 60_000;

/** Distinct raw event types kept per run, so a CLI can't grow this without bound. */
const MAX_RAW_EVENT_TYPES = 32;
const MAX_RAW_EVENT_TYPE_LENGTH = 48;

/**
 * Facts for diagnosing a run that looks stuck (#2813). Event type names and
 * counts only: never prompt, output or tool content.
 */
function runDiagnostics(session: HeadlessSession): Record<string, unknown> {
  const now = Date.now();
  return {
    agentId: session.agentId,
    pid: session.process.pid,
    runMs: now - session.startedAt,
    msSinceLastEvent: session.lastOutputAt === undefined ? null : now - session.lastOutputAt,
    resultSeen: session.resultSeenAt !== undefined,
    msSinceResult: session.resultSeenAt === undefined ? null : now - session.resultSeenAt,
    events: session.totalTranscriptEvents,
    rawEventTypes: Object.fromEntries(session.rawEventTypes),
  };
}

function noteRawEvent(session: HeadlessSession, raw: StreamJsonEvent): void {
  const type = typeof raw?.type === 'string' ? raw.type.slice(0, MAX_RAW_EVENT_TYPE_LENGTH) : '(none)';
  const known = session.rawEventTypes.has(type);
  const key = known || session.rawEventTypes.size < MAX_RAW_EVENT_TYPES ? type : '(other)';
  session.rawEventTypes.set(key, (session.rawEventTypes.get(key) ?? 0) + 1);
}

/** Node sets exitCode on a normal exit and signalCode on a kill, never both. */
function hasExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || (proc.signalCode ?? null) !== null;
}

/** Allow stdout/stderr to drain for at least one sweep interval after exit. */
const EXIT_CLOSE_GRACE_MS = 30_000;

const staleSweeper = new StaleSweeper<HeadlessSession>(sessions, {
  // Exited with no close: a child still holds its stdout open (#2813).
  isStale: (_agentId, session) => {
    if (!hasExited(session.process)) return false;
    session.exitedAt ??= Date.now();
    return Date.now() - session.exitedAt >= EXIT_CLOSE_GRACE_MS;
  },
  onStale: (agentId, session) => {
    const signal = session.process.signalCode ?? null;
    appLog('core:headless', 'warn', 'Stale headless session detected, cleaning up', {
      meta: { ...runDiagnostics(session), exitCode: session.process.exitCode, signal },
    });
    agentSwept(agentId);
    session.finalize?.(session.process.exitCode, signal);
  },
  onLive: (_agentId, session) => {
    const quietMs = Date.now() - (session.lastOutputAt ?? session.startedAt);
    if (quietMs < session.nextLiveReportMs) return;
    session.nextLiveReportMs *= 2;
    const level = session.resultSeenAt !== undefined ? 'warn' : 'info';
    appLog('core:headless', level, 'Headless run still live and quiet', { meta: runDiagnostics(session) });
  },
});

export function startStaleSweep(): void {
  staleSweeper.start();
}

export function stopStaleSweep(): void {
  staleSweeper.stop();
}

// Resolved lazily: index.ts may redirect userData (CLUBHOUSE_USER_DATA) after
// this module is imported, and transcripts must follow the isolated profile.
function getLogsDir(): string {
  return path.join(app.getPath('userData'), 'agent-logs');
}
/** Where run records are kept: the root the remote run route anchors its reads to (#4668). */
export const headlessLogsDir = getLogsDir;

async function ensureLogsDir(): Promise<void> {
  await fsPromises.mkdir(getLogsDir(), { recursive: true });
}

/**
 * Evict oldest events from the in-memory transcript to stay under the memory cap.
 * Events are already persisted to disk via the log stream, so no data is lost.
 */
function evictOldEvents(session: HeadlessSession): void {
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
 * Evict oldest stderr chunks from the in-memory buffer to stay under the cap.
 * stderr is only retained for exit diagnostics, so keeping a recent window is sufficient.
 */
function evictOldStderrChunks(
  stderrChunks: string[],
  stderrChunkSizes: number[],
  stderrBytes: number,
): number {
  const target = Math.floor(maxStderrBytes * 0.75);
  let removeBytes = 0;
  let removeCount = 0;

  while (
    removeCount < stderrChunkSizes.length &&
    (stderrBytes - removeBytes) > target
  ) {
    removeBytes += stderrChunkSizes[removeCount];
    removeCount++;
  }

  if (removeCount > 0) {
    stderrChunks.splice(0, removeCount);
    stderrChunkSizes.splice(0, removeCount);
    return stderrBytes - removeBytes;
  }

  return stderrBytes;
}

export function isHeadless(agentId: string): boolean {
  return sessions.has(agentId);
}

/** True when the headless session for `agentId` got a PID (the binary started). */
export function hasPid(agentId: string): boolean {
  return sessions.get(agentId)?.process.pid !== undefined;
}

// ── Spawn Helpers ───────────────────────────────────────────────────────────

/** Mutable I/O state shared between stdout, stderr, and exit handlers. */
interface IOState {
  stdoutBytes: number;
  stderrChunks: string[];
  stderrChunkSizes: number[];
  stderrBytes: number;
  stderrForLog?: string;
}

/** Build the cleaned environment for the spawned process. */
function prepareSpawnEnv(extraEnv?: Record<string, string>): Record<string, string> {
  return cleanSpawnEnv({ ...getShellEnvironment(), ...extraEnv });
}

/**
 * Spawn the child process with the shared structured-spawn rules
 * (resolveStructuredSpawn): an npm shim runs as node on its script, another
 * `.cmd`/`.bat` shim or a command prefix runs through cmd.exe with a
 * pre-escaped line, and anything else is spawned directly. On POSIX a
 * command prefix runs in `sh` first, then exec replaces the shell with the
 * agent binary.
 */
function spawnProcess(
  binary: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  commandPrefix?: string,
  processGroup = false,
): ChildProcess {
  const cmd = resolveStructuredSpawn(binary, args, commandPrefix);
  const startedAt = Date.now();
  const child = cpSpawn(cmd.binary, cmd.args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(processGroup && process.platform !== 'win32' && { detached: true }),
    ...(cmd.windowsVerbatimArguments && { windowsVerbatimArguments: true }),
  });
  if (processGroup) ownStructuredChildTree(child, startedAt);
  return child;
}

/** Create and initialize a HeadlessSession record. */
function createSessionRecord(
  agentId: string,
  proc: ChildProcess,
  outputKind: HeadlessOutputKind,
  transcriptPath: string,
  onExit?: (agentId: string, exitCode: number) => void,
  createEventNormalizer?: () => (raw: StreamJsonEvent) => StreamJsonEvent[],
  turn = startHeadlessTurn(agentId),
  quickRun = knownQuickAgents().get(agentId),
): HeadlessSession {
  const parser = outputKind === 'stream-json' ? new JsonlParser() : null;
  return {
    process: proc,
    agentId,
    outputKind,
    parser,
    normalizeEvent: createEventNormalizer ? createEventNormalizer() : null,
    transcript: [],
    transcriptLines: [],
    transcriptEventSizes: [],
    transcriptBytes: 0,
    transcriptEvicted: false,
    totalTranscriptEvents: 0,
    totalTranscriptBytesWritten: 0,
    transcriptPath,
    startedAt: Date.now(),
    turn,
    quickRun,
    onExitCallback: onExit,
    rawEventTypes: new Map(),
    nextLiveReportMs: LIVE_REPORT_QUIET_MS,
    usage: new HeadlessUsageAccumulator(),
  };
}

/**
 * Append a single event to the session transcript and persist it to disk.
 *
 * Each event is stamped with `_ts` (epoch ms received) unless it already
 * carries a numeric one: stream-json events have no time of their own, and
 * the run monitor needs step times and durations from the persisted JSONL.
 */
function appendTranscriptEvent(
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
 * Wire the JSONL parser to the transcript, disk log, and hook event broadcast.
 * Only attaches listeners when the session has a parser (stream-json mode).
 */
function setupTranscriptPipeline(
  session: HeadlessSession,
  logStream: fs.WriteStream,
  agentId: string,
): () => void {
  const parser = session.parser;
  if (!parser) return () => {};

  // Track which content_block indices are tool_use (for matching content_block_stop)
  const activeToolBlocks = new Map<number, string>();
  // tool_use id → tool name, so post_tool events can name the tool they finish
  const toolNamesById = new Map<string, string>();

  const onLine = (raw: StreamJsonEvent) => {
    // JsonlParser also catches line-listener errors as malformed JSON. Diagnose
    // failures here so a throwing tail normalizer/write isn't silently lost.
    runFinalizationStep(agentId, 'transcript event', () => {
      noteRawEvent(session, raw);
      // One provider-specific raw line can expand to several events, or none.
      const events = session.normalizeEvent ? session.normalizeEvent(raw) : [raw];
      for (const event of events) handleTranscriptEvent(session, event, logStream, agentId, activeToolBlocks, toolNamesById);
    });
  };
  parser.on('line', onLine);
  return () => { parser.off('line', onLine); };
}

function handleTranscriptEvent(
  session: HeadlessSession,
  event: StreamJsonEvent,
  logStream: fs.WriteStream,
  agentId: string,
  activeToolBlocks: Map<number, string>,
  toolNamesById: Map<string, string>,
): void {
  appendTranscriptEvent(session, event, logStream);
  session.usage.note(event);
  if (event.type === 'result') {
    session.resultSeenAt ??= Date.now();
    // A provider can report failure with a successful process exit.
    const outcome = resultOutcome(event);
    if (session.resultOutcome !== 'failed') session.resultOutcome = outcome;
  }

  // Log first event for diagnostics
  if (session.transcript.length === 1) {
    appLog('core:headless', 'info', `First JSONL event received`, {
      meta: { agentId, type: event.type },
    });
  }

  // Evict old events if in-memory transcript exceeds the cap
  if (session.transcriptBytes > maxTranscriptBytes) {
    evictOldEvents(session);
  }

  // Emit hook events to renderer + annex event bus for status tracking
  if (!canEmitSessionHooks(session)) return;
  const hookEvents = mapToHookEvent(event, activeToolBlocks, toolNamesById);
  for (const hookEvent of hookEvents) {
    broadcastToAllWindows(IPC.AGENT.HOOK_EVENT, agentId, hookEvent);
    annexEventBus.emitHookEvent(agentId, hookEvent);
    publishFromHookEvent(agentId, hookEvent);
  }
}

/** Emit initial notification for text mode so HeadlessAgentView shows activity. */
function emitTextModeNotification(agentId: string, outputKind: HeadlessOutputKind): void {
  if (outputKind !== 'text') return;

  const textNotification = {
    kind: 'notification' as const,
    message: 'Agent running (text output — live events unavailable)',
    timestamp: Date.now(),
  };
  broadcastToAllWindows(IPC.AGENT.HOOK_EVENT, agentId, textNotification);
  annexEventBus.emitHookEvent(agentId, textNotification);
}

/** Wire stdout data to the JSONL parser or text buffer. */
function setupStdoutHandler(
  proc: ChildProcess,
  session: HeadlessSession,
  agentId: string,
  io: IOState,
): () => void {
  // Decode incrementally so a multi-byte UTF-8 character split across two
  // chunks is reassembled instead of becoming U+FFFD replacement chars.
  const decoder = new StringDecoder('utf8');
  const consume = (str: string) => {
    if (session.parser) {
      session.parser.feed(str);
    } else {
      session.textBuffer = (session.textBuffer || '') + str;
    }
  };
  const onData = (chunk: Buffer) => {
    const str = decoder.write(chunk);
    session.lastOutputAt = Date.now();
    session.nextLiveReportMs = LIVE_REPORT_QUIET_MS;
    io.stdoutBytes += chunk.length;
    agentOutput(agentId, chunk.length);
    if (io.stdoutBytes === chunk.length) {
      // First stdout chunk — log it for diagnostics
      appLog('core:headless', 'info', `First stdout data`, {
        meta: { agentId, bytes: chunk.length, preview: str.slice(0, 200) },
      });
    }
    consume(str);
  };
  let ended = false;
  const onEnd = () => {
    if (ended) return;
    ended = true;
    const tail = decoder.end();
    if (tail) consume(tail);
  };
  proc.stdout?.on('data', onData);
  proc.stdout?.on('end', onEnd);
  return () => {
    proc.stdout?.off('data', onData);
    proc.stdout?.off('end', onEnd);
    onEnd();
  };
}

/** Wire stderr data to a bounded buffer and broadcast as notifications. */
function setupStderrHandler(
  proc: ChildProcess,
  session: HeadlessSession,
  agentId: string,
  io: IOState,
): () => void {
  const decoder = new StringDecoder('utf8');
  const stderrLog = (session.logRedactor ?? new LogRedactor()).stream();
  const logStderr = (text: string, retain = true) => {
    if (!text) return;
    if (retain) io.stderrForLog = ((io.stderrForLog ?? '') + text).slice(-2000);
    if (text.trim()) appLog('core:headless', 'warn', 'stderr', { meta: { agentId, message: session.logRedactor?.text(text.trim()) ?? text.trim() } });
  };
  const consume = (str: string) => {
    const msg = str.trim();
    if (!msg) { logStderr(stderrLog.feed(str)); return; }

    const msgBytes = Buffer.byteLength(msg, 'utf-8');
    io.stderrChunks.push(msg);
    io.stderrChunkSizes.push(msgBytes);
    io.stderrBytes += msgBytes;

    if (io.stderrBytes > maxStderrBytes) {
      io.stderrBytes = evictOldStderrChunks(io.stderrChunks, io.stderrChunkSizes, io.stderrBytes);
      io.stderrForLog = '';
    }
    logStderr(stderrLog.feed(str), io.stderrChunks.length > 0);

    // Forward stderr to renderer + annex so headless view can show errors
    if (!canEmitSessionHooks(session)) return;
    const stderrNotification = {
      kind: 'notification' as const,
      message: msg,
      timestamp: Date.now(),
    };
    broadcastToAllWindows(IPC.AGENT.HOOK_EVENT, agentId, stderrNotification);
    annexEventBus.emitHookEvent(agentId, stderrNotification);
  };
  const onData = (chunk: Buffer) => consume(decoder.write(chunk));
  let ended = false;
  const onEnd = () => {
    if (ended) return;
    ended = true;
    consume(decoder.end());
    logStderr(stderrLog.flush());
  };
  proc.stderr?.on('data', onData);
  proc.stderr?.on('end', onEnd);
  return () => {
    proc.stderr?.off('data', onData);
    proc.stderr?.off('end', onEnd);
    onEnd();
  };
}

/**
 * Map a child process close result to a single exit code. A process killed by
 * a signal has a null code; report it as 128 + signal number (the shell
 * convention) so callers never mistake a kill for success.
 */
export function resolveExitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  if (!signal) return 0;
  const signum = os.constants.signals[signal];
  return signum ? 128 + signum : 1;
}

/**
 * A run's exit code. On Windows the tree kill (taskkill /F) ends a process
 * with code 1 and no signal, where child.kill() gave SIGTERM; a stopped run
 * that ends that way is still reported as stopped (128 + SIGTERM), not as a
 * failure (#3160).
 */
function runExitCode(session: HeadlessSession, code: number | null, signal: NodeJS.Signals | null): number {
  const treeKilled = !signal && code === 1 && session.stopRequested && process.platform === 'win32';
  return treeKilled ? resolveExitCode(null, 'SIGTERM') : resolveExitCode(code, signal);
}

/** Bytes of stderr kept on the exit broadcast, so a failed run can show why. */
const STDERR_TAIL_BYTES = 4 * 1024;

/**
 * The last ~4 KB of the run's stderr, or undefined when it wrote none. Passed
 * as `lastOutput` on the exit broadcast so the renderer can keep it on the
 * completed record after the session is gone.
 */
function stderrTail(io: IOState): string | undefined {
  const all = io.stderrChunks.join('\n');
  if (!all.trim()) return undefined;
  if (Buffer.byteLength(all, 'utf-8') <= STDERR_TAIL_BYTES) return all;
  // Slice by bytes, then drop a partial leading UTF-8 character.
  const tail = Buffer.from(all, 'utf-8').subarray(-STDERR_TAIL_BYTES).toString('utf-8');
  return tail.replace(/^�+/, '');
}

/**
 * Wire the process close and error handlers.
 *
 * Handles parser flushing, text-mode result synthesis, session cleanup,
 * and exit broadcasting. Guards against the CQ-2 race condition where an
 * old process's close handler fires after a replacement session is stored.
 */
function setupExitHandlers(
  proc: ChildProcess,
  session: HeadlessSession,
  logStream: fs.WriteStream,
  agentId: string,
  outputKind: HeadlessOutputKind,
  io: IOState,
  finishStdout: () => void,
  finishStderr: () => void,
  detachParser: () => void,
): void {
  let finalized = false;
  const noteExit = () => { session.exitedAt ??= Date.now(); };
  proc.on('exit', noteExit);

  const finalize: NonNullable<HeadlessSession['finalize']> = async (code, signal, error) => {
    if (finalized) return;
    finalized = true;
    if (session.processGroup && process.platform === 'win32') {
      try { await killStructuredChild(proc, { endStdin: false, processGroup: true, force: true }); }
      catch (cleanupError) { /* telemetry-exempt: preserve the existing best-effort cleanup or partial transcript fallback */ error = structuredTreeCleanupError(cleanupError); }
    }
    session.logRedactor?.endRun();
    proc.off('exit', noteExit);
    if (session.killTimer) clearTimeout(session.killTimer);
    // A descendant may still own the pipes. Stop accepting output before
    // flushing decoders/parser and ending the transcript, including on error.
    runFinalizationStep(agentId, 'stdout finish', finishStdout);
    runFinalizationStep(agentId, 'stderr finish', finishStderr);
    const exitCode = error ? 1 : runExitCode(session, code, signal);

    runFinalizationStep(agentId, 'parser flush', () => { session.parser?.flush(); });
    runFinalizationStep(agentId, 'parser detach', detachParser);
    if (error instanceof StructuredTreeCleanupError) {
      session.resultOutcome = 'failed';
      runFinalizationStep(agentId, 'incomplete tree cleanup', () => appendTranscriptEvent(session, { type: 'result', subtype: 'error_cleanup', is_error: true, result: error.message }, logStream));
    }
    if (session.requireSuccessfulResult && session.resultOutcome === undefined && !session.stopRequested) {
      session.resultOutcome = 'failed';
      runFinalizationStep(agentId, 'missing terminal result', () => appendTranscriptEvent(session, { type: 'result', subtype: 'error', is_error: true, result: 'The CLI exited without a terminal result.' }, logStream));
    }
    const outcome: TurnOutcome = session.stopRequested || !canEmitSessionHooks(session) || session.turn.outcome === 'interrupted' ? 'interrupted'
      : session.resultOutcome === 'interrupted' ? 'interrupted'
      : error || exitCode !== 0 || session.resultOutcome === 'failed' || session.turn.outcome === 'failed' ? 'failed' : 'completed';
    const errorCategory = error ? 'process_error' : exitCode !== 0 ? 'process_exit' : 'provider_error';
    runFinalizationStep(agentId, 'turn end', () => finishHeadlessTurn(session.turn, outcome, errorCategory));
    runFinalizationStep(agentId, 'usage line', () => logHeadlessRunUsage({
      agentId,
      startedAt: session.startedAt,
      provider: session.quickRun?.display?.orchestrator ?? session.runSettings?.provider,
      model: session.quickRun?.display?.model ?? session.runSettings?.model,
      effort: session.quickRun?.display?.effort ?? session.runSettings?.effort,
      outcome,
      durationMs: (session.exitedAt ?? Date.now()) - session.startedAt,
      usage: session.usage.result(),
    }));

    // For text mode, synthesize a result transcript entry from buffered output
    if (outputKind === 'text' && session.textBuffer) {
      const resultEvent: StreamJsonEvent = {
        type: 'result',
        is_error: outcome === 'failed',
        result: session.textBuffer.trim(),
        duration_ms: Date.now() - session.startedAt,
        cost_usd: 0,
      };
      runFinalizationStep(agentId, 'text result', () => appendTranscriptEvent(session, resultEvent, logStream));

      if (canEmitSessionHooks(session)) {
        const stopEvent = {
          kind: 'stop' as const,
          outcome,
          message: session.textBuffer.trim().slice(0, 500),
          timestamp: Date.now(),
        };
        runFinalizationStep(agentId, 'text stop broadcast', () => broadcastToAllWindows(IPC.AGENT.HOOK_EVENT, agentId, stopEvent));
        runFinalizationStep(agentId, 'text stop event', () => annexEventBus.emitHookEvent(agentId, stopEvent));
      }
    }

    runFinalizationStep(agentId, 'transcript end', () => endTranscript(logStream, agentId));

    if (error) {
      appLog('core:headless', 'error', `Process error`, { meta: { agentId, error: session.logRedactor?.text(error.message) ?? error.message, ...treeCleanupDiagnostics(error) } });
    }

    // Only clean up and broadcast exit if this session has not been replaced.
    // When spawnHeadless replaces a session, the old process's close handler
    // fires after the new session is already stored — without this guard the
    // handler would delete the NEW session (CQ-2 race condition).
    const currentSession = sessions.get(agentId);
    if (currentSession === session) {
      cleanupHeadlessSession(agentId);

      appLog('core:headless', 'info', `Process exited`, {
        meta: { ...runDiagnostics(session), exitCode, signal, stdoutBytes: io.stdoutBytes, stderr: (io.stderrForLog ?? '').slice(-500) },
      });

      runFinalizationStep(agentId, 'registry exit', () => session.onExitCallback?.(agentId, exitCode));

      runFinalizationStep(agentId, 'exit broadcast', () => broadcastAgentExit(agentId, exitCode, error?.message || stderrTail(io), session.quickRun));
    } else {
      appLog('core:headless', 'info', `Old process exited after session replacement — skipping cleanup`, {
        meta: { agentId, exitCode, signal },
      });
    }
  };
  session.finalize = (...args) => {
    session.finalization ??= Promise.resolve(finalize(...args));
  };

  proc.on('close', (code, signal) => session.finalize!(code, signal ?? null));
  // Keep the error listener after finalization: late errors must be harmless.
  proc.on('error', (err) => {
    const details = treeCleanupDiagnostics(err);
    if (Object.keys(details).length && claimTreeCleanupFailureLog(err)) {
      appLog('core:headless', 'error', 'Process tree cleanup failed', { meta: { agentId, ...details } });
    }
    session.finalize!(1, null, err);
  });
}

// ── Main Entry Point ────────────────────────────────────────────────────────

export async function spawnHeadless(
  agentId: string,
  cwd: string,
  binary: string,
  args: string[],
  extraEnv?: Record<string, string>,
  outputKind: HeadlessOutputKind = 'stream-json',
  onExit?: (agentId: string, exitCode: number) => void,
  commandPrefix?: string,
  createEventNormalizer?: () => (raw: StreamJsonEvent) => StreamJsonEvent[],
  /**
   * Checked after each await (before an existing run is replaced, and just
   * before the process is spawned); throwing stops it there (#3613).
   */
  beforeSpawn?: () => void,
  /** Main-private display observation of this particular created session, with no launch effect. */
  observeCreated?: (isCurrent: () => boolean) => void,
  /** Display fallback plus opt-in lifecycle and result requirements from the provider command. */
  runSettings?: { provider: string; model?: string; effort?: string; processGroup?: boolean; requireSuccessfulResult?: boolean },
): Promise<void> {
  const quickRun = knownQuickAgents().get(agentId);
  await validateSpawnCwd(cwd);
  beforeSpawn?.();

  // Clean up any existing session
  if (sessions.has(agentId)) {
    kill(agentId);
    // End the old turn before the replacement can start emitting. Its late
    // close still flushes the transcript but cannot end the new turn.
    finishHeadlessTurn(sessions.get(agentId)!.turn, 'interrupted');
    // The old run has ended here even if its child never closes the pipes.
    sessions.get(agentId)!.logRedactor?.endRun();
  }

  await ensureLogsDir();
  beforeSpawn?.();
  const transcriptPath = path.join(getLogsDir(), `${agentId}.jsonl`);
  const env = prepareSpawnEnv(extraEnv);

  appLog('core:headless', 'info', `Spawning headless agent`, {
    meta: { agentId, binary, args: redactSpawnArgs(args), cwd, hasAnthropicKey: !!env.ANTHROPIC_API_KEY },
  });

  const logRedactor = new LogRedactor(args);
  const turn = startHeadlessTurn(agentId);
  let proc: ChildProcess;
  try {
    proc = spawnProcess(binary, args, cwd, env, commandPrefix, runSettings?.processGroup);
  } catch (error) {
    finishHeadlessTurn(turn, 'failed', 'process_error');
    throw error;
  }

  // Close stdin immediately — `-p` mode uses the CLI argument, not stdin.
  // An open stdin pipe can cause Claude Code to wait for input.
  proc.stdin?.end();

  if (!proc.pid) {
    appLog('core:headless', 'error', `Failed to spawn — no PID (binary may not exist)`, {
      meta: { agentId, binary },
    });
  } else {
    appLog('core:headless', 'info', `Process spawned`, { meta: { agentId, pid: proc.pid } });
  }

  const session = createSessionRecord(agentId, proc, outputKind, transcriptPath, onExit, createEventNormalizer, turn, quickRun);
  if (runSettings) session.runSettings = runSettings;
  session.processGroup = runSettings?.processGroup;
  session.requireSuccessfulResult = runSettings?.requireSuccessfulResult;
  session.logRedactor = logRedactor.startRun();
  sessions.set(agentId, session);
  try { observeCreated?.(() => sessions.get(agentId) === session && session.process === proc && !!proc.pid); }
  catch { /* telemetry-exempt: read-only display observations never affect process lifecycle. */ }
  agentRunStarted(agentId, 'headless');

  const logStream = fs.createWriteStream(transcriptPath, { flags: 'w' });
  logStream.on('error', (err: Error) => {
    appLog('core:headless', 'error', 'transcript stream error', { meta: { agentId, error: logRedactor.text(err.message) } });
  });
  const io: IOState = { stdoutBytes: 0, stderrChunks: [], stderrChunkSizes: [], stderrBytes: 0 };

  const detachParser = setupTranscriptPipeline(session, logStream, agentId);
  emitTextModeNotification(agentId, outputKind);
  const finishStdout = setupStdoutHandler(proc, session, agentId, io);
  const finishStderr = setupStderrHandler(proc, session, agentId, io);
  setupExitHandlers(proc, session, logStream, agentId, outputKind, io, finishStdout, finishStderr, detachParser);
}

/** @internal — exported for testing only */
export const _internal = {
  prepareSpawnEnv,
  spawnProcess,
  createSessionRecord,
  appendTranscriptEvent,
  emitTextModeNotification,
  setupTranscriptPipeline,
  setupStdoutHandler,
  setupStderrHandler,
  setupExitHandlers,
  mapToHookEvent,
  stderrTail,
  closingTranscripts,
  sessions,
};

export function kill(agentId: string): void {
  const session = sessions.get(agentId);
  if (!session) return;

  // Clear any existing kill timer to prevent leaks on double-call
  if (session.killTimer) clearTimeout(session.killTimer);

  const proc = session.process;
  agentKillRequested(agentId, 'other'); // no-op when the caller already named a trigger
  agentKillStage(agentId, 'sigterm');

  // Only a live process: one that already exited (a child holding its stdout,
  // #2813) keeps the exit it had.
  if (!hasExited(proc)) session.stopRequested = true;
  try {
    // The whole tree: on Windows a `.cmd` shim runs under cmd.exe, and
    // proc.kill() would stop only cmd.exe and leave the CLI running (#3160).
    // An owned POSIX group includes descendants; other POSIX runs keep SIGTERM.
    void killStructuredChild(proc, { endStdin: false, ...(session.processGroup && { processGroup: true }) })
      .catch((error) => proc.emit('error', structuredTreeCleanupError(error)));
  } catch { /* telemetry-exempt: preserve the existing best-effort cleanup or partial transcript fallback */ /* already dead */ }
  // The shared group terminator owns escalation even if the parent exits first.
  if (session.processGroup && process.platform !== 'win32') return;

  // Force kill after 5 seconds, guarded by process identity so a
  // replacement session spawned with the same agentId is not affected.
  session.killTimer = setTimeout(() => {
    const current = sessions.get(agentId);
    if (current && current.process === proc) {
      // SIGTERM worked, and a child holding stdout is delaying close. The sweep reports the exit.
      if (hasExited(proc) && !(session.processGroup && process.platform === 'win32')) return;
      agentKillStage(agentId, 'sigkill');
      try {
        if (session.processGroup && process.platform === 'win32') {
          void killStructuredChild(proc, { endStdin: false, processGroup: true, force: true })
            .catch((error) => proc.emit('error', structuredTreeCleanupError(error)));
        } else if (proc.kill('SIGKILL') === false) throw new Error('Kill signal was not delivered');
      } catch (error) {
        appLog('core:headless', 'warn', 'Failed to kill headless process', {
          meta: { agentId, error: error instanceof Error ? error.message : String(error) },
        });
        return; // Retain the live session for strict stop failure/retry.
      }
      // Keep the session until close or the sweep reports the exit. Dropping it
      // here loses the exit when a child holds stdout, so the view never ends (#2813).
    }
  }, 5000);
}

/** Past kill()'s SIGKILL step (5s), so a timeout means the close event was lost. */
const STOP_ALL_TIMEOUT_MS = 7_000;

/**
 * Stop every headless run for quit or update (#2053): SIGTERM each, SIGKILL
 * after 5s, and resolve once every process closed and its transcript file is
 * written. Bounded, so a lost close event can't hold up the quit.
 */
export async function stopAll(timeoutMs = STOP_ALL_TIMEOUT_MS): Promise<void> {
  const closes = [...sessions.entries()].map(([agentId, session]) => {
    const proc = session.process;
    const closed = hasExited(proc) && !session.processGroup
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
        proc.once('close', () => resolve());
        proc.once('error', () => resolve());
      });
    agentKillRequested(agentId, 'shutdown');
    kill(agentId);
    return closed.then(() => session.finalization);
  });
  if (!closes.length && !closingTranscripts.size) return;
  // Each close ends its transcript, so wait for the transcripts after the closes.
  const done = Promise.all(closes).then(() => Promise.all([...closingTranscripts])).then(() => false);
  const late = await settleWithin(done, timeoutMs, true);

  if (late) appLog('core:headless', 'warn', 'Headless runs did not all close before shutdown went on', { meta: { runs: closes.length, timeoutMs } });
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


/**
 * Map stream-json events to normalized hook events for the renderer.
 *
 * With --verbose, Claude Code emits conversation-level events:
 *   { type: "assistant", message: { content: [{ type: "tool_use", name, input }, ...] } }
 *   { type: "user", message: { content: [{ type: "tool_result", ... }] } }
 *   { type: "result", result: "...", cost_usd, duration_ms }
 *
 * Without --verbose (legacy streaming format):
 *   content_block_start, content_block_delta, content_block_stop, result
 */
interface MappedHookEvent {
  kind: HookEventKind;
  outcome?: TurnOutcome;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  message?: string;
  toolUseId?: string;
  timestamp: number;
}

function resultOutcome(event: StreamJsonEvent): TurnOutcome {
  if (event.subtype === 'cancelled') return 'interrupted';
  return event.is_error === true || (typeof event.subtype === 'string' && event.subtype.startsWith('error'))
    ? 'failed' : 'completed';
}

function mapToHookEvent(
  event: StreamJsonEvent,
  activeToolBlocks: Map<number, string>,
  toolNamesById: Map<string, string> = new Map(),
): MappedHookEvent[] {
  // The transcript stamp (appendTranscriptEvent) so hook events and persisted
  // events agree on when each step happened.
  const timestamp = typeof event?._ts === 'number' ? event._ts : Date.now();
  const results: MappedHookEvent[] = [];

  // --verbose format: assistant messages contain tool_use blocks
  if (event.type === 'assistant' && event.message) {
    const msg = event.message as { content?: Array<{ type: string; id?: string; name?: string; input?: Record<string, unknown>; text?: string }> };
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'tool_use' && block.name) {
          const toolUseId = typeof block.id === 'string' && block.id ? block.id : undefined;
          if (toolUseId) {
            // Codex re-reports a file_change's tool_use on completion; one
            // pre_tool per call keeps start/end pairing one-to-one.
            if (toolNamesById.has(toolUseId)) continue;
            toolNamesById.set(toolUseId, block.name);
          }
          results.push({ kind: 'pre_tool', toolName: block.name, toolInput: block.input, ...(toolUseId ? { toolUseId } : {}), timestamp });
        }
      }
    }
  }

  // --verbose format: user messages contain tool_result blocks (tool completed)
  if (event.type === 'user' && event.message) {
    const msg = event.message as { content?: Array<{ type: string; tool_use_id?: string }> };
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'tool_result') {
          const toolUseId = typeof block.tool_use_id === 'string' && block.tool_use_id ? block.tool_use_id : undefined;
          const toolName = toolUseId ? toolNamesById.get(toolUseId) : undefined;
          if (toolUseId) toolNamesById.delete(toolUseId);
          results.push({
            kind: 'post_tool',
            ...(toolName ? { toolName } : {}),
            ...(toolUseId ? { toolUseId } : {}),
            timestamp,
          });
        }
      }
    }
  }

  // result event (same in both formats)
  if (event.type === 'result') {
    results.push({
      kind: 'stop',
      outcome: resultOutcome(event),
      message: typeof event.result === 'string' ? event.result : undefined,
      timestamp,
    });
  }

  // Legacy streaming format fallback
  const index = typeof event.index === 'number' ? event.index : -1;
  if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
    const name = event.content_block.name || 'unknown';
    if (index >= 0) activeToolBlocks.set(index, name);
    results.push({ kind: 'pre_tool', toolName: name, timestamp });
  }
  if (event.type === 'content_block_stop' && index >= 0 && activeToolBlocks.has(index)) {
    const toolName = activeToolBlocks.get(index)!;
    activeToolBlocks.delete(index);
    results.push({ kind: 'post_tool', toolName, timestamp });
  }

  return results;
}
