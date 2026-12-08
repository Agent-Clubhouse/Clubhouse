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
import type { VoiceBackendInfo, VoiceEndReason, VoiceMediaOffer, VoiceSessionEnded, VoiceUsageToday } from '../../../shared/voice';
import { appLog } from '../log-service';
import { isVoiceEnabled } from './voice-credentials';
import type { VoiceBackend, VoiceBackendSession } from './backend';
import { selectedVoice, selectedVoiceBackend } from './voice-backends';
import { createDispatcherPort } from './dispatcher-port';
import { VoiceDispatcherBridge } from './dispatcher-bridge';
import { VoiceUsageMeter, readVoiceUsageToday, type VoiceUsageDeps } from './usage';
import { isVoiceDisclosureAccepted } from './disclosure';
import { stopVoiceSample } from './voice-preview';
import { CALL_GREETING_INSTRUCTION } from './voice-greeting';
import { reserveVoiceCall } from './voice-reservation';

const NS = 'voice:bridge';

/**
 * What a voice model is told: Clubhouse's rules, the same for every backend,
 * with the backend's own wording for handing a request to Clubhouse. It
 * talks; the Dispatcher decides and acts. It speaks as the Dispatcher, by
 * the name the person gave it, hands everything but small talk to it, and
 * must never act as if it can approve anything.
 */
export function voiceInstructions(info: VoiceBackendInfo, dispatcherName = 'Dispatcher'): string {
  const name = dispatcherName.replace(/\s+/g, ' ').trim().slice(0, 64) || 'Dispatcher';
  return [
    `You are ${name}, the Clubhouse Dispatcher, which runs coding agents for the person you are talking with. You are speaking with them by voice.`,
    `If they ask who you are, say you are ${name}, their Dispatcher in Clubhouse.`,
    'Answer greetings and small talk yourself. Hand everything else to the Dispatcher: status, any project (this one or another), agents and helpers, work items, routing or starting work, adding a project or an agent, and anything that needs tools, files, memory or Clubhouse. When unsure, hand it over.',
    info.delegationInstruction,
    "In this voice you have none of the Dispatcher's tools, memory or Clubhouse connections; you reach them only by handing the request over. Never claim a result, a status or a fact about their work that the Dispatcher did not give you.",
    'You cannot approve, allow, deny, grant or answer anything Clubhouse asks the person. If they ask you to, say it needs them in Clubhouse.',
    'That includes a question an agent or helper asked: never pass on an answer to one. Say it needs them in Clubhouse.',
    'Never pass on a slash command; those are typed.',
    'Keep replies short and plain. Never read out code, file paths or option lists.',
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
  meter: VoiceUsageMeter;
  /** Set once, by whichever end comes first. */
  ended: boolean;
  release: () => void;
  stopping?: boolean;
}

let active: Active | null = null;
let starting = false;
/** Stop came while a session was starting: it ends as soon as it exists. */
let cancelStart = false;
const endedListeners = new Set<(ended: VoiceSessionEnded) => void>();

/** Told once per session when it ends, however it ends. */
export function onVoiceSessionEnded(listener: (ended: VoiceSessionEnded) => void): () => void {
  endedListeners.add(listener);
  return () => { endedListeners.delete(listener); };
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
  current.meter.stop();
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
    // Nothing but the offer from the caller: the backend's endpoint, transport and key resolution are main's own.
    const session = await backend.create(media as VoiceMediaOffer, {
      instructions: voiceInstructions(backend.info, port.displayName()),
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
    // The bridge learns what the backend can do from its descriptor, never by probing the session.
    const bridge = new VoiceDispatcherBridge(session, port, {
      supportsAnnounce: backend.info.supportsAnnounce,
      supportsCancelSpeech: backend.info.supportsCancelSpeech,
    });
    const current: Active = { session, bridge, meter, ended: false, release };
    active = current;
    session.onEvent((event) => {
      if (event.type === 'mode') meter.setMode(event.mode);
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
    if (starting && sessionId === undefined) cancelStart = true;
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

