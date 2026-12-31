/** Running a CLI without a terminal or chat: starting it, stopping it, and clearing out runs that ended without saying so. */
import { settleWithin } from './timing';
import { redactSpawnArgs, LogRedactor } from '../../shared/log-redaction';
import { spawn as cpSpawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { StreamJsonEvent } from './jsonl-parser';
import { getShellEnvironment, cleanSpawnEnv } from '../util/shell';
import { appLog } from './log-service';
import { HeadlessOutputKind } from '../orchestrators/types';
import { StaleSweeper } from './stale-sweeper';
import { killStructuredChild, ownStructuredChildTree, resolveStructuredSpawn, structuredTreeCleanupError } from '../orchestrators/adapters/structured-spawn';
import { validateSpawnCwd } from './pty-manager';
import { agentKillRequested, agentKillStage, agentRunStarted, agentSwept } from '../telemetry/agent-telemetry';
import { finishHeadlessTurn, startHeadlessTurn } from './app-event-bus';
import { knownQuickAgents } from './quick-agent-events';
import { closingTranscripts, createSessionRecord, hasExited, type HeadlessSession, sessions } from './headless-session';
import { appendTranscriptEvent, ensureLogsDir, getLogsDir } from './headless-transcript';
import { mapToHookEvent, runDiagnostics } from './headless-events';
import { emitTextModeNotification, type IOState, setupStderrHandler, setupStdoutHandler, setupTranscriptPipeline, stderrTail } from './headless-output';
import { setupExitHandlers } from './headless-exit';

export { setMaxStderrBytes } from './headless-output';
export { resolveExitCode } from './headless-exit';
export { hasPid, isHeadless } from './headless-session';
export { TRANSCRIPT_SETTLE_WAIT_MS, getTranscriptInfo, headlessLogsDir, readTranscript, readTranscriptFrom, readTranscriptPage, setMaxTranscriptBytes } from './headless-transcript';
export type { TranscriptInfo, TranscriptPage } from './headless-transcript';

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

// ── Spawn Helpers ───────────────────────────────────────────────────────────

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
  runSettings?: { provider: string; model?: string; effort?: string; processGroup?: boolean; requireSuccessfulResult?: boolean; onRunExit?: () => void },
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
  setupExitHandlers(proc, session, logStream, agentId, outputKind, io, finishStdout, finishStderr, detachParser, runSettings?.onRunExit);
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
        // telemetry-exempt: the warning below records this failed stop and the session stays available for retry.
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

