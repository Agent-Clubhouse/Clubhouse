/**
 * The GPT-Live events voice reads and sends on a session's attach socket
 * (server controls). Names and fields follow OpenAI's Live API guides, read
 * 2026-12-07:
 *
 * - https://developers.openai.com/api/docs/guides/live-conversations
 *   (session.started/updated/paused/resumed/closed, error, transcript deltas,
 *   session.instructions.append with delegation_id: null)
 * - https://developers.openai.com/api/reference/resources/live/sideband-websocket
 *   (session.instructions.append / session.instructions.appended)
 * - https://developers.openai.com/api/docs/guides/live-delegation
 *   (session.delegation.created, session.commentary.append, session.thinking.append)
 * - https://developers.openai.com/api/docs/guides/voice-server-controls?api=live
 *   (attach replays the last 3 seconds: de-duplicate by event_id)
 *
 * Parsing is defensive: anything malformed, oversized or unknown comes back
 * as `ignored` and is never acted on. Reflected audio is dropped here so it is
 * never held or logged.
 */

/** Larger frames are dropped unread. Reflected audio is the only big event, and voice ignores it. */
export const LIVE_EVENT_MAX_BYTES = 1024 * 1024;
const ID_MAX = 128;
const TEXT_MAX = 16 * 1024;

/** Documented session.closed reasons. Anything else is kept as `other`. */
export const LIVE_CLOSE_REASONS = ['close_requested', 'expired', 'content', 'remote_hangup', 'connection_lost'] as const;
export type LiveCloseReason = (typeof LIVE_CLOSE_REASONS)[number] | 'other';

export type LiveServerEvent =
  | { type: 'session.started'; eventId?: string; sessionId?: string; expiresAt?: number }
  | { type: 'session.updated'; eventId?: string }
  | { type: 'session.paused'; eventId?: string }
  | { type: 'session.resumed'; eventId?: string }
  | { type: 'session.usage.updated'; eventId?: string; seconds?: number }
  | { type: 'session.closed'; eventId?: string; reason: LiveCloseReason; seconds?: number }
  | { type: 'session.input_transcript.delta'; eventId?: string; delta: string }
  | { type: 'session.output_transcript.delta'; eventId?: string; delta: string }
  | { type: 'session.delegation.created'; eventId?: string; delegationId: string; target: 'client' | 'responses' | 'other' }
  | { type: 'session.commentary.appended'; eventId?: string; clientEventId?: string }
  | { type: 'session.thinking.appended'; eventId?: string; clientEventId?: string }
  | { type: 'session.instructions.appended'; eventId?: string; clientEventId?: string }
  | { type: 'error'; eventId?: string; code?: string; errorType?: string; clientEventId?: string }
  | { type: 'ignored'; name?: string };

export type LiveClientEvent =
  | { type: 'session.close' }
  | { type: 'session.commentary.append'; event_id: string; delegation_id: string; content: string }
  | { type: 'session.thinking.append'; event_id: string; delegation_id: string; content: string }
  | { type: 'session.instructions.append'; event_id: string; delegation_id: string | null; content: string };

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max = ID_MAX): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
/** Ids go into URLs and replay sets: a plain, bounded token. */
export const isLiveId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);

function eventName(e: Json): string | undefined {
  const t = str(e.type, 96);
  return t && /^[a-z0-9_.]+$/.test(t) ? t : undefined;
}

/** Parse one frame from the attach socket. Never throws. */
export function parseLiveServerEvent(raw: string | Buffer | ArrayBuffer | Buffer[]): LiveServerEvent {
  let text: string;
  try {
    const buf = Array.isArray(raw) ? Buffer.concat(raw) : typeof raw === 'string' ? null : Buffer.from(raw as ArrayBuffer);
    const size = buf ? buf.byteLength : Buffer.byteLength(raw as string);
    if (size > LIVE_EVENT_MAX_BYTES) return { type: 'ignored' };
    text = buf ? buf.toString('utf8') : (raw as string);
  } catch {
    // telemetry-exempt: an unreadable frame is dropped; the session carries on.
    return { type: 'ignored' };
  }
  let e: unknown;
  try {
    e = JSON.parse(text);
  } catch {
    // telemetry-exempt: a frame that isn't JSON is dropped; its text is never logged.
    return { type: 'ignored' };
  }
  if (!isObj(e)) return { type: 'ignored' };
  const name = eventName(e);
  if (!name) return { type: 'ignored' };
  const eventId = isLiveId(e.event_id) ? e.event_id : undefined;
  const usage = isObj(e.usage) ? num(e.usage.seconds) : undefined;

  switch (name) {
    case 'session.started': {
      const s = isObj(e.session) ? e.session : {};
      return { type: name, eventId, sessionId: isLiveId(s.id) ? s.id : undefined, expiresAt: num(s.expires_at) };
    }
    case 'session.updated':
    case 'session.paused':
    case 'session.resumed':
      return { type: name, eventId };
    case 'session.usage.updated':
      return { type: name, eventId, seconds: usage };
    case 'session.closed': {
      const reason = (LIVE_CLOSE_REASONS as readonly string[]).includes(e.reason as string) ? e.reason as LiveCloseReason : 'other';
      return { type: name, eventId, reason, seconds: usage };
    }
    case 'session.input_transcript.delta':
    case 'session.output_transcript.delta': {
      const delta = typeof e.delta === 'string' && e.delta.length <= TEXT_MAX ? e.delta : undefined;
      return delta === undefined ? { type: 'ignored', name } : { type: name, eventId, delta };
    }
    case 'session.delegation.created': {
      const d = isObj(e.delegation) ? e.delegation : {};
      if (!isLiveId(d.id)) return { type: 'ignored', name };
      const target = d.target === 'client' || d.target === 'responses' ? d.target : 'other';
      return { type: name, eventId, delegationId: d.id, target };
    }
    case 'session.commentary.appended':
    case 'session.thinking.appended':
    case 'session.instructions.appended':
      return { type: name, eventId, clientEventId: isLiveId(e.client_event_id) ? e.client_event_id : undefined };
    case 'error': {
      const err = isObj(e.error) ? e.error : {};
      const code = str(err.code, 96);
      const errorType = str(err.type, 96);
      // The error's message is not kept: it can quote what was sent.
      return {
        type: name,
        eventId,
        code: code && /^[a-z0-9_]+$/.test(code) ? code : undefined,
        errorType: errorType && /^[a-z0-9_]+$/.test(errorType) ? errorType : undefined,
        clientEventId: isLiveId(err.client_event_id) ? err.client_event_id : undefined,
      };
    }
    default:
      // Reflected audio (session.input_audio.append, session.output_audio.delta),
      // nested Responses events and anything new: not acted on.
      return { type: 'ignored', name };
  }
}

/** Bounded memory of event ids seen, for the replay after attach. */
export class LiveEventDeduper {
  private readonly seen = new Set<string>();
  constructor(private readonly max = 512) {}
  /** True the first time an id is seen. Events without an id always pass. */
  first(eventId: string | undefined): boolean {
    if (!eventId) return true;
    if (this.seen.has(eventId)) return false;
    this.seen.add(eventId);
    if (this.seen.size > this.max) this.seen.delete(this.seen.values().next().value as string);
    return true;
  }
}
