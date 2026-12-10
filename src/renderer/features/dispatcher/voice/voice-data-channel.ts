/**
 * The per-call WebRTC data channel relay, for a backend that needs one (Azure
 * Voice Live): frames go between the channel and main's data port strictly in
 * order, bounded in size and backpressure, and anything wrong fails closed.
 *
 * Used by a call of its own (voice-call.ts) and by each leg of a group call
 * (group/group-leg-media.ts). The channel MUST be created before createOffer,
 * so the SDP negotiates it.
 */
import { VOICE_DATA_PORT_MAX_FRAME_BYTES } from '../../../../shared/voice';
import type { VoiceCallDataPortDeps } from './voice-call';

/** Client-side backpressure bounds on the per-call WebRTC data channel relay. */
export const VOICE_CLIENT_MAX_INFLIGHT_FRAMES = 64;
export const VOICE_CLIENT_MAX_DC_BUFFERED_BYTES = 256 * 1024;

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).byteLength;
  return text.length * 3;
}

export interface VoiceDataChannelOwner {
  /** Whether this relay still belongs to a call that is on. */
  current(): boolean;
  /** Something went wrong with the channel or a frame: end what it serves. */
  fail(): void;
  /** Main closed the data port. */
  closedByMain(): void;
}

export interface VoiceDataChannelRelay {
  channel: RTCDataChannel;
  /** Stops listening to main. Closing the channel and the port is the owner's. */
  off(): void;
}

export function relayVoiceDataChannel(
  peer: RTCPeerConnection,
  portId: string,
  label: string,
  dataPort: VoiceCallDataPortDeps,
  owner: VoiceDataChannelOwner,
): VoiceDataChannelRelay {
  const dc = peer.createDataChannel(label);
  let inboundSeq = 0;
  let inboundInFlight = 0;
  const fail = () => owner.fail();

  dc.onopen = () => {
    if (!owner.current()) return;
    void Promise.resolve(dataPort.open(portId)).then((ok) => {
      if (!ok && owner.current()) fail();
    }, fail);
  };

  dc.onmessage = (event: MessageEvent) => {
    if (!owner.current()) return;
    const data = event.data;
    if (typeof data !== 'string' || utf8ByteLength(data) > VOICE_DATA_PORT_MAX_FRAME_BYTES) {
      fail();
      return;
    }
    if (inboundInFlight >= VOICE_CLIENT_MAX_INFLIGHT_FRAMES) {
      // Bounded relay: close fail-closed rather than dropping silently or queuing unboundedly.
      fail();
      return;
    }
    const seq = inboundSeq++;
    inboundInFlight++;
    void Promise.resolve(dataPort.sendFrame(portId, seq, data)).then((ok) => {
      inboundInFlight = Math.max(0, inboundInFlight - 1);
      if (!ok && owner.current()) fail();
    }, () => {
      inboundInFlight = Math.max(0, inboundInFlight - 1);
      fail();
    });
  };

  dc.onclose = () => { if (owner.current()) fail(); };
  dc.onerror = () => { if (owner.current()) fail(); };

  const offSend = dataPort.onSend((payload) => {
    if (!owner.current() || payload.portId !== portId) return;
    if (dc.readyState !== 'open') { fail(); return; }
    const bytes = utf8ByteLength(payload.frame);
    if (bytes > VOICE_DATA_PORT_MAX_FRAME_BYTES || dc.bufferedAmount + bytes > VOICE_CLIENT_MAX_DC_BUFFERED_BYTES) {
      fail();
      return;
    }
    try {
      dc.send(payload.frame);
    } catch {
      // telemetry-exempt: fail-closed teardown on data channel send error.
      fail();
      return;
    }
    void Promise.resolve(dataPort.ack(portId, payload.seq)).catch((): void => undefined);
  });

  const offClose = dataPort.onClose((payload) => {
    if (!owner.current() || payload.portId !== portId) return;
    owner.closedByMain();
  });

  return { channel: dc, off: () => { offSend(); offClose(); } };
}

/** Drop the channel's handlers and close it. */
export function closeVoiceDataChannel(dc: RTCDataChannel): void {
  dc.onopen = null;
  dc.onmessage = null;
  dc.onclose = null;
  dc.onerror = null;
  try { dc.close(); } catch { /* telemetry-exempt: already closed. */ }
}
