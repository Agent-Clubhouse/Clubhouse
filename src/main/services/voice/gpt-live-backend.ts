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
 * - Speech start: derived (SpeechStarts). GPT-Live has no call that stops
 *   speech, so this session has no cancelSpeech; the descriptor says so.
 * - Answers: GPT-Live speaks both progress and the final answer through
 *   session.commentary.append on the open delegation. It has no separate call
 *   that closes a delegation, so `interim` and `final` are sent alike.
 */
import { GPT_LIVE_DESCRIPTOR, isVoiceMediaOffer, resolveVoice, type VoiceBackendEnd, type VoiceMediaOffer } from '../../../shared/voice';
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

/**
 * When the person starts speaking, in GPT-Live's events. GPT-Live documents
 * no speech-start or VAD event to clients (sideband-websocket server events,
 * read 2026-12-07), so it is taken from two that it does document:
 * session.resumed ("sent when speech wakes inference") and the first
 * session.input_transcript.delta of an utterance, meaning the first after
 * the start, after the voice spoke, or after a delegation. It comes as soon
 * as the first words are recognized, a little after the sound itself.
 */
export class SpeechStarts {
  private speaking = false;

  /** True when this event begins the person's speech. */
  startsWith(event: LiveServerEvent): boolean {
    switch (event.type) {
      case 'session.resumed':
      case 'session.input_transcript.delta': {
        const starts = !this.speaking;
        this.speaking = true;
        return starts;
      }
      case 'session.output_transcript.delta':
      case 'session.delegation.created':
      case 'session.paused':
        this.speaking = false;
        return false;
      default:
        return false;
    }
  }
}

function closedOf(closed: LiveSessionClosed): VoiceBackendClosed {
  return { reason: voiceEndOf(closed.reason), ...(closed.seconds !== undefined && { seconds: closed.seconds }) };
}

/** The part of a LiveSession the adapter uses, so a test can stand in. */
export type LiveSessionLike = Pick<
  LiveSession,
  'id' | 'answerSdp' | 'status' | 'attach' | 'onEvent' | 'onClosed' | 'appendCommentary' | 'appendInstructions' | 'close'
>;

/** The longest the opening prompt waits for session.started before it is sent anyway. */
export const OPENING_PROMPT_WAIT_MS = 1_500;

export class GptLiveVoiceSession implements VoiceBackendSession {
  private startPrompted = false;
  private started = false;
  private personSpoke = false;
  private pendingPrompt: string | null = null;
  private promptTimer: ReturnType<typeof setTimeout> | null = null;
  private offs: Array<() => void> = [];

  constructor(private readonly live: LiveSessionLike) {}

  get id(): string { return this.live.id; }
  get answerSdp(): string { return this.live.answerSdp; }
  get isClosed(): boolean { return this.live.status === 'closed'; }

  attach(): Promise<void> {
    // Followed from before the socket opens: OpenAI replays recent events as soon as it does.
    this.offs.push(
      this.live.onEvent((event) => {
        if (event.type === 'session.started') {
          this.started = true;
          this.sendPendingPrompt();
        } else if (event.type === 'session.input_transcript.delta') {
          // They are talking: a greeting not yet sent is dropped, never said over them.
          this.personSpoke = true;
          this.dropPendingPrompt();
        }
      }),
      this.live.onClosed(() => this.dropPendingPrompt()),
    );
    return this.live.attach();
  }

  onEvent(listener: (event: VoiceEvent) => void): () => void {
    const speech = new SpeechStarts();
    return this.live.onEvent((event) => {
      if (speech.startsWith(event)) listener({ type: 'speech_started' });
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

  /**
   * The opening prompt, as `session.instructions.append` with
   * `delegation_id: null`, at most once per session. The live-conversations
   * guide sends it after session.started; that it reaches this sideband socket
   * is not documented, so after OPENING_PROMPT_WAIT_MS it is sent regardless.
   */
  promptStart(instruction: string): void {
    if (this.startPrompted || this.isClosed) return;
    this.startPrompted = true;
    if (this.personSpoke) return;
    this.pendingPrompt = instruction;
    if (this.started) this.sendPendingPrompt();
    else this.promptTimer = setTimeout(() => this.sendPendingPrompt(), OPENING_PROMPT_WAIT_MS);
  }

  /**
   * Phase 3 (#5640): another Dispatcher's finished words, as
   * `session.instructions.append` with `delegation_id: null` (the same
   * documented event as the opening prompt). The text comes fenced as
   * background (groupRelayInstruction).
   */
  relayContext(text: string): boolean {
    if (this.isClosed || !text) return false;
    try {
      this.live.appendInstructions(text, null);
      return true;
    } catch {
      // telemetry-exempt: the socket is closing, which is logged where it ends; a relay never ends a call.
      return false;
    }
  }

  /**
   * #5640 D2 hand-off (voice-group-v1 §21): the fixed offer-the-floor cue, as
   * `session.instructions.append` with `delegation_id: null`, like the relay.
   * The text comes fenced (groupCueInstruction). Whether the model then speaks
   * is its own choice.
   */
  cueContext(text: string): boolean {
    if (this.isClosed || !text) return false;
    try {
      this.live.appendInstructions(text, null);
      return true;
    } catch {
      // telemetry-exempt: the socket is closing, which is logged where it ends; a cue never ends a call.
      return false;
    }
  }

  private sendPendingPrompt(): void {
    const instruction = this.pendingPrompt;
    this.dropPendingPrompt();
    if (instruction === null || this.isClosed) return;
    try {
      this.live.appendInstructions(instruction, null);
    } catch {
      // telemetry-exempt: the socket is closing, which is logged where it ends; a greeting never ends a call.
    }
  }

  private dropPendingPrompt(): void {
    this.pendingPrompt = null;
    if (this.promptTimer !== null) clearTimeout(this.promptTimer);
    this.promptTimer = null;
  }

  async close(): Promise<VoiceBackendClosed> {
    this.dropPendingPrompt();
    for (const off of this.offs.splice(0)) off();
    return closedOf(await this.live.close());
  }
}

export const gptLiveBackend: VoiceBackend = Object.freeze({
  info: GPT_LIVE_DESCRIPTOR,
  async create(media: VoiceMediaOffer, settings: VoiceSessionSettings): Promise<VoiceBackendSession> {
    // A malformed offer reaches createLiveSession as nothing, which refuses it as bad_offer
    // after its own checks (voice on, key found), in the order it always has.
    const offerSdp = isVoiceMediaOffer(media) ? media.offerSdp : null;
    // The voice is set at create: GPT-Live can't change it once the session starts.
    const voice = resolveVoice(GPT_LIVE_DESCRIPTOR, settings.voice);
    const live = await createLiveSession(offerSdp, { instructions: settings.instructions, idleTimeoutS: settings.idleTimeoutS, voice });
    return new GptLiveVoiceSession(live);
  },
});
