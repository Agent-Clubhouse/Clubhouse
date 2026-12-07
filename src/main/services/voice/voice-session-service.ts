/**
 * Starts and stops the one voice session with the Dispatcher.
 *
 * The caller (the renderer, through IPC) gives only its WebRTC offer SDP.
 * Where the session connects, with which key, and every other dependency are
 * fixed here in main: nothing the caller sends can choose an endpoint, a
 * fetch, a socket or a credential. startVoiceSession takes the offer alone, so
 * an IPC handler has nothing else to pass on.
 *
 * Voice won't start unless the Dispatcher is on and its chat agent is
 * running, since everything voice does goes through that chat.
 */
import { VOICE_STANDBY_AFTER_S, type VoiceEndReason, type VoiceSessionEnded, type VoiceUsageToday } from '../../../shared/voice';
import { appLog } from '../log-service';
import { isVoiceEnabled } from './voice-credentials';
import { createLiveSession, type LiveSession } from './live-session';
import { createDispatcherPort } from './dispatcher-port';
import { VoiceDispatcherBridge } from './dispatcher-bridge';
import { VoiceUsageMeter, readVoiceUsageToday, type VoiceUsageDeps } from './usage';
import { isVoiceDisclosureAccepted } from './disclosure';

const NS = 'voice:bridge';

/**
 * What the voice model is told. It talks; the Dispatcher decides and acts.
 * It must never act as if it can approve anything.
 */
export const VOICE_INSTRUCTIONS = [
  'You are the voice of the Clubhouse Dispatcher, which runs coding agents for the person you are talking with.',
  'For anything about their projects, agents or work, delegate to the client: the Dispatcher answers, and you speak its answer briefly.',
  'You cannot approve, allow, deny, grant or answer anything Clubhouse asks the person. If they ask you to, say it needs them in Clubhouse.',
  'That includes a question an agent or helper asked: never pass on an answer to one. Say it needs them in Clubhouse.',
  'Never pass on a slash command; those are typed.',
  'Keep replies short and plain. Never read out code, file paths or option lists.',
].join(' ');

export type VoiceServiceErrorCode = 'dispatcher_off' | 'busy' | 'cancelled' | 'disclosure';

export class VoiceServiceError extends Error {
  constructor(readonly code: VoiceServiceErrorCode, message: string) {
    super(message);
    this.name = 'VoiceServiceError';
  }
}

interface Active {
  session: LiveSession;
  bridge: VoiceDispatcherBridge;
  meter: VoiceUsageMeter;
  /** Set once, by whichever end comes first. */
  ended: boolean;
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

/** Start voice from the renderer's offer. Only the offer is taken from the caller. */
export async function startVoiceSession(offerSdp: unknown): Promise<VoiceStarted> {
  if (active || starting) throw new VoiceServiceError('busy', 'Voice is already on.');
  const port = createDispatcherPort();
  if (!port.available()) throw new VoiceServiceError('dispatcher_off', 'Turn on the Dispatcher to talk with it.');
  if (!isVoiceDisclosureAccepted()) throw new VoiceServiceError('disclosure', 'Read and accept how voice works before starting it.');
  starting = true;
  cancelStart = false;
  try {
    // No deps: the OpenAI endpoint, fetch, socket and key resolution are main's own.
    const session = await createLiveSession(offerSdp, { instructions: VOICE_INSTRUCTIONS, idleTimeoutS: VOICE_STANDBY_AFTER_S });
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
    const bridge = new VoiceDispatcherBridge(session, port);
    const current: Active = { session, bridge, meter, ended: false };
    active = current;
    session.onEvent((event) => {
      if (event.type === 'session.paused') meter.setMode('standby');
      else if (event.type === 'session.resumed') meter.setMode('active');
    });
    session.onClosed((closed) => {
      appLog(NS, 'info', 'Voice session ended', { meta: { reason: closed.reason, seconds: closed.seconds } });
      ended(current, closed.reason);
    });
    // It can close between attach and here (OpenAI ending it, or the socket dropping): don't answer ok for an ended call.
    if (session.status === 'closed') ended(current, 'connection_lost');
    if (current.ended) {
      await current.bridge.stop();
      await session.close();
      throw new VoiceServiceError('cancelled', 'Voice ended while it started.');
    }
    return { sessionId: session.id, answerSdp: session.answerSdp };
  } finally {
    starting = false;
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
  ended(current, reason);
  await current.bridge.stop();
  await current.session.close();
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

