import * as childProcess from 'child_process';
import type { ChildProcess } from 'child_process';
import { validateCommandPrefix } from '../../services/command-prefix-validation';
import { buildWindowsCmdLine, resolveNodeShim, WINDOWS_BATCH_RE } from '../../util/windows-launcher';

export interface StructuredSpawnCommand {
  binary: string;
  args: string[];
  /** Pass through to child_process.spawn — set when the line is pre-quoted for cmd.exe. */
  windowsVerbatimArguments?: boolean;
}

/**
 * Resolve how a structured adapter spawns its CLI.
 *
 * - POSIX with a command prefix: `sh -c '<prefix> && exec "$@"'`, so the
 *   prefix runs first and exec hands the process over to the agent binary.
 * - Windows with an npm-style `.cmd` shim around a node script and no
 *   prefix: spawn node on the script directly (resolveNodeShim). cmd.exe
 *   can't carry every argument (it ends the command at a line break), so it
 *   is skipped wherever the shim can be read.
 * - Windows with any other `.cmd`/`.bat` shim or a command prefix: route
 *   through `cmd.exe /d /s /c "<line>"`.  Since CVE-2024-27980 Node refuses
 *   to spawn batch files without a shell (EINVAL), and there is no `sh` for
 *   the prefix.  The line comes from buildWindowsCmdLine and is passed
 *   verbatim.
 * - Otherwise the binary is spawned directly.
 */
export function resolveStructuredSpawn(
  binary: string,
  args: string[],
  commandPrefix?: string,
): StructuredSpawnCommand {
  if (process.platform === 'win32') {
    if (!commandPrefix && !WINDOWS_BATCH_RE.test(binary)) {
      return { binary, args };
    }
    const shim = commandPrefix ? null : resolveNodeShim(binary);
    if (shim) return { binary: shim.node, args: [shim.script, ...args] };
    // cmd.exe ends the command at a line break even inside quotes, which would
    // silently truncate the launch — fail loudly instead.
    if ([binary, ...args].some((a) => /[\r\n]/.test(a))) {
      throw new Error('Cannot launch a Windows batch shim with an argument containing a line break');
    }
    const cmdLine = buildWindowsCmdLine(binary, args);
    const fullCmd = commandPrefix ? `${validateCommandPrefix(commandPrefix)} & ${cmdLine}` : cmdLine;
    return {
      binary: 'cmd.exe',
      args: ['/d', '/v:off', '/s', '/c', `"${fullCmd}"`],
      windowsVerbatimArguments: true,
    };
  }

  if (commandPrefix) {
    return {
      binary: 'sh',
      args: ['-c', `${validateCommandPrefix(commandPrefix)} && exec "$@"`, '_', binary, ...args],
    };
  }

  return { binary, args };
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode != null || child.signalCode != null;
}

/** How long killStructuredChild waits for `taskkill` before falling back. */
export const TASKKILL_TIMEOUT_MS = 5_000;

interface OwnedTree {
  pid: number;
  startedAt: number;
  exitedAt?: number;
  cleanedAfterExit?: boolean;
  pending?: Promise<void>;
}
const ownedTrees = new WeakMap<ChildProcess, OwnedTree>();

/** Called immediately after an opt-in spawn, with the timestamp taken before spawning. */
export function ownStructuredChildTree(child: ChildProcess, startedAt: number): void {
  if (child.pid === undefined) return;
  const tree: OwnedTree = { pid: child.pid, startedAt };
  ownedTrees.set(child, tree);
  child.once('exit', () => {
    tree.exitedAt = Date.now();
    // Callers retain an error listener through close, so incomplete cleanup is
    // a run error, including when descendants keep the pipes open.
    const incomplete = () => child.emit('error', new Error('Process tree cleanup is incomplete.'));
    try { void killStructuredChild(child, { endStdin: false, processGroup: true, force: true }).catch(incomplete); }
    catch { incomplete(); }
  });
}

function taskkillTree(pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    childProcess.execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS },
      (error) => error ? reject(new Error('Windows process tree cleanup is incomplete: taskkill failed or timed out.')) : resolve());
  });
}

/** No command lines, environment, credentials or process-list logging. */
async function killExitedWindowsTree(tree: OwnedTree): Promise<void> {
  if (tree.exitedAt === undefined) throw new Error('Windows process tree cleanup is incomplete: no recorded root exit.');
  const script = `$ErrorActionPreference='Stop'; @((Get-CimInstance Win32_Process -Filter 'ProcessId = ${tree.pid} OR ParentProcessId = ${tree.pid}' -Property ProcessId,ParentProcessId,CreationDate -ErrorAction Stop) | Select-Object ProcessId,ParentProcessId,@{Name='CreationDate';Expression={$_.CreationDate.ToUniversalTime().ToString('o')}}) | ConvertTo-Json -Compress`;
  const stdout = await new Promise<string>((resolve, reject) => {
    childProcess.execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (error, output) => error ? reject(new Error('Windows process tree cleanup is incomplete: metadata query failed or timed out.')) : resolve(String(output)));
  });
  let rows: unknown;
  try { rows = JSON.parse(stdout || '[]'); } catch { throw new Error('Windows process tree cleanup is incomplete: invalid metadata.'); }
  const candidates = Array.isArray(rows) ? rows : [rows];
  const verified = new Set<number>();
  const metadata: Array<{ pid: number; parent: number; created: number }> = [];
  for (const row of candidates) {
    if (!row || typeof row !== 'object') throw new Error('Windows process tree cleanup is incomplete: invalid metadata.');
    const value = row as Record<string, unknown>;
    const created = typeof value.CreationDate === 'string' ? Date.parse(value.CreationDate) : NaN;
    if (!Number.isInteger(value.ProcessId) || !Number.isInteger(value.ParentProcessId) || !Number.isFinite(created)) {
      throw new Error('Windows process tree cleanup is incomplete: invalid metadata.');
    }
    metadata.push({ pid: value.ProcessId as number, parent: value.ParentProcessId as number, created });
  }
  // Never kill the old root PID after exit. If it exists again, its creation
  // also bounds the old root's lifetime, including a delayed exit notification.
  const reusedRoot = metadata.find((row) => row.pid === tree.pid);
  const before = Math.min(tree.exitedAt, reusedRoot?.created ?? tree.exitedAt);
  for (const row of metadata) if (row.pid !== tree.pid && row.pid > 0 && row.parent === tree.pid
    && row.created >= tree.startedAt && row.created < before) verified.add(row.pid);
  await Promise.all([...verified].map(taskkillTree));
}

function killOwnedWindowsTree(child: ChildProcess, tree: OwnedTree): Promise<void> {
  if (tree.cleanedAfterExit) return Promise.resolve();
  if (tree.pending) return tree.pending;
  const afterExit = async () => {
    await killExitedWindowsTree(tree);
    tree.cleanedAfterExit = true;
  };
  const cleanup = async () => {
    if (hasExited(child) || tree.exitedAt !== undefined) return afterExit();
    try { await taskkillTree(tree.pid); }
    catch (error) {
      // The root may have exited while taskkill was starting. Its children
      // still carry its parent PID, bounded by the recorded lifetime.
      if (tree.exitedAt !== undefined) return afterExit();
      throw error;
    }
  };
  const pending = cleanup();
  tree.pending = pending;
  void pending.finally(() => { if (tree.pending === pending) tree.pending = undefined; }).catch(() => {});
  return pending;
}

/**
 * Stop a structured-spawn child and everything it started.
 *
 * - Ends stdin first (unless `endStdin: false`): these CLIs exit on EOF,
 *   and it reaches a grandchild reading the same pipe.
 * - On Windows, kills the whole tree with `taskkill /PID <pid> /T /F`. A
 *   `.cmd` shim runs through cmd.exe, so `child.kill()` alone stops only
 *   cmd.exe and leaves the real CLI (node, or a native binary under it)
 *   running. Falls back to `child.kill()` if taskkill fails or can't run.
 * - Elsewhere sends SIGTERM, as before. The POSIX spawn path execs the CLI,
 *   so there is no wrapper between us and it.
 *
 * Resolves once the kill has been delivered; callers may ignore the promise.
 */
export function killStructuredChild(child: ChildProcess, opts: { endStdin?: boolean; processGroup?: boolean; force?: boolean } = {}): Promise<void> {
  // A caller that doesn't own stdin (the Agent SDK writes to it) passes
  // endStdin: false, so a later write by its owner can't hit write-after-end.
  if (opts.endStdin !== false) {
    try {
      child.stdin?.end();
    } catch {
      // Already closed; nothing to flush.
    }
  }
  if (opts.processGroup && process.platform === 'win32') {
    if (child.pid === undefined) return Promise.resolve(); // spawn failed; no tree was created
    const tree = ownedTrees.get(child);
    if (!tree) return Promise.reject(new Error('Windows process tree cleanup is incomplete: no recorded tree ownership.'));
    return killOwnedWindowsTree(child, tree);
  }
  // Only callers that spawned with detached:true on POSIX may own this group.
  // Keep the final group kill independent of the parent's close: descendants
  // may keep the pipes open or ignore SIGTERM after their parent has exited.
  if (opts.processGroup && process.platform !== 'win32' && child.pid !== undefined) {
    const pid = child.pid;
    const signalGroup = (signal: NodeJS.Signals) => {
      try { process.kill(-pid, signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    };
    if (opts.force || hasExited(child)) {
      signalGroup('SIGKILL');
      return Promise.resolve();
    }
    signalGroup('SIGTERM');
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        child.off('exit', finish);
        try { signalGroup('SIGKILL'); } catch { /* the owner retains its stop timeout */ }
        resolve();
      };
      const timer = setTimeout(finish, 5_000);
      timer.unref?.();
      child.once('exit', finish);
    });
  }
  if (hasExited(child)) return Promise.resolve();

  if (process.platform !== 'win32' || child.pid === undefined) {
    child.kill('SIGTERM');
    return Promise.resolve();
  }

  const pid = child.pid;
  return new Promise((resolve) => {
    const fallback = (): void => {
      if (!hasExited(child)) child.kill('SIGTERM');
      resolve();
    };
    try {
      childProcess.execFile(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS },
        (err) => (err ? fallback() : resolve()),
      );
    } catch {
      fallback();
    }
  });
}
