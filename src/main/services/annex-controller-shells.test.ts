import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';

const pty = vi.hoisted(() => ({ running: new Set<string>(), killShell: vi.fn(), isRunning: vi.fn(), getShellCwd: vi.fn(), resize: vi.fn() }));
vi.mock('./pty-manager', () => pty);
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../telemetry/facade', () => ({ tel: { exception: vi.fn() } }));

import { ControllerShells, MAX_SHELLS_PER_CONNECTION, SHELL_REATTACH_GRACE_MS, TERMINAL_UNAVAILABLE, type ShellDevice } from './annex-controller-shells';

type Socket = WebSocket & { device: ShellDevice };
const PHONE: ShellDevice = { fingerprint: 'phone', pin: 'pin' };
const socket = (device = PHONE) => ({ readyState: 1, device }) as unknown as Socket;
const screen = (data: string, seq: number) => ({ data, seq, cols: 80, rows: 24 });

describe('ControllerShells', () => {
  const allowed = vi.fn((_device: ShellDevice) => true);
  const readScreen = vi.fn<(id: string, type: string) => Promise<ReturnType<typeof screen> | null>>();
  const parked = new Set<WebSocket>();
  let sent: Array<{ ws: WebSocket; type: string; payload: Record<string, unknown> }>;
  let shells: ControllerShells;

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    parked.clear();
    allowed.mockReset().mockReturnValue(true);
    readScreen.mockReset().mockResolvedValue(screen('screen', 100));
    pty.running.clear();
    pty.killShell.mockReset().mockImplementation((id: string) => pty.running.delete(id));
    pty.isRunning.mockReset().mockImplementation((id: string) => pty.running.has(id));
    shells = new ControllerShells({
      deviceOf: (ws) => (ws as Socket).device,
      deviceAllowed: allowed,
      controlAllowed: (ws) => allowed((ws as Socket).device),
      stillPaired: (ws) => ws.readyState === 1 && allowed((ws as Socket).device),
      isParked: (ws) => parked.has(ws),
      running: () => true,
      readScreen,
      send: (ws, frame) => sent.push({ ws, ...JSON.parse(frame) }),
    });
  });
  afterEach(() => { vi.useRealTimers(); });

  const start = (id: string, ws: WebSocket) => { pty.running.add(id); return shells.claim(id, ws); };
  const frames = (ws: WebSocket) => sent.filter((frame) => frame.ws === ws).map(({ type, payload }) => ({ type, payload }));
  const output = (ws: WebSocket) => frames(ws).filter(({ type }) => type === 'pty:data').map(({ payload }) => payload.data);
  const codes = (ws: WebSocket) => frames(ws).filter(({ type }) => type === 'error').map(({ payload }) => payload.code);

  it('leaves the output and exit of any other terminal to the caller', () => {
    expect(shells.publish('desktop', { data: 'x' })).toBe(false);
    expect(shells.exited('desktop', 0)).toBe(false);
    expect(sent).toEqual([]);
  });

  describe('output held while the app is in the background', () => {
    const hold = (ws: WebSocket, ...chunks: Array<{ data: string; outputSeq?: number }>) => {
      parked.add(ws);
      for (const chunk of chunks) expect(shells.publish('s', chunk)).toBe(true);
      expect(output(ws)).toEqual([]);
    };
    const tooMuch = { data: 'x'.repeat(256 * 1024 + 1), outputSeq: 50 };

    it('keeps the order when more arrives before the app is in front again', () => {
      const ws = socket();
      start('s', ws);
      hold(ws, { data: 'a', outputSeq: 1 }, { data: 'b', outputSeq: 2 });
      parked.delete(ws);
      shells.publish('s', { data: 'c', outputSeq: 3 });
      expect(output(ws)).toEqual([]);
      shells.resume(ws);
      shells.publish('s', { data: 'd', outputSeq: 4 });
      expect(output(ws)).toEqual(['a', 'b', 'c', 'd']);
    });

    it('sends the screen instead of too much output, then only what that screen lacks', async () => {
      const ws = socket();
      start('s', ws);
      hold(ws, tooMuch);
      parked.delete(ws);
      shells.resume(ws);
      shells.publish('s', { data: 'on screen', outputSeq: 100 });
      shells.publish('s', { data: 'after', outputSeq: 105 });
      await vi.runAllTimersAsync();
      expect(frames(ws)).toMatchObject([
        { type: 'pty:reattach-shell:ack', payload: { sessionId: 's', buffer: 'screen', outputSeq: 100 } },
        { type: 'pty:data', payload: { data: 'after', outputSeq: 105 } },
      ]);
    });

    it('starts over when the app goes to the background again meanwhile', async () => {
      const ws = socket();
      start('s', ws);
      hold(ws, tooMuch);
      parked.delete(ws);
      shells.resume(ws);
      parked.add(ws);
      await vi.runAllTimersAsync();
      expect(frames(ws)).toEqual([]);
      parked.delete(ws);
      shells.resume(ws);
      await vi.runAllTimersAsync();
      expect(frames(ws)).toMatchObject([{ type: 'pty:reattach-shell:ack', payload: { buffer: 'screen' } }]);
    });

    it.each([
      ['there is no faithful screen', () => readScreen.mockResolvedValue(null)],
      ['the screen can\'t be read', () => readScreen.mockRejectedValue(new Error('gone'))],
    ])('says so when %s, and goes on with live output', async (_name, fail) => {
      const ws = socket();
      start('s', ws);
      hold(ws, tooMuch);
      fail();
      parked.delete(ws);
      shells.resume(ws);
      await vi.runAllTimersAsync();
      expect(codes(ws)).toEqual([TERMINAL_UNAVAILABLE]);
      shells.publish('s', { data: 'live' });
      expect(output(ws)).toEqual(['live']);
    });

    it('sends nothing to a socket that lost the shell or its access while the screen was read', async () => {
      const ws = socket(), next = socket();
      start('s', ws);
      hold(ws, tooMuch);
      parked.delete(ws);
      shells.resume(ws);
      shells.claim('s', next);
      await vi.runAllTimersAsync();
      expect(sent).toEqual([]);

      hold(next, tooMuch);
      parked.delete(next);
      shells.resume(next);
      allowed.mockReturnValue(false);
      await vi.runAllTimersAsync();
      expect(sent).toEqual([]);
    });
  });

  describe('a dropped connection', () => {
    it('keeps running shells for their device and ends them when their time is up, saying so once it asks', async () => {
      const ws = socket(), back = socket();
      start('s', ws);
      shells.claim('stopped', ws);
      shells.disconnected(ws, false);
      expect([...shells.detached.keys()]).toEqual(['s']);
      expect(shells.isAnothers(back, 's')).toBe(true);
      vi.advanceTimersByTime(SHELL_REATTACH_GRACE_MS);
      expect(pty.running.has('s')).toBe(false);
      await shells.reattach(back, { sessionId: 's' });
      expect(codes(back)).toEqual(['session_expired']);
    });

    it.each([
      ['its pairing was removed', true, true],
      ['its device is no longer allowed', false, false],
    ])('ends them at once when %s', (_name, revoked, deviceAllowed) => {
      const ws = socket();
      start('s', ws);
      allowed.mockReturnValue(deviceAllowed);
      shells.disconnected(ws, revoked);
      expect(shells.has('s')).toBe(false);
      expect(pty.running.size).toBe(0);
    });

    it('keeps the time a shell had left when taking it back fails', async () => {
      const ws = socket(), back = socket();
      start('s', ws);
      shells.disconnected(ws, false);
      vi.advanceTimersByTime(SHELL_REATTACH_GRACE_MS - 1000);
      readScreen.mockResolvedValue(null);
      await shells.reattach(back, { sessionId: 's' });
      expect(codes(back)).toEqual([TERMINAL_UNAVAILABLE]);
      expect(pty.running.has('s')).toBe(true);
      vi.advanceTimersByTime(1000);
      expect(pty.running.has('s')).toBe(false);
    });

    it('no longer waits for its device once a socket has claimed it', () => {
      const ws = socket(), next = socket();
      start('s', ws);
      shells.disconnected(ws, false);
      shells.claim('s', next);
      expect(shells.detached.has('s')).toBe(false);
      vi.advanceTimersByTime(SHELL_REATTACH_GRACE_MS);
      expect(pty.running.has('s')).toBe(true);
      expect(shells.owners.get('s')).toBe(next);
    });

    it('counts shells waiting for a device toward its limit', () => {
      const ws = socket(), back = socket(), other = socket({ fingerprint: 'other', pin: 'pin' });
      for (let i = 0; i < MAX_SHELLS_PER_CONNECTION; i++) start(`s${i}`, ws);
      shells.disconnected(ws, false);
      expect(shells.isFull(back)).toBe(true);
      expect(shells.isFull(back, 's0')).toBe(false);
      expect(shells.isFull(other)).toBe(false);
    });
  });

  it('closes a shell only for the socket that has it, or for the device it waits for', () => {
    const ws = socket(), back = socket(), other = socket({ fingerprint: 'other', pin: 'pin' });
    start('s', ws);
    expect(shells.close(back, 's')).toBe(false);
    shells.disconnected(ws, false);
    expect(shells.close(other, 's')).toBe(false);
    expect(pty.running.has('s')).toBe(true);
    expect(shells.close(back, 's')).toBe(true);
    expect(pty.running.has('s')).toBe(false);
    expect(frames(back)).toEqual([{ type: 'pty:close:ack', payload: { sessionId: 's' } }]);
  });

  it('ends what a removed pairing left, and spares a newer pairing of the same device', () => {
    const before = socket({ ...PHONE, incarnation: '1' }), after = socket({ ...PHONE, incarnation: '2' });
    start('waiting', before);
    shells.disconnected(before, false);
    start('old', before);
    start('new', after);
    shells.addTombstone('ended', { device: before.device, code: 'session_exited', at: Date.now() });
    shells.endForDevice('phone', '1');
    expect([...pty.running]).toEqual(['new']);
    expect(shells.tombstones.size).toBe(0);
    shells.endForDevice('phone');
    expect(pty.running.size).toBe(0);
  });
});
