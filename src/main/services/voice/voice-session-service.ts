/**
 * Starts and stops the one voice session with the Dispatcher.
 *
 * The caller (the renderer, through IPC) gives only its media offer. Which
 * backend speaks, where it connects, with which key, and every other
 * dependency are fixed here in main: nothing the caller sends can choose an
 * endpoint, a fetch, a socket or a credential. startVoiceSession takes the
 * offer alone, so an IPC handler has nothing else to pass on.
 *
 * The service knows the backend only as a VoiceBackend (backend.ts): GPT-Live
 * today, any other that implements it later.
 *
 * Voice won't start unless the Dispatcher is on and its chat agent is
 * running, since everything voice does goes through that chat.
 */
import type { VoiceBackendInfo, VoiceEndReason, VoiceMediaOffer, VoiceModeChanged, VoiceSessionEnded, VoiceUsageToday } from '../../../shared/voice';
import { appLog } from '../log-service';
import { isVoiceEnabled } from './voice-credentials';
import type { VoiceBackend, VoiceBackendSession } from './backend';
import { selectedVoice, selectedVoiceBackend } from './voice-backends';
import { createDispatcherPort } from './dispatcher-port';
import { VoiceDispatcherBridge } from './dispatcher-bridge';
import { ConsentArbiter } from './consent-arbiter';
import { VoiceUsageMeter, readVoiceUsageToday, type VoiceUsageDeps } from './usage';
import { isVoiceDisclosureAccepted } from './disclosure';
import { stopVoiceSample } from './voice-preview';
import { CALL_GREETING_INSTRUCTION } from './voice-greeting';
import { reserveVoiceCall } from './voice-reservation';
import { followCall } from './voice-call-log';
import { END_CALL_INSTRUCTION, VoiceEndCall } from './voice-end-call';
import { requestVoiceCallContext } from './voice-call-context';

const NS = 'voice:bridge';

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
 */
export function voiceInstructions(info: VoiceBackendInfo, dispatcherName = ''): string {
  const cleaned = dispatcherName.replace(/\s+/g, ' ').trim().slice(0, 64);
  const name = THIRD_PERSON_WORDS.test(cleaned) ? '' : cleaned;
  return [
    name
      ? `You are ${name}. You run coding agents in Clubhouse for the person you are talking with, and you are speaking with them by voice.`
      : 'You run coding agents in Clubhouse for the person you are talking with, and you are speaking with them by voice.',
    name
      ? `If they ask who you are, say you are ${name}, and you run their coding agents in Clubhouse.`
      : 'If they ask who you are, say you run their coding agents in Clubhouse.',
    'Answer greetings and small talk directly. Delegate everything else: status, any project (this one or another), agents and helpers, work items, routing or starting work, adding a project or an agent, and anything that needs tools, files, memory or Clubhouse. When unsure, delegate.',
    info.delegationInstruction,
    'You do that work yourself, through delegation: your tools, memory and Clubhouse connections are reached only that way. Never claim a result, a status or a fact about their work that a delegation did not give you.',
    'While it runs, say only "Checking." or "Hold on."',
    'Speak every answer as yourself, in the first person ("I\'ll start that.", "I need your approval in Clubhouse."), even when what comes back names you or speaks of you in the third person.',
    'You cannot approve anything yourself. Clubhouse permissions, connections, deleting agents, access changes and other tap-only requests need a tap on the call screen\'s approval card or in Needs you. Never invite a spoken yes for those.',
    'Clubhouse may ask them itself whether to allow something, and it hears their own answer. Never answer for them. Say an approval succeeded only when Clubhouse confirms it.',
    'When Clubhouse gives you a question that ends "Should I allow it?", read it out word for word, exactly as given, then stop and wait. That overrides the first-person rule and the rule against reading out code or paths: keep its names, command and file path exactly as written.',
    'Only when Clubhouse explicitly says a spoken yes works may you say so. Its microphone approval gate handles that answer; never claim you approved it unless Clubhouse confirms it.',
    'Read waiting questions, approval notices and updates supplied by Clubhouse before continuing. If updates must wait for a delegation, say honestly that they are waiting for the next turn; never claim an update was spoken just because it appeared in chat.',
    'That includes a question an agent or helper asked: never pass on an answer to one. Say it needs them in Clubhouse.',
    'Never pass on a slash command; those are typed.',
    'Keep replies short and plain. Never read out code, file paths or option lists.',
    // GPT-Live has no backchannel, VAD or turn-detection setting ("GPT-Live decides
    // when to speak"); its live-prompting guide
    // (https://developers.openai.com/api/docs/guides/live-prompting, read 2026-12-07)
    // tunes backchannels and acknowledgments by prompt only. This is its "None"
    // option, then the words people heard it say aloud, named outright.
    'Backchannel policy: Do not produce any backchannel interjections while the user is speaking.',
    'While the person is talking or pausing, stay silent: never say "mm-hmm", "uh-huh", "okay", "ok", "right", "got it", "yeah" or similar. Speak only once they have finished.',
    'Avoid repeated acknowledgments.',
    'Keep listening while the person pauses to think. Never interrupt the person, including with acknowledgments or backchannels. Wait until they have clearly finished before speaking.',
    END_CALL_INSTRUCTION,
    CALL_GREETING_INSTRUCTION,
  ].join(' ');
}

/** Set only by tests; otherwise the build's selected backend. */
let backendOverride: VoiceBackend | undefined;

/** For tests: the backend sessions are made with. Without one, the build's own. */
export function _setVoiceBackendForTesting(next?: VoiceBackend): void {
  backendOverride = next;
}

export type VoiceServiceErrorCode = 'dispatcher_off' | 'busy' | 'cancelled' | 'disclosure';

export class VoiceServiceError extends Error {
  constructor(readonly code: VoiceServiceErrorCode, message: string) {
    super(message);
    this.name = 'VoiceServiceError';
  }
}

interface Active {
  session: VoiceBackendSession;
  bridge: VoiceDispatcherBridge;
  /** Voice approvals for this call: listens to the person's microphone transcript only. */
  consent: ConsentArbiter;
  meter: VoiceUsageMeter;
  /** Keeps the call's transcript as Dispatcher memory when it ends (voice-call-log.ts). */
  callLog: ReturnType<typeof followCall>;
  /** Set once, by whichever end comes first. */
  ended: boolean;
  release: () => void;
  stopping?: boolean;
}

let active: Active | null = null;
let starting = false;
/** Stop came while a session was starting: it ends as soon as it exists. */
let cancelStart = false;
let cancelContext: (() => void) | undefined;
const endedListeners = new Set<(ended: VoiceSessionEnded) => void>();

/** Told once per session when it ends, however it ends. */
export function onVoiceSessionEnded(listener: (ended: VoiceSessionEnded) => void): () => void {
  endedListeners.add(listener);
  return () => { endedListeners.delete(listener); };
}

const modeListeners = new Set<(changed: VoiceModeChanged) => void>();

/** Told when the live session moves between active and standby, until it ends. Display only. */
export function onVoiceSessionMode(listener: (changed: VoiceModeChanged) => void): () => void {
  modeListeners.add(listener);
  return () => { modeListeners.delete(listener); };
}

let usageDeps: VoiceUsageDeps = {};
/** For tests: the meter's clocks, timers and store. */
export function _setVoiceUsageDepsForTesting(deps: VoiceUsageDeps): void {
  usageDeps = deps;
}

/** Today's voice use on this computer, including a call in progress. For display only. */
export function getVoiceUsageToday(): VoiceUsageToday {
  return active ? active.meter.today() : readVoiceUsageToday(usageDeps);
}

function ended(current: Active, reason: VoiceEndReason): void {
  if (current.ended) return;
  current.ended = true;
  current.callLog.setUnspokenUpdates(current.bridge.pendingUpdates);
  current.consent.stop();
  current.meter.stop();
  // Stored in the background: the end never waits for the log or its summary.
  current.callLog.onEnded(reason);
  if (active === current) active = null;
  if (!current.stopping && !starting) current.release();
  for (const listener of endedListeners) {
    try { listener({ sessionId: current.session.id, reason }); } catch (err) {
      // telemetry-exempt: a listener's failure is logged by kind; the others still hear of the end.
      appLog(NS, 'warn', 'Voice ended listener failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
  }
}

export interface VoiceStarted {
  sessionId: string;
  answerSdp: string;
}

/**
 * Start voice from the renderer's media offer. Only the offer is taken from
 * the caller; the backend checks its shape before using any of it.
 */
export async function startVoiceSession(media: unknown): Promise<VoiceStarted> {
  if (active || starting) throw new VoiceServiceError('busy', 'Voice is already on.');
  const port = createDispatcherPort();
  if (!port.available()) throw new VoiceServiceError('dispatcher_off', 'Turn on the Dispatcher to talk with it.');
  if (!isVoiceDisclosureAccepted()) throw new VoiceServiceError('disclosure', 'Read and accept how voice works before starting it.');
  const release = reserveVoiceCall();
  if (!release) throw new VoiceServiceError('busy', 'Voice is already on.');
  starting = true;
  cancelStart = false;
  try {
    const backend = backendOverride ?? selectedVoiceBackend();
    // A call ends any voice test first: never two billed sessions at once.
    await stopVoiceSample();
    if (cancelStart) throw new VoiceServiceError('cancelled', 'Voice was stopped while it started.');
    const context = requestVoiceCallContext(port);
    cancelContext = context.cancel;
    const background = await context.background;
    cancelContext = undefined;
    if (cancelStart) throw new VoiceServiceError('cancelled', 'Voice was stopped while it started.');
    // Nothing but the offer from the caller: the backend's endpoint, transport and key resolution are main's own.
    const session = await backend.create(media as VoiceMediaOffer, {
      instructions: voiceInstructions(backend.info, port.displayName()) + background,
      idleTimeoutS: backend.info.standbyAfterS,
      voice: selectedVoice(backend.info),
    });
    // Billing starts when the session is created, so the meter does too. A call
    // left in standby ends the way Stop does, with its own reason.
    const meter = new VoiceUsageMeter(() => { void stopVoiceSession('idle', session.id); }, usageDeps);
    meter.start();
    try {
      if (cancelStart) throw new VoiceServiceError('cancelled', 'Voice was stopped while it started.');
      await session.attach();
      if (cancelStart) throw new VoiceServiceError('cancelled', 'Voice was stopped while it started.');
    } catch (err) {
      // telemetry-exempt: attach already logged its scrubbed detail; the session is ended and the error passed on.
      await session.close();
      meter.stop();
      throw err;
    }
    const callLog = followCall(session.id);
    // The bridge learns what the backend can do from its descriptor, never by probing the session.
    // Hanging up by voice ends through stopVoiceSession, like the red button. It gets no port: it can't send or answer anything.
    const endCall: VoiceEndCall = new VoiceEndCall(session, {
      pendingRequests: (): number => bridge.pending.length,
      waitingOnPerson: () => port.waitingOnPerson() !== null,
      end: () => { void stopVoiceSession('stopped', session.id); },
    });
    const consent = new ConsentArbiter(session);
    const bridge: VoiceDispatcherBridge = new VoiceDispatcherBridge(session, port, {
      supportsAnnounce: backend.info.supportsAnnounce,
      supportsCancelSpeech: backend.info.supportsCancelSpeech,
      endCall: (id: string, request: string): boolean => endCall.delegated(id, request),
      call: { callId: session.id, startedAt: callLog.startedAt },
      consent,
      consentDelivery: consent,
      onPendingUpdates: callLog.setUnspokenUpdates,
    });
    const current: Active = { session, bridge, consent, meter, callLog, ended: false, release };
    active = current;
    session.onEvent(current.callLog.onEvent);
    session.onEvent((event) => {
      if (event.type !== 'mode') return;
      meter.setMode(event.mode);
      // The owner window hears the mode for its overlay; never once the session has ended.
      if (!current.ended) for (const listener of modeListeners) {
        try { listener({ sessionId: session.id, mode: event.mode }); } catch { /* telemetry-exempt: display only; the call goes on. */ }
      }
    });
    session.onClosed((closed) => {
      appLog(NS, 'info', 'Voice session ended', { meta: { reason: closed.reason, seconds: closed.seconds } });
      ended(current, closed.reason);
    });
    // It can close between attach and here (the provider ending it, or the connection dropping): don't answer ok for an ended call.
    if (session.isClosed) ended(current, 'connection_lost');
    if (current.ended) {
      await current.bridge.stop();
      await session.close();
      throw new VoiceServiceError('cancelled', 'Voice ended while it started.');
    }
    return { sessionId: session.id, answerSdp: session.answerSdp };
  } finally {
    cancelContext?.();
    cancelContext = undefined;
    starting = false;
    if (!active) release();
  }
}

/**
 * End voice, if it is on (or only the given session, when an id is passed).
 * What was said and heard but not yet noted goes into the chat.
 */
export async function stopVoiceSession(reason: VoiceEndReason = 'stopped', sessionId?: string): Promise<void> {
  const current = active;
  if (!current) {
    // The renderer has no session id before start returns, so only a plain stop can cancel a start.
    if (starting && sessionId === undefined) {
      cancelStart = true;
      cancelContext?.();
    }
    return;
  }
  if (sessionId !== undefined && current.session.id !== sessionId) return;
  current.stopping = true;
  ended(current, reason);
  try {
    await current.bridge.stop();
    await current.session.close();
  } finally {
    current.release();
  }
}

/** After settings are saved: voice ends if its flag or the Dispatcher was turned off. */
export async function onVoiceSettingsChanged(): Promise<void> {
  if (!active && !starting) return;
  // While starting, this cancels the start; the session it makes is closed at once.
  if (!isVoiceEnabled() || !createDispatcherPort().available()) await stopVoiceSession('turned_off');
}

export function isVoiceSessionActive(): boolean {
  return active !== null;
}

