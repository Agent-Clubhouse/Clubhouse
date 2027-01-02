/** The headless runs in progress: what is kept about each one, and whether it is still running. */
import { ChildProcess } from 'child_process';
import { LogRedactor } from '../../shared/log-redaction';
import type { TurnOutcome } from '../../shared/types';
import { HeadlessOutputKind } from '../orchestrators/types';
import { type HeadlessTurn, startHeadlessTurn } from './app-event-bus';
import { HeadlessUsageAccumulator } from './headless-usage';
import { JsonlParser, StreamJsonEvent } from './jsonl-parser';
import { appLog } from './log-service';
import { knownQuickAgents, type QuickAgentRun } from './quick-agent-events';
import { errorText } from '../../shared/error-text';

export interface HeadlessSession {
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

export const sessions = new Map<string, HeadlessSession>();

/** Transcript files still being written after their run exited; shutdown waits for them (#2053). */
export const closingTranscripts = new Set<Promise<void>>();
/** Each agent's latest transcript still being written after its run exited, for readTranscript. */
export const closingTranscriptByAgent = new Map<string, Promise<void>>();

/** A failed output or observer step must not strand the rest of finalization. */
export function runFinalizationStep(agentId: string, step: string, action: () => void): void {
  try {
    action();
  } catch (error) {
    // telemetry-exempt: Diagnose locally even when telemetry is off; continue mandatory teardown.
    appLog('core:headless', 'error', 'Headless finalization step failed', {
      meta: { agentId, step, error: errorText(error) },
    });
  }
}

/** Old output may finish its transcript, but must not change a replacement's status. */
export function canEmitSessionHooks(session: HeadlessSession): boolean {
  return sessions.get(session.agentId) === session;
}

export function cleanupHeadlessSession(agentId: string): void {
  const session = sessions.get(agentId);
  if (session?.killTimer) {
    clearTimeout(session.killTimer);
  }
  session?.logRedactor?.endRun();
  sessions.delete(agentId);
}

/** A live run is first reported after this long without output, then at each doubling. */
export const LIVE_REPORT_QUIET_MS = 60_000;

/** Node sets exitCode on a normal exit and signalCode on a kill, never both. */
export function hasExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || (proc.signalCode ?? null) !== null;
}

export function isHeadless(agentId: string): boolean {
  return sessions.has(agentId);
}

/** True when the headless session for `agentId` got a PID (the binary started). */
export function hasPid(agentId: string): boolean {
  return sessions.get(agentId)?.process.pid !== undefined;
}

/** Create and initialize a HeadlessSession record. */
export function createSessionRecord(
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
