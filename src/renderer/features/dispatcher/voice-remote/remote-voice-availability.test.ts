/**
 * Unit & hook tests for `remote-voice-availability`: pure evaluation of
 * catalog probe results into closed-enum hide reasons, diagnostic logging,
 * 30 s per-machine cache & in-flight deduplication, invalidation, and
 * `useRemoteVoiceAvailability` refresh triggers.
 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VOICE_DISCLOSURE_VERSION, VOICE_DISPATCHER_FLAG } from '../../../../shared/voice';
import type { RemoteVoiceAvailabilityResult, RemoteVoiceErrorCode } from '../../../../shared/voice-remote';
import { rendererLog } from '../../../plugins/renderer-logger';
import { useAnnexClientStore, type SatelliteConnection } from '../../../stores/annexClientStore';
import {
  REMOTE_VOICE_AVAILABILITY_TTL_MS,
  evaluateRemoteVoiceAvailability,
  invalidateRemoteVoiceAvailability,
  logRemoteVoiceHidden,
  probeRemoteVoiceAvailability,
  useRemoteVoiceAvailability,
  type RemoteVoiceHideReason,
} from './remote-voice-availability';

vi.mock('../../../plugins/renderer-logger', () => ({ rendererLog: vi.fn() }));

function okResult(overrides: Partial<Extract<RemoteVoiceAvailabilityResult, { ok: true }>['availability']['voice']> = {}): RemoteVoiceAvailabilityResult {
  return {
    ok: true,
    availability: {
      dispatcherId: 'disp',
      voice: {
        enabled: true,
        provider: 'GPT-Live',
        providerAvailable: true,
        allowPairedCalls: true,
        disclosureVersion: VOICE_DISCLOSURE_VERSION,
        reasons: [],
        ...overrides,
      },
    },
  };
}

function makeSatellite(overrides: Partial<SatelliteConnection> = {}): SatelliteConnection {
  return {
    id: 'sat-mini',
    alias: 'Mac Mini',
    icon: 'computer',
    color: 'indigo',
    fingerprint: 'MACMINI',
    state: 'connected',
    host: '127.0.0.1',
    mainPort: 4000,
    pairingPort: 4001,
    lastError: null,
    needsPairing: false,
    ...overrides,
  } as unknown as SatelliteConnection;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let flagValue = true;
const flagListeners = new Set<(on: boolean) => void>();
let availabilityMock: ReturnType<typeof vi.fn<(machine: string) => Promise<RemoteVoiceAvailabilityResult>>>;

beforeEach(() => {
  invalidateRemoteVoiceAvailability();
  vi.mocked(rendererLog).mockClear();
  flagValue = true;
  flagListeners.clear();
  availabilityMock = vi.fn(async () => okResult());
  useAnnexClientStore.setState({ satellites: [makeSatellite()] });

  Object.assign(window.clubhouse.app, {
    getExperimentalSettings: vi.fn(async () => ({ [VOICE_DISPATCHER_FLAG]: flagValue })),
  });
  Object.assign(window.clubhouse.voice, {
    onFlagChanged: (listener: (on: boolean) => void) => {
      flagListeners.add(listener);
      return () => { flagListeners.delete(listener); };
    },
  });
  Object.assign(window.clubhouse.voiceRemote, {
    availability: availabilityMock,
  });
});

afterEach(() => {
  cleanup();
  invalidateRemoteVoiceAvailability();
  useAnnexClientStore.setState({ satellites: [] });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('evaluateRemoteVoiceAvailability', () => {
  it('returns probe_failed for null or undefined results', () => {
    expect(evaluateRemoteVoiceAvailability(null)).toEqual({ ok: false, reasons: ['probe_failed'] });
    expect(evaluateRemoteVoiceAvailability(undefined)).toEqual({ ok: false, reasons: ['probe_failed'] });
  });

  it.each<[RemoteVoiceErrorCode, RemoteVoiceHideReason]>([
    ['not_paired', 'not_paired'],
    ['not_allowed', 'not_allowed'],
    ['unreachable', 'unreachable'],
    ['bad_answer', 'unsupported_version'],
    ['bad_request', 'unsupported_version'],
    ['off', 'local_voice_off'],
    ['failed', 'probe_failed'],
    ['busy', 'probe_failed'],
    ['rate_limited', 'probe_failed'],
    ['cancelled', 'probe_failed'],
  ])('maps ok:false error code %s to closed-enum reason %s', (code, expected) => {
    expect(evaluateRemoteVoiceAvailability({ ok: false, code })).toEqual({
      ok: false,
      reasons: [expected],
    });
  });

  it('returns ok:true only when enabled and disclosureVersion matches', () => {
    expect(evaluateRemoteVoiceAvailability(okResult())).toEqual({ ok: true, reasons: [] });
    expect(
      evaluateRemoteVoiceAvailability(
        okResult({ disclosureVersion: VOICE_DISCLOSURE_VERSION + 1 }),
        VOICE_DISCLOSURE_VERSION + 1,
      ),
    ).toEqual({ ok: true, reasons: [] });
  });

  it('returns disclosure_mismatch when enabled but disclosureVersion differs', () => {
    expect(
      evaluateRemoteVoiceAvailability(okResult({ disclosureVersion: VOICE_DISCLOSURE_VERSION + 1 })),
    ).toEqual({ ok: false, reasons: ['disclosure_mismatch'] });
  });

  it('falls back to voice_off when disabled with no reasons, without mutating input reasons', () => {
    const input = okResult({ enabled: false, reasons: [] });
    expect(evaluateRemoteVoiceAvailability(input)).toEqual({ ok: false, reasons: ['voice_off'] });
    if (input.ok) expect(input.availability.voice.reasons).toEqual([]);
  });

  it('combines host reasons with disclosure_mismatch when both apply', () => {
    const input = okResult({
      enabled: false,
      disclosureVersion: VOICE_DISCLOSURE_VERSION + 2,
      reasons: ['calls_from_devices_off', 'key_missing'],
    });
    expect(evaluateRemoteVoiceAvailability(input)).toEqual({
      ok: false,
      reasons: ['calls_from_devices_off', 'key_missing', 'disclosure_mismatch'],
    });
    if (input.ok) expect(input.availability.voice.reasons).toEqual(['calls_from_devices_off', 'key_missing']);
  });

  it('does not append fallback voice_off when disabled with empty reasons but mismatched disclosureVersion', () => {
    const input = okResult({
      enabled: false,
      disclosureVersion: VOICE_DISCLOSURE_VERSION - 1,
      reasons: [],
    });
    expect(evaluateRemoteVoiceAvailability(input)).toEqual({
      ok: false,
      reasons: ['disclosure_mismatch'],
    });
  });
});

describe('logRemoteVoiceHidden', () => {
  it('skips logging when reasons is empty and logs normalized lowercase machine when non-empty', () => {
    logRemoteVoiceHidden('MACMINI', []);
    expect(rendererLog).not.toHaveBeenCalled();

    logRemoteVoiceHidden('MACMINI', ['unreachable', 'not_allowed']);
    expect(rendererLog).toHaveBeenCalledWith(
      'voice:remote',
      'debug',
      'Remote voice call button hidden',
      { meta: { machine: 'macmini', reasons: ['unreachable', 'not_allowed'] } },
    );
  });
});

describe('probeRemoteVoiceAvailability & invalidateRemoteVoiceAvailability', () => {
  it('normalizes machine key, uses default preload bridge, and caches for REMOTE_VOICE_AVAILABILITY_TTL_MS', async () => {
    let now = 5_000;
    const r1 = await probeRemoteVoiceAvailability('MACMINI', undefined, { now: () => now });
    expect(r1).toEqual({ ok: true, reasons: [] });
    expect(availabilityMock).toHaveBeenCalledTimes(1);
    expect(availabilityMock).toHaveBeenCalledWith('macmini');

    // Different casing within TTL hits cache
    now += REMOTE_VOICE_AVAILABILITY_TTL_MS - 1;
    const r2 = await probeRemoteVoiceAvailability('MacMini', undefined, { now: () => now });
    expect(r2).toEqual({ ok: true, reasons: [] });
    expect(availabilityMock).toHaveBeenCalledTimes(1);

    // Exactly at TTL expires cache and re-reads
    now += 1;
    availabilityMock.mockResolvedValueOnce({ ok: false, code: 'unreachable' });
    const r3 = await probeRemoteVoiceAvailability('macmini', undefined, { now: () => now });
    expect(r3).toEqual({ ok: false, reasons: ['unreachable'] });
    expect(availabilityMock).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent in-flight probes for the same machine (case-insensitive)', async () => {
    const d = deferred<RemoteVoiceAvailabilityResult>();
    const read = vi.fn(() => d.promise);

    const p1 = probeRemoteVoiceAvailability('MACMINI', read);
    const p2 = probeRemoteVoiceAvailability('macmini', read);
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);

    d.resolve(okResult());
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ok: true, reasons: [] });
    expect(r2).toEqual({ ok: true, reasons: [] });
  });

  it('bypasses cache and in-flight entries when force:true and keeps newer in-flight entry intact', async () => {
    let now = 1_000;
    const first = deferred<RemoteVoiceAvailabilityResult>();
    const second = deferred<RemoteVoiceAvailabilityResult>();
    const read = vi.fn<(machine: string) => Promise<RemoteVoiceAvailabilityResult>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const p1 = probeRemoteVoiceAvailability('macmini', read, { now: () => now });
    const p2 = probeRemoteVoiceAvailability('macmini', read, { force: true, now: () => now });
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(2);

    // Older promise settles first: must not clear p2's in-flight slot
    first.resolve({ ok: false, code: 'unreachable' });
    await p1;

    // Advance past p1's TTL while p2 is still in flight: a non-forced caller reuses p2's in-flight promise
    now += REMOTE_VOICE_AVAILABILITY_TTL_MS;
    const p3 = probeRemoteVoiceAvailability('macmini', read, { now: () => now });
    expect(read).toHaveBeenCalledTimes(2);

    second.resolve(okResult());
    expect(await p2).toEqual({ ok: true, reasons: [] });
    expect(await p3).toEqual({ ok: true, reasons: [] });

    // Subsequent read within TTL sees p2's fresh ok:true result
    const p4 = await probeRemoteVoiceAvailability('macmini', read, { now: () => now });
    expect(p4).toEqual({ ok: true, reasons: [] });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('catches read rejections as probe_failed and caches the failure', async () => {
    const read = vi.fn(async () => { throw new Error('network boom'); });
    const r1 = await probeRemoteVoiceAvailability('macmini', read, { now: () => 1_000 });
    expect(r1).toEqual({ ok: false, reasons: ['probe_failed'] });

    const r2 = await probeRemoteVoiceAvailability('macmini', read, { now: () => 2_000 });
    expect(r2).toEqual({ ok: false, reasons: ['probe_failed'] });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('invalidates a single machine without disturbing other cached machines, or clears all when omitted', async () => {
    const read = vi.fn(async () => okResult());
    await probeRemoteVoiceAvailability('host-a', read, { now: () => 1_000 });
    await probeRemoteVoiceAvailability('host-b', read, { now: () => 1_000 });
    expect(read).toHaveBeenCalledTimes(2);

    // Single-machine invalidation (case-insensitive)
    invalidateRemoteVoiceAvailability('HOST-A');
    await probeRemoteVoiceAvailability('host-a', read, { now: () => 2_000 });
    await probeRemoteVoiceAvailability('host-b', read, { now: () => 2_000 });
    expect(read).toHaveBeenCalledTimes(3);

    // Global invalidation
    invalidateRemoteVoiceAvailability();
    await probeRemoteVoiceAvailability('host-a', read, { now: () => 3_000 });
    await probeRemoteVoiceAvailability('host-b', read, { now: () => 3_000 });
    expect(read).toHaveBeenCalledTimes(5);
  });
});

describe('useRemoteVoiceAvailability hook', () => {
  it('waits until useVoiceFlag resolves (null -> true), resolves satellite by id or fingerprint, and falls back to "another computer"', async () => {
    const flagDef = deferred<Record<string, boolean>>();
    Object.assign(window.clubhouse.app, { getExperimentalSettings: vi.fn(() => flagDef.promise) });
    useAnnexClientStore.setState({
      satellites: [makeSatellite({ id: 'SAT-EMPTY', fingerprint: 'FP-EMPTY', alias: '' })],
    });

    const { result } = renderHook(() => useRemoteVoiceAvailability('sat-empty'));
    // While voiceOn === null: unavailable, no probe, no log
    expect(result.current).toEqual({
      available: false,
      machine: 'fp-empty',
      computer: 'another computer',
    });
    expect(availabilityMock).not.toHaveBeenCalled();
    expect(rendererLog).not.toHaveBeenCalled();

    // Resolve voice flag -> probes and becomes available
    await act(async () => { flagDef.resolve({ [VOICE_DISPATCHER_FLAG]: true }); });
    await waitFor(() => expect(result.current.available).toBe(true));
    expect(availabilityMock).toHaveBeenCalledWith('fp-empty');
  });

  it('handles null/undefined target and unpaired satellites by logging not_paired once', async () => {
    const rNull = renderHook(() => useRemoteVoiceAvailability(null));
    await waitFor(() => expect(rendererLog).toHaveBeenCalledTimes(1));
    expect(rNull.result.current).toEqual({ available: false, machine: null, computer: null });
    expect(rendererLog).toHaveBeenCalledWith(
      'voice:remote',
      'debug',
      'Remote voice call button hidden',
      { meta: { machine: 'unknown', reasons: ['not_paired'] } },
    );
    expect(availabilityMock).not.toHaveBeenCalled();
    rNull.unmount();

    vi.mocked(rendererLog).mockClear();
    useAnnexClientStore.setState({ satellites: [makeSatellite({ needsPairing: true })] });
    const rUnpaired = renderHook(() => useRemoteVoiceAvailability('MACMINI'));
    await waitFor(() => expect(rendererLog).toHaveBeenCalledTimes(1));
    expect(rUnpaired.result.current).toEqual({ available: false, machine: null, computer: null });
    expect(rendererLog).toHaveBeenCalledWith(
      'voice:remote',
      'debug',
      'Remote voice call button hidden',
      { meta: { machine: 'macmini', reasons: ['not_paired'] } },
    );
  });

  it('logs local_voice_off when voice flag is false and invalidates cache on true -> false toggle', async () => {
    const { result } = renderHook(() => useRemoteVoiceAvailability('MACMINI'));
    await waitFor(() => expect(result.current.available).toBe(true));
    expect(availabilityMock).toHaveBeenCalledTimes(1);

    // Toggle voice off -> hides, logs local_voice_off, invalidates cache
    act(() => { for (const l of [...flagListeners]) l(false); });
    expect(result.current.available).toBe(false);
    expect(rendererLog).toHaveBeenCalledWith(
      'voice:remote',
      'debug',
      'Remote voice call button hidden',
      { meta: { machine: 'macmini', reasons: ['local_voice_off'] } },
    );

    // Toggle voice back on -> forces a fresh probe
    act(() => { for (const l of [...flagListeners]) l(true); });
    await waitFor(() => expect(availabilityMock).toHaveBeenCalledTimes(2));
    expect(result.current.available).toBe(true);
  });

  it('reuses cached probe across remounts, deduplicates repeated failure logs, and logs again after recovery', async () => {
    availabilityMock.mockResolvedValue({ ok: false, code: 'unreachable' });

    const r1 = renderHook(() => useRemoteVoiceAvailability('MACMINI'));
    await waitFor(() => expect(availabilityMock).toHaveBeenCalledTimes(1));
    expect(r1.result.current.available).toBe(false);
    expect(rendererLog).toHaveBeenCalledTimes(1);
    r1.unmount();

    // Remount within 30 s: initial null -> true flag read must reuse cached probe (no 2nd call)
    const r2 = renderHook(() => useRemoteVoiceAvailability('MACMINI'));
    await waitFor(() => expect(rendererLog).toHaveBeenCalledTimes(2));
    expect(availabilityMock).toHaveBeenCalledTimes(1);

    // Satellite state change forces fresh probe -> succeeds, clearing lastLogged
    availabilityMock.mockResolvedValueOnce(okResult());
    act(() => {
      useAnnexClientStore.setState({ satellites: [makeSatellite({ state: 'connecting' })] });
    });
    await waitFor(() => expect(r2.result.current.available).toBe(true));
    expect(availabilityMock).toHaveBeenCalledTimes(2);

    // Subsequent failure after recovery logs again
    availabilityMock.mockResolvedValueOnce({ ok: false, code: 'unreachable' });
    act(() => {
      useAnnexClientStore.setState({ satellites: [makeSatellite({ state: 'connected' })] });
    });
    await waitFor(() => expect(r2.result.current.available).toBe(false));
    expect(rendererLog).toHaveBeenCalledTimes(3);
  });

  it('ignores a probe resolution that arrives after unmount', async () => {
    const d = deferred<RemoteVoiceAvailabilityResult>();
    availabilityMock.mockReturnValueOnce(d.promise);

    const { unmount } = renderHook(() => useRemoteVoiceAvailability('MACMINI'));
    await waitFor(() => expect(availabilityMock).toHaveBeenCalledTimes(1));
    unmount();

    d.resolve({ ok: false, code: 'unreachable' });
    await act(async () => { await Promise.resolve(); });
    expect(rendererLog).not.toHaveBeenCalled();
  });
});
