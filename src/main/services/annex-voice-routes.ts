/**
 * The /api/v1/mobile/voice routes (docs/contracts/voice-broker-v1.md §2),
 * mapped onto broker calls and back. Pure: the Annex server authenticates the
 * request, names the caller from its own pairing record (never the body or
 * path), caps the body before it is parsed and sends the answer; this module
 * only says which broker call a route is and what goes back. Nothing here
 * loads the voice stack, so the server can import it eagerly.
 */
import type { AnnexVoiceBroker } from './annex-voice-broker';
import { voiceBrokerRefusal, type VoiceBrokerCaller, type VoiceBrokerRefusal } from '../../shared/voice-broker';

/** The route patterns, one per method and path, as the server's route table registers them. */
export const VOICE_ROUTES = {
  start: { method: 'POST', pattern: /^\/api\/v1\/mobile\/voice\/session$/ },
  hangUp: { method: 'DELETE', pattern: /^\/api\/v1\/mobile\/voice\/session\/([^/?#]+)$/ },
  renegotiate: { method: 'PUT', pattern: /^\/api\/v1\/mobile\/voice\/session\/([^/?#]+)\/offer$/ },
  summary: { method: 'GET', pattern: /^\/api\/v1\/mobile\/voice\/session\/([^/?#]+)\/summary$/ },
  transcript: { method: 'GET', pattern: /^\/api\/v1\/mobile\/voice\/session\/([^/?#]+)\/transcript(\?.*)?$/ },
  catalog: { method: 'GET', pattern: /^\/api\/v1\/mobile\/voice\/catalog(\?capabilities=[A-Za-z0-9_,&=%.-]*)?$/ },
  // A group leg's delegation verdict from the computer hosting the group call (#5189 ruling 6). Owner only.
  groupDelegation: { method: 'POST', pattern: /^\/api\/v1\/mobile\/voice\/session\/([^/?#]+)\/group\/delegation$/ },
  // The other Dispatcher's words for a group leg, from the computer hosting that group call (#5640 phase 3). Owner only.
  groupRelay: { method: 'POST', pattern: /^\/api\/v1\/mobile\/voice\/session\/([^/?#]+)\/group\/relay$/ },
  // The other Dispatcher offered a group leg the floor, from the computer hosting that group call (#5640 D2 hand-off). Owner only.
  groupCue: { method: 'POST', pattern: /^\/api\/v1\/mobile\/voice\/session\/([^/?#]+)\/group\/cue$/ },
  // The phone's group call (voice-group-v1 §6), on its own 1:1 session with this computer. Owner only.
  groupHosts: { method: 'GET', pattern: /^\/api\/v1\/mobile\/voice\/group\/hosts\?sessionId=([A-Za-z0-9_]+)$/ },
  groupPrepareAdd: { method: 'POST', pattern: /^\/api\/v1\/mobile\/voice\/group\/prepare-add$/ },
  groupAdd: { method: 'POST', pattern: /^\/api\/v1\/mobile\/voice\/group\/add$/ },
  groupSnapshot: { method: 'GET', pattern: /^\/api\/v1\/mobile\/voice\/group\/([^/?#]+)\/snapshot$/ },
  groupControl: { method: 'POST', pattern: /^\/api\/v1\/mobile\/voice\/group\/([^/?#]+)\/control$/ },
} as const;

export type VoiceRouteKind = keyof typeof VOICE_ROUTES;

/** The routes that take a JSON body: every POST and PUT. */
export function voiceRouteTakesBody(kind: VoiceRouteKind): boolean {
  return VOICE_ROUTES[kind].method === 'POST' || VOICE_ROUTES[kind].method === 'PUT';
}

/** A body's cap, checked before it is parsed. An offer is at most 65,536 UTF-16 units of ASCII SDP; the rest is small. */
export const VOICE_BODY_MAX_BYTES = 128 * 1024;

/** An HTTP answer: status, JSON body, and Retry-After (seconds) when the broker gave one. */
export interface VoiceHttpAnswer {
  status: number;
  body: unknown;
  retryAfter?: number;
}

function answerOf(result: { status: number; body: unknown }): VoiceHttpAnswer {
  const refusal = result.status !== 200 ? result.body as Partial<VoiceBrokerRefusal> : null;
  const retryAfter = refusal && typeof refusal.retryAfter === 'number' ? refusal.retryAfter : undefined;
  return { status: result.status, body: result.body, ...(retryAfter !== undefined && { retryAfter }) };
}

/** Thrown by a voice route's publication check when its admission has ended. */
export const VOICE_ADMISSION_RETIRED = 'pairing_request_retired';

/** A publication check that fails once the request's voice admission has ended. */
export function voiceAdmissionAssertion(admitted: () => boolean): () => void {
  return () => { if (!admitted()) throw new Error(VOICE_ADMISSION_RETIRED); };
}

interface VoiceAnswerResponse {
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
  readonly writableFinished?: boolean;
  once?(event: 'close' | 'finish', listener: () => void): unknown;
  off?(event: 'close' | 'finish', listener: () => void): unknown;
  readonly headersSent: boolean;
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(body: string): unknown;
}

/** The request state relevant to cancellation; completed request closes are normal. */
interface VoiceStartRequest {
  readonly aborted?: boolean;
  readonly destroyed?: boolean;
  readonly complete?: boolean;
  once?(event: 'aborted', listener: () => void): unknown;
  off?(event: 'aborted', listener: () => void): unknown;
}

/** Wire direct and reverse request cancellation without treating a fully read body's close as an abort. */
export function createVoiceStartAbortController(
  req: VoiceStartRequest,
  res: Pick<VoiceAnswerResponse, 'destroyed' | 'writableFinished' | 'once' | 'off'>,
  signal?: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
  const ac = new AbortController();
  const onAbort = (): void => { ac.abort(); };
  const onClose = (): void => { if (!res.writableFinished) onAbort(); };
  req.once?.('aborted', onAbort);
  res.once?.('close', onClose);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (req.aborted || (req.destroyed && !req.complete) || res.destroyed || signal?.aborted) onAbort();
  return {
    signal: ac.signal,
    dispose: () => {
      req.off?.('aborted', onAbort);
      res.off?.('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

/**
 * Writes a voice answer. The admission is checked again here, synchronously, with nothing awaited
 * between the check and the write: an admission that ended while the answer was being made sends
 * not_paired instead. `assertCurrent` (the request's admission and, over a reverse connection, its
 * publication witness) is checked once more immediately before the body is written; if it fails, the
 * body is withheld and 403 authorization_revoked goes out. Returns whether the answer was written.
 */
export function writeVoiceAnswer(
  res: VoiceAnswerResponse,
  answer: VoiceHttpAnswer,
  assertCurrent: () => void,
  /** Told the status and code when a refusal goes out instead of the answer (for a log line; never the body). */
  onRefused?: (status: number, code: string) => void,
): boolean {
  if (res.writableEnded || res.destroyed) return false;
  let current = true;
  try { assertCurrent(); } catch {
    // telemetry-exempt: the fixed refusal below reports a retired admission without its raw failure.
    current = false;
  }
  const out = current ? answer : notPairedAnswer();
  const serialized = JSON.stringify(out.body);
  if (typeof serialized !== 'string') throw new Error('voice_answer_unavailable');
  if (res.destroyed) return false;
  res.statusCode = out.status;
  if (!res.headersSent) {
    res.setHeader('Content-Type', 'application/json');
    if (out.retryAfter !== undefined) res.setHeader('Retry-After', String(out.retryAfter));
  }
  if (!current) { res.end(serialized); onRefused?.(out.status, 'not_paired'); return false; }
  try { assertCurrent(); } catch {
    // telemetry-exempt: a retired admission or publication witness; never log the body or the raw failure.
    if (res.destroyed) return false;
    res.statusCode = 403;
    res.end('{"error":"authorization_revoked"}');
    onRefused?.(403, 'authorization_revoked');
    return false;
  }
  if (res.destroyed) return false;
  res.end(serialized);
  return !res.destroyed;
}

/**
 * Writes a voice answer (writeVoiceAnswer) and, when a started call's answer didn't go out, hangs that
 * call up (abandonUnpublishedStart): the client went away or timed out, a reverse connection's
 * publication witness failed, or the admission ended just before the write. Resolves whether the answer
 * was written, and whether a call was hung up for it.
 */
export async function publishVoiceAnswer(
  res: VoiceAnswerResponse,
  answer: VoiceHttpAnswer,
  assertCurrent: () => void,
  broker: () => AnnexVoiceBroker,
  caller: VoiceBrokerCaller,
  kind: VoiceRouteKind,
  onRefused?: (status: number, code: string) => void,
  onAbandoned?: () => void,
): Promise<{ written: boolean; abandoned: boolean }> {
  if (writeVoiceAnswer(res, answer, assertCurrent, onRefused)) {
    if (kind === 'start' && answer.status === 200 && !res.writableFinished && typeof res.once === 'function') {
      let finished = false;
      const cleanup = (): void => { res.off?.('close', onClose); res.off?.('finish', onFinish); };
      const onFinish = (): void => { finished = true; cleanup(); };
      const onClose = (): void => {
        cleanup();
        if (!finished && !res.writableFinished) {
          void abandonUnpublishedStart(broker, caller, kind, answer).then((abandoned) => { if (abandoned) onAbandoned?.(); });
        }
      };
      res.once('close', onClose);
      res.once('finish', onFinish);
    }
    return { written: true, abandoned: false };
  }
  return { written: false, abandoned: await abandonUnpublishedStart(broker, caller, kind, answer) };
}

/** What every voice route answers a device with no current pairing, before anything else is read or asked. */
export function notPairedAnswer(): VoiceHttpAnswer {
  return answerOf(voiceBrokerRefusal('not_paired'));
}

/** What a body that isn't JSON gets, in the broker's own refusal form. */
export function badRequestAnswer(): VoiceHttpAnswer {
  return answerOf(voiceBrokerRefusal('bad_request'));
}

/**
 * One voice route's answer. `caller` is null when the request's device has no
 * current pairing: every route, the catalog included, is refused before the
 * broker or the provider list is asked anything. `match` is the route
 * pattern's match on the URL; `body` the parsed JSON for routes that take one.
 */
export async function answerVoiceRoute(
  broker: () => AnnexVoiceBroker,
  caller: VoiceBrokerCaller | null,
  kind: VoiceRouteKind,
  url: string,
  match: RegExpMatchArray,
  body?: unknown,
  stillAdmitted: () => boolean = () => true,
  signal?: AbortSignal,
  assertCurrent?: () => void,
): Promise<VoiceHttpAnswer> {
  if (!caller) return notPairedAnswer();
  const answer = await brokerAnswer(broker, caller, kind, url, match, body, signal, assertCurrent);
  // The broker's answer can wait on disk (a transcript, a summary). If the caller's admission ended
  // meanwhile (unpaired, paired again, Annex turned off), nothing it read goes out, and a call it
  // started is hung up: the caller never learns its id.
  if (stillAdmitted()) return answer;
  await abandonUnpublishedStart(broker, caller, kind, answer);
  return notPairedAnswer();
}

/**
 * A start whose answer was never published: the caller can't learn the session id to hang it up, and
 * the call would hold the host's one call slot. The server hangs it up instead, as that caller. If the
 * caller can no longer be authorized, the broker's own recheck ends the call. Resolves whether it was
 * hung up here; never throws.
 */
export async function abandonUnpublishedStart(
  broker: () => AnnexVoiceBroker,
  caller: VoiceBrokerCaller,
  kind: VoiceRouteKind,
  answer: VoiceHttpAnswer,
): Promise<boolean> {
  if (kind !== 'start' || answer.status !== 200) return false;
  const body = answer.body;
  const sessionId = body && typeof body === 'object' ? (body as { sessionId?: unknown }).sessionId : undefined;
  if (typeof sessionId !== 'string') return false;
  try {
    return (await broker().hangUp(caller, { sessionId })).status === 200;
  } catch {
    // telemetry-exempt: best effort; the broker's recheck ends an unanswered call
    return false;
  }
}

async function brokerAnswer(
  broker: () => AnnexVoiceBroker,
  caller: VoiceBrokerCaller,
  kind: VoiceRouteKind,
  url: string,
  match: RegExpMatchArray,
  body?: unknown,
  signal?: AbortSignal,
  assertCurrent?: () => void,
): Promise<VoiceHttpAnswer> {
  // The path id is passed on as it is: the broker answers an id that isn't one of its own as session_gone.
  const sessionId = match[1];
  switch (kind) {
    case 'start': return answerOf(await broker().start(caller, body, signal || assertCurrent ? { ...(signal && { signal }), ...(assertCurrent && { assertCurrent }) } : undefined));
    case 'renegotiate': {
      const fields = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
      return answerOf(await broker().renegotiate(caller, { sessionId, offerSdp: fields.offerSdp }));
    }
    case 'hangUp': return answerOf(await broker().hangUp(caller, { sessionId }));
    // The body is checked whole by the broker: exactly { delegationId, proceed }.
    case 'groupDelegation': return answerOf(await broker().groupDelegation(caller, { sessionId, verdict: body }));
    // Checked whole by the broker: exactly { callId, from, text }.
    case 'groupRelay': return answerOf(await broker().groupRelay(caller, { sessionId, relay: body }));
    // Checked whole by the broker: exactly { callId, cueSeq, from }.
    case 'groupCue': return answerOf(await broker().groupCue(caller, { sessionId, cue: body }));
    // The phone's group call: bodies are checked whole by the broker; path ids go on as they are.
    case 'groupHosts': return answerOf(await broker().groupHosts(caller, { sessionId }));
    case 'groupPrepareAdd': return answerOf(await broker().groupPrepareAdd(caller, body));
    case 'groupAdd': return answerOf(await broker().groupAdd(caller, body));
    case 'groupSnapshot': return answerOf(await broker().groupSnapshot(caller, { callId: sessionId }));
    case 'groupControl': return answerOf(await broker().groupControl(caller, { callId: sessionId, control: body }));
    case 'summary': return answerOf(await broker().summary(caller, { sessionId }));
    case 'transcript': {
      const cursor = new URL(url, 'http://annex').searchParams.get('cursor');
      return answerOf(await broker().transcript(caller, { sessionId, ...(cursor !== null && { cursor }) }));
    }
    case 'catalog': {
      // `?capabilities=provider_reason` (repeatable or comma-separated) is the caller opting in to the provider reason.
      const params = new URL(url, 'http://annex').searchParams;
      const capabilities = params.getAll('capabilities').flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
      const availability = broker().availability(caller, capabilities.length > 0 ? { capabilities } : undefined);
      // A refusal (not paired by now) goes out whole, with no providers.
      if (availability.status !== 200) return answerOf(availability);
      // The provider list is the desktop voice catalog's. Until it is on this host the list is empty, and
      // callers read the availability block only (contract §10).
      return { status: 200, body: { providers: [], availability: availability.body } };
    }
  }
}
