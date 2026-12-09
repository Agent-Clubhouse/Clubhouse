/**
 * A group voice call (#5189): one person, at most two Dispatchers, one call.
 *
 * - Consent first: prepare() lists every destination (host, provider, who
 *   hears the audio, voice, price) and the cap. start() takes only that exact,
 *   one-time confirmation, and is refused if any destination changed since.
 *   No session is made, so no audio leaves the device, before that.
 * - Each participant is a leg made by its host's own backend, credentials and
 *   configured voice (GroupLegSource), wrapped in a FloorGatedSession that
 *   the host's existing Dispatcher bridge runs on.
 * - One audible Dispatcher at a time (GroupFloor). Replies wait in line; the
 *   person can interrupt, pick who goes next, or mute a participant. Only the
 *   addressed participant is sent the microphone; the snapshot says which, and
 *   which one is heard, so the renderer routes audio the same way.
 * - One transient transcript, attributed per participant (GroupTranscript).
 * - A dropped connection pauses that leg only: its held replies are dropped
 *   and its session is gone (no audio, no billing). Rejoining makes a fresh
 *   session, only if the host's destination still matches what was confirmed.
 *   Ending one leg leaves the other; ending all ends every session.
 * - A cap ends the whole call.
 * - Nothing here approves anything. A group leg is never given a consent
 *   arbiter: approvals stay taps on the host-backed card, and neither speech,
 *   transcript text nor another participant's reply can answer one.
 */
import { isVoiceMediaOffer, type VoiceMediaOffer } from '../../../../shared/voice';
import {
  GROUP_CALL_DEFAULT_CAP_S, GROUP_CALL_MAX_PARTICIPANTS,
  type GroupCallCandidate, type GroupCallConsentRequest, type GroupCallEndReason, type GroupCallSnapshot,
  type GroupParticipantStatus, type GroupParticipantView,
} from '../../../../shared/voice-group';
import { appLog } from '../../log-service';
import type { VoiceBackendClosed, VoiceBackendSession } from '../backend';
import { GroupFloor, type FloorEffects } from './group-floor';
import { FloorGatedSession, type GroupLegEvent, type GroupLegSource } from './group-leg';
import { GroupTranscript } from './group-transcript';

const NS = 'voice:group';

export type GroupCallErrorCode = 'off' | 'busy' | 'too_many' | 'unknown_host' | 'no_consent' | 'consent_changed' | 'bad_media' | 'not_active' | 'not_paused';

export class GroupCallError extends Error {
  constructor(readonly code: GroupCallErrorCode, message: string) {
    super(message);
    this.name = 'GroupCallError';
  }
}

/** What runs a host's Dispatcher on a leg. It must not give the leg spoken approvals. */
export interface GroupLegBridge {
  stop(): Promise<void>;
}

export interface GroupCallDeps {
  isEnabled: () => boolean;
  /** The Dispatchers that can join now, one source per host. */
  sources: () => readonly GroupLegSource[];
  /** Run the host's Dispatcher bridge on a leg's gated session. */
  bridge: (legId: string, hostId: string, session: VoiceBackendSession) => GroupLegBridge;
  /** Hold the one voice slot for the call (no other voice session meanwhile). Null when voice is busy. */
  reserve?: () => (() => void) | null;
  capS?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  newId?: () => string;
  log?: typeof appLog;
}

type Phase = 'connecting' | 'live' | 'paused' | 'ended';

interface Leg {
  id: string;
  order: number;
  candidate: GroupCallCandidate;
  source: GroupLegSource;
  phase: Phase;
  gated?: FloorGatedSession;
  bridge?: GroupLegBridge;
  unsubscribe: Array<() => void>;
  /** Bumped on every (re)join, so a late event from an old session is ignored. */
  epoch: number;
}

export interface GroupCallStarted {
  callId: string;
  /** Per leg: its id and media answer, or failed when that leg could not connect. */
  legs: Array<{ id: string; hostId: string; answerSdp?: string; failed?: true }>;
}

let idCounter = 0;
const defaultId = (): string => `g${Date.now().toString(36)}${(++idCounter).toString(36)}`;

/** Destinations are the same when everything the person confirmed is unchanged. */
export function sameCandidate(a: GroupCallCandidate, b: GroupCallCandidate): boolean {
  return a.hostId === b.hostId && a.providerId === b.providerId && a.audioRecipient === b.audioRecipient
    && a.voice === b.voice && a.activePerMin === b.activePerMin && a.label === b.label;
}

export class GroupCallCoordinator {
  private pending: GroupCallConsentRequest | null = null;
  private callId: string | null = null;
  private state: 'idle' | 'active' | 'ended' = 'idle';
  private endReason: GroupCallEndReason | undefined;
  private legs: Leg[] = [];
  private floor = new GroupFloor();
  private transcript: GroupTranscript;
  private startedAt = 0;
  private capS: number;
  private capTimer: unknown;
  private release: (() => void) | null = null;
  private readonly listeners = new Set<(snapshot: GroupCallSnapshot) => void>();
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly log: typeof appLog;

  constructor(private readonly deps: GroupCallDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? defaultId;
    this.log = deps.log ?? appLog;
    this.capS = deps.capS ?? GROUP_CALL_DEFAULT_CAP_S;
    this.transcript = this.newTranscript();
  }

  get active(): boolean { return this.state === 'active'; }

  /** The Dispatchers the person may pick from. Empty while group calls are off. */
  candidates(): GroupCallCandidate[] {
    if (!this.deps.isEnabled()) return [];
    return this.deps.sources().map((s) => ({ ...s.candidate }));
  }

  /** Step 1: list where audio would go. Nothing is connected. */
  prepare(hostIds: readonly string[]): GroupCallConsentRequest {
    this.assertEnabled();
    if (this.state === 'active') throw new GroupCallError('busy', 'A group call is already on.');
    const unique = [...new Set(hostIds)];
    if (unique.length === 0 || unique.length !== hostIds.length) throw new GroupCallError('unknown_host', 'Pick each Dispatcher once.');
    if (unique.length > GROUP_CALL_MAX_PARTICIPANTS) {
      throw new GroupCallError('too_many', `A group call has at most ${GROUP_CALL_MAX_PARTICIPANTS} Dispatchers.`);
    }
    const sources = this.deps.sources();
    const participants = unique.map((hostId) => {
      const source = sources.find((s) => s.candidate.hostId === hostId);
      if (!source) throw new GroupCallError('unknown_host', 'That Dispatcher is not available for a group call.');
      return { ...source.candidate };
    });
    this.pending = { id: this.newId(), participants, capS: this.capS };
    return { ...this.pending, participants: participants.map((p) => ({ ...p })) };
  }

  /** The person backed out of the confirmation. */
  cancelPrepared(): void { this.pending = null; }

  /**
   * Step 2: the person confirmed. Makes each leg's session from its media
   * offer, in parallel. One leg failing leaves the other.
   */
  async start(consentId: string, media: Readonly<Record<string, unknown>>): Promise<GroupCallStarted> {
    this.assertEnabled();
    if (this.state === 'active') throw new GroupCallError('busy', 'A group call is already on.');
    const consent = this.pending;
    // One confirmation, used once.
    this.pending = null;
    if (!consent || consent.id !== consentId) throw new GroupCallError('no_consent', 'Confirm where your audio goes before the call starts.');
    const sources = this.deps.sources();
    const picked = consent.participants.map((c) => {
      const source = sources.find((s) => s.candidate.hostId === c.hostId);
      if (!source || !sameCandidate(source.candidate, c)) {
        throw new GroupCallError('consent_changed', 'A Dispatcher\'s voice settings changed. Confirm again.');
      }
      const offer = new Map(Object.entries(media)).get(c.hostId);
      if (!isVoiceMediaOffer(offer)) throw new GroupCallError('bad_media', 'The voice connection offer was not valid.');
      return { source, offer };
    });
    const release = this.deps.reserve ? this.deps.reserve() : (): void => undefined;
    if (!release) throw new GroupCallError('busy', 'Voice is already on.');

    this.release = release;
    this.callId = this.newId();
    this.state = 'active';
    this.endReason = undefined;
    this.floor = new GroupFloor();
    this.transcript = this.newTranscript();
    this.startedAt = this.now();
    this.capS = consent.capS;
    const joining = picked.map(({ source, offer }, order) => {
      const leg: Leg = {
        id: `${this.callId}-${order + 1}`, order, candidate: { ...source.candidate }, source, phase: 'connecting', unsubscribe: [], epoch: 0,
      };
      return { leg, offer };
    });
    this.legs = joining.map(({ leg }) => leg);
    this.capTimer = (this.deps.setTimer ?? setTimeout)(() => { void this.endAll('cap'); }, this.capS * 1000);
    this.emit();

    const callId = this.callId;
    const opened = await Promise.all(joining.map(async ({ leg, offer }) => {
      const answerSdp = await this.openLeg(leg, offer);
      return answerSdp !== null
        ? { id: leg.id, hostId: leg.candidate.hostId, answerSdp }
        : { id: leg.id, hostId: leg.candidate.hostId, failed: true as const };
    }));
    if (this.callId === callId && this.state === 'active' && this.legs.every((l) => l.phase === 'ended')) await this.endAll('failed');
    return { callId, legs: opened };
  }

  /** The person rejoins a paused leg: a fresh session, under the destination they confirmed. */
  async rejoin(legId: string, media: unknown): Promise<string> {
    this.assertEnabled();
    const leg = this.requireLeg(legId);
    if (leg.phase !== 'paused') throw new GroupCallError('not_paused', 'That Dispatcher is not paused.');
    const source = this.deps.sources().find((s) => s.candidate.hostId === leg.candidate.hostId);
    if (!source || !sameCandidate(source.candidate, leg.candidate)) {
      throw new GroupCallError('consent_changed', 'That Dispatcher\'s voice settings changed. Start a new call to confirm them.');
    }
    if (!isVoiceMediaOffer(media)) throw new GroupCallError('bad_media', 'The voice connection offer was not valid.');
    leg.source = source;
    const answer = await this.openLeg(leg, media);
    if (answer === null) {
      if (this.state === 'active' && this.legs.every((l) => l.phase === 'ended')) await this.endAll('failed');
      throw new GroupCallError('not_active', 'That Dispatcher could not reconnect.');
    }
    return answer;
  }

  /** The person's playback of a participant's voice finished. */
  playbackDrained(legId: string): void {
    if (this.state !== 'active') return;
    this.transcript.closeVoice(legId);
    this.apply(this.floor.drained(legId));
    this.emit();
  }

  /** The person interrupts whoever is speaking. Replies in line stay there. */
  interrupt(): void {
    if (this.state !== 'active') return;
    this.apply(this.floor.interrupt());
    this.emit();
  }

  /** The person picks who they talk to and who speaks next. */
  pickNext(legId: string): void {
    if (this.state !== 'active') return;
    const leg = this.requireLeg(legId);
    if (leg.phase !== 'live') return;
    this.apply(this.floor.pick(legId));
    this.emit();
  }

  setMuted(legId: string, muted: boolean): void {
    if (this.state !== 'active') return;
    const leg = this.requireLeg(legId);
    if (leg.phase !== 'live') return;
    this.apply(this.floor.setMuted(legId, muted));
    // Unmuted with replies held: they get in line (and go now if the floor is free).
    if (!muted && (leg.gated?.heldCount ?? 0) > 0 && this.floor.request(legId) === 'go') leg.gated?.release();
    this.emit();
  }

  /** End one participant. The other stays connected; with none left, the call ends. */
  async endLeg(legId: string): Promise<void> {
    if (this.state !== 'active') return;
    const leg = this.requireLeg(legId);
    await this.finishLeg(leg, 'ended');
    if (this.legs.every((l) => l.phase === 'ended')) await this.endAll('stopped');
    else this.emit();
  }

  /** End every leg: capture, playback and every billed session stop. */
  async endAll(reason: GroupCallEndReason = 'stopped'): Promise<void> {
    if (this.state !== 'active') return;
    this.state = 'ended';
    this.endReason = reason;
    (this.deps.clearTimer ?? clearTimeout)(this.capTimer as ReturnType<typeof setTimeout>);
    await Promise.all(this.legs.map((leg) => this.finishLeg(leg, 'ended')));
    // Transient by default: the call's words go with the call.
    this.transcript.clear();
    this.release?.();
    this.release = null;
    this.log(NS, 'info', 'group call ended', { meta: { reason, legs: this.legs.length } });
    this.emit();
  }

  /** Experimental settings changed: turning group calls (or voice) off ends the call. */
  async settingsChanged(): Promise<void> {
    if (!this.deps.isEnabled()) {
      this.pending = null;
      await this.endAll('turned_off');
    }
  }

  onSnapshot(listener: (snapshot: GroupCallSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  snapshot(): GroupCallSnapshot | null {
    if (this.callId === null || this.state === 'idle') return null;
    const elapsed = Math.max(0, (this.now() - this.startedAt) / 1000);
    return {
      callId: this.callId,
      state: this.state === 'active' ? 'active' : 'ended',
      ...(this.endReason && { endReason: this.endReason }),
      participants: this.legs.map((leg): GroupParticipantView => ({
        id: leg.id,
        hostId: leg.candidate.hostId,
        label: leg.candidate.label,
        providerLabel: leg.candidate.providerLabel,
        voiceLabel: leg.candidate.voiceLabel,
        status: this.statusOf(leg),
        queued: leg.gated?.heldCount ?? 0,
      })),
      addressedId: this.state === 'active' ? this.floor.addressed : null,
      audibleId: this.state === 'active' ? this.floor.audible : null,
      transcript: this.transcript.view(),
      remainingS: this.state === 'active' ? Math.max(0, Math.ceil(this.capS - elapsed)) : 0,
    };
  }

  private statusOf(leg: Leg): GroupParticipantStatus {
    if (leg.phase !== 'live') return leg.phase;
    if (this.floor.isMuted(leg.id)) return 'muted';
    if (this.floor.audible === leg.id) return 'speaking';
    return this.floor.addressed === leg.id ? 'listening' : 'waiting';
  }

  /** Make, attach and bridge a leg's session. The media answer, or null when it failed. */
  private async openLeg(leg: Leg, offer: VoiceMediaOffer): Promise<string | null> {
    const callId = this.callId;
    const epoch = ++leg.epoch;
    leg.phase = 'connecting';
    this.emit();
    let inner: VoiceBackendSession | undefined;
    const stale = (): boolean => this.callId !== callId || this.state !== 'active' || leg.epoch !== epoch || leg.phase !== 'connecting';
    try {
      inner = await leg.source.open(offer);
      if (stale()) {
        await inner.close();
        return null;
      }
      const gated = new FloorGatedSession(leg.id, inner, {
        request: (id, wait) => this.floor.request(id, wait),
        changed: () => this.emit(),
      }, leg.source.supportsAnnounce);
      leg.gated = gated;
      leg.unsubscribe.push(
        gated.onEvent((event) => { if (leg.epoch === epoch) this.onLegEvent(leg, event as GroupLegEvent); }),
        gated.onClosed((closed) => { if (leg.epoch === epoch) void this.onLegClosed(leg, closed); }),
      );
      await gated.attach();
      if (stale()) {
        await this.finishLeg(leg, 'ended');
        return null;
      }
      leg.bridge = this.deps.bridge(leg.id, leg.candidate.hostId, gated);
      leg.phase = 'live';
      this.floor.join(leg.id);
      this.emit();
      return gated.answerSdp;
    } catch (err) {
      // telemetry-exempt: logged by code only below; the leg shows as ended and the other leg is unaffected.
      this.log(NS, 'warn', 'group call leg failed to connect', { meta: { code: err instanceof Error ? err.name : 'unknown' } });
      if (leg.epoch === epoch) await this.finishLeg(leg, 'ended');
      else if (inner && !inner.isClosed) await inner.close().catch((): undefined => undefined);
      return null;
    }
  }

  private onLegEvent(leg: Leg, event: GroupLegEvent): void {
    if (this.state !== 'active' || leg.phase !== 'live') return;
    switch (event.type) {
      case 'speech_started':
        this.transcript.personStarted(leg.id, event.utterance);
        this.apply(this.floor.personSpoke());
        break;
      case 'transcript':
        if (event.speaker === 'person') {
          this.transcript.personWords(leg.id, event.delta, event.utterance);
        } else if (this.floor.heard(leg.id)) {
          this.transcript.voiceWords(leg.id, leg.candidate.label, event.delta);
        } else {
          // Talking without the floor: it is not played, not kept, and stopped where the backend can.
          leg.gated?.cancelSpeech?.();
          return;
        }
        break;
      default:
        // Delegations, usage, mode and errors are the leg's own bridge's business.
        return;
    }
    this.emit();
  }

  private async onLegClosed(leg: Leg, closed: VoiceBackendClosed): Promise<void> {
    if (this.state !== 'active' || leg.phase === 'ended' || leg.phase === 'paused') return;
    // A dropped connection pauses this leg only; any other end ends it.
    const phase = closed.reason === 'connection_lost' ? 'paused' : 'ended';
    await this.finishLeg(leg, phase);
    // A pause never ends the call: the person may still rejoin. Only an ended last leg does.
    if (phase === 'ended' && this.legs.every((l) => l.phase === 'ended')) await this.endAll('backend');
    else this.emit();
  }

  /** Stop a leg's session and bridge, drop what it held, and give up the floor. */
  private async finishLeg(leg: Leg, phase: 'paused' | 'ended'): Promise<void> {
    if (leg.phase === 'ended' || (leg.phase === 'paused' && phase === 'paused')) return;
    leg.phase = phase;
    const gated = leg.gated;
    const bridge = leg.bridge;
    leg.gated = undefined;
    leg.bridge = undefined;
    for (const off of leg.unsubscribe.splice(0)) off();
    gated?.dropHeld();
    this.transcript.closeLeg(leg.id);
    this.apply(this.floor.leave(leg.id));
    await Promise.all([
      bridge?.stop().catch((): undefined => undefined),
      gated && !gated.isClosed ? gated.close().then((): undefined => undefined, (): undefined => undefined) : undefined,
    ]);
  }

  private apply(effects: FloorEffects): void {
    if (effects.cancel !== undefined) {
      const leg = this.legs.find((l) => l.id === effects.cancel);
      leg?.gated?.cancelSpeech?.();
      this.transcript.closeVoice(effects.cancel);
    }
    if (effects.grant !== undefined && this.state === 'active') {
      const leg = this.legs.find((l) => l.id === effects.grant);
      const held = leg?.gated?.heldCount ?? 0;
      leg?.gated?.release();
      // Granted with nothing to say (what it held was dropped): pass the floor on.
      if (held === 0) this.apply(this.floor.drained(effects.grant));
    }
  }

  private requireLeg(legId: string): Leg {
    const leg = this.state === 'active' ? this.legs.find((l) => l.id === legId) : undefined;
    if (!leg) throw new GroupCallError('not_active', 'That Dispatcher is not in this call.');
    return leg;
  }

  private assertEnabled(): void {
    if (!this.deps.isEnabled()) throw new GroupCallError('off', 'Group voice calls are turned off in Experimental settings.');
  }

  private newTranscript(): GroupTranscript {
    return new GroupTranscript({ now: this.now, order: (id) => this.legs.find((l) => l.id === id)?.order ?? 0 });
  }

  private emit(): void {
    const snapshot = this.snapshot();
    if (!snapshot) return;
    for (const listener of this.listeners) {
      try { listener(snapshot); } catch { /* telemetry-exempt: a listener's failure must not stop the call or other listeners. */ }
    }
  }
}
