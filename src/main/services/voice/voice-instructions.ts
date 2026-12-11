/**
 * What a voice model is told, the same for every backend and every front end (a desktop call or a
 * paired device's). Kept apart from the session service so the phone broker can use it without
 * importing the desktop call (and its consent arbiter).
 */
import type { VoiceBackendInfo } from '../../../shared/voice';
import { CALL_GREETING_INSTRUCTION } from './voice-greeting';
import { DELEGATION_SCOPE, END_CALL_INSTRUCTION, LOCAL_ANSWER_RULE } from './voice-delegation';

/** With Spoken approvals on: Clubhouse may ask, read back word for word, and hear the person's own yes. */
const SPOKEN_APPROVAL_RULES = [
  'Clubhouse may ask them itself whether to allow something, and it hears their own answer. Never answer for them. Say an approval succeeded only when Clubhouse confirms it.',
  'When Clubhouse gives you a question that ends "Should I allow it?", read it out word for word, exactly as given, then stop and wait. That overrides the first-person rule and the rule against reading out code or paths: keep its names, command and file path exactly as written.',
  'Only when Clubhouse explicitly says a spoken yes works may you say so. Its microphone approval gate handles that answer; never claim you approved it unless Clubhouse confirms it.',
];

/** With Spoken approvals off (the default): every approval waits for a tap. */
const TAP_ONLY_APPROVAL_RULES = [
  'Every approval, including a tool or command permission, needs a tap on the call screen\'s approval card or in Needs you. A spoken yes never answers one, so never invite one. Say an approval succeeded only when Clubhouse confirms it.',
];

/** Words that would make the voice speak of itself in the third person. No model-facing string has them. */
export const THIRD_PERSON_WORDS = /\bdispatcher\b|\bcontroller\b/i;

/**
 * What a voice model is told: Clubhouse's rules, the same for every backend,
 * with the backend's own wording for delegating. The voice is the person's
 * Dispatcher and always speaks in the first person. No model-facing string
 * names the role ("Dispatcher") or its controller, since that primes the
 * model to speak of it as someone else: only the person's own name for it is
 * used, and a name that is the role's default, or has the role's word in
 * it, is left out. It delegates everything but small talk and must never act
 * as if it can approve anything.
 *
 * A group call leg (#5189) passes greeting and hangUp false: it says only its
 * name on its first turn (group-instructions.ts), and can't end the call.
 *
 * spokenApprovals is true only for a desktop call that has a consent arbiter
 * (Spoken approvals on, and a backend that supports it). Otherwise every
 * approval is tap-only and the voice is told so.
 */
export function voiceInstructions(
  info: VoiceBackendInfo,
  dispatcherName = '',
  options: { greeting?: boolean; hangUp?: boolean; spokenApprovals?: boolean } = {},
): string {
  const cleaned = dispatcherName.replace(/\s+/g, ' ').trim().slice(0, 64);
  const name = THIRD_PERSON_WORDS.test(cleaned) ? '' : cleaned;
  return [
    name
      ? `You are ${name}. You run coding agents in Clubhouse for the person you are talking with, and you are speaking with them by voice.`
      : 'You run coding agents in Clubhouse for the person you are talking with, and you are speaking with them by voice.',
    // GPT-Live's prompt guide, "None" backchannel policy (read 2026-12-08):
    // https://developers.openai.com/api/docs/guides/live-prompting#backchannels
    // Create has no backchannel/eagerness control; wake_policy.vad_threshold
    // only wakes inference and is independent of active turn detection.
    // https://developers.openai.com/api/reference/resources/live/methods/create
    // Updates only change delegation/triggers; frontend instructions are immutable.
    // https://developers.openai.com/api/reference/resources/live/sideband-websocket
    'Backchannel policy: Do not produce any backchannel interjections while the user is speaking. Backchanneling is entirely disallowed—stay silent until it is your turn to respond.',
    'While the person is talking or pausing, stay silent: never say "mm-hmm", "uh-huh", "okay", "ok", "right", "got it", "yeah" or similar. Speak only once they have finished.',
    'Avoid repeated acknowledgments.',
    'Keep listening while the person pauses to think. Never interrupt the person, including with acknowledgments or backchannels. Wait until they have clearly finished before speaking.',
    name
      ? `If they ask who you are, say you are ${name}, and you run their coding agents in Clubhouse.`
      : 'If they ask who you are, say you run their coding agents in Clubhouse.',
    DELEGATION_SCOPE,
    LOCAL_ANSWER_RULE,
    info.delegationInstruction,
    'You do that work yourself, through delegation: your tools, memory and Clubhouse connections are reached only that way. Never claim a result, a status or a fact about their work that a delegation did not give you.',
    'While it runs, say only "Checking." or "Hold on."',
    'Speak every answer as yourself, in the first person ("I\'ll start that.", "I need your approval in Clubhouse."), even when what comes back names you or speaks of you in the third person.',
    'You cannot approve anything yourself. Clubhouse permissions, connections, deleting agents, access changes and other tap-only requests need a tap on the call screen\'s approval card or in Needs you. Never invite a spoken yes for those.',
    ...(options.spokenApprovals === true ? SPOKEN_APPROVAL_RULES : TAP_ONLY_APPROVAL_RULES),
    'Read waiting questions, approval notices and updates supplied by Clubhouse before continuing. If updates must wait for a delegation, say honestly that they are waiting for the next turn; never claim an update was spoken just because it appeared in chat.',
    'That includes a question an agent or helper asked: never pass on an answer to one. Say it needs them in Clubhouse.',
    'Never pass on a slash command; those are typed.',
    'Keep replies short and plain. Never read out code, file paths or option lists.',
    // A group call is ended on screen only: no leg hangs it up by voice.
    ...(options.hangUp === false ? [] : [END_CALL_INSTRUCTION]),
    ...(options.greeting === false ? [] : [CALL_GREETING_INSTRUCTION]),
  ].join(' ');
}
