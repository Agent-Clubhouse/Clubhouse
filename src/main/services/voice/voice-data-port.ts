/**
 * Per-call data-port relay for voice backends that use a renderer-held WebRTC
 * data channel (Azure Voice Live's `voice-live-events`).
 *
 * Security & lifecycle guarantees:
 * - One port per call, allocated in main during `voice:prepare` BEFORE
 *   `createOffer`, bound to:
 *   - senderId (WebContents.id)
 *   - windowId (BrowserWindow.id)
 *   - generation (monotonic per-port id)
 *   - mediaDigest (SHA-256 of the offer SDP once claimed by start)
 *   - sessionId (once the backend session starts)
 * - Every inbound event (`open`, `frame`, `ack`, `close`) checks senderId,
 *   windowId, active status, and session binding (when bound). Mismatches are
 *   ignored and never delivered.
 * - Strict frame bounds and backpressure:
 *   - Max frame size: VOICE_DATA_PORT_MAX_FRAME_BYTES (1 MiB); oversized
 *     frames close the port fail-closed.
 *   - Strict inbound sequence ordering (`seq === expectedInboundSeq`);
 *     out-of-order frames close the port fail-closed.
 *   - Bounded inbound pending queue (`MAX_INBOUND_QUEUE` frames,
 *     `MAX_INBOUND_BYTES`); overflow closes the port rather than dropping.
 *   - Bounded outbound in-flight window (`MAX_OUTBOUND_INFLIGHT_FRAMES`,
 *     `MAX_OUTBOUND_INFLIGHT_BYTES`); `send()` throws synchronously without
 *     sending when the bound is reached, when not open, or when closed.
 * - Never delivers a frame after `close()` or `onClosed()`.
 * - Never imports `electron` or any approval/consent module: main's IPC layer
 *   supplies a minimal sender adapter.
 */
import { createHash, randomUUID } from 'crypto';
import {
  VOICE_DATA_PORT_MAX_FRAME_BYTES,
  isVoiceDataPortId,
  type VoiceDataPortClosePayload,
  type VoiceDataPortSendPayload,
} from '../../../shared/voice';
import { appLog } from '../log-service';
import type { AzureVoiceLiveDataChannel } from './azure-voice-live-backend';

const NS = 'voice:azure';

/** Unclaimed ports expire on the same 30 s window as mic tokens. */
export const DATA_PORT_UNCLAIMED_TTL_MS = 30_000;
/** Max inbound frames buffered before a backend listener attaches. Overflow closes the port. */
export const DATA_PORT_MAX_INBOUND_QUEUE = 64;
/** Max total inbound buffered UTF-8 bytes before a backend listener attaches. Overflow closes the port. */
export const DATA_PORT_MAX_INBOUND_BYTES = 2 * 1024 * 1024;
/** Max outbound frames in flight awaiting renderer ack. Exceeding causes send() to throw. */
export const DATA_PORT_MAX_OUTBOUND_INFLIGHT_FRAMES = 32;
/** Max outbound UTF-8 bytes in flight awaiting renderer ack. Exceeding causes send() to throw. */
export const DATA_PORT_MAX_OUTBOUND_INFLIGHT_BYTES = 256 * 1024;

/** Minimal transport handle supplied by IPC layer so voice/ stays free of electron imports. */
export interface VoiceDataPortSender {
  readonly senderId: number;
  readonly windowId: number;
  isDestroyed(): boolean;
  sendFrame(payload: VoiceDataPortSendPayload): void;
  sendClose(payload: VoiceDataPortClosePayload): void;
}

export interface VoiceDataPortCaller {
  readonly senderId: number;
  readonly windowId: number;
  readonly sessionId?: string;
}

interface OutboundInFlight {
  readonly seq: number;
  readonly bytes: number;
}

function digestOffer(offerSdp: string): string {
  return createHash('sha256').update(offerSdp, 'utf8').digest('hex');
}

let nextGeneration = 0;

class ManagedDataPort {
  readonly id: string;
  readonly generation: number;
  readonly senderId: number;
  readonly windowId: number;
  private readonly sender: VoiceDataPortSender;
  private readonly onDispose: () => void;
  private unclaimedTimer: ReturnType<typeof setTimeout> | null = null;
  private claimed = false;
  private attached = false;
  private mediaDigest: string | null = null;
  private sessionId: string | null = null;
  private opened = false;
  private closed = false;

  private expectedInboundSeq = 0;
  private inboundQueue: string[] = [];
  private inboundQueuedBytes = 0;

  private nextOutboundSeq = 0;
  private readonly outboundInFlight = new Map<number, OutboundInFlight>();
  private outboundInFlightBytes = 0;

  private readonly openListeners = new Set<() => void>();
  private readonly frameListeners = new Set<(frame: string) => void>();
  private readonly closedListeners = new Set<() => void>();

  constructor(sender: VoiceDataPortSender, onDispose: () => void, ttlMs: number) {
    this.id = `vdp_${randomUUID().replace(/-/g, '')}`;
    this.generation = ++nextGeneration;
    this.senderId = sender.senderId;
    this.windowId = sender.windowId;
    this.sender = sender;
    this.onDispose = onDispose;
    this.unclaimedTimer = setTimeout(() => {
      if (!this.claimed && !this.closed) this.close('unclaimed_timeout');
    }, ttlMs);
  }

  get isClosed(): boolean { return this.closed; }
  get isClaimed(): boolean { return this.claimed; }
  get isAttached(): boolean { return this.attached; }
  get boundSessionId(): string | null { return this.sessionId; }

  matchesCaller(caller: VoiceDataPortCaller): boolean {
    if (this.closed) return false;
    if (caller.senderId !== this.senderId) return false;
    if (caller.windowId !== this.windowId) return false;
    if (caller.sessionId !== undefined && this.sessionId !== null && caller.sessionId !== this.sessionId) return false;
    return true;
  }

  claim(caller: VoiceDataPortCaller, offerSdp: string): boolean {
    if (this.closed || this.claimed || !this.matchesCaller(caller)) return false;
    if (this.unclaimedTimer) {
      clearTimeout(this.unclaimedTimer);
      this.unclaimedTimer = null;
    }
    this.claimed = true;
    this.mediaDigest = digestOffer(offerSdp);
    return true;
  }

  bindSession(sessionId: string): boolean {
    if (this.closed || !this.claimed || this.sessionId !== null) return false;
    this.sessionId = sessionId;
    return true;
  }

  attachChannel(offerSdp: string): AzureVoiceLiveDataChannel | null {
    if (this.closed || !this.claimed || this.attached) return null;
    if (this.mediaDigest !== digestOffer(offerSdp)) return null;
    this.attached = true;
    return {
      onOpen: (listener) => {
        if (this.closed) return () => undefined;
        this.openListeners.add(listener);
        if (this.opened) {
          try { listener(); } catch { /* telemetry-exempt: listener errors do not corrupt port state. */ }
        }
        return () => { this.openListeners.delete(listener); };
      },
      onFrame: (listener) => {
        if (this.closed) return () => undefined;
        this.frameListeners.add(listener);
        this.drainInbound();
        return () => { this.frameListeners.delete(listener); };
      },
      send: (frame) => {
        this.sendOutbound(frame);
      },
      onClosed: (listener) => {
        if (this.closed) {
          try { listener(); } catch { /* telemetry-exempt: port is already closed. */ }
          return () => undefined;
        }
        this.closedListeners.add(listener);
        return () => { this.closedListeners.delete(listener); };
      },
      close: () => {
        this.close('backend_close');
      },
    };
  }

  handleOpen(caller: VoiceDataPortCaller): boolean {
    if (!this.matchesCaller(caller)) return false;
    if (this.opened) return true;
    this.opened = true;
    for (const listener of [...this.openListeners]) {
      if (this.closed) break;
      try { listener(); } catch { /* telemetry-exempt: listener error logged by backend if needed. */ }
    }
    return true;
  }

  handleInboundFrame(caller: VoiceDataPortCaller, seq: number, frame: string): boolean {
    if (!this.matchesCaller(caller)) return false;
    if (!Number.isInteger(seq) || seq !== this.expectedInboundSeq) {
      appLog(NS, 'warn', 'Voice data port closed: out-of-order inbound frame');
      this.close('out_of_order');
      return false;
    }
    if (typeof frame !== 'string') {
      appLog(NS, 'warn', 'Voice data port closed: non-string inbound frame');
      this.close('invalid_frame');
      return false;
    }
    const bytes = Buffer.byteLength(frame, 'utf8');
    if (bytes > VOICE_DATA_PORT_MAX_FRAME_BYTES) {
      appLog(NS, 'warn', 'Voice data port closed: inbound frame exceeded size limit');
      this.close('frame_too_large');
      return false;
    }
    this.expectedInboundSeq++;
    if (this.frameListeners.size === 0) {
      if (this.inboundQueue.length >= DATA_PORT_MAX_INBOUND_QUEUE || this.inboundQueuedBytes + bytes > DATA_PORT_MAX_INBOUND_BYTES) {
        appLog(NS, 'warn', 'Voice data port closed: inbound backpressure bound exceeded');
        this.close('inbound_backpressure');
        return false;
      }
      this.inboundQueue.push(frame);
      this.inboundQueuedBytes += bytes;
      return true;
    }
    this.deliverFrame(frame);
    return !this.closed;
  }

  handleOutboundAck(caller: VoiceDataPortCaller, seq: number): boolean {
    if (!this.matchesCaller(caller)) return false;
    const entry = this.outboundInFlight.get(seq);
    if (!entry) return false;
    this.outboundInFlight.delete(seq);
    this.outboundInFlightBytes = Math.max(0, this.outboundInFlightBytes - entry.bytes);
    return true;
  }

  handleRendererClose(caller: VoiceDataPortCaller): boolean {
    if (!this.matchesCaller(caller)) return false;
    this.close('renderer_close');
    return true;
  }

  private sendOutbound(frame: string): void {
    if (this.closed || !this.opened || this.sender.isDestroyed()) {
      throw new Error('Voice data port is not open.');
    }
    if (typeof frame !== 'string') {
      throw new Error('Voice data port frame must be text.');
    }
    const bytes = Buffer.byteLength(frame, 'utf8');
    if (bytes > VOICE_DATA_PORT_MAX_FRAME_BYTES) {
      throw new Error('Voice data port frame exceeds size limit.');
    }
    if (
      this.outboundInFlight.size >= DATA_PORT_MAX_OUTBOUND_INFLIGHT_FRAMES
      || this.outboundInFlightBytes + bytes > DATA_PORT_MAX_OUTBOUND_INFLIGHT_BYTES
    ) {
      throw new Error('Voice data port outbound backpressure limit reached.');
    }
    const seq = this.nextOutboundSeq++;
    this.outboundInFlight.set(seq, { seq, bytes });
    this.outboundInFlightBytes += bytes;
    try {
      this.sender.sendFrame({ portId: this.id, seq, frame });
    } catch {
      // telemetry-exempt: roll back accounting and rethrow fixed text without leaking transport detail.
      this.outboundInFlight.delete(seq);
      this.outboundInFlightBytes = Math.max(0, this.outboundInFlightBytes - bytes);
      throw new Error('Voice data port could not send frame.');
    }
  }

  private drainInbound(): void {
    while (this.inboundQueue.length > 0 && !this.closed && this.frameListeners.size > 0) {
      const next = this.inboundQueue.shift();
      if (next === undefined) break;
      this.inboundQueuedBytes = Math.max(0, this.inboundQueuedBytes - Buffer.byteLength(next, 'utf8'));
      this.deliverFrame(next);
    }
  }

  private deliverFrame(frame: string): void {
    for (const listener of [...this.frameListeners]) {
      if (this.closed) return;
      try { listener(frame); } catch { /* telemetry-exempt: backend handles its own frame errors. */ }
    }
  }

  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    const boundSession = this.sessionId !== null;
    if (this.unclaimedTimer) {
      clearTimeout(this.unclaimedTimer);
      this.unclaimedTimer = null;
    }
    this.inboundQueue = [];
    this.inboundQueuedBytes = 0;
    this.outboundInFlight.clear();
    this.outboundInFlightBytes = 0;
    this.openListeners.clear();
    this.frameListeners.clear();
    this.onDispose();
    if (reason !== 'renderer_close' && reason !== 'session_ended' && !endedSessionPorts.has(this.id) && !this.sender.isDestroyed()) {
      const notify = () => {
        if (endedSessionPorts.has(this.id) || this.sender.isDestroyed()) return;
        try {
          this.sender.sendClose({ portId: this.id });
        } catch {
          // telemetry-exempt: renderer may already be closing.
        }
      };
      // When a live session's backend tears down its channel (e.g. expired / idle / stopped / turned_off),
      // defer DATA_PORT_CLOSE to the next turn so main's SESSION_ENDED (and markVoiceDataPortSessionEnded)
      // always runs first and a known end reason is never preempted by "Voice lost its connection.".
      if (boundSession && reason === 'backend_close') {
        setImmediate(notify);
      } else {
        notify();
      }
    }
    const listeners = [...this.closedListeners];
    this.closedListeners.clear();
    for (const listener of listeners) {
      try { listener(); } catch { /* telemetry-exempt: closed listener failure does not stop cleanup. */ }
    }
  }
}

const portsById = new Map<string, ManagedDataPort>();
const activePortBySender = new Map<number, string>();
/** Live session ports whose SESSION_ENDED has already fired, so backend/teardown closes never surface as connection_lost. */
const endedSessionPorts = new Set<string>();
const MAX_ENDED_PORT_IDS = 128;

/** Mark a port's session as ended so teardown closes do not race ahead of SESSION_ENDED with a bogus connection_lost. */
export function markVoiceDataPortSessionEnded(portId: string): void {
  if (!isVoiceDataPortId(portId)) return;
  if (endedSessionPorts.size >= MAX_ENDED_PORT_IDS) {
    const oldest = endedSessionPorts.values().next().value;
    if (oldest !== undefined) endedSessionPorts.delete(oldest);
  }
  endedSessionPorts.add(portId);
}

/** Allocate a fresh per-call data port for a host window before createOffer. */
export function createVoiceDataPort(
  sender: VoiceDataPortSender,
  ttlMs: number = DATA_PORT_UNCLAIMED_TTL_MS,
): { portId: string; generation: number } {
  const existingId = activePortBySender.get(sender.senderId);
  if (existingId) {
    portsById.get(existingId)?.close('replaced');
  }
  const port = new ManagedDataPort(sender, () => {
    portsById.delete(port.id);
    if (activePortBySender.get(port.senderId) === port.id) {
      activePortBySender.delete(port.senderId);
    }
  }, ttlMs);
  portsById.set(port.id, port);
  activePortBySender.set(sender.senderId, port.id);
  return { portId: port.id, generation: port.generation };
}

/** Bind a prepared port to a start call's sender, window and offer SDP. */
export function claimVoiceDataPort(portId: string, caller: VoiceDataPortCaller, offerSdp: string): boolean {
  if (!isVoiceDataPortId(portId)) return false;
  const port = portsById.get(portId);
  return port ? port.claim(caller, offerSdp) : false;
}

/** Bind the started session id onto the claimed port. */
export function bindVoiceDataPortSession(portId: string, sessionId: string): boolean {
  if (!isVoiceDataPortId(portId)) return false;
  const port = portsById.get(portId);
  return port ? port.bindSession(sessionId) : false;
}

/** Called once by the Azure backend's create() to attach to the claimed, offer-bound port. */
export function attachVoiceDataPort(portId: string, offerSdp: string): AzureVoiceLiveDataChannel | null {
  if (!isVoiceDataPortId(portId)) return null;
  const port = portsById.get(portId);
  return port ? port.attachChannel(offerSdp) : null;
}

export function notifyVoiceDataPortOpen(portId: string, caller: VoiceDataPortCaller): boolean {
  if (!isVoiceDataPortId(portId)) return false;
  return portsById.get(portId)?.handleOpen(caller) ?? false;
}

export function relayVoiceDataPortFrame(portId: string, caller: VoiceDataPortCaller, seq: number, frame: string): boolean {
  if (!isVoiceDataPortId(portId)) return false;
  return portsById.get(portId)?.handleInboundFrame(caller, seq, frame) ?? false;
}

export function ackVoiceDataPortOutbound(portId: string, caller: VoiceDataPortCaller, seq: number): boolean {
  if (!isVoiceDataPortId(portId)) return false;
  return portsById.get(portId)?.handleOutboundAck(caller, seq) ?? false;
}

export function closeVoiceDataPortFromRenderer(portId: string, caller: VoiceDataPortCaller): boolean {
  if (!isVoiceDataPortId(portId)) return false;
  return portsById.get(portId)?.handleRendererClose(caller) ?? false;
}

/** Close a port from main (call end, failed start, page leave, or session teardown). */
export function closeVoiceDataPort(portId: string, reason = 'closed'): void {
  if (!isVoiceDataPortId(portId)) return;
  portsById.get(portId)?.close(reason);
}

/** Close any port held by a sender (e.g. window closed, reloaded, navigated, or crashed), optionally excluding the live owner's port. */
export function closeVoiceDataPortsForSender(senderId: number, reason = 'page_left', excludePortId?: string | null): void {
  const portId = activePortBySender.get(senderId);
  if (portId && portId !== excludePortId) portsById.get(portId)?.close(reason);
}

/** Read-only status for tests and diagnostics (no secrets). */
export function hasActiveVoiceDataPort(portId: string): boolean {
  return portsById.has(portId);
}

/** Tests only: close and clear all ports. */
export function _resetVoiceDataPortsForTesting(): void {
  for (const port of [...portsById.values()]) port.close('test_reset');
  portsById.clear();
  activePortBySender.clear();
  endedSessionPorts.clear();
}
