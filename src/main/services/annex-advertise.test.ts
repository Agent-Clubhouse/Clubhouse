import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  advertise, advertisedHosts, bonjourService, republishAdvertisement, republishLater, setBoundHost,
  setPairingPort, setRepublishBonjour, setServerPort, unpublishBonjour,
} from './annex-advertise';
import { observeMdns, resetMdnsLogForTests } from './annex-mdns';
import { annexStatusChanged } from './annex-status-signal';
import { appLog } from './log-service';

vi.mock('os', () => ({ networkInterfaces: () => ({
  en0: [{ family: 'IPv4', internal: false, address: '192.168.1.7' }],
}) }));
vi.mock('./annex-settings', () => ({ getSettings: () => ({ deviceName: 'Office', reachableAs: 'Office.tail' }) }));
vi.mock('./annex-status-signal', () => ({ annexStatusChanged: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));

// Exercise the real mDNS error handling without opening a multicast socket.
vi.mock('bonjour-service', () => ({
  default: class {
    server = { mdns: socket };
    publish = publish;
    destroy = destroy;
  },
}));
const socket = new EventEmitter();
const service = Object.assign(new EventEmitter(), { stop: vi.fn() });
const publish = vi.fn();
const destroy = vi.fn();
const published = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  publish.mockReturnValue(service);
  setServerPort(9443);
  setPairingPort(9444);
  setBoundHost('0.0.0.0');
});
afterEach(() => {
  setRepublishBonjour(null);
  republishLater.clear();
  unpublishBonjour();
  socket.removeAllListeners();
  service.removeAllListeners();
  resetMdnsLogForTests();
  vi.useRealTimers();
});

describe('Annex advertisements', () => {
  it('offers the configured extra host only when listening on all interfaces', () => {
    expect(advertisedHosts()).toEqual(['192.168.1.7', 'office.tail']);
    setBoundHost('10.0.0.4');
    expect(advertisedHosts()).toEqual(['10.0.0.4']);
  });

  it('publishes the v2 record, handles service errors and waits for up before reporting confirmation', () => {
    advertise('fingerprint', published);
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      name: 'Office', type: 'clubhouse-annex', port: 9443,
      txt: { v: '2', pairingPort: '9444', fingerprint: 'fingerprint' },
    });
    expect(bonjourService).toBe(service);
    expect(published).toHaveBeenCalledOnce();
    expect(observeMdns('advertise', 1000).state).toBe('unconfirmed');
    service.emit('error', new Error('send failed'));
    expect(appLog).toHaveBeenCalledWith('core:annex', 'error', expect.any(String),
      { meta: expect.objectContaining({ error: 'send failed' }) });
    service.emit('up');
    expect(observeMdns('advertise', 1000).state).toBe('confirmed');
  });

  it('stops the old service before replacing it and tears down each instance only once', () => {
    advertise('fp', published);
    // A service without stop can still be torn down through its Bonjour instance.
    const next = new EventEmitter();
    publish.mockReturnValueOnce(next);
    advertise('next', published);
    expect(bonjourService).toBe(next);
    expect(service.stop).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
    expect(service.stop).toHaveBeenCalledBefore(destroy);
    expect(destroy.mock.invocationCallOrder[0]).toBeLessThan(publish.mock.invocationCallOrder[1]);
    unpublishBonjour();
    unpublishBonjour();
    expect(bonjourService).toBeNull();
    expect(destroy).toHaveBeenCalledTimes(2);
    expect(appLog).not.toHaveBeenCalledWith('core:annex', 'debug', expect.any(String), expect.anything());
    expect(observeMdns('advertise', 1000).state).toBe('stopped');
  });

  it('delays only fatal failures, coalescing them into a single retry at 30 seconds', () => {
    const retry = vi.fn();
    setRepublishBonjour(retry);
    advertise('fp', published);
    socket.emit('warning', new Error('send failed'));
    expect(republishLater.isPending()).toBe(false);
    socket.emit('error', new Error('bind failed'));
    vi.advanceTimersByTime(29_999);
    socket.emit('error', new Error('still down'));
    expect(retry).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(retry).toHaveBeenCalledOnce();
    expect(republishLater.isPending()).toBe(false);
  });

  it('republishes immediately on wake and cancels a pending retry', () => {
    const retry = vi.fn();
    setRepublishBonjour(retry);
    advertise('fp', published);
    socket.emit('error', new Error('bind failed'));
    republishAdvertisement();
    expect(retry).toHaveBeenCalledOnce();
    expect(republishLater.isPending()).toBe(false);
    setRepublishBonjour(null);
    socket.emit('error', new Error('stopped'));
    expect(republishLater.isPending()).toBe(false);
    republishAdvertisement();
    expect(retry).toHaveBeenCalledOnce();
  });

  it.each([new Error('unavailable'), 'unavailable'])('reports a publish failure (%s) without claiming success', error => {
    publish.mockImplementationOnce(() => { throw error; });
    advertise('fp', published);
    expect(published).not.toHaveBeenCalled();
    expect(appLog).toHaveBeenCalledWith('core:annex', 'error', 'Failed to publish mDNS', {
      meta: { error: 'unavailable', stack: error instanceof Error ? error.stack : undefined },
    });
    // Creating the instance already signalled status. The failure must signal again.
    expect(vi.mocked(annexStatusChanged).mock.invocationCallOrder.at(-1)).toBeGreaterThan(publish.mock.invocationCallOrder[0]);
  });
});
