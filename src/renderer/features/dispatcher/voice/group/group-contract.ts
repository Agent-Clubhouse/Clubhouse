/**
 * The group call contract v1 shapes (#5189, docs/contracts/voice-group-v1.md
 * §3 and §5) that src/shared/voice-group.ts and the preload don't carry yet.
 *
 * The ONE place that knows them: each is a superset of today's shared type, so
 * this compiles before and after main's side lands, and then becomes imports.
 */
import type { VoiceMediaOffer } from '../../../../../shared/voice';
import type {
  GroupCallCandidate, GroupCallConsentRequest, GroupCallErrorCode, GroupCallSnapshot, GroupCallStartedView,
  GroupParticipantStatus, GroupParticipantView,
} from '../../../../../shared/voice-group';

/** This computer as a group call host (main's own Dispatcher). */
export const LOCAL_GROUP_HOST_ID = 'this-computer';
/** A group call with no snapshot for this long is not being heard from. */
export const GROUP_SNAPSHOT_STALE_MS = 10_000;

/** 'left': the connection stayed lost past the grace, and the participant is gone from the call. */
export type GroupStatus = GroupParticipantStatus | 'left';

export type GroupParticipant = Omit<GroupParticipantView, 'status'> & {
  status: GroupStatus;
  /** This computer's own leg: ending it ends the call. */
  primary?: boolean;
  /** Whether this leg is sent the microphone: true for every live leg, muted ones included. */
  hearsMic?: boolean;
};

export interface GroupNoticeView {
  id: string;
  kind: 'joined' | 'left';
  participantId: string;
  label: string;
  at: number;
}

export type GroupSnapshot = Omit<GroupCallSnapshot, 'participants'> & {
  participants: GroupParticipant[];
  /** +1 on every change; a keepalive resend keeps it. */
  seq?: number;
  notices?: GroupNoticeView[];
};

export type GroupCandidate = GroupCallCandidate & {
  requiresDataChannel?: boolean;
  phoneJoinable?: boolean;
  /** The paired computer's alias; absent for this computer's own Dispatcher. */
  computerLabel?: string;
};

export type GroupUnavailableReason =
  | 'host_offline' | 'not_paired' | 'group_calls_off' | 'voice_calls_off' | 'voice_not_configured'
  | 'provider_needs_data_channel' | 'host_outdated' | 'not_allowed' | 'busy' | 'already_in_call';

/** A computer the person can see but can't add now. */
export interface GroupUnavailableHost {
  hostId: string;
  label: string;
  reason: GroupUnavailableReason;
}

export interface GroupHosts {
  eligible: GroupCandidate[];
  unavailable: GroupUnavailableHost[];
}

/** The confirmation for an add: every destination, the one already on the call included. */
export type GroupConsent = Omit<GroupCallConsentRequest, 'participants'> & { participants: GroupCandidate[] };

export type GroupErrorCode =
  | GroupCallErrorCode | 'host_offline' | 'group_calls_off' | 'voice_calls_off' | 'voice_not_configured'
  | 'provider_needs_data_channel' | 'host_outdated' | 'not_upgradable';

export type GroupResult<T> = { ok: true; value: T } | { ok: false; code: GroupErrorCode; message: string };

export type GroupStarted = Omit<GroupCallStartedView, 'legs'> & {
  /** `adopted`: the live 1:1 session, which keeps its own peer connection. */
  legs: Array<GroupCallStartedView['legs'][number] & { adopted?: true }>;
};

/** The preload calls adding to a live call needs. */
export interface GroupAddBridge {
  hosts(): Promise<GroupHosts>;
  prepareAdd(hostId: string): Promise<GroupResult<GroupConsent>>;
  add(consentId: string, media: VoiceMediaOffer): Promise<GroupResult<GroupStarted>>;
  legMediaLost(legId: string): Promise<unknown>;
}

const unavailable = async () => ({ ok: false as const, code: 'failed' as const, message: '' });

/** window.clubhouse.voiceGroup, with the calls above (inert where the preload lacks them). */
export function groupBridge() {
  const real = window.clubhouse.voiceGroup;
  const add = real as unknown as Partial<GroupAddBridge>;
  const withAdd: GroupAddBridge = {
    hosts: add.hosts ?? (async () => ({ eligible: await real.candidates(), unavailable: [] })),
    prepareAdd: add.prepareAdd ?? unavailable,
    add: add.add ?? unavailable,
    legMediaLost: add.legMediaLost ?? unavailable,
  };
  return { ...real, ...withAdd };
}
