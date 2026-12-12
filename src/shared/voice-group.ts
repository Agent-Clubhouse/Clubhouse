/**
 * Group voice calls (#5189): one person, up to two Dispatchers, one call.
 *
 * Behind its own preview-only experimental flag, off by default, which counts
 * only while voice itself (VOICE_DISPATCHER_FLAG) is on. With it off nothing
 * here is reachable: the coordinator refuses every call and the renderer shows
 * no group surface.
 *
 * Shapes here are what the renderer sees. No audio, key, SDP or provider error
 * text is ever part of them.
 */

/** Preview-only flag for group calls. Off unless turned on; needs VOICE_DISPATCHER_FLAG too. */
export const VOICE_GROUP_CALLS_FLAG = 'voiceGroupCalls';

/** First version: at most two Dispatchers in one call. */
export const GROUP_CALL_MAX_PARTICIPANTS = 2;

/**
 * A group call has no length limit of its own (#5649); the silence hang-up and
 * the usage meter stay. A phone call's 1:1 lifetime is gone too
 * (voice-broker-v1 Delta 1), so nothing sets a limit today. With no limit, `capS` and `remainingS` carry this
 * placeholder: a long time, never 0 (which could read as expired), and it
 * never counts down. Clients don't show it. Contract §14.
 */
export const GROUP_CALL_NO_CAP_S = 24 * 60 * 60;

/** Most transcript entries kept in memory for one call (oldest go first). */
export const GROUP_CALL_TRANSCRIPT_MAX = 200;

/**
 * The group call contract's version (docs/contracts/voice-group-v1.md). A host
 * reports it in its catalog's `availability.group.version`; a caller that
 * needs a higher one treats that host as host_outdated.
 */
export const GROUP_CALL_CONTRACT_VERSION = 1;

/** While a call is active the full snapshot is sent again this often, with the same seq. */
export const GROUP_CALL_SNAPSHOT_KEEPALIVE_MS = 4_000;

/** A client marks the call degraded after this long without any snapshot. */
export const GROUP_CALL_SNAPSHOT_STALE_MS = 10_000;

/** A leg whose connection dropped stays paused this long, then leaves the call. */
export const GROUP_CALL_LEAVE_GRACE_MS = 1_500;

/** Longest catch-up a joining leg is given: background text, never instructions. */
export const GROUP_CALL_CATCH_UP_MAX_CHARS = 2_000;

/** Most joined/left/handoff notices a snapshot carries (newest last). */
export const GROUP_CALL_NOTICES_MAX = 10;

/** This computer's own Dispatcher, as a group call host. */
export const GROUP_LOCAL_HOST_ID = 'this-computer';

/** A paired computer's Dispatcher: `peer:` and that computer's machine key. */
export const GROUP_PEER_HOST_PREFIX = 'peer:';

export function groupPeerHostId(machine: string): string {
  return `${GROUP_PEER_HOST_PREFIX}${machine.toLowerCase()}`;
}

/** The machine key of a `peer:` host id, or null for any other id. */
export function groupPeerMachine(hostId: string): string | null {
  if (!hostId.startsWith(GROUP_PEER_HOST_PREFIX)) return null;
  const machine = hostId.slice(GROUP_PEER_HOST_PREFIX.length);
  return /^[A-Za-z0-9._:-]{1,256}$/.test(machine) ? machine : null;
}

/**
 * Where one participant stands.
 * - connecting: its session is being made or attached.
 * - listening: connected and holding the person's microphone (addressed).
 * - waiting: connected, not addressed; its mic route is closed.
 * - speaking: its voice holds the floor and is the one heard.
 * - muted: the person muted this participant; it is neither heard nor sent the mic.
 * - paused: its connection dropped; its audio and billing stop. Within the
 *   grace (GROUP_CALL_LEAVE_GRACE_MS) a rejoin starts a fresh session.
 * - left: the grace passed and it left the call. Adding it back is a fresh join.
 * - ended: ended by the person, the cap or the backend.
 */
export type GroupParticipantStatus = 'connecting' | 'listening' | 'waiting' | 'speaking' | 'muted' | 'paused' | 'left' | 'ended';

/** Why a group call, or one of its legs, ended. 'cap': the 1:1 call it upgraded reached its own time limit. */
/** 'idle': nothing from the person (and no request) for VOICE_STANDBY_END_MINUTES, or this computer's leg stayed in standby that long. Contract delta 3. */
export type GroupCallEndReason = 'stopped' | 'cap' | 'backend' | 'turned_off' | 'failed' | 'idle';

/** One Dispatcher a person may add to a group call: a host and its own configured voice backend. */
export interface GroupCallCandidate {
  /** Stable id of the host computer whose Dispatcher this is. */
  hostId: string;
  /** What the person calls it: the Dispatcher's name on that host. */
  label: string;
  /** The host's own voice backend: its id and the name its maker gives it. */
  providerId: string;
  providerLabel: string;
  /** Who hears the person's audio on this leg. */
  audioRecipient: string;
  /** The host's configured voice for this backend, and its display name. */
  voice: string;
  voiceLabel: string;
  /** Estimated price per active minute in US dollars, or null when it is not priced per minute. */
  activePerMin: number | null;
  /** The leg needs a renderer-held data channel next to its media (Azure Voice Live). */
  requiresDataChannel: boolean;
  /** A phone can carry this leg today. False with requiresDataChannel (a phone has no data-port relay yet). */
  phoneJoinable: boolean;
  /** The computer's name, for a paired computer's Dispatcher. Absent for this computer's own. */
  computerLabel?: string;
  /**
   * The Dispatcher's chat agent id on its own host (#5639), for its picture:
   * that host's snapshot `agentIcons[agentId]` or its
   * `GET /api/v1/icons/agent/{agentId}`. Optional: absent from older hosts.
   */
  agentId?: string;
}

/** Why a host can't be added now. Fixed codes; the renderer words them. */
export const GROUP_CALL_UNAVAILABLE_REASONS = [
  'host_offline', 'not_paired', 'group_calls_off', 'voice_calls_off', 'voice_not_configured',
  'provider_needs_data_channel', 'host_outdated', 'not_allowed', 'busy', 'already_in_call',
] as const;
export type GroupCallUnavailableReason = (typeof GROUP_CALL_UNAVAILABLE_REASONS)[number];

/** A host the person can see but can't add now, and why. */
export interface GroupCallUnavailable {
  hostId: string;
  label: string;
  reason: GroupCallUnavailableReason;
}

/** The Add list: who can join now, and who can't and why. */
export interface GroupCallHosts {
  eligible: GroupCallCandidate[];
  unavailable: GroupCallUnavailable[];
}

/**
 * What the person confirms before any audio leaves the device: every
 * destination and the cap. start() is refused without this exact confirmation.
 */
export interface GroupCallConsentRequest {
  id: string;
  /** Every destination, including any already on the call. */
  participants: GroupCallCandidate[];
  /** Seconds until the call's time limit; GROUP_CALL_NO_CAP_S when it has none (#5649). */
  capS: number;
  /** Adding to a live 1:1 call: that call's id, which the group call keeps. */
  upgradeOf?: string;
  /**
   * Phase 3 (#5640): the Dispatchers would hear each
   * other. Present only when the call after this confirmation has two
   * Dispatchers and both can take a relay. `line` is what the confirmation
   * shows; the start or add echoes `token`, and only an exact echo turns the
   * relay on for that call. No echo, a wrong one or a stale one: no relay.
   */
  relay?: GroupCallRelayOffer;
}

/** Phase 3 (#5640): what a confirmation says about the Dispatchers hearing each other, and the token to echo. */
export interface GroupCallRelayOffer {
  /** Opaque and single-use, new for every confirmation: [A-Za-z0-9._:-]{1,128}. */
  token: string;
  /** The confirmation's line, word for word. */
  line: string;
}

/**
 * The Add confirmation's line for phase 3 (#5640): host-built from fixed
 * words and the two labels, each cut to GROUP_CALL_RELAY_FROM_MAX_CHARS, so
 * the line stays within the contract's 300 characters.
 */
export function groupRelayLine(first: string, second: string): string {
  const name = (label: string): string => label.slice(0, GROUP_CALL_RELAY_FROM_MAX_CHARS);
  return `${name(first)} and ${name(second)} hear each other: what one says is sent, as text, to the other's provider.`;
}

/** Phase 3 (#5640): a relayed turn's text, at most, after redaction on both hosts. */
export const GROUP_CALL_RELAY_MAX_CHARS = 2000;
/** Phase 3: the sender label on a relayed turn, at most. */
export const GROUP_CALL_RELAY_FROM_MAX_CHARS = 64;
/** Phase 3: turns relayed in a row with no word from the person, both directions together. Then it waits for the person. */
export const GROUP_CALL_RELAY_BUDGET = 4;

/** A relay echo older than this, from its confirmation, turns no relay on (#5640 phase 3). */
export const GROUP_CALL_RELAY_CONSENT_MAX_AGE_MS = 10 * 60_000;

/**
 * A participant joined or left, or the floor was handed over. The renderer
 * shows "<label> joined" / "<label> left". A `'handoff'` (#5640) is a planned
 * hand-off completing: `from`'s turn ended and the floor passed to `to`
 * ("Atlas hands over to Nova"). Its `participantId` and `label` are `to`'s.
 */
export interface GroupCallNotice {
  id: string;
  kind: 'joined' | 'left' | 'handoff';
  participantId: string;
  label: string;
  /** Epoch ms. */
  at: number;
  /** `'handoff'` only: the participant whose turn ended. */
  from?: string;
  /** `'handoff'` only: the participant the floor passed to (the same as `participantId`). */
  to?: string;
}

export interface GroupParticipantView {
  /** The leg id, stable for the call. */
  id: string;
  hostId: string;
  label: string;
  providerLabel: string;
  voiceLabel: string;
  status: GroupParticipantStatus;
  /** Replies held for this participant until it gets the floor. */
  queued: number;
  /** The primary host's own leg. Ending it ends the whole call. */
  primary: boolean;
  /**
   * Send the person's microphone to this participant. True for every live
   * leg, muted ones included (a muted participant still hears, it is never
   * heard). False while connecting, paused, left or ended. Contract delta 2.
   */
  hearsMic: boolean;
  /**
   * The Dispatcher's chat agent id on its own host (`hostId`), for its
   * picture (#5639): this computer's snapshot `dispatcher.agent.id` for
   * 'this-computer'; for a 'peer:' host, the id in that computer's snapshot and
   * icon route. Optional and additive: absent when the host didn't say. With
   * none, or no picture there, the initials show.
   */
  agentId?: string;
}

export interface GroupTranscriptEntryView {
  id: string;
  /** Participant id, or null for the person. */
  participantId: string | null;
  /** The speaker label shown with the words. */
  speaker: string;
  text: string;
  /** Partial while words still arrive; final once the turn has closed. */
  final: boolean;
}

/** The whole call, as the renderer draws it. */
export interface GroupCallSnapshot {
  callId: string;
  /** Goes up by one on every change. A keepalive resend keeps it. */
  seq: number;
  state: 'active' | 'ended';
  endReason?: GroupCallEndReason;
  participants: GroupParticipantView[];
  /**
   * Who the floor goes to next: the participant the person named, else the
   * one whose topic it is, else the last speaker, else call order; or the
   * one the person picked. An indicator only: the microphone follows each
   * participant's `hearsMic`.
   */
  addressedId: string | null;
  /**
   * "Keep asking" (#5640 Q7): the participant the person keeps as who
   * answers, every exchange, until they pick again, return to auto, or it is
   * muted or leaves. Absent in auto and after a one-turn pick.
   */
  pinnedId?: string;
  /** The participant whose voice is heard now, if any. Only one at a time. */
  audibleId: string | null;
  /**
   * #5640: the planned next speaker while a hand-off is pending (the floor
   * passes to it when the current turn ends), so a chip can say "Answers
   * next". The same id space as `audibleId`. Absent when no hand-off is planned.
   */
  nextId?: string;
  /** Phase 3 (#5640): the Dispatchers hear each other on this call, as the person confirmed. */
  relay?: true;
  transcript: GroupTranscriptEntryView[];
  /**
   * Phone pushes only (voice.group.snapshot, contract §9a): `transcript`
   * holds just the entries added or changed since the previous push (none on
   * a keepalive). Absent on a pull and on every desktop snapshot: the whole
   * transcript.
   */
  transcriptDelta?: true;
  /** Joined/left/handoff notices, newest last, at most GROUP_CALL_NOTICES_MAX. */
  notices: GroupCallNotice[];
  /** Seconds left before the call's time limit ends it; GROUP_CALL_NO_CAP_S, unchanging, when it has none (#5649). */
  remainingS: number;
}

/** Why a group call request was refused. Fixed codes; messages are fixed text. */
export const GROUP_CALL_ERROR_CODES = [
  'off', 'busy', 'too_many', 'unknown_host', 'no_consent', 'consent_changed', 'bad_media', 'not_active', 'not_paused', 'not_owner', 'failed',
  'host_offline', 'group_calls_off', 'voice_calls_off', 'voice_not_configured', 'provider_needs_data_channel', 'host_outdated', 'not_upgradable',
] as const;
export type GroupCallErrorCode = (typeof GROUP_CALL_ERROR_CODES)[number];

export type GroupCallResult<T> = { ok: true; value: T } | { ok: false; code: GroupCallErrorCode; message: string };

/** What a started call answers: each leg's id and media answer, or that it could not connect. */
export interface GroupCallStartedView {
  callId: string;
  /**
   * Per leg: its media answer, or that it failed. `adopted` marks the 1:1
   * call's own session taken over by an Add: it keeps its existing peer
   * connection and has no answer.
   */
  legs: Array<{ id: string; hostId: string; answerSdp?: string; failed?: true; adopted?: true }>;
}

/** The most media offers one start takes: one per participant. */
export const GROUP_CALL_MAX_OFFERS = GROUP_CALL_MAX_PARTICIPANTS;

/** What a host's offer needs before it is made: a data channel, for a backend that uses one. */
export interface GroupCallMediaPrep {
  /** Open a data channel with this label on the leg's peer connection, and send its portId with the offer. */
  dataChannel?: { portId: string; label: string };
}

/**
 * How long a pick lasts (#5640 Q7): `'turn'` until that participant has had
 * its turn, `'sticky'` ("Keep asking") until the person picks again or
 * returns to auto.
 */
export type GroupPickScope = 'turn' | 'sticky';
export const GROUP_PICK_SCOPES: readonly GroupPickScope[] = ['turn', 'sticky'];
