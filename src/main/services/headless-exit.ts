/** What happens when a headless run ends: its exit code, its last events, and who is told. */
import { ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import { IPC } from '../../shared/ipc-channels';
import type { TurnOutcome } from '../../shared/types';
import {
  claimTreeCleanupFailureLog, killStructuredChild, structuredTreeCleanupError, StructuredTreeCleanupError, treeCleanupDiagnostics,
} from '../orchestrators/adapters/structured-spawn';
import { HeadlessOutputKind } from '../orchestrators/types';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { broadcastAgentExit } from './agent-exit-broadcast';
import { logHeadlessRunUsage } from './agent-runtime/usage-attribution-log';
import * as annexEventBus from './annex-event-bus';
import { finishHeadlessTurn } from './app-event-bus';
import { runDiagnostics } from './headless-events';
import { type IOState, stderrTail } from './headless-output';
import { canEmitSessionHooks, cleanupHeadlessSession, type HeadlessSession, runFinalizationStep, sessions } from './headless-session';
import { appendTranscriptEvent, endTranscript } from './headless-transcript';
import { StreamJsonEvent } from './jsonl-parser';
import { appLog } from './log-service';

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

/**
 * Wire the process close and error handlers.
 *
 * Handles parser flushing, text-mode result synthesis, session cleanup,
 * and exit broadcasting. Guards against the CQ-2 race condition where an
 * old process's close handler fires after a replacement session is stored.
 */
export function setupExitHandlers(
  proc: ChildProcess,
  session: HeadlessSession,
  logStream: fs.WriteStream,
  agentId: string,
  outputKind: HeadlessOutputKind,
  io: IOState,
  finishStdout: () => void,
  finishStderr: () => void,
  detachParser: () => void,
  onRunExit?: () => void,
): void {
  let finalized = false;
  const noteExit = () => { session.exitedAt ??= Date.now(); };
  proc.on('exit', noteExit);

  const finalize: NonNullable<HeadlessSession['finalize']> = async (code, signal, error) => {
    if (finalized) return;
    finalized = true;
    if (onRunExit) runFinalizationStep(agentId, 'run cleanup', onRunExit);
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
