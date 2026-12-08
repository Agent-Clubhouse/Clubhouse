/**
 * Per-call data-port relay tests:
 * - binding of sender, BrowserWindow, session, media offer, and generation;
 * - rejection of wrong sender, wrong window, wrong session, wrong offer SDP, and port reuse;
 * - strict ordering, 1 MiB frame cap, inbound/outbound backpressure bounds;
 * - fail-closed teardown with zero frames delivered after close.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { VOICE_DATA_PORT_MAX_FRAME_BYTES } from '../../../shared/voice';
import {
  DATA_PORT_MAX_INBOUND_QUEUE,
  DATA_PORT_MAX_OUTBOUND_INFLIGHT_BYTES,
  DATA_PORT_MAX_OUTBOUND_INFLIGHT_FRAMES,
  _resetVoiceDataPortsForTesting,
  ackVoiceDataPortOutbound,
  attachVoiceDataPort,
  bindVoiceDataPortSession,
  claimVoiceDataPort,
  closeVoiceDataPort,
  closeVoiceDataPortFromRenderer,
  closeVoiceDataPortsForSender,
  createVoiceDataPort,
  hasActiveVoiceDataPort,
  notifyVoiceDataPortOpen,
  relayVoiceDataPortFrame,
  type VoiceDataPortSender,
} from './voice-data-port';

const OFFER_A = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\na=ice-pwd:offerA\r\n';
const OFFER_B = 'v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\na=ice-pwd:offerB\r\n';

function makeSender(senderId = 10, windowId = 100) {
  let destroyed = false;
  const sentFrames: Array<{ portId: string; seq: number; frame: string }> = [];
  const sentCloses: Array<{ portId: string }> = [];
  const sender: VoiceDataPortSender = {
    senderId,
    windowId,
    isDestroyed: () => destroyed,
    sendFrame: (payload) => { sentFrames.push(payload); },
    sendClose: (payload) => { sentCloses.push(payload); },
  };
  return {
    sender,
    sentFrames,
    sentCloses,
    destroy: () => { destroyed = true; },
  };
}

beforeEach(() => {
  _resetVoiceDataPortsForTesting();
});

describe('per-call data-port binding (sender, window, session, media)', () => {
  it('enforces sender, window, offer SDP, and session checks and refuses reuse', () => {
    const s = makeSender(10, 100);
    const { portId } = createVoiceDataPort(s.sender);
    expect(hasActiveVoiceDataPort(portId)).toBe(true);

    // Wrong sender or wrong window cannot claim.
    expect(claimVoiceDataPort(portId, { senderId: 11, windowId: 100 }, OFFER_A)).toBe(false);
    expect(claimVoiceDataPort(portId, { senderId: 10, windowId: 101 }, OFFER_A)).toBe(false);

    // Correct sender + window claims for OFFER_A; second claim refused.
    expect(claimVoiceDataPort(portId, { senderId: 10, windowId: 100 }, OFFER_A)).toBe(true);
    expect(claimVoiceDataPort(portId, { senderId: 10, windowId: 100 }, OFFER_A)).toBe(false);

    // Wrong offer SDP cannot attach; correct offer attaches once and cannot be reused.
    expect(attachVoiceDataPort(portId, OFFER_B)).toBeNull();
    const channel = attachVoiceDataPort(portId, OFFER_A);
    expect(channel).not.toBeNull();
    expect(attachVoiceDataPort(portId, OFFER_A)).toBeNull();

    // Bind session id once; cannot rebind.
    expect(bindVoiceDataPortSession(portId, 'azvl_sess_1')).toBe(true);
    expect(bindVoiceDataPortSession(portId, 'azvl_sess_2')).toBe(false);

    const frames: string[] = [];
    const opened = vi.fn();
    channel!.onOpen(opened);
    channel!.onFrame((f) => frames.push(f));

    // Wrong sender, wrong window, or wrong session are ignored.
    expect(notifyVoiceDataPortOpen(portId, { senderId: 99, windowId: 100, sessionId: 'azvl_sess_1' })).toBe(false);
    expect(notifyVoiceDataPortOpen(portId, { senderId: 10, windowId: 999, sessionId: 'azvl_sess_1' })).toBe(false);
    expect(notifyVoiceDataPortOpen(portId, { senderId: 10, windowId: 100, sessionId: 'azvl_other' })).toBe(false);
    expect(opened).not.toHaveBeenCalled();

    // Correct caller opens and relays frames in order.
    expect(notifyVoiceDataPortOpen(portId, { senderId: 10, windowId: 100, sessionId: 'azvl_sess_1' })).toBe(true);
    expect(opened).toHaveBeenCalledTimes(1);

    expect(relayVoiceDataPortFrame(portId, { senderId: 99, windowId: 100, sessionId: 'azvl_sess_1' }, 0, '{"type":"fake"}')).toBe(false);
    expect(relayVoiceDataPortFrame(portId, { senderId: 10, windowId: 999, sessionId: 'azvl_sess_1' }, 0, '{"type":"fake"}')).toBe(false);
    expect(relayVoiceDataPortFrame(portId, { senderId: 10, windowId: 100, sessionId: 'azvl_wrong' }, 0, '{"type":"fake"}')).toBe(false);
    expect(frames).toEqual([]);

    expect(relayVoiceDataPortFrame(portId, { senderId: 10, windowId: 100, sessionId: 'azvl_sess_1' }, 0, '{"type":"ok","n":1}')).toBe(true);
    expect(relayVoiceDataPortFrame(portId, { senderId: 10, windowId: 100, sessionId: 'azvl_sess_1' }, 1, '{"type":"ok","n":2}')).toBe(true);
    expect(frames).toEqual(['{"type":"ok","n":1}', '{"type":"ok","n":2}']);
  });

  it('tears down cleanly on close, renderer close, and sender page leave, delivering nothing after close', () => {
    const s = makeSender(20, 200);
    const { portId } = createVoiceDataPort(s.sender);
    expect(claimVoiceDataPort(portId, { senderId: 20, windowId: 200 }, OFFER_A)).toBe(true);
    const channel = attachVoiceDataPort(portId, OFFER_A)!;
    const frames: string[] = [];
    const onClosed = vi.fn();
    channel.onFrame((f) => frames.push(f));
    channel.onClosed(onClosed);
    notifyVoiceDataPortOpen(portId, { senderId: 20, windowId: 200 });

    channel.close();
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(hasActiveVoiceDataPort(portId)).toBe(false);
    expect(s.sentCloses).toEqual([{ portId }]);

    // No further frames accepted or delivered; outbound send throws.
    expect(relayVoiceDataPortFrame(portId, { senderId: 20, windowId: 200 }, 0, '{"late":true}')).toBe(false);
    expect(frames).toEqual([]);
    expect(() => channel.send('{"after":"close"}')).toThrow();

    // Renderer close and sender page leave also tear down cleanly.
    const { portId: port2 } = createVoiceDataPort(s.sender);
    expect(claimVoiceDataPort(port2, { senderId: 20, windowId: 200 }, OFFER_A)).toBe(true);
    const ch2 = attachVoiceDataPort(port2, OFFER_A)!;
    const closed2 = vi.fn();
    ch2.onClosed(closed2);
    expect(closeVoiceDataPortFromRenderer(port2, { senderId: 21, windowId: 200 })).toBe(false);
    expect(closeVoiceDataPortFromRenderer(port2, { senderId: 20, windowId: 200 })).toBe(true);
    expect(closed2).toHaveBeenCalledTimes(1);
    expect(hasActiveVoiceDataPort(port2)).toBe(false);

    const { portId: port3 } = createVoiceDataPort(s.sender);
    expect(claimVoiceDataPort(port3, { senderId: 20, windowId: 200 }, OFFER_A)).toBe(true);
    const ch3 = attachVoiceDataPort(port3, OFFER_A)!;
    const closed3 = vi.fn();
    ch3.onClosed(closed3);
    closeVoiceDataPortsForSender(20, 'page_left');
    expect(closed3).toHaveBeenCalledTimes(1);
    expect(hasActiveVoiceDataPort(port3)).toBe(false);
    closeVoiceDataPort(port3);
    expect(closed3).toHaveBeenCalledTimes(1);
  });
});

describe('bounded relay, ordering, size cap, and backpressure', () => {
  it('closes fail-closed on out-of-order or > 1 MiB inbound frames', () => {
    const s = makeSender(30, 300);
    const { portId } = createVoiceDataPort(s.sender);
    claimVoiceDataPort(portId, { senderId: 30, windowId: 300 }, OFFER_A);
    const ch = attachVoiceDataPort(portId, OFFER_A)!;
    const closed = vi.fn();
    const frames: string[] = [];
    ch.onFrame((f) => frames.push(f));
    ch.onClosed(closed);

    // Out-of-order seq 1 before 0 closes fail-closed.
    expect(relayVoiceDataPortFrame(portId, { senderId: 30, windowId: 300 }, 1, '{}')).toBe(false);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(frames).toEqual([]);

    // Oversized (> 1 MiB) frame closes fail-closed.
    const { portId: port2 } = createVoiceDataPort(s.sender);
    claimVoiceDataPort(port2, { senderId: 30, windowId: 300 }, OFFER_A);
    const ch2 = attachVoiceDataPort(port2, OFFER_A)!;
    const closed2 = vi.fn();
    ch2.onClosed(closed2);
    const huge = 'a'.repeat(VOICE_DATA_PORT_MAX_FRAME_BYTES + 1);
    expect(relayVoiceDataPortFrame(port2, { senderId: 30, windowId: 300 }, 0, huge)).toBe(false);
    expect(closed2).toHaveBeenCalledTimes(1);
  });

  it('closes fail-closed when inbound pending queue exceeds its bound rather than dropping silently', () => {
    const s = makeSender(31, 301);
    const { portId } = createVoiceDataPort(s.sender);
    claimVoiceDataPort(portId, { senderId: 31, windowId: 301 }, OFFER_A);
    const ch = attachVoiceDataPort(portId, OFFER_A)!;
    const closed = vi.fn();
    ch.onClosed(closed);

    // Queue up to DATA_PORT_MAX_INBOUND_QUEUE before any onFrame listener attaches.
    for (let i = 0; i < DATA_PORT_MAX_INBOUND_QUEUE; i++) {
      expect(relayVoiceDataPortFrame(portId, { senderId: 31, windowId: 301 }, i, `{"i":${i}}`)).toBe(true);
    }
    expect(closed).not.toHaveBeenCalled();

    // One more overflows and closes the port fail-closed.
    expect(relayVoiceDataPortFrame(portId, { senderId: 31, windowId: 301 }, DATA_PORT_MAX_INBOUND_QUEUE, '{"overflow":true}')).toBe(false);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(hasActiveVoiceDataPort(portId)).toBe(false);
  });

  it('enforces outbound frame-count and byte backpressure bounds and resumes after renderer ack', () => {
    const s = makeSender(32, 302);
    const { portId } = createVoiceDataPort(s.sender);
    claimVoiceDataPort(portId, { senderId: 32, windowId: 302 }, OFFER_A);
    const ch = attachVoiceDataPort(portId, OFFER_A)!;

    // Cannot send before open.
    expect(() => ch.send('{"early":true}')).toThrow();
    notifyVoiceDataPortOpen(portId, { senderId: 32, windowId: 302 });

    // Fill outbound frame-count bound.
    for (let i = 0; i < DATA_PORT_MAX_OUTBOUND_INFLIGHT_FRAMES; i++) {
      ch.send(`{"n":${i}}`);
    }
    expect(s.sentFrames).toHaveLength(DATA_PORT_MAX_OUTBOUND_INFLIGHT_FRAMES);
    // Next send throws synchronously without sending anything.
    expect(() => ch.send('{"blocked":true}')).toThrow(/backpressure/i);
    expect(s.sentFrames).toHaveLength(DATA_PORT_MAX_OUTBOUND_INFLIGHT_FRAMES);

    // Ack from wrong sender does nothing; ack from owner frees a slot.
    expect(ackVoiceDataPortOutbound(portId, { senderId: 99, windowId: 302 }, 0)).toBe(false);
    expect(() => ch.send('{"stillBlocked":true}')).toThrow(/backpressure/i);
    expect(ackVoiceDataPortOutbound(portId, { senderId: 32, windowId: 302 }, 0)).toBe(true);
    expect(() => ch.send('{"resumed":true}')).not.toThrow();

    // Byte backpressure bound on a fresh port.
    const { portId: port2 } = createVoiceDataPort(s.sender);
    claimVoiceDataPort(port2, { senderId: 32, windowId: 302 }, OFFER_A);
    const ch2 = attachVoiceDataPort(port2, OFFER_A)!;
    notifyVoiceDataPortOpen(port2, { senderId: 32, windowId: 302 });
    const chunk = 'x'.repeat(Math.floor(DATA_PORT_MAX_OUTBOUND_INFLIGHT_BYTES / 2));
    ch2.send(chunk);
    ch2.send(chunk);
    expect(() => ch2.send('y')).toThrow(/backpressure/i);
  });
});
