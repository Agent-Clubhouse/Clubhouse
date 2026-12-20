import type { ChildProcess } from 'child_process';

/** How long stop() waits after SIGTERM before the group's one SIGKILL. */
export const GROUP_ESCALATE_MS = 2_000;

export interface OwnedProcessGroup {
  /**
   * SIGTERM to the group, then SIGKILL after `escalateMs` if it hasn't closed.
   * Idempotent: repeat calls share one stop. Resolves once the child has closed
   * or the SIGKILL was sent (or no signal may be sent); never rejects.
   */
  stop(): Promise<void>;
}

/**
 * The one owner of the POSIX process group of a child spawned `detached: true`
 * (#4697). Nothing else may signal it.
 *
 * A group id is only safe to signal while something reserves it. Before the
 * leader's 'exit' the leader itself does; after it, libuv has reaped the leader,
 * so the witness is the stdio pipes: every member inherits them, and while one
 * hasn't reached EOF some member still holds it open. Once both are at EOF, or
 * the child has closed, nothing is signalled again, so a reused id is never hit.
 *
 * Known residuals, not covered by this witness:
 * - A descendant that closes its stdio or leaves the group (setsid) is not seen.
 * - We learn of EOF and exit a little after the kernel does. A signal in that
 *   window could reach a reused id only if PIDs wrapped round in between.
 * - Nothing watches for Clubhouse itself dying: a crash can still leave the
 *   group running, and a detached group gets no terminal hangup or Ctrl-C.
 */
export function ownProcessGroup(child: ChildProcess, opts: { escalateMs?: number } = {}): OwnedProcessGroup {
  const escalateMs = opts.escalateMs ?? GROUP_ESCALATE_MS;
  const pid = child.pid;
  let leaderExited = false;
  let closed = false;
  /** Once true, the group is never signalled again. */
  let done = pid === undefined;
  let termSent = false;
  let openPipes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let release: (() => void) | undefined;

  const finish = () => {
    done = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    release?.();
  };
  const witnessed = () => !done && !closed && (!leaderExited || openPipes > 0);
  const signal = (sig: NodeJS.Signals) => {
    if (!witnessed()) { finish(); return; }
    try { process.kill(-pid!, sig); }
    catch {
      // telemetry-exempt: ESRCH means gone; EPERM means not ours. Stop signalling either way.
      finish();
    }
  };
  const finalKill = () => {
    if (done) return;
    signal('SIGKILL');
    finish();
  };

  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    openPipes++;
    let eof = false;
    const onEof = () => {
      if (eof) return;
      eof = true;
      openPipes--;
      if (leaderExited && openPipes === 0) finish();
    };
    stream.once('end', onEof);
    stream.once('close', onEof);
  }
  child.once('exit', () => {
    leaderExited = true;
    // Members still holding the pipes outlived the leader: end them now.
    if (openPipes > 0) finalKill();
    else finish();
  });
  child.once('close', () => { closed = true; finish(); });

  return {
    stop() {
      if (pending) return pending;
      if (done || !witnessed()) { finish(); return (pending = Promise.resolve()); }
      pending = new Promise<void>((resolve) => { release = resolve; });
      if (!termSent) {
        termSent = true;
        signal('SIGTERM');
      }
      if (!done) {
        timer = setTimeout(finalKill, escalateMs);
        timer.unref?.();
      }
      return pending;
    },
  };
}
