/**
 * Runs a webpack chunk guard's `--json` CLI in its own Node process (#4725).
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
/** How long output may stay open after the CLI exits, if something outlived it. */
const DRAIN_MS = 5_000;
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

export async function runChunkGuardCli<Report>(script: string, options: ChunkGuardCliOptions = {}): Promise<Report> {
  const { cwd = ROOT, env = process.env, timeoutMs = TIMEOUT_MS, signal } = options;
  signal?.throwIfAborted();
  // The CLIs build under os.tmpdir(). A stopped CLI can't remove its own output,
  // so it gets a folder that is removed here.
  const scratch = mkdtempSync(path.join(tmpdir(), 'clubhouse-chunk-guard-'));
  try {
    const childEnv: NodeJS.ProcessEnv = { ...env, TMPDIR: scratch, TEMP: scratch, TMP: scratch };
    delete childEnv.NODE_V8_COVERAGE;
    const posix = process.platform !== 'win32';
    // Its own process group on POSIX, so minifier workers and the smoke run stop with it.
    const child = spawn(process.execPath, [path.resolve(cwd, script), '--json'], {
      cwd, env: childEnv, detached: posix, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => { stdout = (stdout + text).slice(-OUTPUT_TAIL); });
    child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(-OUTPUT_TAIL); });

    const killTree = () => {
      if (child.pid === undefined) return;
      if (posix) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group has already exited */ }
      } else if (child.exitCode === null && child.signalCode === null) {
        // taskkill can only walk the tree while its root is alive.
        const killed = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: TASKKILL_MS });
        if (killed.status !== 0) child.kill('SIGKILL');
      }
    };

    let stopped: string | undefined;
    const stop = (reason: string) => { stopped = reason; killTree(); };
    const onAbort = () => stop('was aborted');
    const deadline = setTimeout(() => stop(`timed out after ${timeoutMs} ms`), timeoutMs);
    let drain: NodeJS.Timeout | undefined;
    signal?.addEventListener('abort', onAbort, { once: true });
    process.once('exit', killTree);

    let code: number | null;
    let killedBy: NodeJS.Signals | null;
    try {
      [code, killedBy] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', () => {
          killTree();
          drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, DRAIN_MS);
        });
        child.once('close', (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
      });
    } finally {
      clearTimeout(deadline);
      clearTimeout(drain);
      signal?.removeEventListener('abort', onAbort);
      process.removeListener('exit', killTree);
    }

    const output = `\n--- stderr ---\n${stderr}\n--- stdout ---\n${stdout}`;
    if (stopped || code !== 0) {
      const outcome = stopped ?? (killedBy ? `was killed by ${killedBy}` : `exited with code ${code}`);
      throw new Error(`${script} ${outcome}${output}`);
    }
    try {
      // The report is the last thing printed, and only its opening brace starts a line.
      return JSON.parse(stdout.slice(stdout.lastIndexOf('\n{') + 1)) as Report;
    } catch {
      throw new Error(`${script} printed no JSON report${output}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
