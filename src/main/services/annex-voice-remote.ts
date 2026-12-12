/**
 * The caller's side of a voice call to another paired computer's Dispatcher
 * (experimental, behind the voiceDispatcher flag). See shared/voice-remote.ts
 * for the contract.
 *
 * - Only the offer SDP leaves this computer, over the paired Annex
 *   connection; the host answers the answer SDP. Media then flows between this
 *   computer and OpenAI. The host's key never reaches here.
 * - Nothing logged names an SDP, a key, a token or what anyone said: log
 *   lines carry the machine, a code, an HTTP status and nothing else.
 * - Each session belongs to the window that started it. Only that window can
 *   hang it up or resume it, and only it hears the session's events. Its page
 *   going away hangs up.
 * - A dropped call is resumed (resumeOf) only by the window that owned it, on
 *   the same computer, while the host hasn't ended it, before its lifetime
 *   ends, and at most REMOTE_VOICE_RESUME_MAX times.
 * - While a call is on, a heartbeat ({ type, sessionId, seq } and nothing
 *   else) goes to the host on the paired event connection: one when the host
 *   answers, then every VOICE_BROKER_HEARTBEAT_MS. It stops the moment the
 *   call ends here or there: hang-up, the window leaving, the host's end, or
 *   a resume replacing the session (whose new session starts again at seq 1).
 */
import { randomUUID } from 'crypto';
import {
  REMOTE_VOICE_CATALOG_PATH, REMOTE_VOICE_RESUME_MAX, REMOTE_VOICE_SESSION_PATH, availabilityFromCatalog, groupAvailabilityFromCatalog, isRemoteVoiceRefusalCode, isRemoteVoiceRestartResponse,
  isRemoteVoiceStartResponse, isSafeRemoteVoiceId, parseRemoteVoiceEvent, remoteVoiceGroupCuePath, remoteVoiceGroupDelegationPath, remoteVoiceGroupRelayPath, remoteVoiceOfferPath, remoteVoiceSessionPath,
  type RemoteVoiceAvailabilityResult, type RemoteVoiceErrorCode, type RemoteVoiceEvent, type RemoteVoiceRestartResult, type RemoteVoiceStartRequest,
  type RemoteVoiceStartResult,
} from '../../shared/voice-remote';
import { VOICE_DISCLOSURE_VERSION, VOICE_OFFER_MAX_CHARS } from '../../shared/voice';
import {
  VOICE_BROKER_HEARTBEAT_MS, VOICE_BROKER_HEARTBEAT_SEQ_MAX, isVoiceBrokerHeartbeat, type VoiceBrokerGroupCue, type VoiceBrokerGroupRelay, type VoiceBrokerGroupStart, type VoiceBrokerHeartbeat,
} from '../../shared/voice-broker';

export interface RemoteVoiceRequest {
  method: 'GET' | 'POST' | 'DELETE' | 'PUT';
  path: string;
  body?: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  maxResponseBytes: number;
}

/** The paired-host request path (annex-client's requestSatelliteRaw). */
export type RemoteVoiceTransport = (machine: string, input: RemoteVoiceRequest) => Promise<{ status: number; body: Buffer }>;

export interface RemoteVoiceDeps {
  request: RemoteVoiceTransport;
  /** Whether this computer is paired with `machine`, and connected to it now. */
  peerState(machine: string): 'connected' | 'offline' | 'unpaired';
  isVoiceEnabled(): boolean;
  isDisclosureAccepted(): boolean;
  /** The paired connection carries PUT. Without it, an ICE restart is renegotiate_unsupported and the caller resumes. */
  supportsPut: boolean;
  log(level: 'info' | 'warn', msg: string, meta: Record<string, string | number | boolean>): void;
  /** Sends a frame to the host on the paired event connection. Fire-and-forget; the host never answers a heartbeat. */
  sendFrame?(machine: string, frame: VoiceBrokerHeartbeat): void;
  newId?: () => string;
  now?: () => number;
}

/** A window that owns sessions: its webContents id. */
export type RemoteVoiceOwner = number;

const START_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 10_000;
/** A group delegation verdict is only useful inside the host's wait (VOICE_BROKER_GROUP_DELEGATION_WAIT_MS). */
const VERDICT_TIMEOUT_MS = 3_000;
/** The answer is at most an SDP plus a little JSON. */
const MAX_RESPONSE = VOICE_OFFER_MAX_CHARS + 4_096;
/** The catalog: providers with their voices, and the availability block. */
const CATALOG_MAX = 256 * 1024;

interface Session {
  machine: string;
  owner: RemoteVoiceOwner;
  expiresAt: number;
  /** How many times this call has been resumed so far. */
  resumes: number;
  /** The host ended it: it can't be resumed. */
  ended: boolean;
  /** The host sent voice.ending: the goodbye has begun and the hang-up stands. */
  ending: boolean;
  /** A playbackDrained heartbeat has already been sent for this session. */
  drainedSent: boolean;
  /** The last heartbeat seq sent. */
  seq: number;
  heartbeat: ReturnType<typeof setInterval> | null;
}

type Listener = (owner: RemoteVoiceOwner, machine: string, event: RemoteVoiceEvent) => void;

export class RemoteVoiceCaller {
  private readonly sessions = new Map<string, Session>();
  private readonly listeners = new Set<Listener>();
  private readonly newId: () => string;
  private readonly now: () => number;

  constructor(private readonly deps: RemoteVoiceDeps) {
    this.newId = deps.newId ?? randomUUID;
    this.now = deps.now ?? Date.now;
  }

  onEvent(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * Starts a call, or resumes the owner's dropped one when resumeOf names it.
   * With `group`, the call is one leg of a group call this computer hosts
   * (docs/contracts/voice-group-v1.md §4): the host checks its own group calls
   * switch and keeps no call log of its own for it.
   */
  async start(
    owner: RemoteVoiceOwner, machine: string, offerSdp: string, resumeOf?: string, group?: VoiceBrokerGroupStart,
  ): Promise<RemoteVoiceStartResult> {
    const machineKey = machine.toLowerCase();
    if (!this.deps.isVoiceEnabled()) return this.refuse(machineKey, 'off');
    if (!this.deps.isDisclosureAccepted()) return this.refuse(machineKey, 'disclosure');
    const peer = this.deps.peerState(machineKey);
    if (peer === 'unpaired') return this.refuse(machineKey, 'not_paired');
    if (peer === 'offline') return this.refuse(machineKey, 'unreachable');
    if (typeof offerSdp !== 'string' || !offerSdp.startsWith('v=0') || offerSdp.length > VOICE_OFFER_MAX_CHARS) return this.refuse(machineKey, 'failed');

    let resumes = 0;
    if (resumeOf !== undefined) {
      const previous = isSafeRemoteVoiceId(resumeOf) ? this.sessions.get(resumeOf) : undefined;
      if (!previous || previous.owner !== owner || previous.machine !== machineKey || previous.ended || previous.ending
        || previous.resumes >= REMOTE_VOICE_RESUME_MAX || previous.expiresAt <= this.now()) {
        return this.refuse(machineKey, 'resume_refused', { local: true });
      }
      resumes = previous.resumes + 1;
    }

    const body: RemoteVoiceStartRequest = {
      offerSdp,
      clientSessionId: this.newId(),
      disclosureVersion: VOICE_DISCLOSURE_VERSION,
      ...(resumeOf !== undefined && { resumeOf }),
      // A group leg says it can read the provider reason, so an Azure host answers it by name.
      ...(group !== undefined && { capabilities: ['provider_reason'], group }),
    };
    let response: { status: number; body: Buffer };
    try {
      response = await this.deps.request(machineKey, {
        method: 'POST', path: REMOTE_VOICE_SESSION_PATH, body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' }, timeoutMs: START_TIMEOUT_MS, maxResponseBytes: MAX_RESPONSE,
      });
    } catch (err) {
      // telemetry-exempt: answered as 'unreachable'; the error's text isn't logged, only its kind.
      return this.refuse(machineKey, 'unreachable', { kind: errorKind(err) });
    }
    if (response.status < 200 || response.status >= 300) return this.refuse(machineKey, refusalCode(response), { status: response.status });
    const parsed = parseJson(response.body);
    if (!isRemoteVoiceStartResponse(parsed)) return this.refuse(machineKey, 'bad_answer', { status: response.status });

    if (resumeOf !== undefined) this.forget(resumeOf);
    const session: Session = { machine: machineKey, owner, expiresAt: Date.parse(parsed.expiresAt), resumes, ended: false, ending: false, drainedSent: false, seq: 0, heartbeat: null };
    this.sessions.set(parsed.sessionId, session);
    this.startHeartbeat(parsed.sessionId, session);
    this.deps.log('info', resumeOf !== undefined ? 'Remote voice call resumed' : 'Remote voice call started', { machine: machineKey, resumes });
    return { ok: true, sessionId: parsed.sessionId, answerSdp: parsed.answerSdp, expiresAt: parsed.expiresAt };
  }

  /**
   * Whether the host's Dispatcher would take a call from this computer now:
   * read fresh from the host's catalog every time, never kept. Advisory; a
   * start is checked again there.
   */
  async availability(machine: string, capabilities: readonly ('provider_reason' | 'group_call')[] = []): Promise<RemoteVoiceAvailabilityResult> {
    const machineKey = machine.toLowerCase();
    if (!this.deps.isVoiceEnabled()) return { ok: false, code: 'off' };
    const peer = this.deps.peerState(machineKey);
    if (peer === 'unpaired') return { ok: false, code: 'not_paired' };
    if (peer === 'offline') return { ok: false, code: 'unreachable' };
    let response: { status: number; body: Buffer };
    try {
      const path = capabilities.length > 0 ? `${REMOTE_VOICE_CATALOG_PATH}?capabilities=${capabilities.join(',')}` : REMOTE_VOICE_CATALOG_PATH;
      response = await this.deps.request(machineKey, { method: 'GET', path, timeoutMs: STOP_TIMEOUT_MS, maxResponseBytes: CATALOG_MAX });
    } catch (err) {
      // telemetry-exempt: answered as 'unreachable'; only the error's kind is logged.
      this.deps.log('info', 'Remote voice availability unreadable', { machine: machineKey, kind: errorKind(err) });
      return { ok: false, code: 'unreachable' };
    }
    if (response.status < 200 || response.status >= 300) return { ok: false, code: refusalCode(response) };
    const body = parseJson(response.body);
    const availability = availabilityFromCatalog(body);
    if (!availability) return { ok: false, code: 'bad_answer' };
    const group = capabilities.includes('group_call') ? groupAvailabilityFromCatalog(body) : null;
    return group ? { ok: true, availability, group } : { ok: true, availability };
  }

  /** Hangs up: DELETE on the host. Only the owner's own session. Never throws. */
  async stop(owner: RemoteVoiceOwner, sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.owner !== owner) return;
    this.forget(sessionId);
    if (session.ended) return;
    await this.hangUp(session.machine, sessionId);
  }

  /**
   * This computer hosts the group call: its verdict on one of a group leg's
   * delegations (voice.group.delegation), POSTed to the leg's host. Only the
   * owner's own live session. Never throws: a verdict that doesn't arrive
   * is a no there (the host declines after its wait).
   */
  async answerGroupDelegation(owner: RemoteVoiceOwner, sessionId: string, delegationId: string, proceed: boolean): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.owner !== owner || session.ended || !isSafeRemoteVoiceId(delegationId)) return;
    try {
      const response = await this.deps.request(session.machine, {
        method: 'POST', path: remoteVoiceGroupDelegationPath(sessionId), body: JSON.stringify({ delegationId, proceed }),
        headers: { 'content-type': 'application/json' }, timeoutMs: VERDICT_TIMEOUT_MS, maxResponseBytes: 4_096,
      });
      if (response.status < 200 || response.status >= 300) {
        this.deps.log('info', 'Group delegation verdict refused by the host', { machine: session.machine, status: response.status });
      }
    } catch (err) {
      // telemetry-exempt: the host declines a delegation with no verdict; only the error's kind is logged.
      this.deps.log('info', 'Group delegation verdict not delivered', { machine: session.machine, kind: errorKind(err) });
    }
  }

  /**
   * Phase 3 (#5640): this computer hosts the group call; the other
   * Dispatcher's finished words for one of its legs, POSTed to that leg's
   * host. Only the owner's own live session. Never throws, and never logs the
   * words: false when they didn't arrive.
   */
  async relayToGroupLeg(owner: RemoteVoiceOwner, sessionId: string, relay: VoiceBrokerGroupRelay): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session || session.owner !== owner || session.ended) return false;
    try {
      const response = await this.deps.request(session.machine, {
        method: 'POST', path: remoteVoiceGroupRelayPath(sessionId), body: JSON.stringify({ callId: relay.callId, from: relay.from, text: relay.text }),
        headers: { 'content-type': 'application/json' }, timeoutMs: VERDICT_TIMEOUT_MS, maxResponseBytes: 4_096,
      });
      if (response.status < 200 || response.status >= 300) {
        this.deps.log('info', 'Group relay refused by the host', { machine: session.machine, status: response.status });
        return false;
      }
      const body = parseJson(response.body);
      return !!body && typeof body === 'object' && (body as { applied?: unknown }).applied === true;
    } catch (err) {
      // telemetry-exempt: a relay that doesn't arrive is skipped; only the error's kind is logged.
      this.deps.log('info', 'Group relay not delivered', { machine: session.machine, kind: errorKind(err) });
      return false;
    }
  }

  /**
   * #5640 D2 hand-off (voice-group-v1 §21): this computer hosts the group
   * call; the offer-the-floor cue for one of its legs, POSTed to that leg's
   * host as exactly { callId, cueSeq, from }. Only the owner's own live
   * session. Never throws, never retried, and never logs the label: false
   * when it didn't apply there.
   */
  async cueGroupLeg(owner: RemoteVoiceOwner, sessionId: string, cue: VoiceBrokerGroupCue): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session || session.owner !== owner || session.ended) return false;
    try {
      const response = await this.deps.request(session.machine, {
        method: 'POST', path: remoteVoiceGroupCuePath(sessionId), body: JSON.stringify({ callId: cue.callId, cueSeq: cue.cueSeq, from: cue.from }),
        headers: { 'content-type': 'application/json' }, timeoutMs: VERDICT_TIMEOUT_MS, maxResponseBytes: 4_096,
      });
      if (response.status < 200 || response.status >= 300) {
        this.deps.log('info', 'Group cue refused by the host', { machine: session.machine, status: response.status });
        return false;
      }
      const body = parseJson(response.body);
      return !!body && typeof body === 'object' && (body as { applied?: unknown }).applied === true;
    } catch (err) {
      // telemetry-exempt: a cue that doesn't arrive is not retried; only the error's kind is logged.
      this.deps.log('info', 'Group cue not delivered', { machine: session.machine, kind: errorKind(err) });
      return false;
    }
  }

  /**
   * The owning window reports that goodbye playback drained after voice.ending.
   * Sends one immediate extra heartbeat with playbackDrained: true and the next
   * seq. Ignored before voice.ending, after stop/end, if already sent, for
   * another window or stale session, or when the paired transport is down.
   */
  playbackDrained(owner: RemoteVoiceOwner, sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.owner !== owner || session.ended || !session.ending || session.drainedSent) return;
    if (this.deps.peerState(session.machine) !== 'connected') return;
    const send = this.deps.sendFrame;
    if (!send || session.seq >= VOICE_BROKER_HEARTBEAT_SEQ_MAX) return;
    const frame: VoiceBrokerHeartbeat = {
      type: 'voice.heartbeat',
      sessionId,
      seq: session.seq + 1,
      playbackDrained: true,
    };
    if (!isVoiceBrokerHeartbeat(frame)) return;
    session.seq = frame.seq;
    session.drainedSent = true;
    try {
      send(session.machine, frame);
    } catch {
      // telemetry-exempt: host's safety cap ends the call if the frame can't be sent.
    }
  }

  /** ICE restart: a new offer for the same session. */
  async restart(owner: RemoteVoiceOwner, sessionId: string, offerSdp: string): Promise<RemoteVoiceRestartResult> {
    const session = this.sessions.get(sessionId);
    if (!session || session.owner !== owner || session.ended) return { ok: false, code: 'session_gone' };
    if (typeof offerSdp !== 'string' || !offerSdp.startsWith('v=0') || offerSdp.length > VOICE_OFFER_MAX_CHARS) return { ok: false, code: 'failed' };
    if (!this.deps.supportsPut) return { ok: false, code: 'renegotiate_unsupported' };
    let response: { status: number; body: Buffer };
    try {
      response = await this.deps.request(session.machine, {
        method: 'PUT', path: remoteVoiceOfferPath(sessionId), body: JSON.stringify({ sessionId, offerSdp }),
        headers: { 'content-type': 'application/json' }, timeoutMs: START_TIMEOUT_MS, maxResponseBytes: MAX_RESPONSE,
      });
    } catch (err) {
      // telemetry-exempt: answered as 'unreachable'; only the error's kind is logged.
      this.deps.log('warn', 'Remote voice restart failed', { machine: session.machine, kind: errorKind(err) });
      return { ok: false, code: 'unreachable' };
    }
    if (response.status < 200 || response.status >= 300) {
      const code = refusalCode(response);
      this.deps.log('info', 'Remote voice restart refused', { machine: session.machine, code, status: response.status });
      return { ok: false, code };
    }
    const parsed = parseJson(response.body);
    return isRemoteVoiceRestartResponse(parsed) ? { ok: true, answerSdp: parsed.answerSdp } : { ok: false, code: 'bad_answer' };
  }

  /** The window's page went away: hang up everything it owns. */
  async ownerGone(owner: RemoteVoiceOwner): Promise<void> {
    const mine = [...this.sessions].filter(([, s]) => s.owner === owner);
    await Promise.all(mine.map(([id]) => this.stop(owner, id)));
  }

  /** A start that came back after its window left: hang it up, owned by nobody. */
  async abandon(owner: RemoteVoiceOwner, sessionId: string): Promise<void> {
    await this.stop(owner, sessionId);
  }

  /**
   * A frame from a paired computer's event stream. True when it was a voice
   * event (handled here, never broadcast); events for a session that computer
   * doesn't hold for this computer are dropped.
   */
  receive(machine: string, type: string, payload: unknown): boolean {
    if (!type.startsWith('voice.')) return false;
    const event = parseRemoteVoiceEvent(type, payload);
    if (!event) return true;
    const machineKey = machine.toLowerCase();
    const session = this.sessions.get(event.sessionId);
    if (!session || session.machine !== machineKey) return true;
    if (event.type === 'voice.ending') {
      session.ending = true;
    }
    if (event.type === 'voice.ended') {
      session.ended = true;
      this.deps.log('info', 'Remote voice call ended by its host', { machine: machineKey, reason: event.reason });
    }
    for (const listener of [...this.listeners]) {
      try { listener(session.owner, machineKey, event); } catch { /* telemetry-exempt: one listener failing must not stop the others */ }
    }
    if (event.type === 'voice.ended') this.forget(event.sessionId);
    return true;
  }

  /** One heartbeat now, then every VOICE_BROKER_HEARTBEAT_MS until the session is forgotten. */
  private startHeartbeat(sessionId: string, session: Session): void {
    const send = this.deps.sendFrame;
    if (!send) return;
    const beat = (): void => {
      if (this.sessions.get(sessionId) !== session || session.seq >= VOICE_BROKER_HEARTBEAT_SEQ_MAX) { this.stopHeartbeat(session); return; }
      // Exactly the three fields: nothing about the media, the person or this computer.
      const frame: VoiceBrokerHeartbeat = { type: 'voice.heartbeat', sessionId, seq: session.seq + 1 };
      if (!isVoiceBrokerHeartbeat(frame)) { this.stopHeartbeat(session); return; }
      session.seq = frame.seq;
      try {
        send(session.machine, frame);
      } catch {
        // telemetry-exempt: a lost beat is covered by the next; the host ends the call only after a minute without one or any media.
      }
    };
    beat();
    if (this.sessions.get(sessionId) !== session) return;
    session.heartbeat = setInterval(beat, VOICE_BROKER_HEARTBEAT_MS);
    (session.heartbeat as { unref?: () => void }).unref?.();
  }

  private stopHeartbeat(session: Session): void {
    if (session.heartbeat) clearInterval(session.heartbeat);
    session.heartbeat = null;
  }

  /** The session is over here: no more heartbeats, no more events. */
  private forget(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.stopHeartbeat(session);
    this.sessions.delete(sessionId);
  }

  private async hangUp(machine: string, sessionId: string): Promise<void> {
    try {
      const response = await this.deps.request(machine, {
        method: 'DELETE', path: remoteVoiceSessionPath(sessionId), timeoutMs: STOP_TIMEOUT_MS, maxResponseBytes: 4_096,
      });
      this.deps.log('info', 'Remote voice call hung up', { machine, status: response.status });
    } catch (err) {
      // telemetry-exempt: the host ends the call by its lifetime cap or when the media drops.
      this.deps.log('warn', 'Remote voice hang-up did not reach the host', { machine, kind: errorKind(err) });
    }
  }

  private refuse(machine: string, code: RemoteVoiceErrorCode, extra: Record<string, string | number | boolean> = {}): RemoteVoiceStartResult {
    this.deps.log('info', 'Remote voice call refused', { machine, code, ...extra });
    return { ok: false, code };
  }

  /** For tests. */
  _sessionCount(): number {
    return this.sessions.size;
  }
}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    // telemetry-exempt: a body that isn't JSON is read by its status instead.
    return null;
  }
}

/** The host's refusal code from its JSON body, or the closest general one. */
function refusalCode(response: { status: number; body: Buffer }): RemoteVoiceErrorCode {
  const parsed = response.body.byteLength <= 4_096 ? parseJson(response.body) : null;
  // The host's { code, message, retryAfter?, reason? }: only the code is read; its message is never shown or logged.
  const raw = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as { code?: unknown }).code : undefined;
  if (isRemoteVoiceRefusalCode(raw)) return raw;
  if (response.status === 404 || response.status === 410) return 'session_gone';
  if (response.status === 429) return 'rate_limited';
  if (response.status === 401 || response.status === 403) return 'not_paired';
  return 'failed';
}

function errorKind(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[a-z_]{1,40}$/.test(code)) return code;
  return err instanceof Error ? err.name : typeof err;
}
