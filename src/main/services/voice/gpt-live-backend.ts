/**
 * GPT-Live as a VoiceBackend: live-session.ts and live-protocol.ts speak
 * GPT-Live's protocol, and this maps it to Clubhouse's neutral terms.
 *
 * - Events: transcript deltas, client delegations, standby (paused/resumed),
 *   usage and error codes become VoiceEvents. A delegation to anything but
 *   the client (GPT-Live's own Responses tools) and every other event is
 *   dropped here, so the bridge never sees one.
 * - Ends: session.closed reasons become VoiceBackendEnds. `content` ("a
 *   safety filter") is the provider ending the call. `remote_hangup` ("a
 *   graceful remote disconnect") is the far end of the primary connection,
 *   the one that carries the audio, going away: the media leg ended, so it
 *   reads as connection_lost, as an unexpected drop does. Definitions are
 *   from the session.closed schema at
 *   https://developers.openai.com/api/reference/resources/live/sideband-websocket
 *   (read 2026-12-07).
 * - Answers: GPT-Live speaks both progress and the final answer through
 *   session.commentary.append on the open delegation. It has no separate call
 *   that closes a delegation, so `interim` and `final` are sent alike.
 */
import { GPT_LIVE_DESCRIPTOR, isVoiceMediaOffer, type VoiceBackendEnd, type VoiceMediaOffer } from '../../../shared/voice';
import { createLiveSession, type LiveSession, type LiveSessionClosed } from './live-session';
import type { LiveCloseReason, LiveServerEvent } from './live-protocol';
import type {
  VoiceAnswerKind, VoiceBackend, VoiceBackendClosed, VoiceBackendSession, VoiceEvent, VoiceSessionSettings,
} from './backend';

/** GPT-Live's session.closed reason, in neutral terms. */
export function voiceEndOf(reason: LiveCloseReason): VoiceBackendEnd {
  switch (reason) {
    case 'close_requested': return 'requested';
    case 'expired': return 'expired';
    case 'content': return 'provider_ended';
    case 'remote_hangup':
    case 'connection_lost':
      return 'connection_lost';
    default: return 'other';
  }
}

/** A GPT-Live server event, in neutral terms; null for anything voice doesn't act on. */
export function voiceEventOf(event: LiveServerEvent): VoiceEvent | null {
  switch (event.type) {
    case 'session.input_transcript.delta': return { type: 'transcript', speaker: 'person', delta: event.delta };
    case 'session.output_transcript.delta': return { type: 'transcript', speaker: 'voice', delta: event.delta };
    case 'session.delegation.created': return event.target === 'client' ? { type: 'delegation', id: event.delegationId } : null;
    case 'session.paused': return { type: 'mode', mode: 'standby' };
    case 'session.resumed': return { type: 'mode', mode: 'active' };
    case 'session.usage.updated': return event.seconds === undefined ? null : { type: 'usage', seconds: event.seconds };
    case 'error': return event.code === undefined ? { type: 'error' } : { type: 'error', code: event.code };
    default: return null;
  }
}

function closedOf(closed: LiveSessionClosed): VoiceBackendClosed {
  return { reason: voiceEndOf(closed.reason), ...(closed.seconds !== undefined && { seconds: closed.seconds }) };
}

/** The part of a LiveSession the adapter uses, so a test can stand in. */
export type LiveSessionLike = Pick<LiveSession, 'id' | 'answerSdp' | 'status' | 'attach' | 'onEvent' | 'onClosed' | 'appendCommentary' | 'close'>;

export class GptLiveVoiceSession implements VoiceBackendSession {
  constructor(private readonly live: LiveSessionLike) {}

  get id(): string { return this.live.id; }
  get answerSdp(): string { return this.live.answerSdp; }
  get isClosed(): boolean { return this.live.status === 'closed'; }

  attach(): Promise<void> { return this.live.attach(); }

  onEvent(listener: (event: VoiceEvent) => void): () => void {
    return this.live.onEvent((event) => {
      const mapped = voiceEventOf(event);
      if (mapped) listener(mapped);
    });
  }

  onClosed(listener: (closed: VoiceBackendClosed) => void): () => void {
    return this.live.onClosed((closed) => listener(closedOf(closed)));
  }

  answer(delegationId: string, text: string, _kind: VoiceAnswerKind): void {
    this.live.appendCommentary(delegationId, text);
  }

  async close(): Promise<VoiceBackendClosed> {
    return closedOf(await this.live.close());
  }
}

export const gptLiveBackend: VoiceBackend = Object.freeze({
  info: GPT_LIVE_DESCRIPTOR,
  async create(media: VoiceMediaOffer, settings: VoiceSessionSettings): Promise<VoiceBackendSession> {
    // A malformed offer reaches createLiveSession as nothing, which refuses it as bad_offer
    // after its own checks (voice on, key found), in the order it always has.
    const offerSdp = isVoiceMediaOffer(media) ? media.offerSdp : null;
    const live = await createLiveSession(offerSdp, { instructions: settings.instructions, idleTimeoutS: settings.idleTimeoutS });
    return new GptLiveVoiceSession(live);
  },
});
