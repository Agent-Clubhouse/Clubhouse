import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { SatelliteLink, type LinkHalt } from './annex-satellite-link';

const INTERVAL = 30_000;
const PONG = 10_000;

function fakeSocket() {
  const ws = { readyState: 1, ping: vi.fn(), close: vi.fn(), terminate: vi.fn() };
  return Object.assign(ws, { ws: ws as unknown as WebSocket });
}

describe('SatelliteLink', () => {
  let link: SatelliteLink;
  const onDead = vi.fn();

  function open() {
    const socket = fakeSocket();
    link.attach(socket.ws);
    link.startHeartbeat(INTERVAL, PONG, onDead);
    return socket;
  }

  beforeEach(() => { vi.useFakeTimers(); onDead.mockReset(); link = new SatelliteLink('aa:01'); });
  afterEach(() => { vi.useRealTimers(); });

  // Every way a socket is let go. None may leave a socket, a heartbeat or a pong deadline behind.
  const exits: Array<{ name: string; exit: (l: SatelliteLink) => void; closed: 'close' | 'terminate' | null }> = [
    { name: 'it closed or failed by itself', exit: (l) => l.release('gone'), closed: null },
    { name: 'release, terminate', exit: (l) => l.release('terminate'), closed: 'terminate' },
    { name: 'release, close', exit: (l) => l.release('close'), closed: 'close' },
    { name: 'stop, terminate', exit: (l) => l.stop('terminate'), closed: 'terminate' },
    { name: 'stop, close', exit: (l) => l.stop('close'), closed: 'close' },
    { name: 'a new socket', exit: (l) => { l.attach(fakeSocket().ws); l.release('gone'); }, closed: 'terminate' },
  ];
  for (const during of ['between pings', 'while a pong is due'] as const) {
    it.each(exits)(`$name ${during}: nothing is left running`, ({ exit, closed }) => {
      const socket = open();
      if (during === 'while a pong is due') vi.advanceTimersByTime(INTERVAL);
      const pings = socket.ping.mock.calls.length;
      exit(link);
      expect(link.socket).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      expect(socket.close).toHaveBeenCalledTimes(closed === 'close' ? 1 : 0);
      expect(socket.terminate).toHaveBeenCalledTimes(closed === 'terminate' ? 1 : 0);
      vi.advanceTimersByTime(INTERVAL + PONG);
      expect(socket.ping).toHaveBeenCalledTimes(pings);
      expect(onDead).not.toHaveBeenCalled();
      expect(link.pong()).toBeUndefined();
    });
  }

  it('is already without its socket when closing it calls back, and survives a close that throws', () => {
    const socket = open();
    let seen: unknown = 'not called';
    socket.terminate.mockImplementation(() => { seen = link.socket; throw new Error('already gone'); });
    expect(() => link.release('terminate')).not.toThrow();
    expect(seen).toBeNull();
  });

  describe('heartbeat', () => {
    it('reports a missing pong once, and leaves the socket to its caller', () => {
      const socket = open();
      vi.advanceTimersByTime(INTERVAL + PONG);
      expect(onDead.mock.calls).toEqual([['no-pong']]);
      expect(link.socket).toBe(socket.ws);
      vi.advanceTimersByTime(INTERVAL + PONG);
      expect(onDead).toHaveBeenCalledTimes(1);
    });

    it('reports a ping that cannot be sent', () => {
      open().ping.mockImplementation(() => { throw new Error('not open'); });
      onDead.mockImplementation(() => link.release('terminate'));
      vi.advanceTimersByTime(INTERVAL);
      expect(onDead.mock.calls).toEqual([['ping-failed']]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('stops without a report on a socket that is no longer open: its close event says so', () => {
      const socket = open();
      socket.readyState = 2;
      vi.advanceTimersByTime(INTERVAL + PONG);
      expect(socket.ping).not.toHaveBeenCalled();
      expect(onDead).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('measures each round trip once', () => {
      open();
      vi.advanceTimersByTime(INTERVAL);
      vi.advanceTimersByTime(25);
      expect(link.pong()).toBe(25);
      expect(link.pong()).toBeUndefined();
      vi.advanceTimersByTime(PONG);
      expect(onDead).not.toHaveBeenCalled();
    });

    it('does nothing without a socket', () => {
      link.startHeartbeat(INTERVAL, PONG, onDead);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('the next try', () => {
    it('waits once: a new wait replaces the last', () => {
      const first = vi.fn(); const second = vi.fn();
      link.retryAfter(1_000, first);
      link.retryAfter(2_000, second);
      expect(link.retryWaiting).toBe(true);
      vi.advanceTimersByTime(2_000);
      expect(first).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledOnce();
      expect(link.retryWaiting).toBe(false);
    });

    it('can set the next wait from inside the last', () => {
      link.retryAfter(1_000, () => link.retryAfter(1_000, vi.fn()));
      vi.advanceTimersByTime(1_000);
      expect(link.retryWaiting).toBe(true);
    });

    it.each([
      ['starting a try', (l: SatelliteLink) => { l.begin(); }],
      ['stopping', (l: SatelliteLink) => l.stop('close')],
      ['cancelling', (l: SatelliteLink) => l.cancelRetry()],
    ])('is called off by %s', (_name, end) => {
      const run = vi.fn();
      link.retryAfter(1_000, run);
      end(link);
      expect(link.retryWaiting).toBe(false);
      vi.advanceTimersByTime(1_000);
      expect(run).not.toHaveBeenCalled();
    });

    it('outlives a socket that failed', () => {
      open();
      link.retryAfter(1_000, vi.fn());
      link.release('gone');
      expect(link.retryWaiting).toBe(true);
    });
  });

  describe('work left from a try', () => {
    it('counts until another try, a stop or a halt', () => {
      const first = link.begin();
      link.release('gone');
      expect(link.isCurrent(first)).toBe(true);
      const second = link.begin();
      expect(link.isCurrent(first)).toBe(false);
      link.stop('close');
      expect(link.isCurrent(second)).toBe(false);
      const third = link.begin();
      link.haltFor('clock');
      expect(link.isCurrent(third)).toBe(false);
    });
  });

  it.each<[LinkHalt, boolean]>([['pairing', true], ['mismatch', true], ['clock', false]])('halted for %s: shown as needing pairing %s, until tries are allowed', (why, needsPairing) => {
    link.haltFor(why);
    link.stop('terminate');
    expect(link.halt).toBe(why);
    expect(link.needsPairing).toBe(needsPairing);
    link.allowTries();
    expect(link.halt).toBeNull();
    expect(link.needsPairing).toBe(false);
  });
});
