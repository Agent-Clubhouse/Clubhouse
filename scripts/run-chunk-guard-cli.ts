/**
 * Supervises chunk guard CLIs and shared main preparation in their own Node
 * process groups, with externally owned scratch (#4725, #5452).
 *
 * The daily run's V8 coverage instruments the Vitest worker, and the guards'
 * builds overran their 300 s deadline inside it. Vitest leaves child processes
 * uninstrumented unless `coverage.autoAttachSubprocess` is set, and the guards
 * load nothing under `src/`, so the build adds no coverage.
 *
 * A non-zero exit, or a missing report, rejects with the CLI's output. The
 * guards also assert the report's `failures` list themselves.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..');
/** Under the guards' 300 s case deadline, so the build is stopped and reported first. */
const TIMEOUT_MS = 290_000;
/** Total time to join the child, its pipes and its group after termination starts. */
const DRAIN_MS = 5_000;
const GROUP_POLL_MS = 20;
const ESCALATE_MS = 250;
/** spawnSync blocks the worker, so a stuck taskkill must not outlast the case deadline. */
const TASKKILL_MS = 5_000;
const OUTPUT_TAIL = 64 * 1024;

export interface ChunkGuardCliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Stops the build, for example when Vitest gives up on the test. */
  signal?: AbortSignal;
}

export async function runChunkGuardProcess(script: string, args: string[], options: ChunkGuardCliOptions = {}): Promise<{ stdout: string; stderr: string }> {
  const { cwd = ROOT, env = process.env, timeoutMs = TIMEOUT_MS, signal } = options;
  signal?.throwIfAborted();
  // The CLIs build under os.tmpdir(). A stopped CLI can't remove its own output,
  // so it gets a folder that is removed here.
  const scratch = mkdtempSync(path.join(tmpdir(), 'clubhouse-chunk-guard-'));
  let result: { stdout: string; stderr: string } | undefined;
  let failure: unknown;
  try {
    const childEnv: NodeJS.ProcessEnv = { ...env, TMPDIR: scratch, TEMP: scratch, TMP: scratch };
    delete childEnv.NODE_V8_COVERAGE;
    const posix = process.platform !== 'win32';
    // Its own process group on POSIX, so minifier workers and the smoke run stop with it.
    const child = spawn(process.execPath, [path.resolve(cwd, script), ...args], {
      cwd, env: childEnv, detached: posix, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => { stdout = (stdout + text).slice(-OUTPUT_TAIL); });
    child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(-OUTPUT_TAIL); });

    const killTree = (signal: NodeJS.Signals = 'SIGKILL') => {
      if (child.pid === undefined) return;
      if (posix) {
        try { process.kill(-child.pid, signal); } catch { /* the group has already exited */ }
      } else if (child.exitCode === null && child.signalCode === null) {
        // taskkill can only walk the tree while its root is alive.
        const killed = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: TASKKILL_MS });
        if (killed.status !== 0) child.kill('SIGKILL');
      }
    };

    let stopped: string | undefined;
    let escalation: NodeJS.Timeout | undefined;
    let joinUntil: number | undefined;
    let joinTimer: NodeJS.Timeout | undefined;
    let rejectJoin: ((error: Error) => void) | undefined;
    const armJoin = () => {
      if (joinUntil !== undefined) return;
      joinUntil = Date.now() + DRAIN_MS;
      joinTimer = setTimeout(() => {
        killTree();
        child.stdout.destroy();
        child.stderr.destroy();
        rejectJoin?.(new Error(`${script} child did not close within ${DRAIN_MS} ms of termination`));
      }, DRAIN_MS);
    };
    const stop = (reason: string) => {
      stopped ??= reason;
      killTree('SIGTERM');
      armJoin();
      // This timer belongs to the supervisor, not the direct child. A child
      // exiting on TERM cannot cancel the KILL of a TERM-ignoring descendant.
      escalation ??= setTimeout(() => killTree(), ESCALATE_MS);
    };
    const onAbort = () => stop('was aborted');
    const deadline = setTimeout(() => stop(`timed out after ${timeoutMs} ms`), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    const onExit = () => killTree();
    process.once('exit', onExit);
    if (signal?.aborted) onAbort();

    let code: number | null = null;
    let killedBy: NodeJS.Signals | null = null;
    let childError: unknown;
    try {
      [code, killedBy] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
        rejectJoin = reject;
        child.once('error', reject);
        child.once('exit', () => {
          killTree();
          armJoin();
        });
        child.once('close', (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
      });
    } catch (err) {
      childError = err;
    } finally {
      clearTimeout(deadline);
      clearTimeout(joinTimer);
      clearTimeout(escalation);
      signal?.removeEventListener('abort', onAbort);
      process.removeListener('exit', onExit);
      killTree();
    }
    // Join even when the child failed. Report afterwards, so a termination
    // failure never replaces a pending exception from inside a finally block.
    let joinError: unknown;
    try {
      // close joins the direct child and its output streams. POSIX groups can
      // outlive that child even with all pipes closed, so join the group too.
      if (posix && child.pid !== undefined) {
        const until = joinUntil ?? Date.now() + DRAIN_MS;
        while (true) {
          try { process.kill(-child.pid, 0); } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === 'ESRCH') break;
            // Darwin can report EPERM while reaping the last member after KILL.
            // Recheck once within the join budget, without sending another signal.
            // Only an absent group clears the original failure.
            if (process.platform === 'darwin' && code === 'EPERM' && Date.now() + GROUP_POLL_MS < until) {
              await new Promise(resolve => setTimeout(resolve, GROUP_POLL_MS));
              try { process.kill(-child.pid, 0); } catch (retry) {
                if ((retry as NodeJS.ErrnoException).code === 'ESRCH') break;
                throw retry;
              }
            }
            throw err;
          }
          killTree();
          if (Date.now() >= until) throw new Error(`${script} process group did not exit within ${DRAIN_MS} ms`);
          await new Promise(resolve => setTimeout(resolve, GROUP_POLL_MS));
        }
      }
    } catch (err) {
      joinError = err;
    }
    const output = `\n--- stderr ---\n${stderr}\n--- stdout ---\n${stdout}`;
    if (joinError) throw new Error(`${script} ${stopped ?? 'termination failed'}: ${String(joinError)}; child exit ${code} (${killedBy ?? 'no signal'})${childError ? `; child failure: ${String(childError)}` : ''}${output}`);
    if (childError) throw childError;
    if (stopped || code !== 0) {
      const outcome = stopped ?? (killedBy ? `was killed by ${killedBy}` : `exited with code ${code}`);
      throw new Error(`${script} ${outcome}${output}`);
    }
    result = { stdout, stderr };
  } catch (err) {
    failure = err;
  }
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    if (failure) throw new Error(`${String(failure)}; scratch cleanup failed: ${String(err)}`);
    throw err;
  }
  if (failure) throw failure;
  return result!;
}

/** Preserve the individual guard CLI's report contract on the shared supervisor. */
export async function runChunkGuardCli<Report>(script: string, options: ChunkGuardCliOptions = {}): Promise<Report> {
  const { stdout, stderr } = await runChunkGuardProcess(script, ['--json'], options);
  try {
    return JSON.parse(stdout.slice(stdout.lastIndexOf('\n{') + 1)) as Report;
  } catch {
    throw new Error(`${script} printed no JSON report\n--- stderr ---\n${stderr}\n--- stdout ---\n${stdout}`);
  }
}
