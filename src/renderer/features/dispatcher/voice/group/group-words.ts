/**
 * What a group call says to the person (#5189). Fixed words chosen here from
 * main's fixed codes: no provider or system error text is ever shown.
 */
import type { GroupCallEndReason, GroupCallErrorCode, GroupCallUnavailableReason, GroupParticipantStatus } from '../../../../../shared/voice-group';
import type { GroupLegSetupFailure } from './group-leg-media';

export const NOBODY_TO_ADD = 'No one can be added right now. A Dispatcher can join when its computer is paired, has group voice calls turned on and has voice set up.';
export const CANDIDATES_FAILED = "Couldn't check who can join. Try again.";
/** Why a new leg couldn't be set up in this window. Nothing was sent to anyone. */
export const ADD_SETUP_FAILED: Record<GroupLegSetupFailure, string> = {
  microphone: "The microphone couldn't start, so no one was added. Your call goes on.",
  data_channel: "This window couldn't open the voice data channel, so no one was added. Your call goes on.",
  connection: "The voice connection couldn't be set up, so no one was added. Your call goes on.",
};
/** Main answered an Add without saying which leg is this call, so everything was ended. */
export const ADD_UNSAFE_ENDED = "Adding them didn't work, so the call was ended.";
/** The call dropped while someone was being added to it. */
export const ADD_CALL_LOST = 'Your call dropped while they were being added, so it was ended.';
export const CALL_NOT_UPDATING = "The call's status isn't updating.";

const REFUSED: Record<GroupCallErrorCode, string> = {
  off: 'Group voice calls are turned off in Experimental settings.',
  busy: 'Voice is busy with something else. Try again in a moment.',
  too_many: 'A group call has at most two Dispatchers.',
  unknown_host: "That Dispatcher can't join right now. Check that its computer is on and paired, with group voice calls turned on and voice set up.",
  no_consent: 'Confirm again before adding them.',
  consent_changed: 'Its voice settings changed. Pick it again to see where your audio would go.',
  bad_media: "The voice connection couldn't be set up. Try again.",
  not_active: 'That Dispatcher is not in this call.',
  not_paused: 'That Dispatcher is already connected.',
  not_owner: 'This call belongs to another window.',
  failed: "That didn't work. Your call goes on.",
  host_offline: 'That computer is offline.',
  group_calls_off: 'Group voice calls are turned off on that computer.',
  voice_calls_off: 'Voice calls from paired devices are turned off on that computer.',
  voice_not_configured: "Voice isn't set up on that computer.",
  provider_needs_data_channel: "That computer's voice provider can't join a group call yet.",
  host_outdated: 'That computer needs a newer version of Clubhouse.',
  not_upgradable: "This call can't take another Dispatcher.",
};

/**
 * A refusal in plain words. `not_upgradable` covers different things to do about
 * it, so main's own fixed text is shown for it when given; no other message is.
 */
export function refusalWords(code: GroupCallErrorCode, message?: string): string {
  if (code === 'not_upgradable' && message) return message;
  return REFUSED[code] ?? REFUSED.failed;
}

/** Why a listed computer can't be added. */
export const UNAVAILABLE_WORDS: Record<Exclude<GroupCallUnavailableReason, 'already_in_call'>, string> = {
  host_offline: 'Offline',
  not_paired: 'Not paired',
  group_calls_off: 'Group voice calls are off there',
  voice_calls_off: 'Voice calls from paired devices are off there',
  voice_not_configured: "Voice isn't set up there",
  provider_needs_data_channel: "Its voice provider can't join a group call yet",
  host_outdated: 'Needs a newer Clubhouse there',
  not_allowed: "Can't be added",
  busy: 'Busy with another call',
};

export const STATUS_WORDS: Record<GroupParticipantStatus, string> = {
  connecting: 'Connecting',
  // Both hear the person; which one answers next is shown beside this.
  listening: 'Listening',
  waiting: 'Listening',
  speaking: 'Speaking',
  muted: 'Muted, still hears you',
  paused: 'Connection lost',
  left: 'Left the call',
  ended: 'Left the call',
};

/** Shown beside whoever main would have answer next (the snapshot's addressedId). */
export const ANSWERS_NEXT = 'answers next';
/** "Keep asking" (#5640 Q7): the person keeps this Dispatcher as who answers, every exchange. */
export const KEEP_ASKING = 'Keep asking';
/** Said with a kept Dispatcher's status. */
export const ANSWERS_EACH_TIME = 'answers each time';
/** Ends "Keep asking": who answers follows names and topics again. */
export const BACK_TO_AUTO = 'Back to auto';
/** Phase 3 (#5640): the Dispatchers hear each other on this call, as the person confirmed. Same words as the phone. */
export const HEAR_EACH_OTHER = 'Hear each other';

export const joinedWords = (name: string) => `${name} joined`;
export const leftWords = (name: string) => `${name} left`;
/** Backed out of, but main would not end it. */
export const stillOnWords = (name: string) => `${name} is still on the call. Use Remove to end it.`;
export const lostWords = (name: string) => `${name} left. The connection was lost.`;
export const couldNotJoinWords = (name: string) => `${name} couldn't join. The call goes on without them.`;

/** Why the group call ended, when the person didn't hang up. */
export const GROUP_ENDED_WORDS: Record<GroupCallEndReason, string | null> = {
  stopped: null,
  cap: 'The call reached its time limit.',
  backend: 'The call ended.',
  // Main gives this reason for the Dispatcher stopping too.
  turned_off: 'The call ended because voice, group calls or the Dispatcher was turned off.',
  failed: 'The call lost its connection.',
  idle: 'The call ended after a quiet spell.',
};
