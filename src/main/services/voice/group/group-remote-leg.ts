/**
 * A group call leg to a PAIRED computer's Dispatcher (#5189), over the
 * existing 1:1 paired-call transport (annex-voice-remote, the host's voice
 * broker). docs/contracts/voice-group-v1.md §4.
 *
 * - This computer sends only the leg's offer SDP, with the `group` field; the
 *   other computer makes the session with its own provider, key and voice,
 *   runs its own Dispatcher on it, and answers the SDP. Media goes between the
 *   person's device and that provider, never through either computer.
 * - The other computer's own switches are the consent: with voice, calls from
 *   paired devices or group calls off there, it refuses before any session
 *   exists, and that refusal comes back here as a fixed group code.
 * - Its words come back as voice.transcript events and are fed to the
 *   coordinator like a local leg's, so the one transcript stays here.
 * - Its Dispatcher bridge runs there, so this computer has none for the leg,
 *   and can't hold its replies: the floor holds it at playback instead (only
 *   the audible leg is played) and its words without the floor are not kept.
 */
import type { VoiceMediaOffer } from '../../../../shared/voice';
import type { VoiceBrokerGroupAvailability, VoiceBrokerGroupCue, VoiceBrokerGroupRelay, VoiceBrokerGroupStart } from '../../../../shared/voice-broker';
import {
  GROUP_CALL_CONTRACT_VERSION, groupPeerHostId,
  type GroupCallCandidate, type GroupCallErrorCode, type GroupCallUnavailableReason,
} from '../../../../shared/voice-group';
import type { RemoteVoiceErrorCode, RemoteVoiceEvent, RemoteVoiceStartResult } from '../../../../shared/voice-remote';
import type { VoiceBackendClosed, VoiceBackendSession, VoiceEvent } from '../backend';
import type { GroupLegOpenOptions, GroupLegSource } from './group-leg';
import type { GroupOfferPin } from './group-offer';

/** What a remote leg needs of the paired-call transport. Every call is the group owner's. */
export interface RemoteLegPort {
  start(machine: string, offerSdp: string, group: VoiceBrokerGroupStart): Promise<RemoteVoiceStartResult>;
  stop(sessionId: string): Promise<void>;
  /** Events for sessions the group owns, with the computer they came from. */
  onEvent(listener: (machine: string, event: RemoteVoiceEvent) => void): () => void;
  /** Ruling 6: this computer's verdict on one of the leg's delegations. Never throws; no verdict is a no there. */
  answerDelegation(sessionId: string, delegationId: string, proceed: boolean): Promise<void>;
  /**
   * Phase 3 (#5640): the other Dispatcher's finished words for this leg
   * (POST …/group/relay). True when that computer says they reached its
   * Dispatcher. Never throws. Absent: no relay goes to paired computers.
   */
  relay?(sessionId: string, relay: VoiceBrokerGroupRelay): Promise<boolean>;
  /**
   * #5640 D2 hand-off: the offer-the-floor cue for this leg (POST …/group/cue).
   * True when that computer says it reached the leg's session. Never throws.
   * Absent: no offer is ever turned on for a paired computer's leg.
   */
  cue?(sessionId: string, cue: VoiceBrokerGroupCue): Promise<boolean>;
}

/** A session that takes relayed words through its host (a remote leg). */
export function relaysRemotely(session: VoiceBackendSession): session is VoiceBackendSession & { relayWords(relay: VoiceBrokerGroupRelay): Promise<boolean> } {
  return session instanceof RemoteLegSession;
}

/** A session that takes the offer-the-floor cue through its host (a remote leg). */
export function cuesRemotely(session: VoiceBackendSession): session is VoiceBackendSession & { cueWords(cue: { callId: string; from: string }): Promise<boolean> } {
  return session instanceof RemoteLegSession;
}

/** A session whose host sends this computer its Dispatcher's offers of the floor (a remote leg). */
export function offersRemotely(session: VoiceBackendSession): session is VoiceBackendSession & { onOffer(listener: (pin: GroupOfferPin) => void): () => void } {
  return session instanceof RemoteLegSession;
}

/** Ruling 6 for a paired computer's leg: may this delegation, with the person's words it carries, go to that Dispatcher? */
export type RemoteDelegationScreen = (delegationId: string, words: string) => boolean | Promise<boolean>;

/** A session whose delegations this computer judges (a remote leg). */
export function screensRemotely(session: VoiceBackendSession): session is VoiceBackendSession & { screenWith(screen: RemoteDelegationScreen): void } {
  return session instanceof RemoteLegSession;
}

/** A remote leg's start was refused; `code` is the group call's fixed code for why. */
export class GroupLegRefused extends Error {
  constructor(readonly code: GroupCallErrorCode) {
    super('group leg refused');
    this.name = 'GroupLegRefused';
  }
}

/** The group call code for a paired-call refusal. */
export function groupCodeForRemote(code: RemoteVoiceErrorCode): GroupCallErrorCode {
  switch (code) {
    case 'group_calls_off': return 'group_calls_off';
    case 'voice_off': return 'voice_calls_off';
    case 'key_missing':
    case 'dispatcher_off':
    case 'disclosure_required':
    case 'disclosure': return 'voice_not_configured';
    case 'provider_unsupported_for_paired_calls': return 'provider_needs_data_channel';
    case 'not_paired':
    case 'unreachable': return 'host_offline';
    // A host that doesn't know group calls refuses the unknown `group` field.
    case 'bad_request': return 'host_outdated';
    case 'busy': return 'busy';
    case 'off': return 'off';
    default: return 'failed';
  }
}

/** The Add list's reason for a host whose catalog says it can't take a group leg now. */
export function unavailableReasonOf(group: VoiceBrokerGroupAvailability | null | undefined): GroupCallUnavailableReason | null {
  if (!group || group.version < GROUP_CALL_CONTRACT_VERSION) return 'host_outdated';
  if (group.enabled) return null;
  return group.reasons[0] ?? 'voice_not_configured';
}

/** A paired computer's candidate, from its catalog's group block. */
export function remoteCandidate(machine: string, computerLabel: string, group: VoiceBrokerGroupAvailability): GroupCallCandidate {
  return {
    hostId: groupPeerHostId(machine),
    label: group.label,
    providerId: group.providerId,
    providerLabel: group.providerLabel,
    audioRecipient: group.audioRecipient,
    voice: group.voice,
    voiceLabel: group.voiceLabel,
    activePerMin: group.activePerMin,
    requiresDataChannel: group.requiresDataChannel,
    phoneJoinable: !group.requiresDataChannel,
    ...(computerLabel && { computerLabel }),
    ...(group.agentId && { agentId: group.agentId }),
  };
}

/** Most of the person's words kept for a remote leg's next delegation. */
const HEARD_MAX = 4_000;

export function remoteLegSource(machine: string, candidate: GroupCallCandidate, port: RemoteLegPort, relay = false, offerFloor = false): GroupLegSource {
  const supportsRelay = relay && typeof port.relay === 'function';
  return {
    candidate,
    remote: true,
    // Phase 3: that computer said it takes relayed words, and this one can send them.
    supportsRelay,
    // §21: that computer advertised `offerFloor`, and this one can send the cue (an offer needs the relay too).
    supportsOfferFloor: supportsRelay && offerFloor && typeof port.cue === 'function',
    // Spoken by the other computer's own bridge; nothing here speaks for it.
    supportsCancelSpeech: false,
    supportsAnnounce: false,
    // A paired leg can't carry a renderer data channel: the host refuses data-channel backends.
    requiresDataChannel: false,
    open: async (media: VoiceMediaOffer, options: GroupLegOpenOptions): Promise<VoiceBackendSession> => {
      const group: VoiceBrokerGroupStart = {
        version: GROUP_CALL_CONTRACT_VERSION,
        callId: options.callId,
        ...(options.catchUp ? { catchUp: options.catchUp } : {}),
        // Only to a computer that advertised it: an older one refuses unknown group keys.
        ...(options.offerFloor === true && supportsRelay && offerFloor && typeof port.cue === 'function' ? { offerFloor: true as const } : {}),
      };
      // Subscribed before the start, so no event between the answer and here is lost.
      const session = new RemoteLegSession(machine, port);
      const result = await port.start(machine, media.offerSdp, group);
      if (result.ok === false) {
        session.dispose();
        throw new GroupLegRefused(groupCodeForRemote(result.code));
      }
      session.bind(result.sessionId, result.answerSdp);
      return session;
    },
  };
}

/**
 * A remote leg, as the coordinator sees a session: the other computer's
 * events in, a hang-up out. It never answers or announces: that is the other
 * computer's bridge.
 */
export class RemoteLegSession implements VoiceBackendSession {
  private sessionId = '';
  private answer_ = '';
  private closed = false;
  private personTalking = false;
  /**
   * The person's words the leg's next delegation carries, kept as that
   * computer's bridge keeps them: since the last delegation, started again
   * when the person speaks after the voice did.
   */
  private heard = '';
  private heardComplete = false;
  /** The words kept for the next delegation passed HEARD_MAX and lost their start: they can't be judged as said. */
  private heardCut = false;
  private screen: RemoteDelegationScreen | null = null;
  /** #5640 D2 hand-off: the last cueSeq this session sent; the leg's host takes only higher ones. */
  private cueSeq = 0;
  private readonly offerListeners = new Set<(pin: GroupOfferPin) => void>();
  private readonly early: RemoteVoiceEvent[] = [];
  private readonly eventListeners = new Set<(event: VoiceEvent) => void>();
  private readonly closedListeners = new Set<(closed: VoiceBackendClosed) => void>();
  private closing: Promise<VoiceBackendClosed> | null = null;
  private readonly off: () => void;

  constructor(private readonly machine: string, private readonly port: RemoteLegPort) {
    this.off = port.onEvent((from, event) => {
      if (from.toLowerCase() !== this.machine.toLowerCase()) return;
      if (!this.sessionId) { if (this.early.length < 64) this.early.push(event); return; }
      if (event.sessionId === this.sessionId) this.receive(event);
    });
  }

  get id(): string { return this.sessionId; }
  get answerSdp(): string { return this.answer_; }
  get isClosed(): boolean { return this.closed; }

  bind(sessionId: string, answerSdp: string): void {
    this.sessionId = sessionId;
    this.answer_ = answerSdp;
    for (const event of this.early.splice(0)) if (event.sessionId === sessionId) this.receive(event);
  }

  /** The start was refused: stop listening. */
  dispose(): void {
    this.closed = true;
    this.off();
  }

  attach(): Promise<void> {
    return this.closed ? Promise.reject(new Error('session_closed')) : Promise.resolve();
  }

  onEvent(listener: (event: VoiceEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  onClosed(listener: (closed: VoiceBackendClosed) => void): () => void {
    this.closedListeners.add(listener);
    return () => { this.closedListeners.delete(listener); };
  }

  answer(): void {
    throw new Error('remote_leg_has_no_local_bridge');
  }

  /** Phase 3: the other Dispatcher's words, to the computer that runs this leg, which redacts and fences them again. */
  async relayWords(relay: VoiceBrokerGroupRelay): Promise<boolean> {
    if (this.closed || !this.sessionId || typeof this.port.relay !== 'function') return false;
    return this.port.relay(this.sessionId, relay);
  }

  /**
   * #5640 D2 hand-off: the offer-the-floor cue, to the computer that runs this
   * leg, which redacts, cuts and fences `from` again. The next cueSeq of this
   * session goes with it. False when it didn't reach the leg's session.
   */
  async cueWords(cue: { callId: string; from: string }): Promise<boolean> {
    if (this.closed || !this.sessionId || typeof this.port.cue !== 'function') return false;
    this.cueSeq += 1;
    return this.port.cue(this.sessionId, { callId: cue.callId, cueSeq: this.cueSeq, from: cue.from });
  }

  /** The coordinator hears this leg's offers of the floor, each right after the voice delta it is pinned to. */
  onOffer(listener: (pin: GroupOfferPin) => void): () => void {
    this.offerListeners.add(listener);
    return () => { this.offerListeners.delete(listener); };
  }

  /** The coordinator's ruling-6 screen for this leg's delegations. Without one, none is answered (each is a no there). */
  screenWith(screen: RemoteDelegationScreen): void {
    this.screen = screen;
  }

  close(): Promise<VoiceBackendClosed> {
    if (this.closing) return this.closing;
    const wasClosed = this.closed;
    this.closing = (async (): Promise<VoiceBackendClosed> => {
      if (!wasClosed && this.sessionId) await this.port.stop(this.sessionId);
      this.finish('requested');
      return { reason: 'requested' };
    })();
    return this.closing;
  }

  private receive(event: RemoteVoiceEvent): void {
    if (this.closed) return;
    switch (event.type) {
      case 'voice.transcript':
        // The paired contract has no speech start of its own: the person's first words of a turn stand for it.
        if (event.speaker === 'person' && !this.personTalking) this.emit({ type: 'speech_started' });
        this.personTalking = event.speaker === 'person';
        if (event.speaker === 'person') {
          if (this.heardComplete) { this.heard = ''; this.heardComplete = false; this.heardCut = false; }
          const heard = this.heard + event.delta;
          if (heard.length > HEARD_MAX) this.heardCut = true;
          this.heard = heard.slice(-HEARD_MAX);
        } else if (this.heard) {
          this.heardComplete = true;
        }
        this.emit({ type: 'transcript', speaker: event.speaker, delta: event.delta });
        return;
      case 'voice.mode':
        this.emit({ type: 'mode', mode: event.mode });
        return;
      case 'voice.group.delegation': {
        const words = this.heard.trim();
        const cut = this.heardCut;
        this.heard = '';
        this.heardComplete = false;
        this.heardCut = false;
        this.emit({ type: 'delegation', id: event.delegationId });
        const screen = this.screen;
        if (!screen) return;
        const sessionId = this.sessionId;
        const answer = (proceed: boolean): void => { if (!this.closed) void this.port.answerDelegation(sessionId, event.delegationId, proceed); };
        // Words that lost their start, or that aren't the words that computer judged (a lost or cut transcript frame,
        // or no count from it), may have lost a name: no (the person asks again).
        if (cut || event.heardChars !== words.length) { answer(false); return; }
        const verdict = screen(event.delegationId, words);
        if (typeof verdict === 'boolean') answer(verdict);
        else void verdict.then(answer, () => answer(false));
        return;
      }
      case 'voice.group.offer':
        // After the delta it follows (the same connection, in order): the coordinator pins it by position.
        for (const listener of [...this.offerListeners]) {
          try { listener({ delegationId: event.delegationId, voiceAt: event.voiceAt }); } catch { /* telemetry-exempt: the coordinator logs its own; one listener failing must not stop the others. */ }
        }
        return;
      case 'voice.ended':
        // The other computer's provider dropped: the leg pauses (and leaves after the grace). Any other end ends it.
        this.finish(event.reason === 'provider_error' ? 'connection_lost' : 'provider_ended');
        return;
      default:
        // voice.ending can't come (a group leg has no spoken hang-up); voice.attention is that computer's own cards.
        return;
    }
  }

  private emit(event: VoiceEvent): void {
    for (const listener of [...this.eventListeners]) {
      try { listener(event); } catch { /* telemetry-exempt: one listener failing must not stop the others; the coordinator logs its own. */ }
    }
  }

  private finish(reason: VoiceBackendClosed['reason']): void {
    if (this.closed) return;
    this.closed = true;
    this.off();
    for (const listener of [...this.closedListeners]) {
      try { listener({ reason }); } catch { /* telemetry-exempt: one listener failing must not stop the others. */ }
    }
  }
}
