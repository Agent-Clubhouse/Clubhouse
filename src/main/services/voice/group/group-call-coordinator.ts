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
  type GroupCallCandidate, type GroupCallErrorCode, type GroupCallStartedView, type GroupCallConsentRequest, type GroupCallEndReason, type GroupCallSnapshot,
  type GroupParticipantStatus, type GroupParticipantView,
} from '../../../../shared/voice-group';
import { appLog } from '../../log-service';
import type { VoiceBackendClosed, VoiceBackendSession } from '../backend';
import { GroupFloor, type FloorEffects } from './group-floor';
import { FloorGatedSession, type GroupLegEvent, type GroupLegSource } from './group-leg';
import { GroupTranscript } from './group-transcript';

const NS = 'voice:group';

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

/** Which leg, and which (re)join of it, a bridge serves. */
export interface GroupLegKey {
  legId: string;
  hostId: string;
  epoch: number;
  /** `legId#epoch`: unique for the call's life. */
  key: string;
}

/** Default drain watchdog: the floor is freed after this long with no words from its holder. */
export const GROUP_DRAIN_WATCHDOG_MS = 15_000;

/**
 * The longest an ended call holds the voice slot for its teardown (bridges
 * stopping, opens and drains still in flight). Past it the slot is released
 * anyway; a session that arrives later is still closed, never attached or heard.
 */
export const GROUP_TEARDOWN_BOUND_MS = 15_000;

export interface GroupCallDeps {
  isEnabled: () => boolean;
  /** The Dispatchers that can join now, one source per host. */
  sources: () => readonly GroupLegSource[];
  /**
   * Run the host's Dispatcher bridge on a leg's gated session. `key` is unique
   * per (re)join, so a bridge keyed by it never collides with the one a fast
   * rejoin replaces; the replaced one has finished stopping before this runs.
   */
  bridge: (leg: GroupLegKey, session: VoiceBackendSession) => GroupLegBridge;
  /**
   * How long the floor may stay with a participant with no words heard from it
   * before it counts as drained. Covers a drain report the renderer never sent.
   */
  drainWatchdogMs?: number;
  /** Override GROUP_TEARDOWN_BOUND_MS (tests). */
  teardownBoundMs?: number;
  /** Hold the one voice slot for the call (no other voice session meanwhile). Null when voice is busy. */
  reserve?: () => (() => void) | null;
  /**
   * After the slot is held and before any leg's backend is opened: wait for
   * whatever else still holds audio or billing to drain (a voice sample).
   */
  drainBeforeOpen?: () => Promise<void>;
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
  /** The last stop of this leg's session and bridge; a rejoin waits for it. */
  stopping?: Promise<void>;
}

/** Per leg: its id and media answer, or failed when that leg could not connect. */
export type GroupCallStarted = GroupCallStartedView;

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
  private watchdog: { legId: string; handle: unknown } | null = null;
  /** Drains and opens still in flight; endAll keeps the voice slot until they settle. */
  /** This call's opens and drains still in flight. A new set per call: one left past the bound never delays the next. */
  private inflight = new Set<Promise<unknown>>();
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
   * Whether the media for this host's leg needs a data channel (and so a data
   * port), for a host in the confirmation waiting to start or a paused leg
   * about to rejoin. Null for any other host: no port is made for it.
   */
  dataChannelNeeded(hostId: string): boolean | null {
    if (!this.deps.isEnabled()) return null;
    const known = this.state === 'active'
      ? this.legs.some((l) => l.phase === 'paused' && l.candidate.hostId === hostId)
      : this.pending?.participants.some((p) => p.hostId === hostId) === true;
    if (!known) return null;
    const source = this.deps.sources().find((s) => s.candidate.hostId === hostId);
    return source ? source.requiresDataChannel : null;
  }

  /** The host a leg of the active call belongs to. */
  hostOf(legId: string): string | null {
    if (this.state !== 'active') return null;
    return this.legs.find((l) => l.id === legId)?.candidate.hostId ?? null;
  }

  /**
   * Step 2: the person confirmed. Makes each leg's session from its media
   * offer, in parallel. One leg failing leaves the other.
   */
  async start(
    consentId: string,
    media: Readonly<Record<string, unknown>>,
    options: { onAdmitted?: () => void } = {},
  ): Promise<GroupCallStarted> {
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
    this.inflight = new Set();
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
    // Admitted: only now may a caller take ownership of this call (and its snapshots).
    // If taking it fails, the just-admitted call ends and frees the slot before the error goes up.
    try {
      options.onAdmitted?.();
    } catch (err) {
      await this.endAll('failed');
      throw err;
    }
    this.emit();

    const callId = this.callId;
    // Nothing is opened until what else held audio has drained.
    if (this.deps.drainBeforeOpen) {
      await this.track(this.deps.drainBeforeOpen()).catch((): undefined => undefined);
    }
    if (this.callId !== callId || this.state !== 'active') {
      return { callId, legs: joining.map(({ leg }) => ({ id: leg.id, hostId: leg.candidate.hostId, failed: true as const })) };
    }
    const opened = await Promise.all(joining.map(async ({ leg, offer }) => {
      const answerSdp = await this.track(this.openLeg(leg, offer));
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
    const answer = await this.track(this.openLeg(leg, media));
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
    // Transient by default: the call's words go with the call, at once, not after teardown.
    this.transcript.clear();
    // The slot is held until the legs have stopped and every open still in flight has settled
    // (openLeg closes any session that arrives after the end) - but only up to the bound, so one
    // dependency that never settles can't hold voice for good. Past it, a late session is still
    // closed when it arrives: it is never attached, bridged or heard.
    const inflight = this.inflight;
    const teardown = (async (): Promise<void> => {
      await Promise.all(this.legs.map((leg) => this.finishLeg(leg, 'ended')));
      // A leg already ended (endLeg) or paused may still be stopping: its session's close is
      // awaited here too, so the slot never frees while an old billed session is open.
      await Promise.all(this.legs.map((leg) => leg.stopping));
      while (inflight.size > 0) await Promise.allSettled([...inflight]);
    })();
    if (!(await this.within(teardown, this.deps.teardownBoundMs ?? GROUP_TEARDOWN_BOUND_MS))) {
      this.log(NS, 'warn', 'group call teardown passed its bound; releasing voice', { meta: { reason, pending: inflight.size } });
    }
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

  /** True when work settled within ms; false when the bound passed first. */
  private async within(work: Promise<void>, ms: number): Promise<boolean> {
    let handle: unknown;
    const bound = new Promise<false>((resolve) => { handle = (this.deps.setTimer ?? setTimeout)(() => resolve(false), ms); });
    try {
      return await Promise.race([work.then((): true => true, (): true => true), bound]);
    } finally {
      (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(handle);
    }
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const inflight = this.inflight;
    inflight.add(work);
    const done = (): void => { inflight.delete(work); };
    work.then(done, done);
    return work;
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
    // Read through a function: the phase changes across the awaits below (a lost connection pauses it).
    const paused = (): boolean => leg.phase === 'paused';
    const stale = (): boolean => this.callId !== callId || this.state !== 'active' || leg.epoch !== epoch || leg.phase !== 'connecting';
    try {
      // A fast rejoin: the replaced session's bridge finishes stopping first.
      if (leg.stopping) await leg.stopping;
      if (stale()) return null;
      inner = await leg.source.open(offer);
      if (stale()) {
        await inner.close();
        return null;
      }
      const gated = new FloorGatedSession(leg.id, inner, {
        request: (id, wait) => {
          const answer = this.floor.request(id, wait);
          // Taking a free floor changes who is heard: the renderer and the watchdog follow.
          if (answer === 'go') this.emit();
          return answer;
        },
        changed: () => this.emit(),
      }, leg.source.supportsAnnounce);
      leg.gated = gated;
      leg.unsubscribe.push(
        gated.onEvent((event) => { if (leg.epoch === epoch) this.onLegEvent(leg, event as GroupLegEvent); }),
        gated.onClosed((closed) => { if (leg.epoch === epoch) void this.onLegClosed(leg, closed); }),
      );
      await gated.attach();
      if (stale()) {
        // Lost during attach: it stays paused (rejoinable); anything else ends it.
        if (leg.epoch === epoch && !paused()) await this.finishLeg(leg, 'ended');
        return null;
      }
      leg.bridge = this.deps.bridge({ legId: leg.id, hostId: leg.candidate.hostId, epoch, key: `${leg.id}#${epoch}` }, gated);
      leg.phase = 'live';
      this.floor.join(leg.id);
      this.emit();
      return gated.answerSdp;
    } catch (err) {
      // telemetry-exempt: logged by code only below; the leg shows as ended and the other leg is unaffected.
      this.log(NS, 'warn', 'group call leg failed to connect', { meta: { code: err instanceof Error ? err.name : 'unknown' } });
      // A connection lost during attach already paused the leg: it stays paused, per the pause rule.
      if (leg.epoch === epoch && !paused()) await this.finishLeg(leg, 'ended');
      else if (leg.epoch !== epoch && inner && !inner.isClosed) await inner.close().catch((): undefined => undefined);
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
          this.armWatchdog(leg.id);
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
    // Chained: ending a paused leg keeps waiting for the stop its pause started.
    const earlier = leg.stopping;
    const stopping = Promise.all([
      earlier,
      bridge?.stop().catch((): undefined => undefined),
      gated && !gated.isClosed ? gated.close().then((): undefined => undefined, (): undefined => undefined) : undefined,
    ]).then((): void => undefined);
    leg.stopping = stopping;
    await stopping;
  }

  /**
   * The floor's holder has a watchdog: with no words from it for a while, its
   * turn counts as drained, so a drain the renderer never reported (or a reply
   * that never played) can't hold the floor. Re-armed by every word it says.
   */
  private armWatchdog(legId: string | null): void {
    const clear = this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
    if (this.watchdog) clear(this.watchdog.handle);
    this.watchdog = null;
    if (legId === null || this.state !== 'active') return;
    const ms = this.deps.drainWatchdogMs ?? GROUP_DRAIN_WATCHDOG_MS;
    const handle = (this.deps.setTimer ?? setTimeout)(() => {
      if (this.watchdog?.handle !== handle) return;
      this.watchdog = null;
      if (this.state !== 'active' || this.floor.audible !== legId) return;
      this.log(NS, 'info', 'group call floor freed by the drain watchdog', { meta: { ms } });
      this.playbackDrained(legId);
    }, ms);
    this.watchdog = { legId, handle };
  }

  /** Keep the watchdog on whoever holds the floor now. */
  private syncWatchdog(): void {
    const audible = this.state === 'active' ? this.floor.audible : null;
    if ((this.watchdog?.legId ?? null) !== audible) this.armWatchdog(audible);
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
    this.syncWatchdog();
    const snapshot = this.snapshot();
    if (!snapshot) return;
    for (const listener of this.listeners) {
      try { listener(snapshot); } catch { /* telemetry-exempt: a listener's failure must not stop the call or other listeners. */ }
    }
  }
}
