/** Vendored access controller, simulated transport/storage. No hosted credentials or OS keyring. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCESS_TIMEOUT_MS, createAccess } from '../../vendor/framebriar/adapters/node/access.mjs';
// @ts-expect-error vendored JS module has no .d.mts
import { createFileLock } from '../../vendor/framebriar/adapters/node/files.mjs';
// @ts-expect-error vendored JS module has no .d.mts
import { createTelemetry } from '../../vendor/framebriar/adapters/node/telemetry.mjs';

const INVITE = 'i'.repeat(43);
const DAY = 86_400_000;
const SKEW = 5 * 60_000;
const NOW = Date.parse('2026-10-17T19:00:00Z');
const grant = (overrides = {}) => ({
  v: 1, gameId: 'clubhouse', scopeVersion: 2,
  token: 't'.repeat(43), refreshToken: 'r'.repeat(43),
  expiresAt: new Date(NOW + 3_600_000).toISOString(),
  refreshExpiresAt: new Date(NOW + 30 * DAY).toISOString(), ...overrides,
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json' },
});

type Saved = { revision: string; session: unknown; notice: unknown };
function memoryStore() {
  let saved: Saved = { revision: 'missing', session: null, notice: null };
  let revision = 0;
  return {
    read: async () => structuredClone(saved),
    replace: async (expected: string, next: Omit<Saved, 'revision'>) => {
      if (expected !== saved.revision) return { ok: false };
      saved = { ...structuredClone(next), revision: String(++revision) };
      return { ok: true, revision: saved.revision };
    },
  };
}

const active: Array<ReturnType<typeof createAccess>> = [];
function access(fetchImpl: typeof fetch, retryDelay = vi.fn(async (_ms: number) => {}), store = memoryStore()) {
  const controller = createAccess({
    appId: 'clubhouse', endpoint: 'https://framebriar.test/api', store, fetchImpl,
    retryDelay, now: () => NOW, setTimer: () => undefined, clearTimer: () => {},
  });
  active.push(controller);
  return { controller, store, retryDelay };
}
afterEach(() => { active.splice(0).forEach((a) => a.dispose()); vi.useRealTimers(); });

describe('Framebriar SDK access drop', () => {
  it('retries transient failures twice after 2/5 seconds with one attempt id, then retains uncertainty', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('offline'));
    const { controller, store, retryDelay } = access(fetchImpl);
    await controller.start();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await controller.connect(INVITE)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(retryDelay.mock.calls).toEqual([[2000], [5000]]);
    const requests = fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init!.body)));
    expect(requests[0]).toMatchObject({ v: 1, gameId: 'clubhouse', scopeVersion: 2, buildSha: null });
    expect(requests[0].attemptId).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(new Set(requests.map((r) => r.attemptId)).size).toBe(1);
    expect(controller.status()).toMatchObject({ state: 'connection-uncertain', canCapture: false, enrolled: false });
    expect(await controller.getToken()).toBeUndefined();
    expect(JSON.stringify(await store.read())).not.toContain(INVITE);
    expect(JSON.stringify(await store.read())).not.toContain(requests[0].attemptId);

    // An explicit retry recovers the same attempt; a restart never redeems by itself.
    fetchImpl.mockResolvedValue(json(grant()));
    expect(await controller.connect(INVITE)).toBe(true);
    expect(JSON.parse(String(fetchImpl.mock.calls[3][1]!.body)).attemptId).toBe(requests[0].attemptId);
    expect(controller.status()).toMatchObject({ connected: true, expiresAt: grant().refreshExpiresAt });
    expect(await controller.getToken()).toBe(grant().token);
  });

  it('persists uncertainty across restart without automatically retrying the invitation', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('offline'));
    const { controller, store } = access(fetchImpl);
    await controller.connect(INVITE);
    controller.dispose();
    fetchImpl.mockClear();
    const restarted = access(fetchImpl, undefined, store).controller;
    await restarted.start();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(restarted.status()).toMatchObject({ notice: 'connection-uncertain', enrolled: false });
  });

  it('recovers a redeemed invitation after a temporary enrollment storage failure', async () => {
    const backing = memoryStore();
    let failSessionWrite = true;
    const store = {
      read: backing.read,
      replace: async (expected: string, next: Omit<Saved, 'revision'>) => {
        if (next.session && failSessionWrite) {
          failSessionWrite = false;
          throw new Error('Temporary secure-store failure');
        }
        return backing.replace(expected, next);
      },
    };
    let redeemedAttempt: string | undefined;
    let enrollments = 0;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { attemptId } = JSON.parse(String(init!.body));
      // A single-use issuer can recover the original attempt, but cannot spend another use.
      if (!redeemedAttempt) { redeemedAttempt = attemptId; enrollments++; }
      return attemptId === redeemedAttempt ? json(grant()) : json({}, 401);
    });
    const { controller } = access(fetchImpl, undefined, store);
    expect(await controller.connect(INVITE)).toBe(false);
    expect(controller.status()).toMatchObject({ state: 'storage-unavailable', connected: false });
    expect((await store.read()).session).toBeNull();

    expect(await controller.connect(INVITE)).toBe(true);
    expect(controller.status().connected).toBe(true);
    expect(await controller.getToken()).toBe(grant().token);
    expect((await store.read()).session).toBeTruthy();
    expect(enrollments).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const attempts = fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).attemptId);
    expect(attempts[0]).toBe(attempts[1]);
  });

  it.each([401, 403])('does not retry a server refusal (%s)', async (status) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json({}, status));
    const { controller, retryDelay } = access(fetchImpl);
    expect(await controller.connect(INVITE)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(retryDelay).not.toHaveBeenCalled();
    expect(controller.status()).toMatchObject({ state: 'access-required', enrolled: false });
  });

  it('allows a 12-second cold start and gives redeem, refresh and disconnect 45 seconds each', async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const c = new AbortController();
      setTimeout(() => c.abort(), ms);
      return c.signal;
    });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce((_url, init) => new Promise((resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
      setTimeout(() => resolve(json(grant())), 12_000);
    })).mockImplementation(async (url) => json(String(url).endsWith('/disconnect') ? { v: 1, disconnected: true } : grant()));
    const { controller } = access(fetchImpl);
    const connecting = controller.connect(INVITE);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(controller.status().state).toBe('connecting');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(await connecting).toBe(true);
    await controller.refresh();
    expect(await controller.disconnect()).toEqual({ forgotten: true, revoked: true });
    expect(ACCESS_TIMEOUT_MS).toBe(45_000);
    expect(timeout.mock.calls).toEqual([[45_000], [45_000], [45_000]]);
  });

  it('bounds a hanging redeem by 45 seconds and retries the same attempt', async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const c = new AbortController();
      setTimeout(() => c.abort(), ms);
      return c.signal;
    });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
    })).mockResolvedValue(json(grant()));
    const { controller, retryDelay } = access(fetchImpl);
    const connecting = controller.connect(INVITE);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await connecting).toBe(true);
    expect(retryDelay.mock.calls).toEqual([[2000]]);
    const attempts = fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).attemptId);
    expect(attempts[0]).toBe(attempts[1]);
  });

  it('stops retrying if the app shuts down during backoff', async () => {
    let resume!: () => void;
    const retryDelay = vi.fn(() => new Promise<void>((resolve) => { resume = resolve; }));
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json({}, 503));
    const { controller } = access(fetchImpl, retryDelay);
    const connecting = controller.connect(INVITE);
    await vi.waitFor(() => expect(retryDelay).toHaveBeenCalledOnce());
    controller.stop();
    resume();
    expect(await connecting).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(controller.status().connected).toBe(false);
  });

  it.each<[string, Record<string, unknown>]>([
    ['wrong-game', { gameId: 'other-app' }],
    ['invalid-deadline', { expiresAt: new Date(NOW + 3_600_000 + SKEW + 1).toISOString() }],
    ['invalid-deadline', { refreshExpiresAt: new Date(NOW + 365 * DAY + SKEW + 1).toISOString() }],
    ['invalid-token', { refreshToken: 'short' }],
    ['invalid-response', { scopeVersion: 1 }],
  ])('rejects grants outside the contract as %s: %j', async (noticeReason, invalid) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json(grant(invalid)));
    const { controller, retryDelay, store } = access(fetchImpl);
    expect(await controller.connect(INVITE)).toBe(false);
    expect(await controller.getToken()).toBeUndefined();
    expect(retryDelay).not.toHaveBeenCalled();
    expect(controller.status()).toMatchObject({ state: 'enrollment-response-rejected', notice: 'enrollment-response-rejected', noticeReason, connected: false, expiresAt: null });
    const saved = JSON.stringify(await store.read());
    expect(saved).not.toContain('r'.repeat(43));
    expect(saved).not.toContain('t'.repeat(43));
  });

  it.each([
    ['a 180-day enrollment', { refreshExpiresAt: new Date(NOW + 180 * DAY).toISOString() }],
    ['the longest enrollment, with skew', { refreshExpiresAt: new Date(NOW + 365 * DAY + SKEW).toISOString() }],
    ['a token that looks long to a clock five minutes behind', { expiresAt: new Date(NOW + 3_600_000 + SKEW).toISOString() }],
  ])('accepts %s', async (_name, valid) => {
    const { controller } = access(vi.fn<typeof fetch>().mockResolvedValue(json(grant(valid))));
    expect(await controller.connect(INVITE)).toBe(true);
  });

  it('keeps JSON that can\'t be parsed as uncertain, and retries the same attempt', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response('{"v":1', { status: 200, headers: { 'content-type': 'application/json' } }));
    const { controller, retryDelay } = access(fetchImpl);
    expect(await controller.connect(INVITE)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(retryDelay).toHaveBeenCalledTimes(2);
    expect(controller.status()).toMatchObject({ state: 'connection-uncertain', notice: 'connection-uncertain', noticeReason: null });
  });

  it('fences enrollmentState() reads across concurrent state changes and rejects after 4 unstable snapshots', async () => {
    const backing = memoryStore();
    let pauseFirstRead = false;
    let releaseRead!: () => void;
    const store = {
      read: async () => {
        const snapshot = await backing.read();
        if (pauseFirstRead) {
          pauseFirstRead = false;
          await new Promise<void>((resolve) => { releaseRead = resolve; });
        }
        return snapshot;
      },
      replace: backing.replace,
    };
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) =>
      json(String(url).endsWith('/disconnect') ? { v: 1, disconnected: true } : grant()),
    );
    const { controller } = access(fetchImpl, undefined, store);
    expect(await controller.connect(INVITE)).toBe(true);

    // Mid-read disconnect: v0.10.0 retries and returns the post-disconnect snapshot instead of stale active state.
    pauseFirstRead = true;
    const reading = controller.enrollmentState();
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));
    const disconnecting = controller.disconnect();
    releaseRead();
    await disconnecting;
    await expect(reading).resolves.toEqual({ enrollmentRef: null, active: false });

    // Unstable across all 4 attempts: fails closed with storage-unavailable.
    let unstableReads = 0;
    const unstableStore = {
      read: async () => {
        unstableReads++;
        unstableController.stop();
        return backing.read();
      },
      replace: backing.replace,
    };
    const { controller: unstableController } = access(fetchImpl, undefined, unstableStore);
    await expect(unstableController.enrollmentState()).rejects.toMatchObject({ code: 'storage-unavailable' });
    expect(unstableReads).toBe(4);
  });
});

describe('Framebriar SDK Windows lock retries and telemetry retry delays', () => {
  it('retries transient EPERM during Windows lockfile acquisition within a bounded budget and fails immediately on non-Windows', async () => {
    const eperm = () => Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    let clock = NOW;
    const delays: number[] = [];
    let openCalls = 0;
    let written = '';
    const fakeFs = {
      mkdir: vi.fn(async () => undefined),
      open: vi.fn(async () => {
        openCalls++;
        if (openCalls <= 2) throw eperm();
        return {
          writeFile: async (data: string) => { written = data; },
          sync: async () => {},
          close: async () => {},
        };
      }),
      readFile: vi.fn(async () => written),
      unlink: vi.fn(async () => undefined),
      stat: vi.fn(),
      rename: vi.fn(),
      link: vi.fn(),
    };
    const winLock = createFileLock('/tmp/framebriar-win-test.lock', {
      platform: 'win32',
      fs: fakeFs,
      wait: async (ms: number) => { delays.push(ms); clock += ms; },
      now: () => clock,
    });
    expect(await winLock.withLock(async () => 'acquired')).toBe('acquired');
    expect(openCalls).toBe(3);
    expect(delays).toEqual([50, 100]);

    // Persistent EPERM is bounded (never retries forever).
    const persistentDelays: number[] = [];
    let persistentClock = NOW;
    const persistentLock = createFileLock('/tmp/framebriar-win-stuck.lock', {
      platform: 'win32',
      fs: { ...fakeFs, open: vi.fn(async () => { throw eperm(); }) },
      wait: async (ms: number) => { persistentDelays.push(ms); persistentClock += ms; },
      now: () => persistentClock,
    });
    await expect(persistentLock.withLock(async () => 'never')).rejects.toMatchObject({ code: 'EPERM' });
    expect(persistentDelays.length).toBeGreaterThan(0);
    expect(persistentDelays.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1_000);

    // Non-Windows fails immediately with zero retries.
    const macDelays: number[] = [];
    const macOpen = vi.fn(async () => { throw eperm(); });
    const macLock = createFileLock('/tmp/framebriar-mac-test.lock', {
      platform: 'darwin',
      fs: { ...fakeFs, open: macOpen },
      wait: async (ms: number) => { macDelays.push(ms); },
      now: () => NOW,
    });
    await expect(macLock.withLock(async () => 'never')).rejects.toMatchObject({ code: 'EPERM' });
    expect(macOpen).toHaveBeenCalledTimes(1);
    expect(macDelays).toEqual([]);
  });

  it.each<[string, number, Record<string, string>, number]>([
    ['429 with missing Retry-After falls back to 60s (never 0ms)', 429, {}, 60_000],
    ['429 with blank Retry-After falls back to 60s (never 0ms)', 429, { 'retry-after': '   ' }, 60_000],
    ['429 with Retry-After: 0 is floored at 1s (never 0ms)', 429, { 'retry-after': '0' }, 1_000],
    ['429 with Retry-After: 120 honors 120s', 429, { 'retry-after': '120' }, 120_000],
    ['503 with Retry-After: 90 honors 90s over 5s exponential backoff', 503, { 'retry-after': '90' }, 90_000],
  ])('telemetry retry delay: %s', async (_label, status, headers, expectedMs) => {
    const scheduled: number[] = [];
    const fakeAccess = {
      endpoint: 'https://framebriar.test/api',
      gameId: 'clubhouse',
      status: () => ({ state: 'connected', connected: true, enrolled: true, canCapture: true, notice: null }),
      subscribe: () => () => {},
      getToken: async () => 't'.repeat(43),
    };
    const fetchImpl = vi.fn(async () => new Response('{}', { status, headers }));
    const telemetry = createTelemetry({
      access: fakeAccess,
      mode: 'continuous',
      now: () => NOW,
      random: () => 0,
      fetchImpl,
      setTimer: (_fn: () => void, ms: number) => { scheduled.push(ms); return scheduled.length; },
      clearTimer: () => {},
    });
    try {
      telemetry.log('info', 'retry.check');
      scheduled.length = 0;
      expect(await telemetry.flush()).toBe(false);
      expect(scheduled.length).toBeGreaterThan(0);
      const delay = scheduled[scheduled.length - 1];
      expect(delay).toBeGreaterThan(0);
      expect(delay).toBe(expectedMs);
      expect(telemetry.stats().blockedUntil).toBe(NOW + expectedMs);
    } finally {
      telemetry.dispose();
    }
  });
});
