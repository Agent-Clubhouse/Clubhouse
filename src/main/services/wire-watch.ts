/**
 * What the binding sources that derive wires from agent settings share
 * (helper-wire-source, dispatcher-wire-source): knowing which projects' wires
 * the bindings reflect, and rebuilding when a change leaves them behind.
 */
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import * as projectStore from './project-store';

/** Never equal to a real signature: forces the next change check to rebuild. */
export const STALE = '\u0000stale';

/** Retry delays after a rebuild that did not bring the wires up to date. */
const RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 60_000];

export async function registeredProjects(): Promise<Array<{ path: string; name?: string }>> {
  return (await projectStore.list()).map((p) => ({ path: p.path, name: p.displayName || p.name }));
}

export class WireSignatures {
  /**
   * projectPath → signature of the wires the bindings are known to reflect,
   * committed only after a rebuild in which every source collected.
   */
  readonly committed = new Map<string, string>();
  /** Signatures read by the current rebuild's collect, committed by afterRebuild. */
  readonly collected = new Map<string, string>();

  afterRebuild(complete: boolean): void {
    // An incomplete run skipped pruning, so the bindings may still hold wires
    // these signatures no longer list: mark them stale so the next check rebuilds.
    for (const [key, signature] of this.collected) this.committed.set(key, complete ? signature : STALE);
    this.collected.clear();
  }

  clear(): void {
    this.committed.clear();
    this.collected.clear();
  }
}

export interface WireWatch {
  signatures: WireSignatures;
  /** Reads what changed since the last check, and gives the signatures the bindings should reflect but don't. */
  outOfDate(): Promise<Map<string, string>>;
  rebuild(): unknown;
  /** Marks what a retry has to read again. */
  readAgain(missed: string[]): void;
  rebuildFailed: string;
  /** Logged, with `missedMeta`, once the retries are used up. */
  gaveUp: string;
  missedMeta(missed: string[]): Record<string, unknown>;
}

/** Call `changed` after a change to check for. It is handled only once a rebuild commits it; until then the check is retried. */
export function watchWires(watch: WireWatch): { changed(): void; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let attempt = 0;

  /** Returns false when nothing was scheduled (stopped, or a check is already pending). */
  const schedule = (delayMs: number): boolean => {
    if (stopped || timer) return false;
    timer = setTimeout(() => { timer = null; void check(); }, delayMs);
    return true;
  };

  const check = async (): Promise<void> => {
    const wanted = await watch.outOfDate();
    if (wanted.size === 0) {
      attempt = 0;
      return;
    }
    try {
      await watch.rebuild();
    } catch (err) {
      // telemetry-exempt: logged; retried below
      logFailure('core:mcp', watch.rebuildFailed, err);
    }
    const missed = [...wanted].filter(([key, signature]) => watch.signatures.committed.get(key) !== signature).map(([key]) => key);
    if (missed.length === 0 || stopped) {
      attempt = 0;
      return;
    }
    if (attempt >= RETRY_DELAYS_MS.length) {
      appLog('core:mcp', 'warn', watch.gaveUp, { meta: watch.missedMeta(missed) });
      attempt = 0;
      return;
    }
    watch.readAgain(missed);
    // A check already pending covers these; only a scheduled retry uses up an attempt.
    if (schedule(RETRY_DELAYS_MS[attempt])) attempt++;
  };

  return {
    changed() {
      attempt = 0;
      // A new change supersedes a pending retry. Coalesce a burst of writes (and
      // the watcher echo of our own flush), and stay out of the writer's call stack.
      if (timer) clearTimeout(timer);
      timer = null;
      schedule(50);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
