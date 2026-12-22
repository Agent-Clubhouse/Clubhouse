/**
 * One reading of what each chat session used, shared by the consumers that
 * count it (#5471). It subscribes to the chat bus once, while anyone listens,
 * and runs one RunUsageTracker per agent session, so every listener gets the
 * same per-turn figures. What to keep, add up or ignore is each listener's own.
 *
 * A session is measured only from a `session_started` the meter saw, and is
 * forgotten once its `session_ended` was published, or when the last listener
 * leaves. Until then `readRunUsage` reads it without changing it, for a run
 * that spans several sessions or ends before its session does. A context clear
 * leaves a session with no end; if it is resumed, its new `session_started`
 * starts its measure over.
 */
import type { ChatEvent } from '../../../shared/chat';
import { RunUsageTracker, type UsageSample } from '../../telemetry/helper-usage-accounting';
import { onChatEvent } from './chat-event-bus';

export interface RunUsageEvent {
  /** An event of a measured session, `session_started` and `session_ended` included. */
  event: ChatEvent;
  /**
   * What this event measured: the turn's sample on `turn_ended` (none for a
   * repeat), the closing running totals on `session_ended` whatever its reason,
   * and nothing otherwise.
   */
  samples: readonly UsageSample[];
}

/** Where a run stands: the sessions of one agent that make it up, read together. */
export interface RunUsageReading {
  /** The closing running totals, if the run ended now. */
  finals: readonly UsageSample[];
  hasOpenTurns: boolean;
  authErrors: number;
  rateLimitErrors: number;
  /** Plan windows reported as exceeded, each once. */
  quotaErrors: number;
}

type RunUsageListener = (usage: RunUsageEvent) => void;

const listeners = new Set<RunUsageListener>();
/** By agent and chat session. */
const trackers = new Map<string, RunUsageTracker>();
let stopListening: (() => void) | null = null;

const keyOf = (agentId: string, sessionId: string): string => `${agentId}\u0000${sessionId}`;

/** The event's samples, or undefined for an event no listener should see. */
function measure(event: ChatEvent): UsageSample[] | undefined {
  const key = keyOf(event.agentId, event.sessionId);
  if (event.type === 'session_started') {
    const d = event.data;
    // No sample cap: an orchestrator's session can run for days, and a listener bounds what it writes.
    trackers.set(key, new RunUsageTracker(d.driver, Number.MAX_SAFE_INTEGER, d.resumed === true));
    return [];
  }
  const tracker = trackers.get(key);
  if (!tracker) return undefined;
  switch (event.type) {
    case 'turn_started':
      tracker.turnStarted(event.turnId, event.ts);
      return [];
    case 'usage':
      tracker.usage(event.data, event.turnId);
      return [];
    case 'error':
      tracker.error(event.data.code);
      return [];
    case 'subagent':
      tracker.subagentDeclared(event.data.subagentId);
      return [];
    case 'turn_ended': {
      const sample = tracker.turnEnded(event.turnId, event.data, event.ts);
      return sample ? [sample] : [];
    }
    case 'session_ended':
      return tracker.finalSamples(event.ts);
    default:
      return [];
  }
}

function publish(event: ChatEvent): void {
  const samples = measure(event);
  if (!samples) return;
  for (const listener of listeners) {
    try {
      listener({ event, samples });
    } catch {
      // telemetry-exempt: one failing listener must not cost the others their figures
    }
  }
  // Only now, so a listener can still read the run its last session closes.
  if (event.type === 'session_ended') trackers.delete(keyOf(event.agentId, event.sessionId));
}

/**
 * Read the measured sessions of one agent as one run, `sessionIds` in the order
 * they started. It changes nothing, so a run can be read before its session
 * ends without taking the closing totals from the other listeners.
 */
export function readRunUsage(agentId: string, sessionIds: Iterable<string>, atMs: number): RunUsageReading {
  const sessions: RunUsageTracker[] = [];
  for (const id of sessionIds) {
    const tracker = trackers.get(keyOf(agentId, id));
    if (tracker) sessions.push(tracker);
  }
  const run = RunUsageTracker.across(sessions);
  return {
    finals: run?.finalSamples(atMs) ?? [],
    hasOpenTurns: run?.hasOpenTurns ?? false,
    authErrors: run?.counts.authErrors ?? 0,
    rateLimitErrors: run?.counts.rateLimitErrors ?? 0,
    quotaErrors: run?.counts.quotaErrors ?? 0,
  };
}

/** Listen for measured sessions. Returns the unsubscribe. */
export function subscribeRunUsage(listener: RunUsageListener): () => void {
  // Each subscription has its own lifetime, even for the same callback.
  const entry: RunUsageListener = (usage) => listener(usage);
  listeners.add(entry);
  stopListening ??= onChatEvent(publish);
  return () => {
    if (!listeners.delete(entry) || listeners.size > 0) return;
    stopListening?.();
    stopListening = null;
    trackers.clear();
  };
}
