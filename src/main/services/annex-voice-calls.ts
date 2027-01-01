/** Voice calls this computer hosts for paired devices: who may start one, its events, and ending them with the device's pairing. */
import * as http from 'http';
import { WebSocket } from 'ws';
import { isVoiceBrokerHeartbeat, type VoiceBrokerCaller, type VoiceBrokerEvent } from '../../shared/voice-broker';
import { authorize, isRefusal, reauthorize } from './annex-authorizer';
import { sendJson, sendJsonAndDrain } from './annex-http';
import { safeSend } from './annex-live-frames';
import { combinePrivateReadAssertions } from './annex-private-read';
import { type AnnexHttpRoute, type AnnexRouteContext, isBodyTooLarge } from './annex-route';
import {
  authorizerDeps, pairingIncarnationNow, reverseSockets, serverGeneration, socketStillPaired, tlsServer, wsAuthTypes, wsPeerFingerprints,
  wsPeerIncarnations, wsPeerPins, wss,
} from './annex-sockets';
import { VoiceAdmissions, type VoiceBinding } from './annex-voice-admission';
import {
  answerVoiceRoute, badRequestAnswer, createVoiceStartAbortController, notPairedAnswer, publishVoiceAnswer, VOICE_BODY_MAX_BYTES,
  voiceAdmissionAssertion, type VoiceHttpAnswer, type VoiceRouteKind, voiceRouteTakesBody,
} from './annex-voice-routes';
import { appLog } from './log-service';
import { readCappedBody } from './mobile-attachments';

// --- Voice broker (docs/contracts/voice-broker-v1.md) ---------------------------------------------
// Callers and their admission are VoiceAdmissions' (annex-voice-admission): this server supplies the
// facts it alone knows, and delivers events and heartbeats only for a socket admitted as that binding.

/** The host's voice module, once a caller has used a voice route (nothing of voice loads before). */
let voiceHost: typeof import('./annex-voice-host') | null = null;
const voiceAdmissions = new VoiceAdmissions({
  pairingIncarnationNow,
  stillAllowed: (principal) => !isRefusal(reauthorize(principal, authorizerDeps)),
  // Annex off (or not yet on): no paired device is authorized, as no request would be (directCaller).
  serverOn: () => !!tlsServer,
  serverGeneration: () => serverGeneration,
});

/** Whether an event socket was admitted as exactly this binding: device, pairing, direction and certificate. */
function socketIsVoiceBinding(ws: WebSocket, caller: VoiceBrokerCaller, bound: VoiceBinding): boolean {
  return wsAuthTypes.get(ws) === 'mtls'
    && wsPeerFingerprints.get(ws) === caller.deviceId
    && wsPeerIncarnations.get(ws) === bound.incarnation
    && wsPeerPins.get(ws) === bound.principal.pin
    && (reverseSockets.has(ws) ? 'reverse' : 'direct') === bound.principal.via;
}

/**
 * The broker's emit: only to the event sockets admitted as that caller's binding, while it is still
 * authorized, in the stream's {type, payload} envelope. A pairing that ended (an unpair, then a late
 * summary_ready) or Annex turned off reaches no one.
 */
function emitVoiceEvent(caller: VoiceBrokerCaller, event: VoiceBrokerEvent): void {
  const bound = voiceAdmissions.bindingOf(caller);
  if (!wss || !bound || voiceAdmissions.authorize(caller) !== 'ok') return;
  const frame = JSON.stringify({ type: event.type, payload: event });
  for (const client of wss.clients) {
    if (!socketIsVoiceBinding(client, caller, bound) || !socketStillPaired(client)) continue;
    safeSend(client, frame);
  }
}

async function loadVoiceBroker() {
  voiceHost ??= await (await import('./voice-loaders')).loadAnnexVoiceHost();
  return voiceHost.annexVoiceBroker({ authorize: (caller) => voiceAdmissions.authorize(caller), emit: emitVoiceEvent });
}

/** A voice.heartbeat frame on an event socket: the caller is the socket's own binding. Never answered. */
export function voiceHeartbeat(ws: WebSocket, frame: unknown): void {
  const broker = voiceHost?.existingAnnexVoiceBroker();
  if (!broker || wsAuthTypes.get(ws) !== 'mtls' || !isVoiceBrokerHeartbeat(frame)) return;
  const fingerprint = wsPeerFingerprints.get(ws);
  const admittedUnder = wsPeerIncarnations.get(ws);
  if (!fingerprint || !admittedUnder) return;
  const auth = authorize({ fingerprint, pin: wsPeerPins.get(ws), via: reverseSockets.has(ws) ? 'reverse' : 'direct' }, authorizerDeps);
  if (!auth.ok) return;
  const caller = voiceAdmissions.callerFor(auth.principal, admittedUnder);
  if (caller) broker.heartbeat(caller, frame);
}

/** Tests only: told each time a device's voice calls are ended. */
let voiceDeviceEndedProbe: ((fingerprint: string) => void) | undefined;
export function setVoiceDeviceEndedProbe(probe?: (fingerprint: string) => void): void { voiceDeviceEndedProbe = probe; }

/** A device's pairing ended: its voice calls end and can't be resumed, and its bindings are dropped. */
export function voiceDeviceEnded(fingerprint: string): void {
  voiceDeviceEndedProbe?.(fingerprint);
  voiceAdmissions.endDevice(fingerprint);
  if (voiceHost) void voiceHost.voiceDeviceRevoked(fingerprint);
}

/** Annex is going off: every device with a voice binding has its calls ended now, and every binding goes. */
export function endAllVoiceCalls(): void {
  const devices = voiceAdmissions.endAll();
  if (voiceHost) for (const device of devices) void voiceHost.voiceDeviceRevoked(device);
}

function sendVoiceAnswer(res: http.ServerResponse, answer: VoiceHttpAnswer): void {
  if (res.writableEnded || res.destroyed) return;
  if (answer.retryAfter !== undefined && !res.headersSent) res.setHeader('Retry-After', String(answer.retryAfter));
  sendJson(res, answer.status, answer.body);
}

/**
 * Every /api/v1/mobile/voice route. A device with no pairing in effect is refused before its body is
 * read or the broker (or its provider list) is asked anything; a body is capped before it is parsed,
 * and the caller is checked again once it has arrived.
 */
export function voiceRouteHandler(kind: VoiceRouteKind): AnnexHttpRoute['handler'] {
  const handler = async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    // A refused start is logged by its code and status only: no device, body or session.
    const startRefused = (status: number, code: unknown): void => {
      if (kind === 'start') appLog('core:annex', 'info', 'Voice start refused', { meta: { status, code: typeof code === 'string' ? code : 'unknown' } });
    };
    const refusedWith = (answer: VoiceHttpAnswer): VoiceHttpAnswer => {
      startRefused(answer.status, (answer.body as { code?: unknown } | null)?.code);
      return answer;
    };
    const caller = voiceAdmissions.callerFor(ctx.principal, pairingIncarnationNow(ctx.principal.fingerprint));
    if (!caller) { ctx.req.resume(); sendVoiceAnswer(ctx.res, refusedWith(notPairedAnswer())); return; }
    const admitted = voiceAdmissions.fence(caller, () => !isRefusal(ctx.reauthorize()));
    // The answer is published only while this admission holds, and over a reverse connection only while
    // its publication witness does too: both are checked in the writer, with nothing awaited before the write.
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, voiceAdmissionAssertion(admitted));
    ctx.assertRecoveryCurrent = current;
    let body: unknown;
    if (voiceRouteTakesBody(kind)) {
      let raw: string;
      try { raw = (await readCappedBody(ctx.req, VOICE_BODY_MAX_BYTES)).toString(); } catch (err) {
        // telemetry-exempt: an unreadable body is refused to the phone as too large or a bad request.
        if (isBodyTooLarge(err)) {
          startRefused(413, 'too_large');
          if (!ctx.res.headersSent && !ctx.res.destroyed && !ctx.res.writableEnded) sendJsonAndDrain(ctx.req, ctx.res, 413, { error: 'too_large', maxBytes: VOICE_BODY_MAX_BYTES });
          return;
        }
        sendVoiceAnswer(ctx.res, refusedWith(badRequestAnswer())); return;
      }
      const recheck = ctx.reauthorize();
      if (isRefusal(recheck)) { startRefused(recheck.status, recheck.error); sendJson(ctx.res, recheck.status, { error: recheck.error, message: recheck.message }); return; }
      try { body = JSON.parse(raw); } catch {
        // telemetry-exempt: malformed input receives the fixed bad_request refusal.
        sendVoiceAnswer(ctx.res, refusedWith(badRequestAnswer())); return;
      }
    } else {
      ctx.req.resume();
    }
    const startAbort = kind === 'start' ? createVoiceStartAbortController(ctx.req, ctx.res, ctx.signal) : undefined;
    try {
      const broker = await loadVoiceBroker();
      // The body and the first load can take a while: admission is checked again before the broker starts.
      if (!admitted()) { sendVoiceAnswer(ctx.res, refusedWith(notPairedAnswer())); return; }
      const answer = await answerVoiceRoute(() => broker, caller, kind, ctx.url, match, body, admitted, startAbort?.signal, current);
      if (answer.status !== 200) refusedWith(answer);
      const onAbandoned = (): void => { appLog('core:annex', 'info', 'Voice start not delivered; call ended', { meta: { kind } }); };
      const published = await publishVoiceAnswer(ctx.res, answer, current, () => broker, caller, kind,
        answer.status === 200 ? startRefused : undefined, onAbandoned);
      if (published.abandoned) onAbandoned();
    } finally {
      startAbort?.dispose();
    }
  };
  // Every voice answer (a call's words, an SDP answer) is a private read: over a reverse connection it takes the
  // publication witness, is checked again at the control send, and is never kept for a replay.
  return Object.assign(handler, { privateRead: true as const });
}
