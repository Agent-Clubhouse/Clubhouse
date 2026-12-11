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
}

const guards = new Set<NavigationGuard>();
let unguardedDepth = 0;

/** Returns a function that removes the guard. */
export function registerNavigationGuard(guard: NavigationGuard): () => void {
  guards.add(guard);
  return () => { guards.delete(guard); };
}

/**
 * Run a navigation, or hand it to the first blocking guard to ask about.
 * Several guarded calls in one navigation (switch project, then tab, then
 * agent) are each handed over in order, and the guard runs them together on
 * "Leave".
 *
 * `isNoop` says the action changes nothing right now (the project is already
 * the active one). It runs at once, unless a guard already holds queued
 * navigation: then it queues too, so the latest request wins (#5329).
 */
export function guarded(action: () => void, isNoop?: () => boolean): void {
  if (unguardedDepth === 0) {
    for (const guard of guards) {
      if (!guard.blocks()) continue;
      if (isNoop?.() && !guard.pending?.()) continue;
      guard.ask(() => runUnguarded(action));
      return;
    }
  }
  action();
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
