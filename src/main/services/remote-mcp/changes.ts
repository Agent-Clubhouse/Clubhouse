/** Telling new activity from an answer seen before. */
import { createHash } from 'crypto';
import { canonicalJson } from '../../../shared/canonical';
import { isRecord } from '../../../shared/records';
import { RemoteMcpError } from './errors';

/** What the last check saw. Holds a digest, a number or a cursor, never the answer. */
export interface WatchState {
  /** The check this belongs to: another check starts over. */
  check: string;
  digest?: string;
  number?: number;
  cursor?: string | null;
  /** Ids of the latest events, for services that send one twice. */
  seen?: string[];
}

export interface Observation {
  /** The agent should hear about it. */
  activity: boolean;
  /** To keep once the agent has it. */
  watch: WatchState;
  /** What to tell the agent, still untrusted. */
  data?: unknown;
}

const SEEN_EVENTS = 200;

export const digestOf = (value: unknown): string => createHash('sha256').update(canonicalJson(value)).digest('hex');

/** `data.latestId` in an answer. Own fields only. */
export function fieldOf(value: unknown, field: string): unknown {
  let current = value;
  for (const name of field ? field.split('.') : []) {
    const known: boolean = (isRecord(current) || Array.isArray(current)) && Object.prototype.hasOwnProperty.call(current, name);
    if (!known) throw new RemoteMcpError('field_missing');
    current = (current as Record<string, unknown>)[name];
  }
  return current;
}

/** Text as JSON where it is JSON. */
export function parsed(text: string): unknown {
  try { return JSON.parse(text); } catch {
    // telemetry-exempt: plain text is compared as text
    return text;
  }
}

/** A tool's answer as data: `structuredContent`, else its first text, read as JSON where it is JSON. */
export function toolAnswer(result: Record<string, unknown>): unknown {
  if (result.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent;
  const content = Array.isArray(result.content) ? result.content : [];
  const [first] = content;
  if (content.length === 1 && isRecord(first) && typeof first.text === 'string') return parsed(first.text);
  // More than one part: the first is what a field is read from only when it is JSON.
  if (isRecord(first) && typeof first.text === 'string') {
    const value = parsed(first.text);
    if (typeof value !== 'string') return value;
  }
  return content;
}

/**
 * An answer against the last one. The first answer is only remembered. A watched
 * number counts as activity when it goes up, so reading messages (an unread
 * count going down) wakes nobody.
 */
export function observeAnswer(previous: WatchState | undefined, check: string, answer: unknown, field: string): Observation {
  const value = fieldOf(answer, field);
  const watch: WatchState = { check, digest: digestOf(value), ...(field && typeof value === 'number' && { number: value }) };
  const last = previous?.check === check ? previous : undefined;
  const changed = last?.digest !== undefined && last.digest !== watch.digest;
  const wentDown = watch.number !== undefined && last?.number !== undefined && watch.number < last.number;
  return { activity: changed && !wentDown, watch, data: field ? { field, value, ...(last?.number !== undefined && { previous: last.number }) } : value };
}

/** Events after the last cursor. The first check (no cursor yet) only takes the service's position. */
export function observeEvents(previous: WatchState | undefined, check: string, batch: { events: unknown[]; cursor: string | null }): Observation {
  const last = previous?.check === check ? previous : undefined;
  const before = last?.seen ?? [];
  const ids = batch.events.map((event) => (isRecord(event) && typeof event.eventId === 'string' ? event.eventId.slice(0, 200) : digestOf(event)));
  const fresh = batch.events.filter((_event, index) => !before.includes(ids[index]) && ids.indexOf(ids[index]) === index);
  return {
    activity: last !== undefined && fresh.length > 0,
    watch: { check, cursor: batch.cursor, seen: [...new Set([...before, ...ids])].slice(-SEEN_EVENTS) },
    data: fresh,
  };
}
