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
