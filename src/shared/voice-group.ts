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

/** Default length cap for a whole group call. At the cap every leg ends. */
export const GROUP_CALL_DEFAULT_CAP_S = 20 * 60;

/** Most transcript entries kept in memory for one call (oldest go first). */
export const GROUP_CALL_TRANSCRIPT_MAX = 200;

/**
 * Where one participant stands.
 * - connecting: its session is being made or attached.
 * - listening: connected and holding the person's microphone (addressed).
 * - waiting: connected, not addressed; its mic route is closed.
 * - speaking: its voice holds the floor and is the one heard.
 * - muted: the person muted this participant; it is neither heard nor sent the mic.
 * - paused: its connection dropped; its audio and billing stop. Rejoin starts a fresh session.
 * - ended: ended by the person, the cap or the backend.
 */
export type GroupParticipantStatus = 'connecting' | 'listening' | 'waiting' | 'speaking' | 'muted' | 'paused' | 'ended';

/** Why a group call, or one of its legs, ended. */
export type GroupCallEndReason = 'stopped' | 'cap' | 'backend' | 'turned_off' | 'failed';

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
}

/**
 * What the person confirms before any audio leaves the device: every
 * destination and the cap. start() is refused without this exact confirmation.
 */
export interface GroupCallConsentRequest {
  id: string;
  participants: GroupCallCandidate[];
  capS: number;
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
  state: 'active' | 'ended';
  endReason?: GroupCallEndReason;
  participants: GroupParticipantView[];
  /** The participant the person is talking to: the only one sent the microphone. */
  addressedId: string | null;
  /** The participant whose voice is heard now, if any. Only one at a time. */
  audibleId: string | null;
  transcript: GroupTranscriptEntryView[];
  /** Seconds left before the cap ends the call. */
  remainingS: number;
}

/** Why a group call request was refused. Fixed codes; messages are fixed text. */
export const GROUP_CALL_ERROR_CODES = [
  'off', 'busy', 'too_many', 'unknown_host', 'no_consent', 'consent_changed', 'bad_media', 'not_active', 'not_paused', 'not_owner', 'failed',
] as const;
export type GroupCallErrorCode = (typeof GROUP_CALL_ERROR_CODES)[number];

export type GroupCallResult<T> = { ok: true; value: T } | { ok: false; code: GroupCallErrorCode; message: string };

/** What a started call answers: each leg's id and media answer, or that it could not connect. */
export interface GroupCallStartedView {
  callId: string;
  legs: Array<{ id: string; hostId: string; answerSdp?: string; failed?: true }>;
}

/** The most media offers one start takes: one per participant. */
export const GROUP_CALL_MAX_OFFERS = GROUP_CALL_MAX_PARTICIPANTS;

/** What a host's offer needs before it is made: a data channel, for a backend that uses one. */
export interface GroupCallMediaPrep {
  /** Open a data channel with this label on the leg's peer connection, and send its portId with the offer. */
  dataChannel?: { portId: string; label: string };
}
