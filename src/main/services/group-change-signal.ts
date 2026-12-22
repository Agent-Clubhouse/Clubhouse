/**
 * Says a group project's board or roster may have changed (#5470). The host
 * service, membership, grants and the Annex client each mark a change; windows
 * and followers on other computers hear once per burst. A leaf module, so any
 * of them can use it.
 */
import type { ChangedGroupIds } from '../../shared/group-change-events';
import { gathered } from './gathered-signal';

/** A busy board tells at most this often. */
const BOARD_INTERVAL_MS = 1_000;
/** Copies fetch the roster on each telling, and a host answers a bounded number of pages a minute. */
const ROSTER_INTERVAL_MS = 5_000;

type Listener = (ids: ChangedGroupIds) => void;

const board = gathered(BOARD_INTERVAL_MS);
const roster = gathered(ROSTER_INTERVAL_MS);

/** A board here (this computer's own, or its copy) changed. Null: any may have. */
export const markBoardChanged = (ids: readonly string[] | null): void => board.mark(ids);
export const onBoardChanged = (listener: Listener): (() => void) => board.on(listener);

/** Something a roster built here shows may have changed. Null: any may have. */
export const markRosterChanged = (ids: readonly string[] | null): void => roster.mark(ids);
export const onRosterChanged = (listener: Listener): (() => void) => roster.on(listener);

const hostListeners = new Set<(machine: string, ids: ChangedGroupIds) => void>();

/** Another computer says rosters it hosts changed, or (null) events from it may have been missed. Already gathered there. */
export function hostRosterChanged(machine: string, ids: ChangedGroupIds): void {
  for (const listener of [...hostListeners]) {
    try { listener(machine.toLowerCase(), ids); } catch { /* telemetry-exempt: one listener failing must not stop the others */ }
  }
}

export function onHostRosterChanged(listener: (machine: string, ids: ChangedGroupIds) => void): () => void {
  hostListeners.add(listener);
  return () => { hostListeners.delete(listener); };
}

/** Test helper: forget listeners and anything not told yet. */
export function resetGroupChangeSignalForTests(): void {
  board.reset();
  roster.reset();
  hostListeners.clear();
}
