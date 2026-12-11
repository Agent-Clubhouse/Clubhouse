import type { ChildProcess } from 'child_process';
import { killStructuredChild } from './structured-spawn';

/** From asking to forcing: the step the terminal path leaves between SIGTERM and its kill (pty-manager gracefulKill). */
export const FORCE_KILL_AFTER_MS = 3_000;
/** How long the pipes of a process that has gone get to drain before they're let go. */
export const PIPE_DRAIN_MS = 1_000;

const hasExited = (child: ChildProcess): boolean => child.exitCode != null || child.signalCode != null;

/** Remember an event from now on, and wait a bounded time for it. */
function watch(child: ChildProcess, event: 'exit' | 'close') {
  let seen = false;
  let wake: (() => void) | undefined;
  const onEvent = () => { seen = true; wake?.(); };
  child.once(event, onEvent);
  return {
    within(ms: number): Promise<boolean> {
      if (seen) return Promise.resolve(true);
      return new Promise((resolve) => {
        const timer = setTimeout(() => { wake = undefined; resolve(false); }, ms);
        wake = () => { clearTimeout(timer); resolve(true); };
      });
    },
    off: () => { child.off(event, onEvent); },
  };
}

/**
 * Stop a structured-spawn child that must not outlive its session (#4412): ask
 * with killStructuredChild, then force it if it is still there after a wait.
 *
 * Resolves true once the process has exited, false if even the forced kill
 * didn't end it. Never rejects, never waits unbounded, and leaves no listener
 * of its own behind. A descendant can hold the pipes open after the child has
 * gone, so 'close' would never come: the pipes are destroyed then.
 */
export async function stopStructuredChild(child: ChildProcess, opts: { endStdin?: boolean } = {}): Promise<boolean> {
  const exit = watch(child, 'exit');
  const close = watch(child, 'close');
  const gone = async () => hasExited(child) || exit.within(FORCE_KILL_AFTER_MS);
  try {
    await killStructuredChild(child, opts);
    let exited = await gone();
    if (!exited) {
      // Windows has no stronger signal than the tree kill: run it again.
      if (process.platform === 'win32') await killStructuredChild(child, { endStdin: false });
      else child.kill('SIGKILL');
      exited = await gone();
    }
    if (!await close.within(PIPE_DRAIN_MS)) {
      for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe?.destroy?.();
    }
    return exited;
  } catch {
    // telemetry-exempt: the caller logs a process that is still running
    return hasExited(child);
  } finally {
    exit.off();
    close.off();
  }
}
