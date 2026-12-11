/** A single audit child, with the test's unchanged deadline as its only budget. */
import { fork, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { assertCompletedDisableAudit, createAuditReport } from './audit-disable-descriptions.mjs';

type Report = ReturnType<typeof createAuditReport>;
const ROOT = path.resolve(__dirname, '../..');
const STDERR_TAIL = 64 * 1024;
// Cleanup is not more audit time: the result rejects on abort and cannot pass.
const REAP_MS = 1_000;

export function startDisableAudit(files: string[], {
  signal,
  cwd = ROOT,
  script = path.resolve(ROOT, 'scripts/ci/audit-disable-descriptions.mjs'),
  platform = process.platform,
  spawnTreeKiller = (pid: number) => spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }),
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
  const child = fork(script, [], { cwd, env, execArgv: [], detached: posix, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
  let latest = createAuditReport();
  let accepted = false;
  let closed = false;
  let interrupted = false;
  let stderr = '';
  let finalReport: unknown;
  let resolveClosed: () => void;
  const closedPromise = new Promise<void>((resolve) => { resolveClosed = resolve; });
  let rejectResult: (error: Error) => void;
  let stopping: Promise<void> | undefined;
  let killer: ChildProcess | undefined;
  let cleanup = 'not_needed';
  const kill = () => {
    if (killer && killer.exitCode === null) killer.kill('SIGKILL');
    if (child.pid === undefined) return;
    if (posix) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Group already ended; stop verifies closure. */ }
    } else if (!closed) child.kill('SIGKILL');
  };
  const stop = (): Promise<void> => {
    if (stopping) return stopping;
    if (closed) return Promise.resolve();
    interrupted = true;
    cleanup = 'unverified';
    stopping = new Promise<void>((resolve, reject) => {
      let finished = false;
      const deadline = setTimeout(() => {
        finished = true;
        kill();
        child.stderr?.destroy();
        if (child.connected) child.disconnect();
        // Sticky failure: a later root close cannot prove a Git descendant ended.
        reject(new Error(`Directive audit cleanup unverified for child ${child.pid}: tree termination/reap deadline exceeded`));
      }, REAP_MS);
      const treeKilled = new Promise<void>((treeResolve, treeReject) => {
        if (child.pid === undefined) { treeResolve(); return; }
        if (posix) {
          try { process.kill(-child.pid, 'SIGKILL'); treeResolve(); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') treeResolve();
            else treeReject(error);
          }
        } else {
          // Asynchronous, only on cancellation: never blocks the passing audit.
          killer = spawnTreeKiller(child.pid);
          killer.once('error', treeReject);
          killer.once('close', (code) => code === 0
            ? treeResolve()
            : treeReject(new Error(`taskkill exited ${code}; tree termination is unverified`)));
        }
      });
      void Promise.all([treeKilled, closedPromise]).then(() => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        cleanup = 'tree_terminated';
        resolve();
      }, (error) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        kill();
        reject(new Error(`Directive audit cleanup unverified for child ${child.pid}: ${String(error)}`));
      });
    });
    return stopping;
  };
  const onAbort = () => {
    rejectResult(new Error('Directive audit interrupted by case deadline or cancellation'));
    void stop().catch(rejectResult);
  };
  const result = new Promise<Report>((resolve, reject) => {
    rejectResult = reject;
    child.stderr?.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(-STDERR_TAIL); });
    child.on('message', (message: { type?: string; report?: unknown } & Partial<Report>) => {
      if (message?.type === 'result') { finalReport = message.report; return; }
      if (message?.type !== 'progress' || !message.spent) return;
      const { candidateCount, auditedCount, totalBytes, spent } = message;
      if (candidateCount !== files.length || !Number.isSafeInteger(auditedCount) || auditedCount! < 0 || auditedCount! > files.length
        || !Number.isSafeInteger(totalBytes) || totalBytes! < 0 || totalBytes! > 128 * 1024 * 1024
        || spent.complete !== 0 || spent.configCalls !== auditedCount || spent.verifyCalls !== auditedCount
        || !Number.isFinite(spent.configMs) || spent.configMs < 0 || !Number.isFinite(spent.verifyMs) || spent.verifyMs < 0) return;
      // Copy only bounded aggregate values, never retain an unbounded stream.
      latest = {
        ...createAuditReport(), candidateCount, auditedCount: auditedCount!, totalBytes: totalBytes!,
        spent: { configCalls: spent.configCalls, configMs: spent.configMs, verifyCalls: spent.verifyCalls, verifyMs: spent.verifyMs, complete: 0 },
      };
    });
    child.once('error', reject);
    child.once('close', (code, killedBy) => {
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
        latest = report;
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
  return {
    result, stop,
    diagnostic: () => {
      const spent = latest.spent;
      return `disable-audit config_calls=${spent.configCalls} config_ms=${Math.round(spent.configMs)} verify_calls=${spent.verifyCalls} verify_ms=${Math.round(spent.verifyMs)} complete=${accepted ? 1 : 0} cleanup=${cleanup}`;
    },
  };
}
