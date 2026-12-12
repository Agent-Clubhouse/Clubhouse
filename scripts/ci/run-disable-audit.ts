/** A single audit child, with the test's unchanged deadline as its only budget. */
import { fork, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { assertCompletedDisableAudit, auditPhases, createAuditReport, readVerifyMeasurements } from './audit-disable-descriptions.mjs';

type Report = ReturnType<typeof createAuditReport>;
const ROOT = path.resolve(__dirname, '../..');
const STDERR_TAIL = 64 * 1024;
const TASKKILL_STDERR_TAIL = 4 * 1024;
// Cleanup is not more audit time: the result rejects on abort and cannot pass.
const REAP_MS = 1_000;
const duration = (end: number | undefined, start: number | undefined) =>
  end === undefined || start === undefined ? 'na' : Math.round(end - start);

export function startDisableAudit(files: string[], {
  signal,
  cwd = ROOT,
  script = path.resolve(ROOT, 'scripts/ci/audit-disable-descriptions.mjs'),
  platform = process.platform,
  spawnTreeKiller = (pid: number) => spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }),
}: {
  signal: AbortSignal; cwd?: string; script?: string;
  /** Injectable platform operation for the Windows cleanup failure control. */
  platform?: NodeJS.Platform; spawnTreeKiller?: (pid: number) => ChildProcess;
}) {
  signal.throwIfAborted();
  const env = { ...process.env };
  delete env.NODE_V8_COVERAGE;
  // ESLint config loading also runs a Git inventory command. Own that tree,
  // without imposing an earlier deadline on the audit to reserve taskkill time.
  const posix = platform !== 'win32';
  const started = performance.now();
  const child = fork(script, [], { cwd, env, execArgv: [], detached: posix, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
  const forkReturned = performance.now();
  let spawnedAt: number | undefined;
  let readyAt: number | undefined;
  let progressAt: number | undefined;
  let resultAt: number | undefined;
  let disconnectedAt: number | undefined;
  let exitedAt: number | undefined;
  let closedAt: number | undefined;
  let stopAt: number | undefined;
  let stoppedAt: number | undefined;
  let latest = createAuditReport();
  let accepted = false;
  let closed = false;
  let interrupted = false;
  let stderr = '';
  let finalReport: unknown;
  let validFinal: Report | undefined;
  let resolveClosed: () => void;
  const closedPromise = new Promise<void>((resolve) => { resolveClosed = resolve; });
  let rejectResult: (error: Error) => void;
  let stopping: Promise<void> | undefined;
  let killer: ChildProcess | undefined;
  let cleanup = 'not_needed';
  let cleanupReason = 'none';
  let cleanupDeadline = false;
  let directKill = false;
  let taskkillCode: number | null | undefined;
  let taskkillSignal: string | null | undefined;
  let taskkillError: string | undefined;
  let taskkillStderr = Buffer.alloc(0);
  let taskkillStderrTruncated = false;
  const kill = () => {
    if (killer && killer.exitCode === null) killer.kill('SIGKILL');
    if (child.pid === undefined) return;
    if (posix) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Group may have ended; a root close alone does not verify descendants. */ }
    } else if (!closed) {
      directKill = true;
      child.kill('SIGKILL');
    }
  };
  const taskkillDiagnostic = () => `taskkill_exit=${taskkillCode === undefined ? 'na' : taskkillCode} taskkill_signal=${taskkillSignal ?? 'na'} taskkill_error=${JSON.stringify(taskkillError ?? '')} taskkill_stderr_truncated=${taskkillStderrTruncated ? 1 : 0} taskkill_stderr=${JSON.stringify(taskkillStderr.toString('utf8'))}`;
  const stop = (): Promise<void> => {
    if (stopping) return stopping;
    if (closed) return Promise.resolve();
    stopAt = performance.now();
    interrupted = true;
    cleanup = 'unverified';
    stopping = new Promise<void>((resolve, reject) => {
      let finished = false;
      let treeCommandDone = false;
      let groupAlreadyAbsent = false;
      let failure: Error | undefined;
      const fail = (error: Error) => {
        reject(new Error(`Directive audit cleanup unverified for child ${child.pid}: ${error.message}; ${taskkillDiagnostic()}`));
      };
      const finish = () => {
        if (finished || !closed || (!failure && !treeCommandDone)) return;
        finished = true;
        stoppedAt = performance.now();
        clearTimeout(deadline);
        if (failure) { fail(failure); return; }
        // Distinguish a successful signal from ESRCH; neither is a process census.
        cleanup = posix ? groupAlreadyAbsent ? 'group_already_absent' : 'group_signal_sent' : 'tree_command_succeeded';
        resolve();
      };
      const deadline = setTimeout(() => {
        finished = true;
        stoppedAt = performance.now();
        cleanupDeadline = true;
        if (!failure) cleanupReason = 'deadline';
        kill();
        child.stderr?.destroy();
        killer?.stderr?.destroy();
        if (child.connected) child.disconnect();
        // Sticky failure: a later root close cannot prove a Git descendant ended.
        fail(new Error(`${failure ? `${failure.message}; ` : ''}tree termination/reap deadline exceeded`));
      }, REAP_MS);
      const treeKilled = new Promise<void>((treeResolve, treeReject) => {
        if (child.pid === undefined) { treeReject(new Error('Audit child has no pid')); return; }
        if (posix) {
          try { process.kill(-child.pid, 'SIGKILL'); treeResolve(); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
              groupAlreadyAbsent = true;
              treeResolve();
            }
            else treeReject(error);
          }
        } else {
          // Asynchronous, only on cancellation: never blocks the passing audit.
          try { killer = spawnTreeKiller(child.pid); }
          catch (error) {
            taskkillError = String(error).slice(-TASKKILL_STDERR_TAIL);
            treeReject(error);
            return;
          }
          killer.stderr?.on('data', (chunk: Buffer | string) => {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            taskkillStderrTruncated ||= taskkillStderr.length + bytes.length > TASKKILL_STDERR_TAIL;
            taskkillStderr = Buffer.concat([taskkillStderr, bytes.subarray(-TASKKILL_STDERR_TAIL)]).subarray(-TASKKILL_STDERR_TAIL);
          });
          killer.once('error', (error) => {
            taskkillError = String(error).slice(-TASKKILL_STDERR_TAIL);
            treeReject(error);
          });
          killer.once('close', (code, killedBy) => {
            taskkillCode = code;
            taskkillSignal = killedBy;
            if (code === 0) treeResolve();
            else treeReject(new Error(`taskkill exited ${code}; tree termination is unverified`));
          });
        }
      });
      void closedPromise.then(finish);
      void treeKilled.then(() => {
        treeCommandDone = true;
        finish();
      }, (error) => {
        if (finished) return;
        failure = error instanceof Error ? error : new Error(String(error));
        cleanupReason = !posix && taskkillCode !== undefined ? 'taskkill_exit' : 'tree_command_error';
        // A failed taskkill justifies direct-root fallback, not tree success.
        // Keep its failure, and await root close only within the original reap budget.
        kill();
        finish();
      });
    });
    return stopping;
  };
  const onAbort = () => {
    rejectResult(new Error('Directive audit interrupted by case deadline or cancellation'));
    void stop().catch(rejectResult);
  };
  child.once('spawn', () => { spawnedAt = performance.now(); });
  child.once('disconnect', () => { disconnectedAt = performance.now(); });
  child.once('exit', () => { exitedAt = performance.now(); });
  const result = new Promise<Report>((resolve, reject) => {
    rejectResult = reject;
    child.stderr?.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(-STDERR_TAIL); });
    child.on('message', (message: { type?: string; report?: unknown } & Partial<Report>) => {
      if (message?.type === 'ready') { readyAt ??= performance.now(); return; }
      if (message?.type === 'result') {
        resultAt = performance.now();
        finalReport = message.report;
        validFinal = undefined;
        try {
          assertCompletedDisableAudit(finalReport);
          if ((finalReport as Report).candidateCount === files.length) validFinal = finalReport as Report;
        } catch { /* Acceptance still requires a valid final report and clean, uninterrupted close. */ }
        return;
      }
      if (message?.type !== 'progress' || !message.spent || !message.timing) return;
      const { candidateCount, auditedCount, totalBytes, spent, timing } = message;
      const counts = [auditedCount, spent.ignoreCalls, spent.readCalls, spent.configCalls, spent.verifyCalls];
      if (candidateCount !== files.length || counts.some(value => !Number.isSafeInteger(value) || value! < 0 || value! > files.length)
        || !Number.isSafeInteger(totalBytes) || totalBytes! < 0 || totalBytes! > 128 * 1024 * 1024
        || spent.complete !== 0 || spent.verifyCalls !== auditedCount
        || spent.configCalls < spent.verifyCalls || spent.configCalls > spent.verifyCalls + 1
        || [spent.setupMs, spent.ignoreMs, spent.readMs, spent.configMs, spent.verifyMs, timing.elapsedMs].some(value => !Number.isFinite(value) || value < 0)
        || !auditPhases.includes(timing.phase) || timing.phase === 'done'
        || !Number.isSafeInteger(timing.candidateIndex) || timing.candidateIndex < 0 || timing.candidateIndex > files.length) return;
      // Copy bounded scalars only. A snapshot describes the last delivered phase;
      // its age is not proof the child remains in that phase or is stalled.
      latest = {
        ...createAuditReport(), candidateCount, auditedCount: auditedCount!, totalBytes: totalBytes!,
        spent: {
          ...createAuditReport().spent,
          setupMs: spent.setupMs, ignoreCalls: spent.ignoreCalls, ignoreMs: spent.ignoreMs,
          readCalls: spent.readCalls, readMs: spent.readMs, configCalls: spent.configCalls,
          configMs: spent.configMs, verifyCalls: spent.verifyCalls, verifyMs: spent.verifyMs, complete: 0,
          ...readVerifyMeasurements(spent, timing.candidateIndex, totalBytes!),
        },
        timing: { phase: timing.phase, candidateIndex: timing.candidateIndex, elapsedMs: timing.elapsedMs },
      };
      progressAt = performance.now();
    });
    child.once('error', reject);
    child.once('close', (code, killedBy) => {
      closedAt = performance.now();
      closed = true;
      resolveClosed();
      signal.removeEventListener('abort', onAbort);
      process.removeListener('exit', kill);
      if (interrupted || signal.aborted || code !== 0) {
        reject(new Error(`Directive audit ${interrupted || signal.aborted ? 'interrupted' : `exited ${code ?? killedBy}`}\n${stderr}`));
        return;
      }
      try {
        assertCompletedDisableAudit(finalReport);
        const report = finalReport as Report;
        if (report.candidateCount !== files.length) throw new Error('Directive audit candidate count changed');
        accepted = true;
        resolve(report);
      } catch (error) { reject(error); }
    });
  });
  // Mark rejection handled even if cancellation happens before the caller awaits it.
  void result.catch(() => {});
  process.once('exit', kill);
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  else child.send({ files }, (error) => { if (error) rejectResult(error); });
  const metrics = (report: Report, prefix = '') => {
    const { spent } = report;
    return `${prefix}setup_ms=${Math.round(spent.setupMs)} ${prefix}ignore_calls=${spent.ignoreCalls} ${prefix}ignore_ms=${Math.round(spent.ignoreMs)} ${prefix}read_calls=${spent.readCalls} ${prefix}read_ms=${Math.round(spent.readMs)} ${prefix}config_calls=${spent.configCalls} ${prefix}config_ms=${Math.round(spent.configMs)} ${prefix}verify_calls=${spent.verifyCalls} ${prefix}verify_ms=${Math.round(spent.verifyMs)}`;
  };
  const verifyMeasurements = (report: Report, prefix = '') => {
    const measured = readVerifyMeasurements(report.spent, report.candidateCount, report.totalBytes);
    return `${prefix}verify_completed_bytes=${measured?.verifiedBytes ?? 'na'}`
      + ` ${prefix}verify_last_ms=${measured ? Math.round(measured.verifyLastMs) : 'na'} ${prefix}verify_last_candidate=${measured?.verifyLastIndex ?? 'na'} ${prefix}verify_last_bytes=${measured?.verifyLastBytes ?? 'na'}`
      + ` ${prefix}verify_max_ms=${measured ? Math.round(measured.verifyMaxMs) : 'na'} ${prefix}verify_max_candidate=${measured?.verifyMaxIndex ?? 'na'} ${prefix}verify_max_bytes=${measured?.verifyMaxBytes ?? 'na'}`;
  };
  return {
    result, stop,
    diagnostic: () => {
      const report = accepted ? validFinal! : latest;
      return `disable-audit ${metrics(report)} complete=${accepted ? 1 : 0} cleanup=${cleanup}`
        + ` report_source=${accepted ? 'accepted_final' : progressAt === undefined ? 'none' : 'partial'} partial_phase=${latest.timing.phase} partial_candidate=${latest.timing.candidateIndex} partial_elapsed_ms=${Math.round(latest.timing.elapsedMs)} progress_age_ms=${duration(performance.now(), progressAt)}`
        + ` ${verifyMeasurements(latest, 'partial_')}${accepted ? ` ${metrics(latest, 'partial_')}` : ''}`
        + ` final_received=${resultAt === undefined ? 0 : 1} final_valid=${validFinal ? 1 : 0}${validFinal ? ` ${metrics(validFinal, 'final_')} final_elapsed_ms=${Math.round(validFinal.timing.elapsedMs)} ${verifyMeasurements(validFinal, 'final_')}` : ''}`
        + ` fork_ms=${duration(forkReturned, started)} spawn_ms=${duration(spawnedAt, started)} startup_ready_ms=${duration(readyAt, started)}`
        + ` result_to_disconnect_ms=${duration(disconnectedAt, resultAt)} result_to_exit_ms=${duration(exitedAt, resultAt)} result_to_close_ms=${duration(closedAt, resultAt)}`
        + ` teardown_ms=${duration(stoppedAt, stopAt)} teardown_state=${stopAt === undefined ? 'not_needed' : stoppedAt === undefined ? 'pending' : 'settled'} teardown_root_close_ms=${duration(closedAt, stopAt)} root_closed=${closed ? 1 : 0}`
        + ` tree_verification=${cleanup === 'group_already_absent' ? 'group_absent_esrch_and_root_close' : cleanup === 'tree_command_succeeded' || cleanup === 'group_signal_sent' ? 'command_and_root_close' : cleanup === 'unverified' ? 'unverified' : 'not_checked'} cleanup_reason=${cleanupReason} cleanup_deadline=${cleanupDeadline ? 1 : 0} direct_kill=${directKill ? 1 : 0} ${taskkillDiagnostic()}`;
    },
  };
}
