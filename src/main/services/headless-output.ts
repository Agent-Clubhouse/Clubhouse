/** Taking in what a headless CLI prints: events or plain text on stdout, and problems on stderr. */
import { ChildProcess } from 'child_process';
import * as fs from 'fs';
import { StringDecoder } from 'string_decoder';
import { IPC } from '../../shared/ipc-channels';
import { LogRedactor } from '../../shared/log-redaction';
import { HeadlessOutputKind } from '../orchestrators/types';
import { agentOutput } from '../telemetry/agent-telemetry';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import * as annexEventBus from './annex-event-bus';
import { publishFromHookEvent } from './app-event-bus';
import { mapToHookEvent, noteRawEvent, resultOutcome } from './headless-events';
import { canEmitSessionHooks, type HeadlessSession, LIVE_REPORT_QUIET_MS, runFinalizationStep } from './headless-session';
import { appendTranscriptEvent, evictOldEvents, maxTranscriptBytes } from './headless-transcript';
import { StreamJsonEvent } from './jsonl-parser';
import { appLog } from './log-service';

/** Maximum in-memory stderr buffer in bytes before old chunks are evicted. */
let maxStderrBytes = 64 * 1024; // 64 KB

/** Change the in-memory stderr cap. Primarily for testing. */
export function setMaxStderrBytes(bytes: number): void {
  maxStderrBytes = bytes;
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

/** Mutable I/O state shared between stdout, stderr, and exit handlers. */
export interface IOState {
  stdoutBytes: number;
  stderrChunks: string[];
  stderrChunkSizes: number[];
  stderrBytes: number;
  stderrForLog?: string;
}

/**
 * Wire the JSONL parser to the transcript, disk log, and hook event broadcast.
 * Only attaches listeners when the session has a parser (stream-json mode).
 */
export function setupTranscriptPipeline(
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
export function emitTextModeNotification(agentId: string, outputKind: HeadlessOutputKind): void {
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
export function setupStdoutHandler(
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
export function setupStderrHandler(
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

/** Bytes of stderr kept on the exit broadcast, so a failed run can show why. */
const STDERR_TAIL_BYTES = 4 * 1024;

/**
 * The last ~4 KB of the run's stderr, or undefined when it wrote none. Passed
 * as `lastOutput` on the exit broadcast so the renderer can keep it on the
 * completed record after the session is gone.
 */
export function stderrTail(io: IOState): string | undefined {
  const all = io.stderrChunks.join('\n');
  if (!all.trim()) return undefined;
  if (Buffer.byteLength(all, 'utf-8') <= STDERR_TAIL_BYTES) return all;
  // Slice by bytes, then drop a partial leading UTF-8 character.
  const tail = Buffer.from(all, 'utf-8').subarray(-STDERR_TAIL_BYTES).toString('utf-8');
  return tail.replace(/^�+/, '');
}
