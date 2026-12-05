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
/** CIM discovery includes a cold PowerShell startup; kills retain their existing five seconds. */
export const WINDOWS_TREE_DISCOVERY_TIMEOUT_MS = 10_000;
/** Overall cap for the walk, kills and failed-target verification; no periodic polling. */
export const WINDOWS_TREE_CLEANUP_TIMEOUT_MS = 30_000;
type CleanupStep = 'discovery' | 'taskkill';
type CleanupOutcome = 'timeout' | 'exit' | 'spawn' | 'error' | 'invalid_metadata' | 'limit' | 'invalid_lifetime';

/** Fixed diagnostics only: never retain execFile's error, command, stdout or stderr. */
export class WindowsTreeCleanupError extends Error {
  constructor(readonly cleanupStep: CleanupStep, readonly cleanupOutcome: CleanupOutcome, readonly cleanupExitCode?: number) {
    super(`Windows process tree cleanup is incomplete: ${cleanupStep === 'discovery' ? 'metadata query' : 'taskkill'} failed or timed out.`);
  }
}

function windowsCleanupError(step: CleanupStep, error: unknown): WindowsTreeCleanupError {
  const details = error as { killed?: boolean; code?: unknown } | undefined;
  const outcome = details?.killed || details?.code === 'ETIMEDOUT' ? 'timeout' : typeof details?.code === 'number' ? 'exit' : details?.code === 'ENOENT' ? 'spawn' : 'error';
  return new WindowsTreeCleanupError(step, outcome, typeof details?.code === 'number' ? details.code : undefined);
}

/** Preserve the safe cause through public error wording used by both headless callers. */
export function structuredTreeCleanupError(error: unknown): Error {
  const failure = new Error(error instanceof Error && error.message === BACKGROUND_TREE_CLEANUP_ERROR ? BACKGROUND_TREE_CLEANUP_ERROR : 'Process tree cleanup is incomplete.');
  Object.defineProperty(failure, 'cause', { value: error });
  return failure;
}

/** Allowlisted log fields; callers must not serialize the child-process error itself. */
export function treeCleanupDiagnostics(error: unknown): Record<string, string | number> {
  for (let depth = 0; depth < 4 && error instanceof Error; depth++, error = (error as Error & { cause?: unknown }).cause) {
    if (error instanceof WindowsTreeCleanupError) return { cleanupStep: error.cleanupStep, cleanupOutcome: error.cleanupOutcome, ...(error.cleanupExitCode !== undefined && { cleanupExitCode: error.cleanupExitCode }) };
    if (error.message === BACKGROUND_TREE_CLEANUP_ERROR) return { cleanupStep: 'pipes', cleanupOutcome: 'open' };
  }
  return {};
}
export const BACKGROUND_TREE_CLEANUP_ERROR = 'Antigravity may have left a background process running';
const TREE_PIPE_GRACE_MS = 500;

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
    const incomplete = (error?: unknown) => child.emit('error', structuredTreeCleanupError(error));
    try { void killStructuredChild(child, { endStdin: false, processGroup: true, force: true }).catch(incomplete); }
    catch { incomplete(); }
  });
}

function taskkillTree(pid: number, timeout = TASKKILL_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      childProcess.execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout },
        (error) => error ? reject(windowsCleanupError('taskkill', error)) : resolve());
    } catch (error) { reject(windowsCleanupError('taskkill', error)); }
  });
}

/** No command lines, environment, credentials or process-list logging. */
async function windowsTreeMetadata(pid: number, timeout: number): Promise<Array<{ pid: number; parent: number; created: number }>> {
  const script = `$ErrorActionPreference='Stop'; @((Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid} OR ParentProcessId = ${pid}' -Property ProcessId,ParentProcessId,CreationDate -ErrorAction Stop) | Select-Object ProcessId,ParentProcessId,@{Name='CreationDate';Expression={$_.CreationDate.ToUniversalTime().ToString('o')}}) | ConvertTo-Json -Compress`;
  const stdout = await new Promise<string>((resolve, reject) => {
    try {
      childProcess.execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout, maxBuffer: 1024 * 1024 },
        (error, output) => error ? reject(windowsCleanupError('discovery', error)) : resolve(String(output)));
    } catch (error) { reject(windowsCleanupError('discovery', error)); }
  });
  let rows: unknown;
  try { rows = JSON.parse(stdout || '[]'); } catch { throw new WindowsTreeCleanupError('discovery', 'invalid_metadata'); }
  const candidates = Array.isArray(rows) ? rows : [rows];
  const metadata: Array<{ pid: number; parent: number; created: number }> = [];
  for (const row of candidates) {
    if (!row || typeof row !== 'object') throw new WindowsTreeCleanupError('discovery', 'invalid_metadata');
    const value = row as Record<string, unknown>;
    const created = typeof value.CreationDate === 'string' ? Date.parse(value.CreationDate) : NaN;
    if (!Number.isInteger(value.ProcessId) || !Number.isInteger(value.ParentProcessId) || !Number.isFinite(created)) {
      throw new WindowsTreeCleanupError('discovery', 'invalid_metadata');
    }
    metadata.push({ pid: value.ProcessId as number, parent: value.ParentProcessId as number, created });
  }
  return metadata;
}

async function killExitedWindowsTree(tree: OwnedTree): Promise<void> {
  if (tree.exitedAt === undefined || tree.exitedAt < tree.startedAt) throw new WindowsTreeCleanupError('discovery', 'invalid_lifetime');
  const deadline = performance.now() + WINDOWS_TREE_CLEANUP_TIMEOUT_MS;
  const remaining = (step: CleanupStep) => {
    const timeout = Math.ceil(deadline - performance.now());
    if (timeout <= 0) throw new WindowsTreeCleanupError(step, 'timeout');
    return Math.min(timeout, step === 'discovery' ? WINDOWS_TREE_DISCOVERY_TIMEOUT_MS : TASKKILL_TIMEOUT_MS);
  };
  const queue = [{ pid: tree.pid, created: tree.startedAt }];
  const seen = new Set([tree.pid]);
  const live: Array<{ pid: number; created: number }> = [];
  // A single bounded walk, never periodic process polling or a wider search.
  for (let cursor = 0; cursor < queue.length; cursor++) {
    if (queue.length > 128) throw new WindowsTreeCleanupError('discovery', 'limit');
    const node = queue[cursor];
    const rows = await windowsTreeMetadata(node.pid, remaining('discovery'));
    const current = rows.find((row) => row.pid === node.pid);
    const root = node.pid === tree.pid;
    const reused = root || current?.created !== node.created;
    const before = Math.min(tree.exitedAt, reused ? current?.created ?? tree.exitedAt : tree.exitedAt);
    if (!root && current?.created === node.created) live.push(node);
    for (const row of rows) if (!seen.has(row.pid) && row.pid > 0 && row.parent === node.pid
      && row.created >= Math.max(tree.startedAt, node.created) && row.created < before) {
      seen.add(row.pid);
      queue.push({ pid: row.pid, created: row.created });
    }
  }
  // Children first avoids mistaking the parent's successful /T kill for a
  // failure to kill an already-terminated child. Every PID was verified above.
  const failed: Array<{ node: typeof live[number]; error: unknown }> = [];
  for (const node of live.reverse()) {
    try { await taskkillTree(node.pid, remaining('taskkill')); }
    catch (error) { failed.push({ node, error }); }
  }
  // A leaf can exit before taskkill, or an ancestor's /T can finish it. Always
  // attempt the remaining verified trees first, then settle failures by exact
  // creation identity. Never kill a reused PID or claim a still-live target died.
  let failure: unknown;
  for (const { node, error } of failed) {
    try {
      const rows = await windowsTreeMetadata(node.pid, remaining('discovery'));
      if (rows.some((row) => row.pid === node.pid && row.created === node.created)) failure ??= error;
    } catch (verificationError) { failure ??= verificationError; }
  }
  if (failure) throw failure;
}

async function verifyTreePipesClosed(child: ChildProcess): Promise<void> {
  const streams = [child.stdout, child.stderr].filter((stream) => stream !== null);
  const open = () => streams.some((stream) => !stream.readableEnded && !stream.destroyed);
  if (!open()) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      for (const stream of streams) { stream.off('end', changed); stream.off('close', changed); }
      resolve();
    };
    const changed = () => { if (!open()) finish(); };
    const timer = setTimeout(finish, TREE_PIPE_GRACE_MS);
    for (const stream of streams) { stream.on('end', changed); stream.on('close', changed); }
    changed();
  });
  // An exited intermediary may be untraceable from the recorded root. Open
  // inherited pipes are evidence cleanup is incomplete, never evidence of success.
  if (open()) throw new Error(BACKGROUND_TREE_CLEANUP_ERROR);
}

function killOwnedWindowsTree(child: ChildProcess, tree: OwnedTree): Promise<void> {
  if (tree.cleanedAfterExit) return Promise.resolve();
  if (tree.pending) return tree.pending;
  const afterExit = async () => {
    await killExitedWindowsTree(tree);
    await verifyTreePipesClosed(child);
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
    await verifyTreePipesClosed(child);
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
 * - Elsewhere, with `processGroup` (the caller spawned `detached: true`),
 *   signals the child's whole process group: SIGTERM, then SIGKILL once the
 *   child exits or after 5 seconds.
 * - Otherwise sends SIGTERM to the child alone. That reaches only the direct
 *   child: an npm-installed CLI is a Node shim that runs the real CLI as its
 *   own child, which survives (#4697). The Copilot server owns its group
 *   through chat/copilot/process-group.ts instead.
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
