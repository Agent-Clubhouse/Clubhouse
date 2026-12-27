/**
 * Event replay buffer for Annex WebSocket clients.
 *
 * Keeps the recent broadcast events, bounded by age and number, so that
 * reconnecting clients can catch up on events they missed while disconnected.
 *
 * Buffer limits:
 *   - Max age: 1 hour
 *   - Max events: 10,000
 *
 * Each event gets a monotonically increasing sequence number. Clients
 * send { type: "replay", since: <seq> } after reconnecting and the
 * server replays buffered events since that sequence.
 */

import { validatedTraceparent } from '../telemetry/trace-context';
import { AGENT_UPDATED_EVENT } from './annex-progressive-snapshot';

/** Who a withheld event was for: desktops that watch agents' state, or devices that can read the agent's chat. */
export type ReplayAudience = 'observers' | 'controllers';

export interface BufferedEvent {
  /** Original causal context, retained unchanged across reconnect/replay. */
  tc?: string;
  seq: number;
  /** First cursor covered by a coalesced chat gap. seq is always the last. */
  gapStartSeq?: number;
  type: string;
  /** Null for an event only some sockets may have: its content is never kept here. */
  payload: unknown;
  /** With a null payload, whom the event was for, so others can pass over it. */
  audience?: ReplayAudience;
  timestamp: number;
  /** About what the payload costs: its encoded size. */
  bytes: number;
}

const MAX_EVENTS = 10_000;
const MAX_AGE_MS = 60 * 60 * 1000; // 1 hour
/** A tunable guess, not a measurement. Past it the oldest events go, and a client that needed them gets a replay gap. */
export const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

let globalSeq = 0;
// Logical positions [0, count) start at head. A full buffer reuses the
// oldest slot without moving the other 9,999 events on each terminal chunk.
let buffer: (BufferedEvent | undefined)[] = [];
let head = 0;
let count = 0;
let bufferedBytes = 0;
/** The newest seq dropped for age or size: a cursor before it has lost events for good. */
let evictedThrough = 0;

function slot(index: number): number {
  return (head + index) % MAX_EVENTS;
}

function dropOldest(): void {
  const event = buffer[head]!;
  evictedThrough = event.seq;
  bufferedBytes -= event.bytes;
  buffer[head] = undefined;
  head = slot(1);
  count--;
}

/**
 * Push an event into the replay buffer and return its sequence number. `bytes` is its
 * encoded size, for a caller that has already serialized it. `audience` goes with a null
 * payload: whom the event left out here was for.
 */
export function pushEvent(type: string, payload: unknown, context?: string, bytes = Buffer.byteLength(JSON.stringify(payload) ?? ''), audience?: ReplayAudience): number {
  const tc = validatedTraceparent(context);
  globalSeq += 1;
  // Each live frame still needs a fresh cursor. Keep just the end of a run
  // so a cursor anywhere inside it still encounters a gap.
  if (type === 'chat:event' && payload === null && count > 0) {
    const newest = slot(count - 1);
    const last = buffer[newest]!;
    if (last.type === type && last.payload === null && last.audience === audience && last.seq === globalSeq - 1) {
      buffer[newest] = { ...last, gapStartSeq: last.gapStartSeq ?? last.seq, seq: globalSeq, timestamp: Date.now() };
      return globalSeq;
    }
  }
  if (count === MAX_EVENTS) dropOldest();
  buffer[slot(count)] = {
    seq: globalSeq,
    type,
    payload,
    bytes,
    timestamp: Date.now(),
    ...(tc && { tc }),
    ...(audience && { audience }),
  };
  count++;
  bufferedBytes += bytes;
  // Always keeps the newest, however large: it's what's being sent now.
  while (count > 1 && bufferedBytes > MAX_BUFFER_BYTES) dropOldest();
  return globalSeq;
}

/** Evict events older than MAX_AGE_MS. Called periodically. */
export function evictStale(): void {
  const cutoff = Date.now() - MAX_AGE_MS;
  while (count && buffer[head]!.timestamp < cutoff) dropOldest();
}

// Purges and withheld runs leave sequence numbers ordered but not contiguous.
// Find the first event ending after the cursor, including a run spanning it.
function eventsAfter(sinceSeq: number): BufferedEvent[] {
  let first = 0, end = count;
  while (first < end) {
    const mid = Math.floor((first + end) / 2);
    if (buffer[slot(mid)]!.seq > sinceSeq) end = mid;
    else first = mid + 1;
  }
  const events = new Array<BufferedEvent>(count - first);
  for (let i = first; i < count; i++) events[i - first] = buffer[slot(i)]!;
  return events;
}

/**
 * Get events with sequence numbers greater than `sinceSeq`.
 * Returns null if the requested seq is older than the buffer (gap).
 */
export function getEventsSince(sinceSeq: number): BufferedEvent[] | null {
  if (!count) return [];

  // If the client's last seq is older than our buffer, there's a gap
  if (sinceSeq < getOldestSeq() - 1) {
    return null;
  }

  return eventsAfter(sinceSeq);
}

/**
 * What's kept after `sinceSeq`, or null when events after it were dropped for age or
 * size. Unlike `getEventsSince`, an agent's events purged when it exited aren't a loss:
 * the seqs missing from the answer are those, and the caller accounts for them.
 */
export function getEventsKeptSince(sinceSeq: number): BufferedEvent[] | null {
  if (sinceSeq < evictedThrough) return null;
  return eventsAfter(sinceSeq);
}

/** Get the oldest available sequence number, or 0 if buffer is empty. */
export function getOldestSeq(): number {
  const oldest = buffer[head];
  return oldest?.gapStartSeq ?? oldest?.seq ?? 0;
}

/** Get the current (latest) sequence number. */
export function getLastSeq(): number {
  return globalSeq;
}

/**
 * Clear an exited agent's buffered events, all but `agent:updated`: that is how a phone
 * learns the agent was changed or deleted, and nothing later repeats it.
 */
export function clearForAgent(agentId: string): void {
  // Move survivors toward the head in logical order, then release the tail.
  // A purge never advances the age/size eviction cursor.
  let kept = 0;
  for (let i = 0; i < count; i++) {
    const event = buffer[slot(i)]!;
    const payload = event.payload as Record<string, unknown> | null;
    if (event.type !== AGENT_UPDATED_EVENT && payload && payload.agentId === agentId) {
      bufferedBytes -= event.bytes;
      continue;
    }
    if (kept !== i) buffer[slot(kept)] = event;
    kept++;
  }
  for (let i = kept; i < count; i++) buffer[slot(i)] = undefined;
  count = kept;
}

/** Reset the entire buffer. Used during shutdown. */
export function reset(): void {
  buffer = [];
  head = 0;
  count = 0;
  bufferedBytes = 0;
  evictedThrough = 0;
  globalSeq = 0;
}

/** Get the encoded size of what's buffered (for testing/diagnostics). */
export function sizeInBytes(): number {
  return bufferedBytes;
}

/** Get the number of buffered events (for testing/diagnostics). */
export function size(): number {
  return count;
}
