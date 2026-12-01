import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HostAvailabilityService, type HostAvailabilityAdapter } from './host-availability';
import { isHostAvailability, parseHostAvailabilityChange } from '../../shared/host-availability';

let adapter: HostAvailabilityAdapter, service: HostAvailabilityService;
let login: { openAtLogin: boolean; status: string; executableWillLaunchAtLogin: boolean };
let active: Set<number>, allowed: boolean;
const current = () => { if (!allowed) throw new Error('original human window or pairing retired'); };
const patch = (key: 'keepAwake' | 'startAtLogin', value: boolean, expectedRevision = service.read().revision) => ({ version: 1, key, value, expectedRevision });
beforeEach(() => {
  active = new Set([99]); allowed = true;
  login = { openAtLogin: false, status: 'not-registered', executableWillLaunchAtLogin: false };
  adapter = { platform: 'darwin',
    power: { start: vi.fn(() => { active.add(1); return 1; }), stop: vi.fn(id => active.delete(id)), isStarted: vi.fn(id => active.has(id)) },
    login: { read: vi.fn(() => ({ ...login })), set: vi.fn(({ openAtLogin }) => { login = { openAtLogin, status: openAtLogin ? 'enabled' : 'not-registered', executableWillLaunchAtLogin: openAtLogin }; }) },
  };
  service = new HostAvailabilityService(adapter);
});

describe('host availability, inert OS adapters only', () => {
  it('does not change power or login at construction or read, and starts with no awake request', () => {
    expect(adapter.login.read).not.toHaveBeenCalled();
    const view = service.read();
    expect(isHostAvailability(view)).toBe(true);
    expect(view.keepAwake).toEqual({ supported: true, requested: false, active: false });
    expect(adapter.power.start).not.toHaveBeenCalled(); expect(adapter.power.stop).not.toHaveBeenCalled();
    expect(adapter.login.set).not.toHaveBeenCalled(); expect(active.has(99)).toBe(true);
  });
  it('starts only app-suspension prevention and stops only its own blocker', async () => {
    expect(await service.change(patch('keepAwake', true), current)).toMatchObject({ outcome: 'applied', availability: { keepAwake: { requested: true, active: true } } });
    expect(adapter.power.start).toHaveBeenCalledExactlyOnceWith('prevent-app-suspension');
    expect((await service.change(patch('keepAwake', true), current)).outcome).toBe('unchanged');
    expect(adapter.power.start).toHaveBeenCalledTimes(1);
    expect((await service.change(patch('keepAwake', false), current)).availability.keepAwake.active).toBe(false);
    expect(adapter.power.stop).toHaveBeenCalledExactlyOnceWith(1); expect(active.has(99)).toBe(true);
  });
  it('rejects a retired human scope even for an unchanged value', async () => {
    const input = patch('keepAwake', false); allowed = false;
    await expect(service.change(input, current)).rejects.toMatchObject({ code: 'availability_authorization_changed' });
    expect(adapter.power.start).not.toHaveBeenCalled(); expect(adapter.login.set).not.toHaveBeenCalled();
  });
  it('rechecks authorization after OS read immediately before the setter', async () => {
    const input = patch('startAtLogin', true);
    vi.mocked(adapter.login.read).mockImplementation(() => { allowed = false; return login; });
    await expect(service.change(input, current)).rejects.toMatchObject({ code: 'availability_authorization_changed' });
    expect(adapter.login.set).not.toHaveBeenCalled();
  });
  it('serializes same-revision competing writes, including stale unchanged values', async () => {
    const revision = service.read().revision;
    const results = await Promise.allSettled([service.change(patch('keepAwake', true, revision), current), service.change(patch('keepAwake', false, revision), current)]);
    expect(results[0]).toMatchObject({ status: 'fulfilled', value: { outcome: 'applied' } });
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { code: 'availability_changed' } });
    expect(adapter.power.start).toHaveBeenCalledTimes(1); expect(adapter.power.stop).not.toHaveBeenCalled();
  });
  it('detaches queued input and refuses a reviewed OS state that changed externally', async () => {
    const input = patch('keepAwake', true), pending = service.change(input, current); input.value = false;
    await pending; expect(service.read().keepAwake.requested).toBe(true);
    const stale = patch('startAtLogin', true); login.openAtLogin = true; login.status = 'enabled';
    await expect(service.change(stale, current)).rejects.toMatchObject({ code: 'availability_changed' });
    expect(adapter.login.set).not.toHaveBeenCalled();
  });
  it('retires revisions across process owners even with equal OS scalars', async () => {
    const input = patch('startAtLogin', true);
    await expect(new HostAvailabilityService(adapter).change(input, current)).rejects.toMatchObject({ code: 'availability_changed' });
    expect(adapter.login.set).not.toHaveBeenCalled();
  });
  it('uses only the current application login registration and confirms its readback', async () => {
    expect((await service.change(patch('startAtLogin', true), current)).outcome).toBe('applied');
    expect(adapter.login.set).toHaveBeenCalledExactlyOnceWith({ openAtLogin: true });
    expect(service.read().startAtLogin).toMatchObject({ effective: true, status: 'enabled' });
  });
  it('keeps macOS approval-needed separate from registered and effective', async () => {
    vi.mocked(adapter.login.set).mockImplementation(() => { login.openAtLogin = true; login.status = 'requires-approval'; });
    const result = await service.change(patch('startAtLogin', true), current);
    expect(result).toMatchObject({ outcome: 'unconfirmed', reason: 'os-approval-required', availability: { startAtLogin: { openAtLogin: true, effective: false, status: 'requires-approval' } } });
    await service.change(patch('startAtLogin', true), current);
    expect(adapter.login.set).toHaveBeenCalledTimes(1);
  });
  it('keeps contradictory macOS registration and status unknown', async () => {
    login.status = 'enabled'; // The registration scalar still says false.
    expect(service.read().startAtLogin).toMatchObject({ openAtLogin: false, effective: null, status: 'unknown' });
    const result = await service.change(patch('startAtLogin', false), current);
    expect(result).toMatchObject({ outcome: 'unconfirmed', reason: 'os-state-unconfirmed' });
    expect(adapter.login.set).not.toHaveBeenCalled();
  });
  it('does not claim a Windows registration launches when OS startup approval is disabled', async () => {
    adapter.platform = 'win32';
    vi.mocked(adapter.login.set).mockImplementation(() => { login.openAtLogin = true; });
    expect(await service.change(patch('startAtLogin', true), current)).toMatchObject({ outcome: 'unconfirmed', availability: { startAtLogin: { openAtLogin: true, effective: false } } });
    expect(adapter.login.set).toHaveBeenCalledExactlyOnceWith({ openAtLogin: true });
  });
  it('reports unsupported Linux login without invoking any login adapter', async () => {
    adapter.platform = 'linux';
    expect(service.read().startAtLogin).toMatchObject({ supported: false, status: 'unsupported' });
    await expect(service.change(patch('startAtLogin', true), current)).rejects.toMatchObject({ code: 'availability_unsupported' });
    expect(adapter.login.read).not.toHaveBeenCalled(); expect(adapter.login.set).not.toHaveBeenCalled();
  });
  it('fails closed when login state is unreadable and omits private OS error text', async () => {
    vi.mocked(adapter.login.read).mockImplementation(() => { throw new Error('/private/login-secret'); });
    const view = service.read();
    expect(view.startAtLogin).toMatchObject({ openAtLogin: null, effective: null, status: 'unavailable' });
    expect(JSON.stringify(view)).not.toContain('login-secret');
    await expect(service.change(patch('startAtLogin', true), current)).rejects.toMatchObject({ code: 'availability_unreadable' });
    expect(adapter.login.set).not.toHaveBeenCalled();
  });
  it('retains uncertain setter outcome and consumes its revision without automatic retry', async () => {
    vi.mocked(adapter.login.set).mockImplementation(() => { login.openAtLogin = true; throw new Error('/private/OS-secret'); });
    const input = patch('startAtLogin', true), result = await service.change(input, current);
    expect(result).toMatchObject({ outcome: 'unconfirmed', reason: 'os-change-unconfirmed' });
    expect(JSON.stringify(result)).not.toContain('OS-secret');
    await expect(service.change(input, current)).rejects.toMatchObject({ code: 'availability_changed' });
    expect(adapter.login.set).toHaveBeenCalledTimes(1);
  });
  it('does not invent a disabled blocker or repeat start after losing its native handle', async () => {
    vi.mocked(adapter.power.start).mockImplementation(() => { throw new Error('native failure'); });
    const result = await service.change(patch('keepAwake', true), current);
    expect(result).toMatchObject({ outcome: 'unconfirmed', availability: { keepAwake: { requested: true, active: null } } });
    await expect(service.change(patch('keepAwake', true), current)).rejects.toMatchObject({ code: 'availability_outcome_unknown' });
    expect(adapter.power.start).toHaveBeenCalledTimes(1);
  });
  it('does not start another blocker when the original owned handle cannot be observed', async () => {
    await service.change(patch('keepAwake', true), current);
    vi.mocked(adapter.power.isStarted).mockImplementation(() => { throw new Error('OS unavailable'); });
    await expect(service.change(patch('keepAwake', true), current)).rejects.toMatchObject({ code: 'availability_unreadable' });
    expect(adapter.power.start).toHaveBeenCalledTimes(1);
  });
  it.each([{ key: 'path', value: '/other/app' }, { key: 'startAtLogin', value: 'true' }, { key: 'keepAwake', value: true, args: [] }])('refuses arbitrary keys/options: %j', extra => {
    expect(parseHostAvailabilityChange({ ...patch('keepAwake', true), ...extra })).toBeNull();
  });
});
