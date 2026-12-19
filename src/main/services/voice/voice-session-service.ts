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
import {
  AZURE_VOICE_LIVE_PROVIDER_ID,
  VOICE_STANDBY_END_MINUTES,
  resolveVoicePricingMode,
  spokenApprovalsFor,
  type VoiceEndReason, type VoiceMediaOffer, type VoiceModeChanged, type VoiceSessionEnded, type VoiceSessionEnding, type VoiceUsageToday,
} from '../../../shared/voice';
import { appLog } from '../log-service';
import { isVoiceAzureEnabled, isVoiceEnabled } from './voice-credentials';
import type { VoiceBackend, VoiceBackendSession } from './backend';
import { disclosureContextForBackend, selectedVoice, selectedVoiceBackend } from './voice-backends';
import { createDispatcherPort } from './dispatcher-port';
import { VoiceDispatcherBridge } from './dispatcher-bridge';
import { ConsentArbiter } from './consent-arbiter';
import { getSettings as getExperimentalSettings } from '../experimental-settings';
import { VoiceUsageMeter, readVoiceUsageToday, type VoiceUsageDeps } from './usage';
import { VoiceQuietActivity } from './quiet-activity';
import { isVoiceDisclosureAccepted, sameVoiceDisclosureContext, type VoiceDisclosureContext } from './disclosure';
import { stopVoiceSample } from './voice-preview';
import { reserveVoiceCall } from './voice-reservation';
import { followCall, liveTranscriptTurns } from './voice-call-log';
import { VoiceEndCall } from './voice-end-call';
import { requestVoiceCallContext } from './voice-call-context';
import { isOtherVoiceBusy, notifyVoiceBusyChanged, setDesktopVoiceBusy } from './voice-busy';
import { notifyVoiceSessionHandedOver, registerVoiceHandover, type VoiceSessionHandover } from './voice-handover';
export { THIRD_PERSON_WORDS, voiceInstructions } from './voice-instructions';
export { isVoiceSessionBusy, setOtherVoiceBusy } from './voice-busy';
import { voiceInstructions } from './voice-instructions';
import { triggerCallGreeting } from './voice-greeting';

const NS = 'voice:bridge';

/**
 * D2(a): include Dispatcher call context on Azure calls just like GPT-Live,
 * covered by Azure's provider-specific disclosure. Flip to false (+ tests)
 * to omit Dispatcher call context on Azure calls.
 */
const SEND_DISPATCHER_CALL_CONTEXT_TO_AZURE = true;

/** Set only by tests; otherwise the build's selected backend. */
let backendOverride: VoiceBackend | undefined;

/** For tests: the backend sessions are made with. Without one, the build's own. */
export function _setVoiceBackendForTesting(next?: VoiceBackend): void {
  backendOverride = next;
}

export type VoiceServiceErrorCode = 'off' | 'dispatcher_off' | 'busy' | 'cancelled' | 'disclosure';

export class VoiceServiceError extends Error {
  constructor(readonly code: VoiceServiceErrorCode, message: string) {
    super(message);
    this.name = 'VoiceServiceError';
  }
}

interface Active {
  providerId: string;
  /** The Dispatcher's call background this call was started with ('' when none). A group call that adopts it keeps it. */
  background: string;
  session: VoiceBackendSession;
  bridge: VoiceDispatcherBridge;
  endCall: VoiceEndCall;
  /** Voice approvals for this call when the backend allows them (off for Azure). */
  consent?: ConsentArbiter;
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
let startingProviderId: string | null = null;
// The phone broker reads this through voice-busy.ts, so it never imports this module (or the consent arbiter).
setDesktopVoiceBusy(() => active !== null || starting);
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

const endingListeners = new Set<(ending: VoiceSessionEnding) => void>();

/** Told when a voice-initiated hang-up begins its goodbye and awaits playback drain. */
export function onVoiceSessionEnding(listener: (ending: VoiceSessionEnding) => void): () => void {
  endingListeners.add(listener);
  return () => { endingListeners.delete(listener); };
}

/** Called by the owning window once goodbye playback has drained on the live session. */
export function notifyVoicePlaybackDrained(sessionId: string): void {
  if (!active || active.ended || active.session.id !== sessionId) return;
  active.endCall.playbackDrained();
}

let usageDeps: VoiceUsageDeps = {};
/** For tests: the meter's clocks, timers and store. */
export function _setVoiceUsageDepsForTesting(deps: VoiceUsageDeps): void {
  usageDeps = deps;
}

/** Today's voice use on this computer for the active/selected provider. For display only. */
export function getVoiceUsageToday(): VoiceUsageToday {
  if (active) return active.meter.today();
  try {
    const info = (backendOverride ?? selectedVoiceBackend()).info;
    const mode = resolveVoicePricingMode(info);
    if (!backendOverride || info.id === AZURE_VOICE_LIVE_PROVIDER_ID || mode !== 'per-minute') {
      return readVoiceUsageToday({
        ...usageDeps,
        providerId: info.id,
        pricingMode: mode,
        activePerMin: info.activePerMin,
        standbyPerMin: info.standbyPerMin,
      });
    }
  } catch {
    // telemetry-exempt: test mocks without a backend fall back to default usage read.
  }
  return readVoiceUsageToday(usageDeps);
}

function ended(current: Active, reason: VoiceEndReason | 'group', options: { silent?: boolean } = {}): void {
  if (current.ended) return;
  current.ended = true;
  current.callLog.setUnspokenUpdates(current.bridge.pendingUpdates);
  current.callLog.setHandoffContext?.(current.bridge.handoffContext);
  current.bridge.detachVoiceSink?.();
  current.endCall.stop();
  current.consent?.stop();
  current.meter.stop();
  // Stored in the background: the end never waits for the log or its summary.
  current.callLog.onEnded(reason);
  if (active === current) active = null;
  if (!current.stopping && !starting) current.release();
  notifyVoiceBusyChanged();
  // Handed over to a group call: the session goes on there, so nobody is told it ended.
  if (options.silent || reason === 'group') return;
  tellEnded(current.session.id, reason);
}

function tellEnded(sessionId: string, reason: VoiceEndReason): void {
  for (const listener of endedListeners) {
    try { listener({ sessionId, reason }); } catch (err) {
      // telemetry-exempt: a listener's failure is logged by kind; the others still hear of the end.
      appLog(NS, 'warn', 'Voice ended listener failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
  }
}

export interface VoiceStarted {
  sessionId: string;
  answerSdp: string;
}

function contextFor(backend: VoiceBackend): VoiceDisclosureContext | undefined {
  return typeof disclosureContextForBackend === 'function' ? disclosureContextForBackend(backend.info) : undefined;
}

function providerFlagEnabled(providerId: string): boolean {
  if (!isVoiceEnabled()) return false;
  if (providerId === AZURE_VOICE_LIVE_PROVIDER_ID) {
    return typeof isVoiceAzureEnabled === 'function' ? isVoiceAzureEnabled() : false;
  }
  return true;
}

/**
 * Revalidate frozen consent and provider selection across async boundaries.
 * Changing the provider, endpoint, or notice while a start is in flight must
 * never start a new provider on old consent or complete on invalidated consent.
 */
function assertConsentStillValid(frozenBackend: VoiceBackend, frozenContext: VoiceDisclosureContext | undefined): void {
  if (!backendOverride && !providerFlagEnabled(frozenBackend.info.id)) {
    throw new VoiceServiceError('off', 'Voice is turned off in Dispatcher settings.');
  }
  if (!isVoiceDisclosureAccepted(frozenContext)) {
    throw new VoiceServiceError('disclosure', 'Read and accept how voice works before starting it.');
  }
  if (!backendOverride && frozenContext) {
    const currentBackend = selectedVoiceBackend();
    const currentContext = contextFor(currentBackend);
    if (
      currentBackend.info.id !== frozenBackend.info.id
      || !currentContext
      || (typeof sameVoiceDisclosureContext === 'function'
        ? !sameVoiceDisclosureContext(currentContext, frozenContext)
        : currentContext.noticeHash !== frozenContext.noticeHash || currentContext.intendedHost !== frozenContext.intendedHost)
    ) {
      throw new VoiceServiceError('disclosure', 'Voice provider or disclosure changed while starting. Please start again.');
    }
  }
}

/**
 * Start voice from the renderer's media offer. Only the offer is taken from
 * the caller; the backend checks its shape before using any of it.
 */
export async function startVoiceSession(media: unknown): Promise<VoiceStarted> {
  if (active || starting || isOtherVoiceBusy()) throw new VoiceServiceError('busy', 'Voice is already on.');
  const port = createDispatcherPort();
  if (!port.available()) throw new VoiceServiceError('dispatcher_off', 'Turn on the Dispatcher to talk with it.');
  // Freeze backend and disclosure context synchronously before any await.
  const backend = backendOverride ?? selectedVoiceBackend();
  const frozenContext = contextFor(backend);
  if (!isVoiceDisclosureAccepted(frozenContext)) throw new VoiceServiceError('disclosure', 'Read and accept how voice works before starting it.');
  const release = reserveVoiceCall();
  if (!release) throw new VoiceServiceError('busy', 'Voice is already on.');
  starting = true;
  startingProviderId = backend.info.id;
  cancelStart = false;
  notifyVoiceBusyChanged();
  try {
    // A call ends any voice test first: never two billed sessions at once.
    await stopVoiceSample();
    if (cancelStart) throw new VoiceServiceError('cancelled', 'Voice was stopped while it started.');
    assertConsentStillValid(backend, frozenContext);
    // D2(a): send Dispatcher call context on Azure calls when enabled (covered by Azure's disclosure).
    const includeCallContext = backend.info.id !== AZURE_VOICE_LIVE_PROVIDER_ID || SEND_DISPATCHER_CALL_CONTEXT_TO_AZURE;
    let background = '';
    if (includeCallContext) {
      const context = requestVoiceCallContext(port);
      cancelContext = context.cancel;
      background = await context.background;
      cancelContext = undefined;
      if (cancelStart) throw new VoiceServiceError('cancelled', 'Voice was stopped while it started.');
      assertConsentStillValid(backend, frozenContext);
    }
    // Spoken approvals: off unless turned on separately, and only on a backend that supports them.
    // Read once, so the call's instructions and its consent arbiter agree; the gate checks again on every answer.
    const spokenApprovals = spokenApprovalsFor(backend.info, getExperimentalSettings());
    // Nothing but the offer from the caller: the backend's endpoint, transport and key resolution are main's own.
    const session = await backend.create(media as VoiceMediaOffer, {
      instructions: voiceInstructions(backend.info, port.displayName(), { spokenApprovals }) + background,
      idleTimeoutS: backend.info.standbyAfterS,
      voice: selectedVoice(backend.info),
    });
    const pricingMode = resolveVoicePricingMode(backend.info);
    // Every backend ends a call after VOICE_STANDBY_END_MINUTES with no real activity (VoiceQuietActivity), so
    // steady noise can't hold it open. Provider standby (GPT-Live) is a second, separate quiet end.
    const quietEnd = { inactivityEndMinutes: usageDeps.inactivityEndMinutes ?? VOICE_STANDBY_END_MINUTES };
    const meterDeps: VoiceUsageDeps = (!backendOverride || backend.info.id === AZURE_VOICE_LIVE_PROVIDER_ID || pricingMode !== 'per-minute' || backend.info.standbyAfterS <= 0)
      ? {
        ...usageDeps,
        providerId: backend.info.id,
        pricingMode,
        activePerMin: backend.info.activePerMin,
        standbyPerMin: backend.info.standbyPerMin,
        ...quietEnd,
      }
      : { ...usageDeps, ...quietEnd };
    // Billing starts when the session is created, so the meter does too. A call
    // left in standby ends the way Stop does, with its own reason.
    const meter = new VoiceUsageMeter(() => { void stopVoiceSession('idle', session.id); }, meterDeps);
    meter.start();
    try {
      if (cancelStart) throw new VoiceServiceError('cancelled', 'Voice was stopped while it started.');
      assertConsentStillValid(backend, frozenContext);
      await session.attach();
      if (cancelStart) throw new VoiceServiceError('cancelled', 'Voice was stopped while it started.');
      assertConsentStillValid(backend, frozenContext);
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
      onGoodbyeStarted: () => {
        if (active?.session.id !== session.id || active.ended) return;
        for (const listener of endingListeners) {
          try { listener({ sessionId: session.id }); } catch { /* telemetry-exempt: drain notice only; safety cap still ends the call. */ }
        }
      },
    });
    // Spoken approvals are fail-closed: an arbiter only when Spoken approvals is on and the backend supports them (never Azure).
    const consent = spokenApprovals ? new ConsentArbiter(session) : undefined;
    const bridge: VoiceDispatcherBridge = new VoiceDispatcherBridge(session, port, {
      supportsAnnounce: backend.info.supportsAnnounce,
      supportsCancelSpeech: backend.info.supportsCancelSpeech,
      endCall: (id: string, request: string): boolean | string => endCall.delegated(id, request),
      call: { callId: session.id, startedAt: callLog.startedAt },
      ...(consent ? { consent, consentDelivery: consent } : {}),
      onPendingUpdates: callLog.setUnspokenUpdates,
    });
    const current: Active = { providerId: backend.info.id, background, session, bridge, endCall, consent, meter, callLog, ended: false, release };
    active = current;
    notifyVoiceBusyChanged();
    session.onEvent(current.callLog.onEvent);
    // A missing pending list reads as no request out.
    const quiet = new VoiceQuietActivity(() => meter.noteActivity(), () => (bridge.pending?.length ?? 0) > 0);
    session.onEvent((event) => {
      quiet.heard(event);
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
    // Fire the one-shot opening greeting once right after attach on a fresh live call.
    triggerCallGreeting(session, backend.info);
    return { sessionId: session.id, answerSdp: session.answerSdp };
  } finally {
    cancelContext?.();
    cancelContext = undefined;
    starting = false;
    startingProviderId = null;
    if (!active) release();
    notifyVoiceBusyChanged();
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

/** The live 1:1 call's session id, when one could be handed over now. */
export function handoverableVoiceSessionId(): string | null {
  const current = active;
  return current && !current.ended && !current.stopping && !current.endCall.isEnding && !current.session.isClosed ? current.session.id : null;
}

/**
 * Turn the live 1:1 call over to a group call (#5189), without hanging up: the
 * backend session, its media and the voice slot stay up and pass to the
 * caller. Here the call ends quietly: its bridge, spoken approvals, spoken
 * hang-up and meter stop, its call log closes with what was said so far, and
 * no ended event goes out (the renderer keeps its peer connection). Null when
 * there is no such call, or it is ending.
 */
export async function handOverVoiceSession(sessionId: string): Promise<VoiceSessionHandover | null> {
  const current = active;
  if (!current || current.session.id !== sessionId || handoverableVoiceSessionId() !== sessionId) return null;
  const turns = liveTranscriptTurns(sessionId);
  // Held, not released: the slot goes with the session.
  current.stopping = true;
  ended(current, 'group', { silent: true });
  await current.bridge.stop();
  if (current.session.isClosed) {
    // It ended while its bridge stopped: nothing is handed over, the slot is free again, and its
    // window hears of the end as of any other (the quiet end above told it nothing).
    current.release();
    tellEnded(sessionId, 'connection_lost');
    return null;
  }
  notifyVoiceSessionHandedOver(sessionId);
  return { session: current.session, providerId: current.providerId, turns, background: current.background, release: current.release };
}

// The group call service reaches the handover through voice-handover.ts, so it never imports this module.
registerVoiceHandover({
  handoverableId: handoverableVoiceSessionId,
  turns: (id) => liveTranscriptTurns(id),
  providerId: (id) => (active && active.session.id === id ? active.providerId : null),
  handOver: handOverVoiceSession,
});

/** After settings are saved: voice ends if its flag, its provider's flag, or the Dispatcher was turned off. */
export async function onVoiceSettingsChanged(): Promise<void> {
  if (!active && !starting) return;
  const providerId = active?.providerId ?? startingProviderId ?? '';
  // While starting, this cancels the start; the session it makes is closed at once.
  if (!providerFlagEnabled(providerId) || !createDispatcherPort().available()) await stopVoiceSession('turned_off');
}

export function isVoiceSessionActive(): boolean {
  return active !== null;
}


