import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  annexLinkHealth, AnnexLinkHealthHistory, annexLinkId, annexTransport, observeInboundEventSocket,
} from './annex-link-status';
import { annexStatusChanged } from './annex-status-signal';

vi.mock('./annex-status-signal', () => ({ annexStatusChanged: vi.fn() }));

afterEach(() => {
  annexLinkHealth.clear();
  vi.resetAllMocks();
});

describe('annexTransport', () => {
  it.each([
    { route: 'tunnel', hosts: ['LOCALHOST.', '127.12.3.4', '[::1]', '::ffff:127.0.0.1'] },
    { route: 'lan', hosts: [
      '192.168.1.21', 'fe80::abcd', 'Mini.LOCAL', '2001:db8::2', 'fd7a:115c:a1e1::1',
      '100.63.255.255', '100.128.0.0',
    ] },
    { route: 'tailscale', hosts: [
      '100.64.0.0', '100.90.1.2', '::FFFF:100.101.2.3', '100.119.0.1', '100.127.255.255',
      'FD7A:115C:A1E0::2', 'dev.mesh.TS.NET',
    ] },
    { route: 'unknown', hosts: [
      'work.ts.net.example', 'host.localdomain', 'example.org', 'host100.64.0.1', undefined, '',
    ] },
  ])('classifies $route routes', ({ hosts, route }) => {
    for (const host of hosts) expect(annexTransport(host), String(host)).toBe(route);
  });
});

describe('AnnexLinkHealthHistory', () => {
  it('isolates peer, channel and direction in last-touch order and exposes only classified errors', () => {
    let now = 0;
    const history = new AnnexLinkHealthHistory(() => now);
    history.record('aa:bb', 'control', 'out', 'handshake-timeout');
    history.record('aa:bb', 'events', 'out', 'reconnect');
    history.accepted('aa:bb', 'control');
    history.accepted('cc', 'control');
    now = 123;
    history.record('aa:bb', 'control', 'out', 'error', { code: 'ECONNREFUSED', message: 'private address', token: 'secret' });
    now = 200;
    history.record('aa:bb', 'control', 'out', 'reconnect');
    const links = history.list();
    expect(annexLinkId('aa:bb', 'events', 'out')).toBe('aa:bb:events:out');
    expect(links.map(link => link.id)).toEqual(['aa:bb:events:out', 'aa:bb:control:in', 'cc:control:in', 'aa:bb:control:out']);
    expect(links[3]).toStrictEqual({
      id: 'aa:bb:control:out', peerId: 'aa:bb', channel: 'control', direction: 'out',
      windowMs: 900_000, reconnectCount: 1, handshakeTimeouts: 1, sampleLimited: false,
      lastError: { code: 'refused', at: '1970-01-01T00:00:00.123Z' },
    });
    expect(annexStatusChanged).toHaveBeenCalledTimes(6);
  });

  it('expires individual events at exactly fifteen minutes and drops empty links', () => {
    let now = 0;
    const history = new AnnexLinkHealthHistory(() => now);
    history.record('p', 'control', 'out', 'error', 'timeout');
    now = 1;
    history.record('p', 'control', 'out', 'handshake-timeout', 'ECONNRESET');
    now = 900_000;
    expect(history.list()).toMatchObject([{
      lastError: { code: 'handshake-timeout', at: '1970-01-01T00:00:00.001Z' }, handshakeTimeouts: 1,
    }]);
    now++;
    expect(history.list()).toEqual([]);
  });

  it('remembers prior acceptance beyond the event window per channel until cleared', () => {
    let now = 0;
    const history = new AnnexLinkHealthHistory(() => now);
    history.accepted('p', 'control');
    now = 1_000_000;
    history.accepted('p', 'events');
    history.accepted('p', 'control');
    expect(history.list()).toMatchObject([
      { channel: 'events', direction: 'in', reconnectCount: 0, lastError: null },
      { channel: 'control', direction: 'in', reconnectCount: 1, lastError: null },
    ]);
    history.clear();
    history.accepted('p', 'control');
    expect(history.list()).toMatchObject([{ reconnectCount: 0 }]);
  });

  it('reports only the most recent 512 events and flags a sample only after overflow', () => {
    const history = new AnnexLinkHealthHistory(() => 0);
    history.record('p', 'control', 'in', 'error', 'timeout');
    for (let i = 0; i < 511; i++) history.record('p', 'control', 'in', 'reconnect');
    expect(history.list()).toMatchObject([{ reconnectCount: 511, sampleLimited: false, lastError: { code: 'timeout' } }]);
    history.record('p', 'control', 'in', 'reconnect');
    expect(history.list()).toMatchObject([{ reconnectCount: 512, sampleLimited: true, lastError: null }]);
  });

  it('prunes before counting overflow and retires the sample flag at its own window boundary', () => {
    let now = 0;
    const history = new AnnexLinkHealthHistory(() => now);
    for (let i = 0; i < 511; i++) history.record('p', 'events', 'in', 'reconnect');
    now = 1;
    history.record('p', 'events', 'in', 'reconnect');
    history.record('p', 'events', 'in', 'reconnect');
    now = 900_000;
    history.record('p', 'events', 'in', 'reconnect');
    expect(history.list()).toMatchObject([{ reconnectCount: 3, sampleLimited: true }]);
    now++;
    expect(history.list()).toMatchObject([{ reconnectCount: 1, sampleLimited: false }]);
  });

  it('evicts the least recently touched of 256 links and prior acceptances', () => {
    const history = new AnnexLinkHealthHistory(() => 1);
    for (let i = 0; i < 256; i++) history.accepted(String(i), 'control');
    history.accepted('0', 'control');
    history.accepted('256', 'control');
    const links = history.list();
    expect(links).toHaveLength(256);
    expect(links[0].peerId).toBe('2');
    expect(links.slice(-2)).toMatchObject([{ peerId: '0', reconnectCount: 1 }, { peerId: '256', reconnectCount: 0 }]);
    history.accepted('0', 'control');
    history.accepted('1', 'control');
    expect(history.list().slice(-2)).toMatchObject([{ peerId: '0', reconnectCount: 2 }, { peerId: '1', reconnectCount: 0 }]);
  });
});

describe('observeInboundEventSocket', () => {
  it.each([1000, 1001, 1006])('observes one close (%i) without taking ownership of errors', code => {
    const socket = new EventEmitter();
    observeInboundEventSocket(socket as unknown as Parameters<typeof observeInboundEventSocket>[0], 'peer');
    expect(socket.eventNames()).toEqual(['close']);
    socket.emit('close', code, 'private close reason');
    expect(socket.listenerCount('close')).toBe(0);
    expect(annexLinkHealth.list()).toMatchObject([{
      id: 'peer:events:in', reconnectCount: 0,
      lastError: code === 1006 ? { code: 'dropped' } : null,
    }]);
  });
});
