/**
 * A registry for things that must be asked before the app navigates away (the
 * agent settings pane with unsaved edits, #4509). The check lives in the store
 * actions that move the app, so no caller can skip it.
 *
 * A guard says whether it blocks right now, and how to ask: `ask` is handed the
 * navigation to run if the person agrees. Nothing registered, or nothing
 * blocking, and `guarded` just runs the action.
 */
export interface NavigationGuard {
  /** True while leaving would lose something. Cheap: it runs on every guarded navigation. */
  blocks: () => boolean;
  /** Ask the person; call `proceed` if they agree. Dropping it is Cancel. */
  ask: (proceed: () => void) => void;
  /** True while a question is open, or answered navigations are queued behind it. */
  pending?: () => boolean;
  /**
   * What the guard protects against. A 'project' guard is asked only about
   * opening another project (#6130), and about whatever follows while its
   * question is open. Default 'any'.
   */
  scope?: NavigationScope;
}

/** 'project' marks a navigation that unloads the open project. */
export type NavigationScope = 'any' | 'project';

const guards = new Set<NavigationGuard>();
let unguardedDepth = 0;

/** Returns a function that removes the guard. */
export function registerNavigationGuard(guard: NavigationGuard): () => void {
  guards.add(guard);
  return () => { guards.delete(guard); };
}

/**
 * Run a navigation, or hand it to the first blocking guard to ask about.
 * When that one says "Leave", the next blocking guard is asked, so one answer
 * never discards what another guard protects.
 * Several guarded calls in one navigation (switch project, then tab, then
 * agent) are each handed over in order, and the guard runs them together on
 * "Leave".
 *
 * `isNoop` says the action changes nothing right now (the project is already
 * the active one). It runs at once, unless a guard already holds queued
 * navigation: then it queues too, so the latest request wins (#5329).
 */
export function guarded(action: () => void, isNoop?: () => boolean, scope: NavigationScope = 'any'): void {
  if (unguardedDepth > 0) {
    action();
    return;
  }
  const queue = [...guards];
  const askFrom = (index: number): void => {
    for (let i = index; i < queue.length; i++) {
      const guard = queue[i];
      if (guard.scope === 'project' && scope !== 'project' && !guard.pending?.()) continue;
      if (!guard.blocks()) continue;
      if (isNoop?.() && !guard.pending?.()) continue;
      guard.ask(() => askFrom(i + 1));
      return;
    }
    // Index 0 is a direct call; later ones follow an answer.
    if (index === 0) action();
    else runUnguarded(action);
  };
  askFrom(0);
}

/**
 * Run navigation that must not be blocked: the answer was already given
 * ("Leave"), or the thing being left is gone (a removed agent).
 */
export function runUnguarded<T>(fn: () => T): T {
  unguardedDepth++;
  try {
    return fn();
  } finally {
    unguardedDepth--;
  }
}
