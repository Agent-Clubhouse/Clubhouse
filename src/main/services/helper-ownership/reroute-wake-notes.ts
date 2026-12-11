/**
 * Wakes on which Smart routing moved a helper to another CLI (#5235).
 *
 * A helper that worked unattended on one CLI can stop on a permission prompt
 * after a reroute moves it to a CLI that asks for what the old one allowed.
 * wake_helper notes each such move here, and the shoulder-tap watcher tells
 * the helper's owner at once if the helper starts waiting on a prompt soon
 * after that wake, so the owner can move it back or take over.
 *
 * Memory only, with no imports: a restart ends every helper's run anyway.
 * Nothing here answers a prompt or changes any permission.
 */

/** A prompt this long after a rerouted wake still counts as caused by it. */
export const REROUTE_PROMPT_WINDOW_MS = 30 * 60_000;

export interface RerouteOnWake {
  /** The CLI it ran on before this wake. */
  from: string;
  /** The CLI Smart routing moved it to. */
  to: string;
  /** The saved routing decision's `decidedAt`, so a later decision supersedes this note. */
  decidedAt: string;
  /** When the reroute was committed (ms). */
  at: number;
  /** The rerouted run has started. Its end (the next sleep) ends the note. */
  awake?: true;
}

const notes = new Map<string, RerouteOnWake>();

/** Note that this wake moved the helper from one CLI to another. Replaces any older note. */
export function noteRerouteOnWake(helperId: string, note: Omit<RerouteOnWake, 'awake'>): void {
  if (!note.from || !note.to || note.from === note.to) return;
  notes.set(helperId, { ...note });
}

export function rerouteOnWake(helperId: string): RerouteOnWake | undefined {
  return notes.get(helperId);
}

/** The rerouted run started. */
export function markRerouteAwake(helperId: string): void {
  const note = notes.get(helperId);
  if (note) note.awake = true;
}

/** The rerouted run ended: a later wake is a new wake. A sleep before the run started is the old run's. */
export function endRerouteOnSleep(helperId: string): void {
  if (notes.get(helperId)?.awake) notes.delete(helperId);
}

export function forgetRerouteOnWake(helperId: string): void {
  notes.delete(helperId);
}

export function _clearRerouteNotesForTesting(): void {
  notes.clear();
}
