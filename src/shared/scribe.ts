/**
 * Scribes: helpers of the Dispatcher that watch other agents and take notes.
 * A Scribe is an ordinary controller helper that may only read, with a brief,
 * a list of agents to watch and an end time (docs/scribe.md).
 */

/** What a Scribe is told and watches. */
export interface ScribeWatch {
  title: string;
  brief: string;
  /** Agents on this computer, by id. */
  agentIds: string[];
  /** Every agent of these projects, by project id, including ones created later. */
  projectIds: string[];
  /** Agents on paired computers, as `agentId@machine`. */
  remoteAgents: string[];
  /** Minutes between its checks. */
  wakeMinutes: ScribeWakeMinutes;
  /** Tell the Dispatcher when a watched agent makes no progress for this long. Unset: no alerts. */
  stallMinutes?: number;
}

/** A start keeps the length, not the end: a held start runs that long from its approval. */
export interface ScribeStart extends ScribeWatch {
  durationMinutes: number;
}

/** What is saved on the helper while it is a Scribe. Times are epoch milliseconds. */
export interface ScribeRun extends ScribeWatch {
  startedAt: number;
  endsAt: number;
}

/** Lengths an ordinary schedule can repeat at evenly. */
export const SCRIBE_WAKE_MINUTES = [5, 10, 15, 20, 30, 60, 120, 240] as const;
export type ScribeWakeMinutes = typeof SCRIBE_WAKE_MINUTES[number];
export const DEFAULT_SCRIBE_WAKE_MINUTES: ScribeWakeMinutes = 30;

export const DEFAULT_SCRIBE_DURATION_MINUTES = 4 * 60;
export const MAX_SCRIBE_DURATION_MINUTES = 7 * 24 * 60;
export const MAX_SCRIBES = 10;
export const MAX_SCRIBE_TARGETS = 20;
export const MAX_SCRIBE_TITLE_CHARS = 80;
export const MAX_SCRIBE_BRIEF_CHARS = 4000;

/** A running Scribe, for Settings. */
export interface ScribeSummary {
  id: string;
  title: string;
  /** Epoch milliseconds. */
  endsAt: number;
  hasNotes: boolean;
}

/** Settings > Dispatcher > Scribe. */
export interface ScribeOverview {
  enabled: boolean;
  scribes: ScribeSummary[];
}
