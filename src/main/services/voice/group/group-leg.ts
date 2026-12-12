/**
 * One participant's leg of a group call (#5189).
 *
 * A leg is a host's own VoiceBackendSession, made by that host's own backend
 * with its own credentials and configured voice (a GroupLegSource). The
 * coordinator wraps it in a FloorGatedSession, which is itself a
 * VoiceBackendSession: the existing Dispatcher bridge runs on it unchanged,
 * and never learns it shares the call.
 *
 * What the wrapper changes: a reply (answer or announce) goes out only while
 * this leg holds the floor. Otherwise it is held, in order, until the floor
 * is granted. Progress lines (interim answers) are not held: a progress line
 * that can't be heard now is dropped, because by the time the floor is free
 * it is stale. When the leg pauses or ends, everything held is dropped and
 * never replayed.
 */
import type { VoiceBackendInfo, VoiceMediaOffer } from '../../../../shared/voice';
import type { GroupCallCandidate } from '../../../../shared/voice-group';
import type {
  VoiceAnswerKind, VoiceAnswerOptions, VoiceBackend, VoiceBackendClosed, VoiceBackendSession, VoiceEvent, VoiceSessionSettings,
} from '../backend';
import { groupCueInstruction, groupLegInstructions, groupRelayInstruction } from './group-instructions';
import { cuesRemotely, relaysRemotely } from './group-remote-leg';
import { GroupOfferWatch, type GroupOfferPin } from './group-offer';
import type { VoiceBrokerGroupRelay } from '../../../../shared/voice-broker';

/**
 * A VoiceEvent, plus the per-leg utterance id a backend may name the person's
 * speech by (#5310). Read when present; never required.
 */
export type GroupLegEvent = VoiceEvent & { utterance?: string };

/** What a leg is opened with besides its media. */
export interface GroupLegOpenOptions {
  /** The group call's id on this computer. */
  callId: string;
  /** For a leg joining a call in progress: what was said so far, as background only. Redacted. */
  catchUp?: string;
  /**
   * #5640 D2 hand-off (voice-group-v1 §21): the person confirmed a call on
   * which offers can apply. A paired computer's leg gets `offerFloor: true`
   * in its group start body only with this and its own `supportsOfferFloor`.
   */
  offerFloor?: boolean;
}

/** Where a leg's sessions come from: one host's own voice backend and settings. */
export interface GroupLegSource {
  readonly candidate: GroupCallCandidate;
  /** A paired computer's leg: its Dispatcher bridge runs on that computer, not here. */
  readonly remote?: boolean;
  readonly supportsCancelSpeech: boolean;
  readonly supportsAnnounce: boolean;
  /**
   * The backend needs a renderer-held data channel next to the media (Azure
   * Voice Live's per-call data port). Its offer must then carry a dataPortId,
   * or create() refuses (fails closed).
   */
  readonly requiresDataChannel: boolean;
  /**
   * Phase 3 (#5640): this leg can take the other Dispatcher's words as
   * background text. Absent or false: no relay is ever offered for a call
   * with it.
   */
  readonly supportsRelay?: boolean;
  /**
   * #5640 D2 hand-off: this leg can take the offer-the-floor cue (this
   * computer's provider supportsCue, or a paired computer that advertised
   * `offerFloor` with a transport that can send the cue). Absent or false:
   * no call with it ever offers the floor.
   */
  readonly supportsOfferFloor?: boolean;
  /** Make a fresh session for this leg. Each (re)join gets its own. */
  open(media: VoiceMediaOffer, options: GroupLegOpenOptions): Promise<VoiceBackendSession>;
  /** This host's group-leg instructions, for a session adopted from a 1:1 call (no catch-up: it was there). */
  groupInstructions?(): string;
}

/** Builds a leg's settings: the host's instructions and its configured voice. */
export interface LocalLegSettings {
  hostId: string;
  label: string;
  instructions: () => string;
  /** The voice this host has configured for the backend (already resolved). */
  voice: () => string;
  /** This host's Dispatcher chat agent id, for its picture (#5639). */
  agentId?: () => string | null;
}

/**
 * A leg on this computer: the backend this computer already uses for voice,
 * with this computer's configured voice. Spoken approvals are never offered
 * on a group leg, whatever the backend supports.
 */
export function localLegSource(backend: VoiceBackend, settings: LocalLegSettings): GroupLegSource {
  const info: VoiceBackendInfo = backend.info;
  const voice = settings.voice();
  const agentId = settings.agentId?.() ?? null;
  return {
    candidate: {
      hostId: settings.hostId,
      label: settings.label,
      providerId: info.id,
      providerLabel: info.label,
      audioRecipient: info.audioRecipient,
      voice,
      voiceLabel: info.voices.find((v) => v.id === voice)?.label ?? voice,
      activePerMin: info.activePerMin,
      requiresDataChannel: info.requiresDataChannel === true,
      phoneJoinable: info.requiresDataChannel !== true,
      ...(agentId && { agentId }),
    },
    supportsCancelSpeech: info.supportsCancelSpeech === true,
    supportsAnnounce: info.supportsAnnounce,
    supportsRelay: info.supportsRelay === true,
    supportsOfferFloor: info.supportsCue === true,
    requiresDataChannel: info.requiresDataChannel === true,
    groupInstructions: () => `${settings.instructions()}\n${groupLegInstructions()}`,
    open: (media, options) => {
      const sessionSettings: VoiceSessionSettings = {
        instructions: `${settings.instructions()}\n${groupLegInstructions(options.catchUp)}`,
        idleTimeoutS: info.standbyAfterS,
        voice,
      };
      return backend.create(media, sessionSettings);
    },
  };
}

type Held = { type: 'answer'; delegationId: string; text: string; kind: VoiceAnswerKind; options?: VoiceAnswerOptions } | { type: 'announce'; text: string };

/** Most replies held for one leg; older ones are dropped first. */
const HELD_MAX = 8;

export { GROUP_DELEGATION_DECLINED } from './group-instructions';
import { GROUP_DELEGATION_DECLINED } from './group-instructions';

export interface FloorGate {
  /**
   * May this leg be heard now? Asking may grant it the floor. With `wait`
   * false, a leg that can't speak now is not put in line.
   */
  request(legId: string, wait: boolean): 'go' | 'hold' | 'drop';
  /**
   * May this leg hand the person's request (`words`, as its bridge took them
   * when the delegation arrived) to its Dispatcher? Only per ruling 6.
   * `decide` is called once, now or shortly (the choice may wait for the
   * person's words to settle). Absent: every delegation goes through.
   * `delegationId` is the one being judged: a yes is what an offer of the
   * floor may later use (§21).
   */
  screen?(legId: string, words: string, decide: (proceed: boolean) => void, delegationId: string): void;
  /**
   * #5640 D2 hand-off: this leg's Dispatcher offered the floor, and the voice
   * after the offered answer began at `pin.voiceAt`. Called once, after that
   * voice delta has reached every listener.
   */
  offer?(legId: string, pin: GroupOfferPin): void;
  /** The held count changed; the coordinator refreshes its snapshot. */
  changed(): void;
}

export class FloorGatedSession implements VoiceBackendSession {
  private held: Held[] = [];
  private dropped = false;
  /** #5640 D2 hand-off: this session's voice characters and the offer watch (this computer's own leg). */
  private readonly watch: GroupOfferWatch;
  private readonly offWatch: () => void;

  constructor(
    readonly legId: string,
    private readonly inner: VoiceBackendSession,
    private readonly gate: FloorGate,
    private readonly supportsAnnounce: boolean,
    now: () => number = Date.now,
  ) {
    this.watch = new GroupOfferWatch(now);
    // First of the session's listeners: the count is taken as each delta comes, and an offer goes only once that
    // delta has reached every listener (the coordinator included), so it can't arrive ahead of it.
    this.offWatch = inner.onEvent((event) => {
      if (event.type === 'speech_started' || (event.type === 'transcript' && event.speaker === 'person' && event.delta.trim() !== '')) {
        this.watch.personSpoke();
        return;
      }
      if (event.type !== 'transcript' || event.speaker !== 'voice') return;
      const pin = this.watch.voiceSent(event.delta.length);
      if (pin) queueMicrotask(() => { if (!this.dropped) this.gate.offer?.(this.legId, pin); });
    });
  }

  get id(): string { return this.inner.id; }
  get answerSdp(): string { return this.inner.answerSdp; }
  get isClosed(): boolean { return this.inner.isClosed; }
  get heldCount(): number { return this.held.length; }

  attach(): Promise<void> { return this.inner.attach(); }
  onEvent(listener: (event: VoiceEvent) => void): () => void { return this.inner.onEvent(listener); }
  onClosed(listener: (closed: VoiceBackendClosed) => void): () => void { return this.inner.onClosed(listener); }

  answer(delegationId: string, text: string, kind: VoiceAnswerKind, options?: VoiceAnswerOptions): void {
    if (this.dropped) return;
    // A progress line nobody can hear now is stale by the time the floor is free: it never waits in line.
    const wait = kind === 'final';
    if (this.held.length === 0 && this.gate.request(this.legId, wait) === 'go') {
      this.handAnswer(delegationId, text, kind, options);
      return;
    }
    if (!wait) return;
    this.hold({ type: 'answer', delegationId, text, kind, ...(options?.offer && { options: { offer: true as const } }) });
  }

  /**
   * An answer given to the provider session itself: this, not the bridge's
   * call, is the hand-over an offer counts from (§21).
   */
  private handAnswer(delegationId: string, text: string, kind: VoiceAnswerKind, options?: VoiceAnswerOptions): void {
    this.inner.answer(delegationId, text, kind);
    this.watch.handedOver('spoken', options?.offer && kind === 'final' ? delegationId : undefined);
  }

  get announce(): ((text: string) => void) | undefined {
    if (!this.supportsAnnounce || !this.inner.announce) return undefined;
    return (text: string) => {
      if (this.dropped) return;
      if (this.held.length === 0 && this.gate.request(this.legId, true) === 'go') {
        this.inner.announce!(text);
        this.watch.handedOver('spoken');
        return;
      }
      this.hold({ type: 'announce', text });
    };
  }

  get promptStart(): ((instruction: string) => void) | undefined {
    // A group leg never opens by talking over the other participant.
    return undefined;
  }

  get cancelSpeech(): (() => void) | undefined {
    return this.inner.cancelSpeech ? () => this.inner.cancelSpeech!() : undefined;
  }

  /**
   * Phase 3 (#5640): the other Dispatcher's finished words, for this leg's
   * Dispatcher to hear as background. A paired computer's leg gets them
   * through its host, which redacts and fences them again; this computer's
   * own leg gets them fenced here. False when they didn't go.
   */
  async relayWords(relay: VoiceBrokerGroupRelay): Promise<boolean> {
    if (this.dropped || this.inner.isClosed) return false;
    if (relaysRemotely(this.inner)) return this.inner.relayWords(relay);
    if (typeof this.inner.relayContext !== 'function') return false;
    const sent = this.inner.relayContext(groupRelayInstruction(relay.from, relay.text));
    this.watch.handedOver('silent');
    return sent;
  }

  /**
   * #5640 D2 hand-off (voice-group-v1 §21): the other Dispatcher offered this
   * leg the floor. A paired computer's leg gets the cue through its host
   * (…/group/cue), which checks and fences it again; this computer's own leg
   * gets the fixed cue as session instructions here, refused while it is
   * speaking. `from` is already redacted by the caller. False when it didn't go.
   */
  async cueWords(cue: { callId: string; from: string }): Promise<boolean> {
    if (this.dropped || this.inner.isClosed) return false;
    if (cuesRemotely(this.inner)) return this.inner.cueWords(cue);
    if (typeof this.inner.cueContext !== 'function' || this.watch.speaking) return false;
    const sent = this.inner.cueContext(groupCueInstruction(cue.from));
    this.watch.handedOver('silent');
    return sent;
  }

  /** The floor was granted: let what was held go, in order. */
  release(): void {
    const items = this.held;
    this.held = [];
    for (const item of items) {
      if (this.inner.isClosed) break;
      try {
        if (item.type === 'answer') this.handAnswer(item.delegationId, item.text, item.kind, item.options);
        else if (this.inner.announce) { this.inner.announce(item.text); this.watch.handedOver('spoken'); }
      } catch {
        // telemetry-exempt: the session ended between hold and release; what was held is dropped, as on pause.
        break;
      }
    }
    this.gate.changed();
  }

  /**
   * The bridge's screen (VoiceBridgeOptions.screen): may this delegation, with
   * the words it carries, go to the Dispatcher? A refused one is closed at once.
   */
  screenDelegation(delegationId: string, words: string): boolean | Promise<boolean> {
    const screen = this.gate.screen;
    if (!screen) return true;
    let now: boolean | undefined;
    let settle: ((proceed: boolean) => void) | undefined;
    screen.call(this.gate, this.legId, words, (proceed: boolean) => {
      if (now !== undefined) return;
      now = proceed;
      if (!proceed) this.decline(delegationId);
      settle?.(proceed);
    }, delegationId);
    if (now !== undefined) return now;
    return new Promise<boolean>((resolve) => { settle = resolve; });
  }

  /** Close a screened-out delegation at once, so nothing waits on it. */
  private decline(delegationId: string): void {
    if (this.dropped || this.inner.isClosed) return;
    try {
      this.inner.answer(delegationId, GROUP_DELEGATION_DECLINED, 'final');
      // Meant to be silent: it stops an offer's watch, but is no voice an offer waits behind.
      this.watch.handedOver('silent');
    } catch {
      // telemetry-exempt: the session ended meanwhile; nothing waits on a closed session.
    }
  }

  /** The leg paused or ended: drop everything held and take no more. Never replayed. */
  dropHeld(): void {
    this.dropped = true;
    this.held = [];
    this.offWatch();
  }

  close(): Promise<VoiceBackendClosed> {
    this.dropHeld();
    return this.inner.close();
  }

  private hold(item: Held): void {
    this.held.push(item);
    if (this.held.length > HELD_MAX) this.held.shift();
    this.gate.changed();
  }
}
