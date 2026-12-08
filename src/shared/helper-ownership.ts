/**
 * Helper ownership (shoulder taps): what Clubhouse knows about a helper for
 * the agent in charge of it, shared by the main process, the sidebar's
 * Helpers row and Annex.
 */

/**
 * - `working`: in a turn, with output recently.
 * - `waiting_permission`: a permission prompt only a person can answer.
 * - `waiting_owner`: a question its owner was sent and hasn't answered.
 * - `stuck`: in a turn, with no output for a while.
 * - `idle`: between turns, or finished.
 * - `asleep`: not running.
 */
export type HelperOwnershipState = 'working' | 'waiting_permission' | 'waiting_owner' | 'stuck' | 'idle' | 'asleep';

export const HELPER_OWNERSHIP_STATES: readonly HelperOwnershipState[] = [
  'working', 'waiting_permission', 'waiting_owner', 'stuck', 'idle', 'asleep',
];

export interface HelperOwnershipStatus {
  state: HelperOwnershipState;
  /** Epoch ms it has been in that state since, or null when unknown (nothing seen this run). */
  since: number | null;
  /** Shoulder taps its owner got about the current state. */
  taps: number;
  /** Shoulder taps waiting for its owner to wake. */
  pendingTaps: number;
}

/**
 * A helper as the helpers route lists it, with its ownership state (absent for
 * a disposed helper and from older hosts).
 */
export type HelperInProjectWithOwnership = import('./types').HelperInProject & { ownership?: HelperOwnershipStatus };

/** One Dispatcher controller helper, as the sidebar's Helpers row shows it. */
export interface DispatcherHelperSummary {
  agentId: string;
  name: string;
  /** What it was asked to do, when known; cut to a line. */
  task: string | null;
  status: HelperOwnershipStatus;
}

const LABELS: Record<HelperOwnershipState, string> = {
  working: 'Working',
  waiting_permission: 'Waiting on a permission',
  waiting_owner: 'Waiting on its owner',
  stuck: 'Stuck',
  idle: 'Idle',
  asleep: 'Asleep',
};

export function helperOwnershipLabel(state: HelperOwnershipState): string {
  return LABELS[state];
}

/** "for 12 min", "for 3 h", or "" while it is under a minute or unknown. */
export function formatTimeInState(since: number | null, now: number): string {
  if (since === null) return '';
  const minutes = Math.floor(Math.max(0, now - since) / 60_000);
  if (minutes < 1) return '';
  if (minutes < 60) return `for ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `for ${hours} h` : `for ${Math.floor(hours / 24)} d`;
}

/** "Waiting on a permission for 12 min", plus taps waiting for its owner. */
export function helperStatusLine(helper: Pick<DispatcherHelperSummary, 'status'>, now: number): string {
  const time = formatTimeInState(helper.status.since, now);
  const state = time ? `${helperOwnershipLabel(helper.status.state)} ${time}` : helperOwnershipLabel(helper.status.state);
  const taps = helper.status.pendingTaps;
  return taps > 0 ? `${state}, ${taps} tap${taps === 1 ? '' : 's'} waiting` : state;
}
