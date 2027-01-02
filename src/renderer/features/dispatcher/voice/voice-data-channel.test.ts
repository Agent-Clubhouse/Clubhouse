import { describe, expect, it, vi } from 'vitest';
import {
  VOICE_DATA_PORT_MAX_FRAME_BYTES,
  type VoiceDataPortClosePayload,
  type VoiceDataPortSendPayload,
} from '../../../../shared/voice';
import type { VoiceCallDataPortDeps } from './voice-call';
import {
  closeVoiceDataChannel,
  relayVoiceDataChannel,
  VOICE_CLIENT_MAX_DC_BUFFERED_BYTES,
  VOICE_CLIENT_MAX_INFLIGHT_FRAMES,
  type VoiceDataChannelOwner,
} from './voice-data-channel';
import { FakeDataChannel, FakePeer } from './__tests__/voice-fakes';

const PORT_ID = 'vdp_0123456789abcdef';
const OTHER_PORT_ID = 'vdp_fedcba9876543210';
const LABEL = 'voice-live-events';

interface Harness {
  peer: FakePeer;
  dc: FakeDataChannel;
  off: () => void;
  setCurrent: (active: boolean) => void;
  owner: {
    current: ReturnType<typeof vi.fn<() => boolean>>;
    fail: ReturnType<typeof vi.fn<() => void>>;
    closedByMain: ReturnType<typeof vi.fn<() => void>>;
  };
  dataPort: {
    open: ReturnType<typeof vi.fn<(portId: string) => Promise<boolean>>>;
    sendFrame: ReturnType<typeof vi.fn<(portId: string, seq: number, frame: string) => Promise<boolean>>>;
    ack: ReturnType<typeof vi.fn<(portId: string, seq: number) => Promise<boolean>>>;
    close: ReturnType<typeof vi.fn<(portId: string) => Promise<boolean>>>;
    onSend: ReturnType<typeof vi.fn>;
    onClose: ReturnType<typeof vi.fn>;
  };
  sendListeners: Set<(payload: VoiceDataPortSendPayload) => void>;
  closeListeners: Set<(payload: VoiceDataPortClosePayload) => void>;
  emitSend: (payload: VoiceDataPortSendPayload) => void;
  emitClose: (payload: VoiceDataPortClosePayload) => void;
}

function setupRelay(): Harness {
  const peer = new FakePeer();
  let isCurrent = true;
  const owner = {
    current: vi.fn(() => isCurrent),
    fail: vi.fn(),
    closedByMain: vi.fn(),
  };
  const sendListeners = new Set<(payload: VoiceDataPortSendPayload) => void>();
  const closeListeners = new Set<(payload: VoiceDataPortClosePayload) => void>();
  const dataPort = {
    open: vi.fn(async (_portId: string) => true),
    sendFrame: vi.fn(async (_portId: string, _seq: number, _frame: string) => true),
    ack: vi.fn(async (_portId: string, _seq: number) => true),
    close: vi.fn(async (_portId: string) => true),
    onSend: vi.fn((listener: (payload: VoiceDataPortSendPayload) => void) => {
      sendListeners.add(listener);
      return () => { sendListeners.delete(listener); };
    }),
    onClose: vi.fn((listener: (payload: VoiceDataPortClosePayload) => void) => {
      closeListeners.add(listener);
      return () => { closeListeners.delete(listener); };
    }),
  };

  const relay = relayVoiceDataChannel(
    peer as unknown as RTCPeerConnection,
    PORT_ID,
    LABEL,
    dataPort as unknown as VoiceCallDataPortDeps,
    owner as VoiceDataChannelOwner,
  );
  const dc = relay.channel as unknown as FakeDataChannel;
  return {
    peer,
    dc,
    off: relay.off,
    setCurrent: (active: boolean) => { isCurrent = active; },
    owner,
    dataPort,
    sendListeners,
    closeListeners,
    emitSend: (payload) => { for (const l of [...sendListeners]) l(payload); },
    emitClose: (payload) => { for (const l of [...closeListeners]) l(payload); },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('relayVoiceDataChannel lifecycle', () => {
  it('creates the channel with the given label and opens the main data port on dc.onopen', async () => {
    const h = setupRelay();
    expect(h.peer.createDataChannel).toHaveBeenCalledWith(LABEL);
    expect(h.dc.label).toBe(LABEL);

    h.dc.fireOpen();
    await flushMicrotasks();

    expect(h.dataPort.open).toHaveBeenCalledWith(PORT_ID);
    expect(h.owner.fail).not.toHaveBeenCalled();
  });

  it('ignores dc.onopen when the owner is no longer current', async () => {
    const h = setupRelay();
    h.setCurrent(false);
    h.dc.fireOpen();
    await flushMicrotasks();
    expect(h.dataPort.open).not.toHaveBeenCalled();
    expect(h.owner.fail).not.toHaveBeenCalled();
  });

  it('fails closed if dataPort.open resolves false while current, or rejects', async () => {
    const h = setupRelay();
    h.dataPort.open.mockResolvedValueOnce(false);
    h.dc.fireOpen();
    await flushMicrotasks();
    expect(h.owner.fail).toHaveBeenCalledTimes(1);

    h.owner.fail.mockClear();
    h.dataPort.open.mockRejectedValueOnce(new Error('ipc down'));
    h.dc.fireOpen();
    await flushMicrotasks();
    expect(h.owner.fail).toHaveBeenCalledTimes(1);
  });

  it('does not fail when dataPort.open resolves false after owner stops being current', async () => {
    const h = setupRelay();
    let resolveOpen!: (ok: boolean) => void;
    h.dataPort.open.mockReturnValueOnce(new Promise<boolean>((resolve) => { resolveOpen = resolve; }));

    h.dc.fireOpen();
    h.setCurrent(false);
    resolveOpen(false);
    await flushMicrotasks();
    expect(h.owner.fail).not.toHaveBeenCalled();
  });

  it('fails closed on dc.onclose and dc.onerror only while current', () => {
    const h = setupRelay();
    h.dc.fireClose();
    expect(h.owner.fail).toHaveBeenCalledTimes(1);

    h.dc.onerror?.();
    expect(h.owner.fail).toHaveBeenCalledTimes(2);

    h.owner.fail.mockClear();
    h.setCurrent(false);
    h.dc.fireClose();
    h.dc.onerror?.();
    expect(h.owner.fail).not.toHaveBeenCalled();
  });
});

describe('relayVoiceDataChannel inbound frames (channel -> main)', () => {
  it('forwards valid string frames strictly in order with monotonic sequence numbers', async () => {
    const h = setupRelay();
    h.dc.fireMessage('');
    h.dc.fireMessage('{"type":"session.created"}');
    h.dc.fireMessage('héllo 😀');
    await flushMicrotasks();

    expect(h.dataPort.sendFrame.mock.calls).toEqual([
      [PORT_ID, 0, ''],
      [PORT_ID, 1, '{"type":"session.created"}'],
      [PORT_ID, 2, 'héllo 😀'],
    ]);
    expect(h.owner.fail).not.toHaveBeenCalled();
  });

  it('ignores inbound messages when owner is not current', () => {
    const h = setupRelay();
    h.setCurrent(false);
    h.dc.fireMessage('ignored');
    h.dc.fireMessage(new Uint8Array([1, 2, 3]));
    expect(h.dataPort.sendFrame).not.toHaveBeenCalled();
    expect(h.owner.fail).not.toHaveBeenCalled();
  });

  it.each([
    ['ArrayBuffer', new ArrayBuffer(8)],
    ['Uint8Array', new Uint8Array([1, 2])],
    ['null', null],
    ['undefined', undefined],
    ['object', { frame: 'x' }],
    ['number', 123],
  ])('fails closed on non-string inbound payload (%s)', (_label, payload) => {
    const h = setupRelay();
    h.dc.fireMessage(payload);
    expect(h.owner.fail).toHaveBeenCalledTimes(1);
    expect(h.dataPort.sendFrame).not.toHaveBeenCalled();
  });

  it('enforces the exact UTF-8 byte limit on inbound frames (including multibyte characters)', async () => {
    const h = setupRelay();
    const exactMax = 'a'.repeat(VOICE_DATA_PORT_MAX_FRAME_BYTES);
    h.dc.fireMessage(exactMax);
    await flushMicrotasks();
    expect(h.dataPort.sendFrame).toHaveBeenCalledWith(PORT_ID, 0, exactMax);
    expect(h.owner.fail).not.toHaveBeenCalled();

    // 1 byte over ASCII limit fails closed.
    h.dc.fireMessage('a'.repeat(VOICE_DATA_PORT_MAX_FRAME_BYTES + 1));
    expect(h.owner.fail).toHaveBeenCalledTimes(1);
    expect(h.dataPort.sendFrame).toHaveBeenCalledTimes(1);

    // 4-byte UTF-8 emoji: fewer JS chars than limit, but > 1 MiB in UTF-8 bytes.
    h.owner.fail.mockClear();
    const multibyteOver = '😀'.repeat(Math.floor(VOICE_DATA_PORT_MAX_FRAME_BYTES / 4) + 1);
    expect(multibyteOver.length).toBeLessThan(VOICE_DATA_PORT_MAX_FRAME_BYTES);
    h.dc.fireMessage(multibyteOver);
    expect(h.owner.fail).toHaveBeenCalledTimes(1);
    expect(h.dataPort.sendFrame).toHaveBeenCalledTimes(1);
  });

  it('falls back to conservative byte estimation when TextEncoder is unavailable', async () => {
    const origTextEncoder = globalThis.TextEncoder;
    Object.defineProperty(globalThis, 'TextEncoder', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    try {
      const h = setupRelay();
      h.dc.fireMessage('small');
      await flushMicrotasks();
      expect(h.dataPort.sendFrame).toHaveBeenCalledWith(PORT_ID, 0, 'small');
      expect(h.owner.fail).not.toHaveBeenCalled();

      // Fallback estimates length * 3 bytes.
      const overByFallback = 'x'.repeat(Math.floor(VOICE_DATA_PORT_MAX_FRAME_BYTES / 3) + 1);
      h.dc.fireMessage(overByFallback);
      expect(h.owner.fail).toHaveBeenCalledTimes(1);
      expect(h.dataPort.sendFrame).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(globalThis, 'TextEncoder', {
        configurable: true,
        writable: true,
        value: origTextEncoder,
      });
    }
  });

  it('enforces the in-flight frame backpressure limit and frees slots as frames settle', async () => {
    const h = setupRelay();
    const resolvers: Array<(ok: boolean) => void> = [];
    h.dataPort.sendFrame.mockImplementation(() => new Promise<boolean>((resolve) => {
      resolvers.push(resolve);
    }));

    for (let i = 0; i < VOICE_CLIENT_MAX_INFLIGHT_FRAMES; i++) {
      h.dc.fireMessage(`msg-${i}`);
    }
    expect(h.dataPort.sendFrame).toHaveBeenCalledTimes(VOICE_CLIENT_MAX_INFLIGHT_FRAMES);
    expect(h.owner.fail).not.toHaveBeenCalled();

    // 65th concurrent frame exceeds backpressure bound and fails closed without sending.
    h.dc.fireMessage('overflow');
    expect(h.owner.fail).toHaveBeenCalledTimes(1);
    expect(h.dataPort.sendFrame).toHaveBeenCalledTimes(VOICE_CLIENT_MAX_INFLIGHT_FRAMES);

    // Settling one in-flight frame frees capacity for a subsequent frame with the next seq.
    h.owner.fail.mockClear();
    resolvers[0](true);
    await flushMicrotasks();
    h.dc.fireMessage('after-drain');
    expect(h.dataPort.sendFrame).toHaveBeenCalledTimes(VOICE_CLIENT_MAX_INFLIGHT_FRAMES + 1);
    expect(h.dataPort.sendFrame).toHaveBeenLastCalledWith(PORT_ID, VOICE_CLIENT_MAX_INFLIGHT_FRAMES, 'after-drain');
    expect(h.owner.fail).not.toHaveBeenCalled();
  });

  it('fails closed when sendFrame resolves false while current or rejects, and skips fail if no longer current', async () => {
    const h = setupRelay();
    h.dataPort.sendFrame.mockResolvedValueOnce(false);
    h.dc.fireMessage('bad');
    await flushMicrotasks();
    expect(h.owner.fail).toHaveBeenCalledTimes(1);

    h.owner.fail.mockClear();
    h.dataPort.sendFrame.mockRejectedValueOnce(new Error('send rejected'));
    h.dc.fireMessage('err');
    await flushMicrotasks();
    expect(h.owner.fail).toHaveBeenCalledTimes(1);

    h.owner.fail.mockClear();
    let resolveLate!: (ok: boolean) => void;
    h.dataPort.sendFrame.mockReturnValueOnce(new Promise<boolean>((resolve) => { resolveLate = resolve; }));
    h.dc.fireMessage('stale');
    h.setCurrent(false);
    resolveLate(false);
    await flushMicrotasks();
    expect(h.owner.fail).not.toHaveBeenCalled();
  });
});

describe('relayVoiceDataChannel outbound frames and main close (main -> channel)', () => {
  it('sends matching outbound frames when channel is open and acknowledges them', async () => {
    const h = setupRelay();
    h.dc.fireOpen();
    h.emitSend({ portId: PORT_ID, seq: 7, frame: '{"type":"input"}' });
    await flushMicrotasks();

    expect(h.dc.send).toHaveBeenCalledWith('{"type":"input"}');
    expect(h.dataPort.ack).toHaveBeenCalledWith(PORT_ID, 7);
    expect(h.owner.fail).not.toHaveBeenCalled();
  });

  it('ignores outbound send and close notices for other ports or when owner is not current', () => {
    const h = setupRelay();
    h.dc.fireOpen();

    h.emitSend({ portId: OTHER_PORT_ID, seq: 0, frame: 'other' });
    h.emitClose({ portId: OTHER_PORT_ID });
    expect(h.dc.send).not.toHaveBeenCalled();
    expect(h.owner.closedByMain).not.toHaveBeenCalled();
    expect(h.owner.fail).not.toHaveBeenCalled();

    h.setCurrent(false);
    h.emitSend({ portId: PORT_ID, seq: 1, frame: 'late' });
    h.emitClose({ portId: PORT_ID });
    expect(h.dc.send).not.toHaveBeenCalled();
    expect(h.owner.closedByMain).not.toHaveBeenCalled();
    expect(h.owner.fail).not.toHaveBeenCalled();
  });

  it('fails closed if outbound frame arrives while data channel is not open', () => {
    const h = setupRelay();
    // Initial readyState is 'connecting'.
    h.emitSend({ portId: PORT_ID, seq: 0, frame: 'early' });
    expect(h.owner.fail).toHaveBeenCalledTimes(1);
    expect(h.dc.send).not.toHaveBeenCalled();
    expect(h.dataPort.ack).not.toHaveBeenCalled();
  });

  it('enforces outbound size and bufferedAmount limits', () => {
    const h = setupRelay();
    h.dc.fireOpen();

    // Exact buffer boundary succeeds.
    h.dc.bufferedAmount = VOICE_CLIENT_MAX_DC_BUFFERED_BYTES - 4;
    h.emitSend({ portId: PORT_ID, seq: 0, frame: '1234' });
    expect(h.dc.send).toHaveBeenCalledWith('1234');
    expect(h.dataPort.ack).toHaveBeenCalledWith(PORT_ID, 0);
    expect(h.owner.fail).not.toHaveBeenCalled();

    // Exceeding bufferedAmount by 1 byte fails closed.
    h.dc.bufferedAmount = VOICE_CLIENT_MAX_DC_BUFFERED_BYTES - 3;
    h.emitSend({ portId: PORT_ID, seq: 1, frame: '1234' });
    expect(h.owner.fail).toHaveBeenCalledTimes(1);
    expect(h.dc.send).toHaveBeenCalledTimes(1);

    // Exceeding max frame bytes fails closed even when bufferedAmount is 0.
    h.owner.fail.mockClear();
    h.dc.bufferedAmount = 0;
    h.emitSend({ portId: PORT_ID, seq: 2, frame: 'a'.repeat(VOICE_DATA_PORT_MAX_FRAME_BYTES + 1) });
    expect(h.owner.fail).toHaveBeenCalledTimes(1);
    expect(h.dc.send).toHaveBeenCalledTimes(1);
  });

  it('fails closed without acking when dc.send throws, and swallows ack rejections', async () => {
    const h = setupRelay();
    h.dc.fireOpen();
    h.dc.send.mockImplementationOnce(() => { throw new Error('buffer full'); });

    h.emitSend({ portId: PORT_ID, seq: 3, frame: 'boom' });
    expect(h.owner.fail).toHaveBeenCalledTimes(1);
    expect(h.dataPort.ack).not.toHaveBeenCalled();

    h.owner.fail.mockClear();
    h.dataPort.ack.mockRejectedValueOnce(new Error('ack ipc closed'));
    h.emitSend({ portId: PORT_ID, seq: 4, frame: 'ok-frame' });
    await flushMicrotasks();
    expect(h.dc.send).toHaveBeenLastCalledWith('ok-frame');
    expect(h.owner.fail).not.toHaveBeenCalled();
  });

  it('notifies owner.closedByMain on matching main close and cleans up listeners via off()', () => {
    const h = setupRelay();
    expect(h.sendListeners.size).toBe(1);
    expect(h.closeListeners.size).toBe(1);

    h.emitClose({ portId: PORT_ID });
    expect(h.owner.closedByMain).toHaveBeenCalledTimes(1);

    h.off();
    expect(h.sendListeners.size).toBe(0);
    expect(h.closeListeners.size).toBe(0);

    h.dc.fireOpen();
    h.emitSend({ portId: PORT_ID, seq: 0, frame: 'after-off' });
    h.emitClose({ portId: PORT_ID });
    expect(h.dc.send).not.toHaveBeenCalled();
    expect(h.owner.closedByMain).toHaveBeenCalledTimes(1);
  });
});

describe('closeVoiceDataChannel', () => {
  it('detaches all handlers, closes the channel, and swallows close errors', () => {
    const h = setupRelay();
    expect(h.dc.onopen).not.toBeNull();
    expect(h.dc.onmessage).not.toBeNull();
    expect(h.dc.onclose).not.toBeNull();
    expect(h.dc.onerror).not.toBeNull();

    h.dc.close.mockImplementationOnce(() => { throw new Error('already closed'); });
    expect(() => closeVoiceDataChannel(h.dc as unknown as RTCDataChannel)).not.toThrow();

    expect(h.dc.onopen).toBeNull();
    expect(h.dc.onmessage).toBeNull();
    expect(h.dc.onclose).toBeNull();
    expect(h.dc.onerror).toBeNull();
    expect(h.dc.close).toHaveBeenCalledTimes(1);
  });
});
