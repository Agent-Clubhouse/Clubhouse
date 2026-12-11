/**
 * Mirrors of terminals on other computers are disposed once the session ends or
 * the computer is gone, and kept across a plain disconnect (#4349).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';

// ---------------------------------------------------------------------------
// Mock heavy dependencies before importing annex-client
// ---------------------------------------------------------------------------

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/tmp/test-annex'),
    getName: vi.fn().mockReturnValue('Clubhouse'),
    getVersion: vi.fn().mockReturnValue('0.0.0-test'),
    on: vi.fn(),
    isPackaged: false,
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn().mockReturnValue([]) },
}));

vi.mock('bonjour-service', () => ({
  default: class {
    find = vi.fn().mockReturnValue({ stop: vi.fn() });
    destroy = vi.fn();
  },
}));

// The membership channel has its own tests (annex-network-channel.test.ts).
vi.mock('./annex-network-channel', () => ({ connectTo: vi.fn(), closeFor: vi.fn(), closeAll: vi.fn() }));
vi.mock('./annex-network-membership', () => ({ noteLocalJoin: vi.fn(), noteLocalRemoval: vi.fn() }));

vi.mock('ws', () => ({
  WebSocket: class {
    static OPEN = 1;
    on = vi.fn();
    send = vi.fn();
    close = vi.fn();
    ping = vi.fn();
    terminate = vi.fn();
    readyState = 1;
  },
}));

vi.mock('./annex-identity', () => ({
  getOrCreateIdentity: vi.fn().mockReturnValue({
    fingerprint: 'test-fp',
    publicKey: 'test-pk',
  }),
  getIdentity: vi.fn().mockReturnValue(null),
}));

vi.mock('./annex-tls', () => ({
  createTlsClientOptions: vi.fn().mockReturnValue({
    cert: 'test-cert',
    key: 'test-key',
    rejectUnauthorized: false,
  }),
  getOrCreateCert: vi.fn().mockReturnValue({
    certPem: 'test-cert',
    keyPem: 'test-key',
  }),
}));

vi.mock('./annex-peers', () => ({
  controlsThisMachine: (p?: { role?: string } | null) => p?.role === 'controller' || p?.role === 'member',
  controlledFromHere: (p?: { role?: string; kind?: string } | null) => p?.role === 'satellite' || (p?.role === 'member' && p.kind !== 'phone'),
  noteReached: vi.fn(),
  setTypedHost: vi.fn(() => true),
  getPeer: vi.fn().mockReturnValue(null),
  peekPeerAlias: vi.fn().mockReturnValue(undefined),
  addPeer: vi.fn(),
  removePeer: vi.fn(),
  removeAllPeers: vi.fn(),
  listPeers: vi.fn(() => []),
  updateLastSeen: vi.fn(),
  recordLastSeen: vi.fn(),
}));

vi.mock('./annex-settings', () => ({
  networkEnabled: (s?: { networkEnabled?: boolean }) => s?.networkEnabled !== false,
  getSettings: vi.fn().mockReturnValue({ autoReconnect: false }),
}));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {},
  broadcastToAllWindows: vi.fn(),
}));

vi.mock('https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('https')>();
  return { ...actual, request: vi.fn() };
});

// A real headless xterm, with the constructor wrapped so tests can read the
// options each cache terminal was created with.
vi.mock('@xterm/headless', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xterm/headless')>();
  return {
    ...actual,
    Terminal: vi.fn(function (options: ConstructorParameters<typeof actual.Terminal>[0]) {
      return new actual.Terminal(options);
    }),
  };
});

import * as https from 'https';
import {
  requestPtyBufferSnapshot,
  forgetSatellite,
  forgetAllSatellites,
  stopClient,
  getSatellites,
  sendToSatellite,
  _addConnectedSatelliteForTesting,
  _receiveSatelliteMessageForTesting,
  _receiveSatelliteDisconnectForTesting,
} from './annex-client';
import * as headlessTerminal from './pty-headless-terminal';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { ANNEX_PROTOCOL_VERSION } from '../../shared/types';
import { ANNEX_BUFFER_HEADERS } from '../../shared/annex-pty';

const SAT = 'aa:bb:cc';
const OTHER = 'dd:ee:ff';

type Row = { id: string; status?: string };
function snapshot(agents: Row[], quickAgents: Row[] = [], lastSeq = 1) {
  return {
    protocolVersion: ANNEX_PROTOCOL_VERSION, lastSeq, projects: [{ id: 'p' }], agents: { p: agents }, quickAgents: { p: quickAgents },
    theme: {}, orchestrators: {}, pendingPermissions: [],
  };
}

const receive = (type: string, payload: unknown, sat = SAT) => _receiveSatelliteMessageForTesting(sat, { type, payload });
const output = (agentId: string, data = 'output', sat = SAT) => receive('pty:data', { agentId, data }, sat);
const mirrored = (agentId: string, sat = SAT) => headlessTerminal.getSize(`remote:${sat}:${agentId}`) !== undefined;
const connectionGeneration = (sat = SAT) => getSatellites().find((s) => s.id === sat)?.connectionGeneration;

/** The seq on the last chunk forwarded to the renderer. */
function forwardedSeq(): number {
  const events = vi.mocked(broadcastToAllWindows).mock.calls
    .map((call) => call[1] as { type?: string; payload?: { seq?: number } })
    .filter((evt) => evt?.type === 'pty:data');
  return events.at(-1)!.payload!.seq!;
}

/** Hold the next /buffer fetch until `respond` is called. */
function deferBufferFetch() {
  let reply: ((body: string) => void) | null = null;
  vi.mocked(https.request).mockImplementation(((_url: string, _opts: unknown, cb: (res: unknown) => void) => {
    const req = Object.assign(new EventEmitter(), { destroy: vi.fn(), write: vi.fn(), end: vi.fn() });
    reply = (body) => {
      const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: { [ANNEX_BUFFER_HEADERS.seq]: '5' }, resume: vi.fn() });
      cb(res);
      res.emit('data', Buffer.from(body, 'utf-8'));
      res.emit('end');
    };
    return req;
  }) as unknown as typeof https.request);
  return { respond: (body: string) => reply!(body) };
}

describe('remote terminal mirrors are disposed when they end (#4349)', () => {
  beforeEach(() => {
    stopClient();
    headlessTerminal.disposeAll();
    vi.mocked(https.request).mockReset();
    vi.mocked(broadcastToAllWindows).mockClear();
    _addConnectedSatelliteForTesting(SAT);
  });

  it('on pty:exit, after the exit is forwarded', () => {
    for (const id of ['one', 'two', 'three']) output(id);

    receive('pty:exit', { agentId: 'one', exitCode: 0 });
    receive('pty:exit', { agentId: 'two', exitCode: 1 });

    expect([mirrored('one'), mirrored('two'), mirrored('three')]).toEqual([false, false, true]);
    expect(vi.mocked(broadcastToAllWindows).mock.calls.filter((c) => (c[1] as { type?: string })?.type === 'pty:exit')).toHaveLength(2);
  });

  it('when an accepted snapshot no longer lists the agent, leaving shells alone', () => {
    receive('snapshot', snapshot([{ id: 'durable' }, { id: 'deleted' }], [{ id: 'quick', status: 'running' }]));
    for (const id of ['durable', 'deleted', 'quick', 'a-shell']) output(id);

    receive('snapshot', snapshot([{ id: 'durable' }], [], 2));

    expect([mirrored('durable'), mirrored('deleted'), mirrored('quick'), mirrored('a-shell')]).toEqual([true, false, false, true]);
  });

  it('when a snapshot after a reconnect shows a quick agent finished while away', () => {
    receive('snapshot', snapshot([], [{ id: 'quick', status: 'running' }]));
    output('quick');
    _receiveSatelliteDisconnectForTesting(SAT);
    expect(mirrored('quick')).toBe(true);
    _addConnectedSatelliteForTesting(SAT);

    receive('snapshot', snapshot([], [{ id: 'quick', status: 'completed' }]));

    expect(mirrored('quick')).toBe(false);
  });

  it('when a shell is closed from here, or the host says it is gone', () => {
    for (const id of ['closed', 'exited', 'expired', 'unknown', 'busy']) output(id);

    receive('pty:close:ack', { sessionId: 'closed' });
    receive('error', { message: 'session_exited', op: 'pty:reattach-shell', sessionId: 'exited' });
    receive('error', { message: 'session_expired', op: 'pty:reattach-shell', sessionId: 'expired' });
    receive('error', { message: 'session_not_found', op: 'pty:close', sessionId: 'unknown' });
    receive('error', { message: 'busy', op: 'pty:reattach-shell', sessionId: 'busy' });

    expect(['closed', 'exited', 'expired', 'unknown', 'busy'].map((id) => mirrored(id))).toEqual([false, false, false, false, true]);
  });

  it('does not count backwards or keep old output when an id comes back', async () => {
    output('shell', 'old shell output');
    const before = forwardedSeq();
    receive('pty:exit', { agentId: 'shell', exitCode: 0 });

    output('shell', 'new');

    expect(forwardedSeq()).toBeGreaterThan(before);
    const replay = await headlessTerminal.snapshot(`remote:${SAT}:shell`);
    expect(replay?.data).toContain('new');
    expect(replay?.data).not.toContain('old shell output');
  });

  it('is not recreated by a seed still fetching when the session ends', async () => {
    const fetch = deferBufferFetch();
    const pending = requestPtyBufferSnapshot(SAT, 'quick');
    output('quick');
    receive('pty:exit', { agentId: 'quick', exitCode: 0 });

    fetch.respond('screen from before the exit');

    expect((await pending).data).toBe('');
    expect(mirrored('quick')).toBe(false);
  });

  it('keeps the cache across a disconnect and reconnect, without the seq going back', async () => {
    receive('snapshot', snapshot([{ id: 'durable' }]));
    output('durable', 'kept output');
    const before = forwardedSeq();
    _receiveSatelliteDisconnectForTesting(SAT);

    const away = await requestPtyBufferSnapshot(SAT, 'durable');
    expect(away.data).toContain('kept output');
    expect(away.seq).toBe(before);

    _addConnectedSatelliteForTesting(SAT);
    receive('snapshot', snapshot([{ id: 'durable' }]));
    expect(mirrored('durable')).toBe(true);
    output('durable', ' and more');
    expect(forwardedSeq()).toBeGreaterThan(before);
  });

  describe('every mirror of a computer, and its entries', () => {
    beforeEach(() => {
      _addConnectedSatelliteForTesting(OTHER);
      output('agent');
      output('shell');
      output('agent', 'output', OTHER);
      // A disconnect keeps the mirrors and leaves a per-computer entry behind.
      _receiveSatelliteDisconnectForTesting(SAT);
      expect([mirrored('agent'), mirrored('shell')]).toEqual([true, true]);
      expect(connectionGeneration()).toBe(1);
    });

    function expectGone(sat = SAT) {
      expect([mirrored('agent', sat), mirrored('shell', sat)]).toEqual([false, false]);
      _addConnectedSatelliteForTesting(sat);
      expect(connectionGeneration(sat)).toBe(0);
    }

    it('go on forgetSatellite, and only its own', () => {
      forgetSatellite(SAT);
      expectGone();
      expect(mirrored('agent', OTHER)).toBe(true);
    });

    it('go on forgetAllSatellites', () => {
      forgetAllSatellites();
      expectGone();
      expect(mirrored('agent', OTHER)).toBe(false);
    });

    it('go on stopClient', () => {
      stopClient();
      expectGone();
      expect(mirrored('agent', OTHER)).toBe(false);
    });
  });

  it('clears a pending shell reattach with the mirror', () => {
    vi.useFakeTimers();
    try {
      sendToSatellite(SAT, { type: 'pty:reattach-shell', payload: { sessionId: 'shell' } });
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      const timers = vi.getTimerCount();
      receive('error', { message: 'session_not_found', op: 'pty:reattach-shell', sessionId: 'shell' });
      expect(vi.getTimerCount()).toBe(timers - 1);
    } finally {
      vi.useRealTimers();
    }
  });
});
