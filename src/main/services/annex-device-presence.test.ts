import { powerMonitor } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { devicePresenceOnline, localAnnexNetwork, startDevicePresence, stopDevicePresence } from './annex-device-presence';
import { devicesChanged, resetDeviceSignalForTests } from './annex-device-signal';
import { listDevices } from './annex-devices';
import { AnnexPresence, DEVICE_RECOVERY_SETTLE_MS, DEVICE_STARTUP_SETTLE_MS } from './annex-presence';
import { publishAppEvent } from './app-event-bus';

const host = vi.hoisted(() => ({
  online: true,
  interfaces: vi.fn<() => Record<string, { address: string; internal: boolean }[] | undefined>>(),
}));
vi.mock('node:os', () => ({ networkInterfaces: host.interfaces }));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return { powerMonitor: new EventEmitter(), net: { isOnline: () => host.online } };
});
vi.mock('./annex-devices', () => ({ listDevices: vi.fn() }));
vi.mock('./app-event-bus', () => ({ publishAppEvent: vi.fn() }));

const address = (ip: string, internal = false) => ({ address: ip, internal });

beforeEach(() => {
  vi.useFakeTimers();
  host.online = true;
  host.interfaces.mockReturnValue({ en0: [address('192.0.2.1')] });
  vi.mocked(listDevices).mockReturnValue([{
    fingerprint: 'ABC', alias: 'Desk', role: 'member', state: 'connected', kind: 'desktop',
    icon: 'computer', color: 'indigo', pairedAt: '', lastSeen: '', problem: null,
  }]);
});

afterEach(() => {
  stopDevicePresence();
  resetDeviceSignalForTests();
  powerMonitor.removeAllListeners();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('localAnnexNetwork', () => {
  it('short-circuits when Electron is offline even with configured interfaces', () => {
    host.online = false;
    expect(localAnnexNetwork()).toBe('');
    expect(host.interfaces).not.toHaveBeenCalled();
  });

  it('sorts all external addresses across interfaces, skipping missing and link-local entries', () => {
    host.interfaces.mockReturnValue({
      en0: [address('2001:db8::1'), address('169.254.1.1'), address('192.0.2.3')],
      missing: undefined,
      en1: [address('fe80::1'), address('fec0::2'), address('10.0.0.1', true), address('169.253.0.1')],
    });
    expect(localAnnexNetwork()).toBe('169.253.0.1,192.0.2.3,2001:db8::1,fec0::2');
  });
});

describe('device presence lifecycle', () => {
  it('starts once, publishes settled devices and releases every subscription before restart', () => {
    const start = vi.spyOn(AnnexPresence.prototype, 'start');
    const stop = vi.spyOn(AnnexPresence.prototype, 'stop');
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const otherListener = vi.fn();
    powerMonitor.on('suspend', otherListener);
    expect(devicePresenceOnline('abc')).toBeUndefined();
    startDevicePresence();
    startDevicePresence();
    expect(start).toHaveBeenCalledOnce();
    expect(intervals).toHaveBeenCalledOnce();
    expect(intervals.mock.results[0].value.hasRef()).toBe(false);
    expect(devicePresenceOnline('abc')).toBeUndefined();
    vi.advanceTimersByTime(DEVICE_STARTUP_SETTLE_MS);
    expect(publishAppEvent).toHaveBeenCalledExactlyOnceWith({
      type: 'device.online', device: { id: 'abc', name: 'Desk', kind: 'computer' },
    });
    expect(devicePresenceOnline('abc')).toBe(true);
    expect(devicePresenceOnline('other')).toBe(false);

    stopDevicePresence();
    stopDevicePresence();
    expect(stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(powerMonitor.eventNames()).toEqual(['suspend']);
    expect(powerMonitor.listeners('suspend')).toEqual([otherListener]);
    host.interfaces.mockClear();
    devicesChanged();
    expect(devicePresenceOnline('abc')).toBeUndefined();
    expect(host.interfaces).not.toHaveBeenCalled();

    startDevicePresence();
    expect(start).toHaveBeenCalledTimes(2);
    expect(devicePresenceOnline('abc')).toBeUndefined();
  });

  it('starts away with no usable interface and waits for recovery before publishing', () => {
    const away = vi.spyOn(AnnexPresence.prototype, 'setAway');
    host.interfaces.mockReturnValue({ lo: [address('127.0.0.1', true)] });
    startDevicePresence();
    expect(away).toHaveBeenCalledExactlyOnceWith('network', true);
    vi.advanceTimersByTime(DEVICE_STARTUP_SETTLE_MS);
    expect(publishAppEvent).not.toHaveBeenCalled();
    host.interfaces.mockReturnValue({ en0: [address('192.0.2.1')] });
    expect(devicePresenceOnline('abc')).toBeUndefined();
    vi.advanceTimersByTime(DEVICE_RECOVERY_SETTLE_MS);
    expect(devicePresenceOnline('abc')).toBe(true);
  });

  it('polls every second, distinguishing loss, recovery and a switch between live networks', () => {
    const away = vi.spyOn(AnnexPresence.prototype, 'setAway');
    const switched = vi.spyOn(AnnexPresence.prototype, 'networkChanged');
    startDevicePresence();
    host.online = false;
    vi.advanceTimersByTime(999);
    expect(away).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(away).toHaveBeenCalledExactlyOnceWith('network', true);
    expect(switched).not.toHaveBeenCalled();

    host.online = true;
    vi.advanceTimersByTime(1_000);
    expect(away).toHaveBeenNthCalledWith(2, 'network', false);
    expect(switched).not.toHaveBeenCalled();
    host.interfaces.mockReturnValue({ en1: [address('192.0.2.2')] });
    vi.advanceTimersByTime(1_000);
    expect(away).toHaveBeenNthCalledWith(3, 'network', false);
    vi.advanceTimersByTime(1_000);
    expect(away).toHaveBeenCalledTimes(3);
    expect(switched).toHaveBeenCalledOnce();
  });

  it('samples before processing a device signal so a network loss cannot publish a spurious offline event', () => {
    startDevicePresence();
    vi.advanceTimersByTime(DEVICE_STARTUP_SETTLE_MS);
    const changed = vi.spyOn(AnnexPresence.prototype, 'changed');
    const away = vi.spyOn(AnnexPresence.prototype, 'setAway');
    vi.mocked(listDevices).mockReturnValue([]);
    host.online = false;
    devicesChanged();
    expect(changed).toHaveBeenCalledOnce();
    expect(away).toHaveBeenCalledBefore(changed);
    expect(publishAppEvent).toHaveBeenCalledTimes(1);
  });

  it('samples before answering an online query, even between polls', () => {
    startDevicePresence();
    vi.advanceTimersByTime(DEVICE_STARTUP_SETTLE_MS);
    const online = vi.spyOn(AnnexPresence.prototype, 'online');
    const switched = vi.spyOn(AnnexPresence.prototype, 'networkChanged');
    host.interfaces.mockReturnValue({ en0: [address('192.0.2.9')] });
    expect(devicePresenceOnline('abc')).toBeUndefined();
    expect(online).toHaveBeenCalledExactlyOnceWith('abc');
    expect(switched).toHaveBeenCalledBefore(online);
  });

  it('tracks suspend and screen lock independently until both clear', () => {
    const away = vi.spyOn(AnnexPresence.prototype, 'setAway');
    startDevicePresence();
    powerMonitor.emit('suspend');
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('resume');
    vi.advanceTimersByTime(DEVICE_RECOVERY_SETTLE_MS);
    expect(devicePresenceOnline('abc')).toBeUndefined();
    powerMonitor.emit('unlock-screen');
    expect(away.mock.calls).toEqual([['suspend', true], ['lock', true], ['suspend', false], ['lock', false]]);
    vi.advanceTimersByTime(DEVICE_RECOVERY_SETTLE_MS);
    expect(devicePresenceOnline('abc')).toBe(true);
  });
});
