/**
 * Clubhouse Go phone voice, brokered by this Mac (experimental, behind the
 * voice flag). Contract: src/shared/voice-broker.ts.
 *
 * The phone sends only its WebRTC offer SDP. The Mac makes the backend
 * session with its own key, exactly as desktop voice does (the same
 * VoiceBackend, instructions, Dispatcher bridge and usage meter), and gives
 * back the answer SDP. The key and any provider credential never leave main;
 * audio goes between the phone and the backend, never through the Mac. The
 * Mac holds the control connection, so delegation reaches this Mac's
 * Dispatcher through the same VoiceDispatcherBridge, and voice never answers
 * an approval: when the Dispatcher asks a person, the phone is told
 * (voice.attention) and a person answers in the normal card.
 *
 * Transport-agnostic: the Annex server authenticates the phone, maps it to a
 * VoiceBrokerCaller, calls start / renegotiate / hangUp, and delivers what
 * this module hands to `emit`. Nothing here reads the request, the socket or
 * a header, and nothing the caller sends can pick an endpoint, a key or a
 * backend.
 *
 * Controls, each tested in annex-voice-broker.test.ts:
 *
 * - every call authorizes the caller (pairing and voice grant) first;
 * - a session is bound to the device and its pairing incarnation: a hang-up,
 *   renegotiation or resume from another device or pairing reads as
 *   session_gone, and events go only to that device and pairing;
 * - one call on this Mac at a time (desktop or phone), so one per device;
 * - starts and resumes are rate-limited per device, separately;
 * - a hard lifetime cap, which a resume inherits and never extends;
 * - a clientSessionId never starts a second session;
 * - unpairing, revoking or re-pairing, the voice flag off, the key gone, the
 *   Dispatcher off, the Mac sleeping or quitting, and dispose end the call
 *   (voice.ended {reason: 'revoked'}) and close the control connection;
 * - the current disclosure version is required;
 * - no key, SDP or provider text is logged, returned or emitted: refusals
 *   are fixed codes with fixed text, and logs carry codes only.
 *
 * "Incarnation" is the PAIRING incarnation, which changes when the device is
 * re-paired or revoked. It is not the TCP/TLS connection: a phone that
 * switches networks reconnects with the same pairing and keeps its session.
 */
import { randomBytes } from 'crypto';
import { appLog } from './log-service';
import { VOICE_DISCLOSURE_VERSION } from '../../shared/voice';
import {
  VOICE_BROKER_CLIENT_SESSION_ID, VOICE_BROKER_DELTA_MAX_CHARS, VOICE_BROKER_OFFER_MAX_CHARS, VOICE_BROKER_SESSION_ID,
  voiceBrokerRefusal,
  type VoiceBrokerEndReason, type VoiceBrokerEvent, type VoiceBrokerRefusal, type VoiceBrokerRefusalCode,
  type VoiceBrokerRenegotiateAnswer, type VoiceBrokerStartAnswer,
} from '../../shared/voice-broker';
import type { VoiceBackend, VoiceBackendSession } from './voice/backend';
import { selectedVoiceBackend } from './voice/voice-backends';
import { isVoiceEnabled, resolveVoiceKey } from './voice/voice-credentials';
import { createDispatcherPort, type VoiceDispatcherPort } from './voice/dispatcher-port';
import { VoiceDispatcherBridge } from './voice/dispatcher-bridge';
import { VoiceUsageMeter, type VoiceUsageDeps } from './voice/usage';
import { isVoiceSessionBusy, setOtherVoiceBusy, voiceInstructions } from './voice/voice-session-service';

const NS = 'voice:broker';

/**
 * The authenticated paired phone, as the Annex server maps it. Both fields
 * come from the server's own authentication of the request (the mTLS
 * pairing), never from anything in the request body or path.
 */
export interface VoiceBrokerCaller {
  /** The paired device's stable id from its pairing record. */
  deviceId: string;
  /**
   * The pairing incarnation: a value that changes whenever this device is
   * re-paired or revoked, and stays the same across reconnects.
   */
  pairingIncarnation: string;
}

/** Limits. Every one is a constant here and can be set for tests. */
export interface VoiceBrokerLimits {
  startsPerMinute: number;
  startsPerHour: number;
  resumesPerMinute: number;
  resumesPerHour: number;
  /** Hard cap on a session chain's life, from its first start. */
  lifetimeMs: number;
  /** A session that ended (not hung up) may be resumed this long after. */
  resumeWindowMs: number;
  /** Resumes in one chain, after the first start. */
  resumesPerChain: number;
  /** How often live calls are checked against the flag, key, Dispatcher and pairing. */
  recheckMs: number;
  /** clientSessionIds remembered per device; the oldest go first past this. */
  replayMemory: number;
}

export const VOICE_BROKER_LIMITS: Readonly<VoiceBrokerLimits> = Object.freeze({
  startsPerMinute: 3,
  startsPerHour: 20,
  resumesPerMinute: 6,
  resumesPerHour: 30,
  lifetimeMs: 30 * 60_000,
  resumeWindowMs: 60_000,
  resumesPerChain: 5,
  recheckMs: 15_000,
  replayMemory: 10_000,
});

export type VoiceBrokerAuth = 'ok' | 'not_paired' | 'not_allowed';

export interface AnnexVoiceBrokerDeps {
  /**
   * Is this caller paired now, with this pairing incarnation, and allowed to
   * use voice? Asked on every call and on every recheck of a live session.
   */
  authorize(caller: VoiceBrokerCaller): VoiceBrokerAuth;
  /**
   * Deliver an event to that device's paired event stream, only while its
   * pairing incarnation is the one given. Drop it otherwise.
   */
  emit(caller: VoiceBrokerCaller, event: VoiceBrokerEvent): void;
  /** The rest are fixed in production; tests stand in. */
  backend?: VoiceBackend;
  isVoiceEnabled?: () => boolean;
  /** Whether a key is set. Only presence: the broker never reads the key. */
  hasKey?: () => boolean;
  dispatcherPort?: () => VoiceDispatcherPort;
  /** A desktop call is on or starting. */
  desktopVoiceBusy?: () => boolean;
  /** Told whether the broker has a call, so a desktop start waits. Null on dispose. */
  registerBusy?: (check: (() => boolean) | null) => void;
  createBridge?: (session: VoiceBackendSession, port: VoiceDispatcherPort, backend: VoiceBackend) => { stop(): Promise<void> };
  usage?: VoiceUsageDeps;
  /** Wall-clock milliseconds. */
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  newSessionId?: () => string;
  limits?: Partial<VoiceBrokerLimits>;
  log?: typeof appLog;
}

export type VoiceBrokerResult<T> = { status: 200; body: T } | { status: number; body: VoiceBrokerRefusal };

export interface AnnexVoiceBroker {
  /** POST /api/v1/mobile/voice/session */
  start(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerStartAnswer>>;
  /** PUT /api/v1/mobile/voice/session/{id}/offer, with the path's id as body.sessionId. */
  renegotiate(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerRenegotiateAnswer>>;
  /** DELETE /api/v1/mobile/voice/session/{id}, with the path's id as body.sessionId. */
  hangUp(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<{ ended: true }>>;
  /** The device was unpaired, revoked or re-paired: its calls end and can't be resumed. */
  onDeviceRevoked(deviceId: string): Promise<void>;
  /** The Mac is going to sleep: every call ends. */
  onSuspend(): Promise<void>;
  /** Check live calls now (after settings are saved or the key was checked again). Also runs on a timer. */
  recheck(): Promise<void>;
  /** App quit: every call ends, and nothing starts again. */
  dispose(): Promise<void>;
  /** For status and tests: live session ids. */
  liveSessionIds(): string[];
}

/** One session, from its start until it is forgotten. */
interface Call {
  id: string;
  caller: VoiceBrokerCaller;
  state: 'starting' | 'live' | 'ended';
  /** When a start was cancelled before it went live: what it answers. */
  cancelled: VoiceBrokerRefusalCode | null;
  /** The chain's hard end (wall ms), set at its first start and inherited by resumes. */
  deadline: number;
  /** Resumes before this one in its chain. */
  chainDepth: number;
  /** A resume of this session went live, or is starting. */
  resumedBy: string | null;
  endedAt: number;
  endReason: VoiceBrokerEndReason | null;
  session: VoiceBackendSession | null;
  bridge: { stop(): Promise<void> } | null;
  meter: VoiceUsageMeter | null;
  lifetimeTimer: unknown;
  offs: Array<() => void>;
}

class Refused extends Error {
  constructor(readonly code: VoiceBrokerRefusalCode) {
    super(code);
    this.name = 'VoiceBrokerRefused';
  }
}

const DEVICE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const INCARNATION = /^[A-Za-z0-9._:+/=-]{1,256}$/;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function isCaller(value: unknown): value is VoiceBrokerCaller {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.deviceId === 'string' && DEVICE_ID.test(v.deviceId)
    && typeof v.pairingIncarnation === 'string' && INCARNATION.test(v.pairingIncarnation);
}

function sameBinding(a: VoiceBrokerCaller, b: VoiceBrokerCaller): boolean {
  return a.deviceId === b.deviceId && a.pairingIncarnation === b.pairingIncarnation;
}

function plainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Exactly these keys, with the optional ones allowed. */
function hasKeys(v: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  const keys = Object.keys(v);
  return required.every((k) => keys.includes(k)) && keys.every((k) => required.includes(k) || optional.includes(k));
}

/** An offer: `v=0` first, bounded, and no control characters but tab, CR and LF. */
export function isBrokerOfferSdp(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('v=0') || value.length > VOICE_BROKER_OFFER_MAX_CHARS) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f) return false;
  }
  return true;
}

const isSessionId = (v: unknown): v is string => typeof v === 'string' && VOICE_BROKER_SESSION_ID.test(v);

interface StartBody {
  offerSdp: string;
  clientSessionId: string;
  disclosureVersion: number;
  resumeOf: string | null;
}

/** The start body, or the refusal for it. */
function parseStart(body: unknown): StartBody | VoiceBrokerRefusalCode {
  const v = plainObject(body);
  if (!v || !hasKeys(v, ['offerSdp', 'clientSessionId', 'disclosureVersion'], ['resumeOf'])) return 'bad_request';
  if (!isBrokerOfferSdp(v.offerSdp)) return 'bad_request';
  if (typeof v.clientSessionId !== 'string' || !VOICE_BROKER_CLIENT_SESSION_ID.test(v.clientSessionId)) return 'bad_request';
  const version = v.disclosureVersion;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0 || version > 1_000_000) return 'bad_request';
  let resumeOf: string | null = null;
  if (v.resumeOf !== undefined) {
    if (!isSessionId(v.resumeOf)) return 'bad_request';
    resumeOf = v.resumeOf;
  }
  return { offerSdp: v.offerSdp, clientSessionId: v.clientSessionId, disclosureVersion: version, resumeOf };
}

/** Start attempts per device, in a sliding hour. */
class RateLimit {
  private readonly times = new Map<string, number[]>();
  constructor(private readonly perMinute: number, private readonly perHour: number) {}

  /** Counts the attempt when it is allowed. */
  take(deviceId: string, now: number): boolean {
    const kept = (this.times.get(deviceId) ?? []).filter((t) => now - t < HOUR_MS);
    const lastMinute = kept.filter((t) => now - t < MINUTE_MS).length;
    if (kept.length >= this.perHour || lastMinute >= this.perMinute) {
      this.times.set(deviceId, kept);
      return false;
    }
    kept.push(now);
    this.times.set(deviceId, kept);
    return true;
  }

}

/** What the backend's error code means for the phone. Its message is never read. */
function refusalForBackendError(err: unknown): VoiceBrokerRefusalCode {
  if (err instanceof Refused) return err.code;
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  switch (code) {
    case 'off': return 'voice_off';
    case 'no_key': return 'key_missing';
    case 'bad_offer': return 'bad_request';
    default: return 'failed';
  }
}

/** A backend's end, in the agreed set. */
function endReasonOfBackend(reason: string): VoiceBrokerEndReason {
  return reason === 'expired' ? 'lifetime_cap' : 'provider_error';
}

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const high = text.charCodeAt(max - 1);
  return text.slice(0, high >= 0xd800 && high <= 0xdbff ? max - 1 : max);
}

export function createAnnexVoiceBroker(deps: AnnexVoiceBrokerDeps): AnnexVoiceBroker {
  const limits: VoiceBrokerLimits = { ...VOICE_BROKER_LIMITS, ...deps.limits };
  const log = deps.log ?? appLog;
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const voiceOn = deps.isVoiceEnabled ?? isVoiceEnabled;
  const hasKey = deps.hasKey ?? (() => resolveVoiceKey() !== null);
  const portFor = deps.dispatcherPort ?? createDispatcherPort;
  const desktopBusy = deps.desktopVoiceBusy ?? isVoiceSessionBusy;
  const registerBusy = deps.registerBusy ?? setOtherVoiceBusy;
  const newId = deps.newSessionId ?? (() => `vb_${randomBytes(16).toString('hex')}`);
  const createBridge = deps.createBridge ?? ((session, port, backend) => new VoiceDispatcherBridge(session, port, {
    supportsAnnounce: backend.info.supportsAnnounce,
    supportsCancelSpeech: backend.info.supportsCancelSpeech,
  }));

  /** Every call not yet forgotten: starting, live, or ended within the resume window. */
  const calls = new Map<string, Call>();
  /** clientSessionIds that started (or tried to start) a session, per device, oldest first. */
  const usedClientIds = new Map<string, Set<string>>();
  const starts = new RateLimit(limits.startsPerMinute, limits.startsPerHour);
  const resumes = new RateLimit(limits.resumesPerMinute, limits.resumesPerHour);
  let recheckTimer: unknown = null;
  let disposed = false;

  const active = (): Call[] => [...calls.values()].filter((c) => c.state !== 'ended');
  registerBusy(() => active().length > 0);

  function forgetOld(): void {
    const at = now();
    for (const [id, call] of calls) {
      if (call.state === 'ended' && at - call.endedAt > limits.resumeWindowMs) calls.delete(id);
    }
  }

  function send(call: Call, event: VoiceBrokerEvent): void {
    try {
      deps.emit(call.caller, event);
    } catch (err) {
      // telemetry-exempt: the event is dropped; only the error's kind is logged, never its text.
      log(NS, 'warn', 'Voice broker event could not be delivered', { meta: { type: event.type, kind: err instanceof Error ? err.name : typeof err } });
    }
  }

  function armRecheck(): void {
    if (recheckTimer !== null || disposed || active().length === 0) return;
    recheckTimer = setTimer(() => {
      recheckTimer = null;
      void recheck().finally(armRecheck);
    }, limits.recheckMs);
  }

  /**
   * End a call. A starting call is marked cancelled (its start answers with
   * `cancelCode`); a live one tells the phone voice.ended and closes the
   * bridge, the meter and the backend's control connection.
   */
  async function end(call: Call, reason: VoiceBrokerEndReason, cancelCode: VoiceBrokerRefusalCode = 'failed'): Promise<void> {
    if (call.state === 'ended') return;
    if (call.state === 'starting') {
      call.cancelled ??= cancelCode;
      return;
    }
    call.state = 'ended';
    call.endedAt = now();
    call.endReason = reason;
    clearTimer(call.lifetimeTimer);
    for (const off of call.offs.splice(0)) off();
    call.meter?.stop();
    log(NS, 'info', 'Phone voice session ended', { meta: { reason } });
    send(call, { type: 'voice.ended', sessionId: call.id, reason });
    try {
      await call.bridge?.stop();
    } catch (err) {
      // telemetry-exempt: the bridge's notes are best effort; the call still ends. Kind only.
      log(NS, 'warn', 'Voice broker bridge stop failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
    try {
      await call.session?.close();
    } catch (err) {
      // telemetry-exempt: the backend logged its own scrubbed detail; kind only here.
      log(NS, 'warn', 'Voice broker backend close failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
    call.session = null;
    call.bridge = null;
  }

  async function endAll(which: (call: Call) => boolean, reason: VoiceBrokerEndReason, cancelCode: VoiceBrokerRefusalCode): Promise<void> {
    await Promise.all(active().filter(which).map((call) => end(call, reason, cancelCode)));
  }

  /** Why live calls can't go on, or null. */
  function hostRefusal(): VoiceBrokerRefusalCode | null {
    if (!voiceOn()) return 'voice_off';
    if (!hasKey()) return 'key_missing';
    if (!portFor().available()) return 'dispatcher_off';
    return null;
  }

  async function recheck(): Promise<void> {
    const host = hostRefusal();
    for (const call of active()) {
      const auth = deps.authorize(call.caller);
      if (host) await end(call, 'revoked', host);
      else if (auth !== 'ok') await end(call, 'revoked', auth);
    }
  }

  function authorize(caller: unknown): VoiceBrokerRefusalCode | null {
    if (disposed) return 'voice_off';
    if (!isCaller(caller)) return 'not_paired';
    const auth = deps.authorize(caller);
    return auth === 'ok' ? null : auth;
  }

  /** The live call with this id for this device and pairing, or null. */
  function liveCallFor(caller: VoiceBrokerCaller, sessionId: string): Call | null {
    const call = calls.get(sessionId);
    return call && call.state === 'live' && sameBinding(call.caller, caller) ? call : null;
  }

  function rememberClientId(deviceId: string, clientSessionId: string): void {
    const ids = usedClientIds.get(deviceId) ?? new Set<string>();
    ids.add(clientSessionId);
    for (const old of ids) {
      if (ids.size <= limits.replayMemory) break;
      ids.delete(old);
    }
    usedClientIds.set(deviceId, ids);
  }

  /** The old call a resume replaces, checked against every resume guard; or the refusal. */
  function resumable(caller: VoiceBrokerCaller, oldId: string): Call | VoiceBrokerRefusalCode {
    const old = calls.get(oldId);
    if (!old || old.state === 'starting' || !sameBinding(old.caller, caller)) return 'session_gone';
    if (old.resumedBy !== null) return 'session_gone';
    if (old.state === 'ended') {
      // Only a call that dropped can be picked up again, and only soon after.
      if (old.endReason !== 'provider_error' || now() - old.endedAt > limits.resumeWindowMs) return 'session_gone';
    }
    if (old.chainDepth >= limits.resumesPerChain) return 'session_gone';
    if (now() >= old.deadline) return 'session_gone';
    return old;
  }

  async function start(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerStartAnswer>> {
    forgetOld();
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const parsed = parseStart(body);
    if (typeof parsed === 'string') return voiceBrokerRefusal(parsed);
    if (parsed.disclosureVersion !== VOICE_DISCLOSURE_VERSION) return voiceBrokerRefusal('disclosure_required');
    const host = hostRefusal();
    if (host) return voiceBrokerRefusal(host);
    if (usedClientIds.get(caller.deviceId)?.has(parsed.clientSessionId)) return voiceBrokerRefusal('replayed');

    let old: Call | null = null;
    if (parsed.resumeOf !== null) {
      const found = resumable(caller, parsed.resumeOf);
      if (typeof found === 'string') return voiceBrokerRefusal(found);
      old = found;
      if (!resumes.take(caller.deviceId, now())) return voiceBrokerRefusal('rate_limited');
    } else if (!starts.take(caller.deviceId, now())) {
      return voiceBrokerRefusal('rate_limited');
    }
    // A resume doesn't wait on the call it replaces; anything else on this Mac is busy.
    const others = active().filter((c) => c !== old);
    if (others.length > 0 || desktopBusy()) return voiceBrokerRefusal('busy');
    rememberClientId(caller.deviceId, parsed.clientSessionId);

    const call: Call = {
      id: newId(),
      caller: { deviceId: caller.deviceId, pairingIncarnation: caller.pairingIncarnation },
      state: 'starting',
      cancelled: null,
      deadline: old ? old.deadline : now() + limits.lifetimeMs,
      chainDepth: old ? old.chainDepth + 1 : 0,
      resumedBy: null,
      endedAt: 0,
      endReason: null,
      session: null,
      bridge: null,
      meter: null,
      lifetimeTimer: null,
      offs: [],
    };
    if (!isSessionId(call.id) || calls.has(call.id)) return voiceBrokerRefusal('failed');
    calls.set(call.id, call);
    if (old) old.resumedBy = call.id;

    const backend = deps.backend ?? selectedVoiceBackend();
    let session: VoiceBackendSession | null = null;
    try {
      // Only the offer comes from the phone. The endpoint, transport and key are main's own.
      session = await backend.create({ transport: 'webrtc', offerSdp: parsed.offerSdp }, {
        instructions: voiceInstructions(backend.info),
        idleTimeoutS: backend.info.standbyAfterS,
      });
      if (call.cancelled) throw new Refused(call.cancelled);
      await session.attach();
      if (call.cancelled) throw new Refused(call.cancelled);
      if (session.isClosed) throw new Refused('failed');
    } catch (err) {
      // telemetry-exempt: logged by code only (the backend logged its own scrubbed detail); the phone gets the fixed refusal.
      const code = refusalForBackendError(err);
      log(NS, 'warn', 'Phone voice start failed', { meta: { code } });
      call.state = 'ended';
      call.endedAt = now();
      call.endReason = 'provider_error';
      calls.delete(call.id);
      if (old && old.resumedBy === call.id) old.resumedBy = null;
      if (session) {
        // telemetry-exempt: closing a session that never went live; the start is already refused.
        await session.close().catch((): void => undefined);
      }
      return voiceBrokerRefusal(code);
    }

    // The replaced call ends first, so the Dispatcher chat has one voice at a time.
    if (old) await end(old, 'replaced');

    const port = portFor();
    call.session = session;
    call.meter = new VoiceUsageMeter(() => { void end(call, 'lifetime_cap'); }, deps.usage);
    call.meter.start();
    call.bridge = createBridge(session, port, backend);
    call.offs.push(session.onEvent((event) => {
      if (call.state !== 'live') return;
      if (event.type === 'transcript') {
        const delta = cut(event.delta, VOICE_BROKER_DELTA_MAX_CHARS);
        if (delta) send(call, { type: 'voice.transcript', sessionId: call.id, speaker: event.speaker === 'voice' ? 'voice' : 'person', delta });
      } else if (event.type === 'mode') {
        call.meter?.setMode(event.mode);
        send(call, { type: 'voice.mode', sessionId: call.id, mode: event.mode === 'standby' ? 'standby' : 'active' });
      }
    }));
    call.offs.push(session.onClosed((closed) => { void end(call, endReasonOfBackend(closed.reason)); }));
    // Tell the phone when the Dispatcher asks a person: the agent's id only, never what it asks. A person answers.
    call.offs.push(port.onDispatcherEvent((event) => {
      if (call.state !== 'live') return;
      if (event.type !== 'permission_request' && event.type !== 'question') return;
      const agentId = (event as { agentId?: unknown }).agentId;
      if (typeof agentId === 'string' && agentId.length > 0 && agentId.length <= 256) {
        send(call, { type: 'voice.attention', sessionId: call.id, kind: 'approval', agentId });
      }
    }));
    call.state = 'live';
    call.lifetimeTimer = setTimer(() => { void end(call, 'lifetime_cap'); }, Math.max(0, call.deadline - now()));
    armRecheck();
    log(NS, 'info', 'Phone voice session started', { meta: { resumed: old !== null } });
    return { status: 200, body: { sessionId: call.id, answerSdp: session.answerSdp, expiresAt: new Date(call.deadline).toISOString() } };
  }

  async function renegotiate(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerRenegotiateAnswer>> {
    forgetOld();
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const v = plainObject(body);
    if (!v || !hasKeys(v, ['sessionId', 'offerSdp']) || !isSessionId(v.sessionId) || !isBrokerOfferSdp(v.offerSdp)) return voiceBrokerRefusal('bad_request');
    if (!liveCallFor(caller, v.sessionId)) return voiceBrokerRefusal('session_gone');
    // GPT-Live documents no way to renegotiate media on an existing session
    // (read 2026-12-07). The SDP exchange is only at create (POST
    // /v1/live/sessions, guides/voice-webrtc?api=live); the attach socket
    // "does not create a session" and its session.update leaves "audio …
    // immutable" (reference/resources/live/sideband-websocket);
    // live-conversations says to start a new session to change model or
    // voice, and its fork (a new SDP offer to …/{id}/fork) makes a new
    // session from a stored one, which voice never stores (store: false).
    // So a network switch starts again with resumeOf.
    return voiceBrokerRefusal('renegotiate_unsupported');
  }

  async function hangUp(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<{ ended: true }>> {
    forgetOld();
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const v = plainObject(body);
    if (!v || !hasKeys(v, ['sessionId']) || !isSessionId(v.sessionId)) return voiceBrokerRefusal('bad_request');
    const call = liveCallFor(caller, v.sessionId);
    if (!call) return voiceBrokerRefusal('session_gone');
    await end(call, 'hangup');
    return { status: 200, body: { ended: true } };
  }

  async function onDeviceRevoked(deviceId: string): Promise<void> {
    await endAll((c) => c.caller.deviceId === deviceId, 'revoked', 'not_paired');
    // Nothing of the device's can be resumed. Its rate counts and used clientSessionIds stay.
    for (const [id, call] of calls) if (call.caller.deviceId === deviceId && call.state === 'ended') calls.delete(id);
  }

  async function onSuspend(): Promise<void> {
    await endAll(() => true, 'revoked', 'failed');
  }

  async function dispose(): Promise<void> {
    disposed = true;
    if (recheckTimer !== null) clearTimer(recheckTimer);
    recheckTimer = null;
    await endAll(() => true, 'revoked', 'failed');
    registerBusy(null);
    calls.clear();
  }

  return {
    start, renegotiate, hangUp, onDeviceRevoked, onSuspend, recheck, dispose,
    liveSessionIds: () => [...calls.values()].filter((c) => c.state === 'live').map((c) => c.id),
  };
}
