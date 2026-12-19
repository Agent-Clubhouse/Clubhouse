import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ enabled: ['claude-code'] }));
vi.mock('./orchestrator-settings', () => ({ getSettings: () => ({ enabled: settings.enabled }) }));
import { invalidateProviderAvailabilityDisplay, providerAvailabilityForDisplay } from './provider-availability-display';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  invalidateProviderAvailabilityDisplay();
  settings.enabled = ['claude-code'];
  vi.useFakeTimers();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('providerAvailabilityForDisplay', () => {
  it('coalesces and caches the supplied service probe instead of the identity provider method', async () => {
    const first = deferred<{ available: boolean; error: string }>();
    const provider = { checkAvailability: vi.fn(async () => ({ available: true })) };
    const probe = vi.fn(() => first.promise);
    const a = providerAvailabilityForDisplay(provider, { probe });
    const b = providerAvailabilityForDisplay(provider, { probe });
    await Promise.resolve();
    expect(probe).toHaveBeenCalledTimes(1);
    first.resolve({ available: false, error: 'service says unavailable' });
    expect(await a).toEqual({ available: false, error: 'service says unavailable' });
    expect(await b).toEqual({ available: false, error: 'service says unavailable' });
    expect(await providerAvailabilityForDisplay(provider, { probe })).toEqual({ available: false, error: 'service says unavailable' });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(provider.checkAvailability).not.toHaveBeenCalled();
    await providerAvailabilityForDisplay(provider, { probe, refresh: true });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('waits for a real cold probe, coalesces concurrent reads and reuses warm observations', async () => {
    const first = deferred<{ available: boolean }>();
    const provider = { checkAvailability: vi.fn(() => first.promise) };
    let settled = false;
    const a = providerAvailabilityForDisplay(provider).then(value => { settled = true; return value; });
    const b = providerAvailabilityForDisplay(provider);
    await Promise.resolve();
    expect(provider.checkAvailability).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    first.resolve({ available: true });
    expect(await a).toEqual({ available: true });
    expect(await b).toEqual({ available: true });
    const warm = await providerAvailabilityForDisplay(provider);
    warm.available = false;
    expect(await providerAvailabilityForDisplay(provider)).toEqual({ available: true });
    expect(provider.checkAvailability).toHaveBeenCalledTimes(1);
  });

  it('expires successful and failed observations from completion time', async () => {
    const provider = { checkAvailability: vi.fn(async () => ({ available: true, error: undefined as string | undefined })) };
    await providerAvailabilityForDisplay(provider);
    vi.advanceTimersByTime(9_999);
    await providerAvailabilityForDisplay(provider);
    expect(provider.checkAvailability).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    provider.checkAvailability.mockResolvedValue({ available: false, error: 'broken install' });
    expect(await providerAvailabilityForDisplay(provider)).toEqual({ available: false, error: 'broken install' });
    vi.advanceTimersByTime(1_999);
    await providerAvailabilityForDisplay(provider);
    expect(provider.checkAvailability).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    await providerAvailabilityForDisplay(provider);
    expect(provider.checkAvailability).toHaveBeenCalledTimes(3);
  });

  it('invalidates immediately on settings, lookup environment, revision and provider replacement', async () => {
    const probe = vi.fn(async () => ({ available: true }));
    const provider = { checkAvailability: probe };
    await providerAvailabilityForDisplay(provider);
    settings.enabled = ['codex-cli'];
    await providerAvailabilityForDisplay(provider);
    vi.stubEnv('PATH', '/changed/path');
    await providerAvailabilityForDisplay(provider);
    await providerAvailabilityForDisplay(provider, { revision: 'r2' });
    await providerAvailabilityForDisplay(provider, { revision: 'r2' });
    await providerAvailabilityForDisplay({ checkAvailability: probe }, { revision: 'r2' });
    expect(probe).toHaveBeenCalledTimes(5);
    invalidateProviderAvailabilityDisplay();
    await providerAvailabilityForDisplay(provider);
    expect(probe).toHaveBeenCalledTimes(6);
  });

  it('preserves cold failures and retries instead of inventing availability', async () => {
    const failure = new Error('probe failed');
    const provider = { checkAvailability: vi.fn(async (): Promise<{ available: boolean }> => { throw failure; }) };
    await expect(providerAvailabilityForDisplay(provider)).rejects.toBe(failure);
    provider.checkAvailability.mockResolvedValue({ available: false });
    expect(await providerAvailabilityForDisplay(provider)).toEqual({ available: false });
    expect(provider.checkAvailability).toHaveBeenCalledTimes(2);
  });

  it('forces a new probe and prevents an older pending success from replacing it', async () => {
    const old = deferred<{ available: boolean }>();
    const provider = { checkAvailability: vi.fn(() => old.promise) };
    const before = providerAvailabilityForDisplay(provider);
    await Promise.resolve();
    provider.checkAvailability.mockResolvedValue({ available: false });
    expect(await providerAvailabilityForDisplay(provider, { refresh: true })).toEqual({ available: false });
    old.resolve({ available: true });
    await before;
    expect(await providerAvailabilityForDisplay(provider)).toEqual({ available: false });
    expect(provider.checkAvailability).toHaveBeenCalledTimes(2);
  });

  it('does not let an obsolete rejection evict a replacement observation', async () => {
    const old = deferred<{ available: boolean }>();
    const provider = { checkAvailability: vi.fn(() => old.promise) };
    const before = providerAvailabilityForDisplay(provider);
    const rejected = expect(before).rejects.toThrow('old failure');
    await Promise.resolve();
    settings.enabled = ['codex-cli'];
    provider.checkAvailability.mockResolvedValue({ available: true });
    await providerAvailabilityForDisplay(provider);
    old.reject(new Error('old failure'));
    await rejected;
    await providerAvailabilityForDisplay(provider);
    expect(provider.checkAvailability).toHaveBeenCalledTimes(2);
  });

  it('does not cache direct launch or routing-decision checks', async () => {
    const provider = { checkAvailability: vi.fn(async () => ({ available: true })) };
    await providerAvailabilityForDisplay(provider);
    provider.checkAvailability.mockResolvedValue({ available: false });
    expect(await provider.checkAvailability()).toEqual({ available: false });
    expect(await providerAvailabilityForDisplay(provider)).toEqual({ available: true });
    expect(provider.checkAvailability).toHaveBeenCalledTimes(2);
  });
});
