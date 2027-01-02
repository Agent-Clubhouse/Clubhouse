/**
 * Unit & hook tests for `useAudioLevel`: RMS level scaling (`levelOf`),
 * browser dependency wiring (`browserLevelDeps`), smoothed level & speaking
 * hold (`useAudioLevel`), goodbye playback drain watcher (`watchPlaybackDrain`),
 * and Reduce Motion media query tracking (`usePrefersReducedMotion`).
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DRAIN_ARM_QUIET_POLLS,
  DRAIN_POLL_MS,
  DRAIN_SILENCE_MS,
  browserLevelDeps,
  levelOf,
  useAudioLevel,
  usePrefersReducedMotion,
  watchPlaybackDrain,
  type LevelContext,
  type LevelMeterDeps,
  type PlaybackDrainDeps,
} from './useAudioLevel';

function makeStream(id = 'remote-1'): MediaStream {
  return { id } as unknown as MediaStream;
}

function makeFakeAudioEnv() {
  let amp = 0;
  let nextFrameId = 1;
  const frames = new Map<number, () => void>();
  const cancelled: number[] = [];
  const streams: MediaStream[] = [];
  const connectedTo: unknown[] = [];
  const disconnected = vi.fn();
  const closed = vi.fn(async () => undefined);
  const analyser = {
    fftSize: 0,
    getFloatTimeDomainData: vi.fn((arr: Float32Array) => {
      arr.fill(amp);
    }),
  };

  const createContext = vi.fn((): LevelContext | null => ({
    createMediaStreamSource: (stream: MediaStream) => {
      streams.push(stream);
      return {
        connect: (node: unknown) => {
          connectedTo.push(node);
          return node;
        },
        disconnect: disconnected,
      };
    },
    createAnalyser: () => analyser,
    close: closed,
  }));

  const deps: LevelMeterDeps = {
    createContext,
    requestFrame: (cb) => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    },
    cancelFrame: (id) => {
      cancelled.push(id);
      frames.delete(id);
    },
  };

  const stepFrame = () => {
    const batch = [...frames.entries()];
    frames.clear();
    act(() => {
      for (const [, cb] of batch) cb();
    });
  };

  return {
    setAmp: (next: number) => { amp = next; },
    frames,
    cancelled,
    streams,
    connectedTo,
    disconnected,
    closed,
    analyser,
    createContext,
    deps,
    stepFrame,
  };
}

function makeFakeDrainEnv() {
  let amp = 0;
  let nowMs = 1_000;
  let intervalCb: (() => void) | null = null;
  let intervalMs: number | null = null;
  const clearIntervalSpy = vi.fn(() => { intervalCb = null; });
  const disconnected = vi.fn();
  const closed = vi.fn(async () => undefined);
  const createContext = vi.fn((): LevelContext | null => ({
    createMediaStreamSource: () => ({
      connect: (node: unknown) => node,
      disconnect: disconnected,
    }),
    createAnalyser: () => ({
      fftSize: 0,
      getFloatTimeDomainData: (arr: Float32Array) => { arr.fill(amp); },
    }),
    close: closed,
  }));

  const deps: PlaybackDrainDeps = {
    createContext,
    setInterval: (cb, ms) => {
      intervalCb = cb;
      intervalMs = ms;
      return 'timer-1';
    },
    clearInterval: clearIntervalSpy,
    now: () => nowMs,
  };

  const poll = (advanceMs = DRAIN_POLL_MS) => {
    nowMs += advanceMs;
    intervalCb?.();
  };

  return {
    setAmp: (next: number) => { amp = next; },
    setNow: (ms: number) => { nowMs = ms; },
    getIntervalMs: () => intervalMs,
    getRawCallback: () => intervalCb,
    clearIntervalSpy,
    disconnected,
    closed,
    createContext,
    deps,
    poll,
  };
}

const origMatchMedia = window.matchMedia;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: origMatchMedia });
});

describe('levelOf', () => {
  it('returns 0 for empty or silent buffers', () => {
    expect(levelOf(new Float32Array(0))).toBe(0);
    expect(levelOf(new Float32Array(16))).toBe(0);
  });

  it('computes 4x RMS accurately for constant, alternating, and sparse signals', () => {
    expect(levelOf(new Float32Array(8).fill(0.1))).toBeCloseTo(0.4, 5);
    expect(levelOf(new Float32Array([0.1, -0.1, 0.1, -0.1]))).toBeCloseTo(0.4, 5);
    // RMS of [0, 0, 0, 0.2] = sqrt(0.04 / 4) = 0.1 -> scaled * 4 = 0.4
    expect(levelOf(new Float32Array([0, 0, 0, 0.2]))).toBeCloseTo(0.4, 5);
  });

  it('clamps loudly clipped samples at 1', () => {
    expect(levelOf(new Float32Array(4).fill(0.25))).toBe(1);
    expect(levelOf(new Float32Array(4).fill(0.9))).toBe(1);
  });
});

describe('browserLevelDeps', () => {
  it('returns null from createContext when AudioContext is unavailable and instantiates when present', () => {
    vi.stubGlobal('AudioContext', undefined);
    expect(browserLevelDeps().createContext()).toBeNull();

    const instances: unknown[] = [];
    class FakeAudioContext {
      constructor() { instances.push(this); }
      createMediaStreamSource() { return { connect: () => undefined, disconnect: () => undefined }; }
      createAnalyser() { return { fftSize: 512, getFloatTimeDomainData: () => undefined }; }
      close() { return Promise.resolve(); }
    }
    vi.stubGlobal('AudioContext', FakeAudioContext);
    const ctx = browserLevelDeps().createContext();
    expect(ctx).toBeInstanceOf(FakeAudioContext);
    expect(instances).toHaveLength(1);
  });

  it('delegates requestFrame and cancelFrame to global requestAnimationFrame/cancelAnimationFrame', () => {
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    const requested: FrameRequestCallback[] = [];
    const cancelled: number[] = [];
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      requested.push(cb);
      return 42;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      cancelled.push(id);
    }) as typeof cancelAnimationFrame;

    try {
      const deps = browserLevelDeps();
      const cb = vi.fn();
      const id = deps.requestFrame(cb);
      expect(id).toBe(42);
      expect(requested).toHaveLength(1);
      requested[0](0);
      expect(cb).toHaveBeenCalledTimes(1);

      deps.cancelFrame(id);
      expect(cancelled).toEqual([42]);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    }
  });
});

describe('useAudioLevel', () => {
  it('stays quiet and does not create an AudioContext when stream is null', () => {
    const env = makeFakeAudioEnv();
    const onLevel = vi.fn();
    const { result } = renderHook(() => useAudioLevel(null, onLevel, env.deps));

    expect(result.current).toBe(false);
    expect(onLevel).toHaveBeenCalledWith(0);
    expect(env.createContext).not.toHaveBeenCalled();
    expect(env.frames.size).toBe(0);
  });

  it('handles null AudioContext and setup errors gracefully while closing partial resources', () => {
    const onLevel = vi.fn();
    const stream = makeStream();

    // 1. createContext returns null
    const nullDeps: LevelMeterDeps = {
      createContext: () => null,
      requestFrame: vi.fn(() => 1),
      cancelFrame: vi.fn(),
    };
    const r1 = renderHook(() => useAudioLevel(stream, onLevel, nullDeps));
    expect(r1.result.current).toBe(false);
    expect(nullDeps.requestFrame).not.toHaveBeenCalled();
    r1.unmount();

    // 2. connect throws, disconnect also throws, close rejects -> all safely contained
    const disconnect = vi.fn(() => { throw new Error('already disconnected'); });
    const close = vi.fn(() => Promise.reject(new Error('close failed')));
    const failingDeps: LevelMeterDeps = {
      createContext: () => ({
        createMediaStreamSource: () => ({
          connect: () => { throw new Error('connect failed'); },
          disconnect,
        }),
        createAnalyser: () => ({ fftSize: 0, getFloatTimeDomainData: () => undefined }),
        close,
      }),
      requestFrame: vi.fn(() => 1),
      cancelFrame: vi.fn(),
    };
    const r2 = renderHook(() => useAudioLevel(stream, onLevel, failingDeps));
    expect(r2.result.current).toBe(false);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(failingDeps.requestFrame).not.toHaveBeenCalled();
  });

  it('connects source strictly to a 512-sample analyser, rises immediately, and decays smoothly', () => {
    const env = makeFakeAudioEnv();
    const levels: number[] = [];
    const stream = makeStream();

    renderHook(() => useAudioLevel(stream, (l) => levels.push(l), env.deps));

    expect(env.streams).toEqual([stream]);
    expect(env.analyser.fftSize).toBe(512);
    expect(env.connectedTo).toEqual([env.analyser]);
    expect(levels).toEqual([0]);

    // Sudden jump to amp=0.1 -> raw level=0.4 -> immediate rise to 0.4
    env.setAmp(0.1);
    env.stepFrame();
    expect(levels[levels.length - 1]).toBeCloseTo(0.4, 5);

    // Silence -> decays by 0.85 per frame
    env.setAmp(0);
    env.stepFrame();
    expect(levels[levels.length - 1]).toBeCloseTo(0.4 * 0.85, 5);

    env.stepFrame();
    expect(levels[levels.length - 1]).toBeCloseTo(0.4 * 0.85 * 0.85, 5);
  });

  it('flips speaking above 0.06 and holds speaking for 350 ms after falling below threshold', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);

    const env = makeFakeAudioEnv();
    const onLevel = vi.fn();
    const stream = makeStream();
    const { result } = renderHook(() => useAudioLevel(stream, onLevel, env.deps));

    // At exactly 0.06 (amp=0.015 -> 0.015*4 = 0.06): NOT strictly > 0.06
    env.setAmp(0.015);
    env.stepFrame();
    expect(result.current).toBe(false);

    // Above threshold (amp=0.02 -> 0.08 > 0.06): speaking flips true
    env.setAmp(0.02);
    env.stepFrame();
    expect(result.current).toBe(true);

    // Drop to 0: first frame decays to 0.068 (> 0.06, refreshes lastLoud at 10_000)
    env.setAmp(0);
    env.stepFrame();
    expect(result.current).toBe(true);

    // Next frame at +10ms: smoothed = 0.068 * 0.85 = 0.0578 (<= 0.06), still held because 10ms < 350ms
    vi.setSystemTime(10_010);
    env.stepFrame();
    expect(result.current).toBe(true);

    // At +349ms since lastLoud (10_349): still held
    vi.setSystemTime(10_349);
    env.stepFrame();
    expect(result.current).toBe(true);

    // At +350ms since lastLoud (10_350): hold expires -> speaking flips false
    vi.setSystemTime(10_350);
    env.stepFrame();
    expect(result.current).toBe(false);
  });

  it('uses the latest onLevel callback without recreating the context, and tears down cleanly on stream change or unmount', () => {
    const env = makeFakeAudioEnv();
    const firstCb = vi.fn();
    const secondCb = vi.fn();
    const s1 = makeStream('s1');
    const s2 = makeStream('s2');

    const { rerender, unmount } = renderHook(
      ({ stream, cb }) => useAudioLevel(stream, cb, env.deps),
      { initialProps: { stream: s1 as MediaStream | null, cb: firstCb } },
    );
    expect(env.createContext).toHaveBeenCalledTimes(1);

    // Changing onLevel does not reopen AudioContext
    rerender({ stream: s1, cb: secondCb });
    expect(env.createContext).toHaveBeenCalledTimes(1);
    env.setAmp(0.1);
    env.stepFrame();
    expect(secondCb).toHaveBeenCalledWith(expect.closeTo(0.4, 5));

    // Switching stream closes old context and opens new one
    rerender({ stream: s2, cb: secondCb });
    expect(env.disconnected).toHaveBeenCalledTimes(1);
    expect(env.closed).toHaveBeenCalledTimes(1);
    expect(env.createContext).toHaveBeenCalledTimes(2);
    expect(secondCb).toHaveBeenLastCalledWith(0);

    // Capture the pending frame callback before unmount to verify late invocation is ignored
    const pendingBeforeUnmount = [...env.frames.values()];
    expect(pendingBeforeUnmount.length).toBe(1);

    secondCb.mockClear();
    unmount();
    expect(env.cancelled.length).toBeGreaterThan(0);
    expect(env.disconnected).toHaveBeenCalledTimes(2);
    expect(env.closed).toHaveBeenCalledTimes(2);
    expect(secondCb).toHaveBeenCalledWith(0);

    // Late rAF callback after unmount must be a no-op
    secondCb.mockClear();
    pendingBeforeUnmount[0]();
    expect(secondCb).not.toHaveBeenCalled();
  });
});

describe('watchPlaybackDrain', () => {
  it('returns a safe no-op watcher when stream or AudioContext is unavailable or fails', () => {
    const onDrained = vi.fn();
    const env = makeFakeDrainEnv();

    const wNull = watchPlaybackDrain(null, onDrained, env.deps);
    wNull.noteOutputActivity();
    wNull.stop();
    expect(env.createContext).not.toHaveBeenCalled();

    env.createContext.mockReturnValueOnce(null);
    const wNoCtx = watchPlaybackDrain(makeStream(), onDrained, env.deps);
    wNoCtx.noteOutputActivity();
    wNoCtx.stop();
    expect(env.getIntervalMs()).toBeNull();

    env.createContext.mockImplementationOnce(() => { throw new Error('blocked'); });
    const wErr = watchPlaybackDrain(makeStream(), onDrained, env.deps);
    wErr.stop();
    expect(onDrained).not.toHaveBeenCalled();
  });

  it('requires DRAIN_ARM_QUIET_POLLS consecutive quiet polls before a loud sample arms it', () => {
    // 1. Loud immediately (0 quiet polls), then long silence -> never arms
    const onDrained1 = vi.fn();
    const env1 = makeFakeDrainEnv();
    const w1 = watchPlaybackDrain(makeStream(), onDrained1, env1.deps);
    expect(env1.getIntervalMs()).toBe(DRAIN_POLL_MS);

    env1.setAmp(0.2);
    env1.poll();
    env1.setAmp(0);
    for (let i = 0; i < 20; i++) env1.poll();
    expect(onDrained1).not.toHaveBeenCalled();
    w1.stop();

    // 2. Only DRAIN_ARM_QUIET_POLLS - 1 quiet polls, then loud -> brief dip must NOT arm
    const onDrained2 = vi.fn();
    const env2 = makeFakeDrainEnv();
    const w2 = watchPlaybackDrain(makeStream(), onDrained2, env2.deps);

    env2.setAmp(0);
    for (let i = 0; i < DRAIN_ARM_QUIET_POLLS - 1; i++) env2.poll();
    env2.setAmp(0.2);
    env2.poll(); // still not armed, resets quietPolls to 0
    env2.setAmp(0);
    for (let i = 0; i < 20; i++) env2.poll();
    expect(onDrained2).not.toHaveBeenCalled();
    w2.stop();
  });

  it('arms after sustained quiet + loud speech, then fires onDrained once after DRAIN_SILENCE_MS', () => {
    const onDrained = vi.fn();
    const env = makeFakeDrainEnv();
    watchPlaybackDrain(makeStream(), onDrained, env.deps);

    // 4 quiet polls -> ready to arm
    env.setAmp(0);
    for (let i = 0; i < DRAIN_ARM_QUIET_POLLS; i++) env.poll();

    // Goodbye speech starts -> arms
    env.setAmp(0.2);
    env.poll();

    // First quiet poll starts silentSince clock
    env.setAmp(0);
    env.poll(DRAIN_POLL_MS); // silentSince set here
    // Advance DRAIN_SILENCE_MS - 1 ms -> not drained yet
    env.poll(DRAIN_SILENCE_MS - 1);
    expect(onDrained).not.toHaveBeenCalled();

    // 1 ms more -> reaches DRAIN_SILENCE_MS -> fires once & cleans up
    env.poll(1);
    expect(onDrained).toHaveBeenCalledTimes(1);
    expect(env.clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(env.disconnected).toHaveBeenCalledTimes(1);
    expect(env.closed).toHaveBeenCalledTimes(1);
  });

  it('resets the silence countdown on renewed loud audio or noteOutputActivity, and never arms on activity alone', () => {
    const onDrained = vi.fn();
    const env = makeFakeDrainEnv();
    const watch = watchPlaybackDrain(makeStream(), onDrained, env.deps);

    // Output activity alone never arms
    watch.noteOutputActivity();
    env.setAmp(0);
    for (let i = 0; i < DRAIN_ARM_QUIET_POLLS; i++) env.poll();
    watch.noteOutputActivity();
    env.poll(DRAIN_SILENCE_MS * 2);
    expect(onDrained).not.toHaveBeenCalled();

    // Now arm with loud speech
    env.setAmp(0.2);
    env.poll();

    // Quiet for almost DRAIN_SILENCE_MS, then noteOutputActivity resets silentSince
    env.setAmp(0);
    env.poll(50); // sets silentSince
    env.poll(DRAIN_SILENCE_MS - 50);
    watch.noteOutputActivity();
    env.poll(50); // sets new silentSince (does not fire yet)
    env.poll(DRAIN_SILENCE_MS - 50);
    expect(onDrained).not.toHaveBeenCalled();

    // Loud speech again resets silentSince
    env.setAmp(0.2);
    env.poll(50);
    env.setAmp(0);
    env.poll(50); // sets silentSince
    env.poll(DRAIN_SILENCE_MS);
    expect(onDrained).toHaveBeenCalledTimes(1);
  });

  it('stop() is idempotent and prevents late interval ticks from firing onDrained', () => {
    const onDrained = vi.fn();
    const env = makeFakeDrainEnv();
    const watch = watchPlaybackDrain(makeStream(), onDrained, env.deps);

    env.setAmp(0);
    for (let i = 0; i < DRAIN_ARM_QUIET_POLLS; i++) env.poll();
    env.setAmp(0.2);
    env.poll();
    env.setAmp(0);
    env.poll(50);

    const rawCb = env.getRawCallback();
    expect(rawCb).not.toBeNull();

    watch.stop();
    watch.stop(); // idempotent
    expect(env.clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(env.closed).toHaveBeenCalledTimes(1);

    // Late timer callback and noteOutputActivity after stop are no-ops
    watch.noteOutputActivity();
    env.setNow(99_999);
    rawCb?.();
    expect(onDrained).not.toHaveBeenCalled();
  });

  it('works with default browserPlaybackDrainDeps and fake timers', () => {
    vi.useFakeTimers();
    let amp = 0;
    const closed = vi.fn(async () => undefined);
    class FakeAudioContext {
      createMediaStreamSource() {
        return { connect: (n: unknown) => n, disconnect: vi.fn() };
      }
      createAnalyser() {
        return {
          fftSize: 0,
          getFloatTimeDomainData: (arr: Float32Array) => { arr.fill(amp); },
        };
      }
      close = closed;
    }
    vi.stubGlobal('AudioContext', FakeAudioContext);

    const onDrained = vi.fn();
    watchPlaybackDrain(makeStream(), onDrained);

    // 4 quiet polls (200 ms)
    vi.advanceTimersByTime(DRAIN_POLL_MS * DRAIN_ARM_QUIET_POLLS);
    // 1 loud poll (50 ms)
    amp = 0.2;
    vi.advanceTimersByTime(DRAIN_POLL_MS);
    // Quiet for first poll + DRAIN_SILENCE_MS
    amp = 0;
    vi.advanceTimersByTime(DRAIN_POLL_MS + DRAIN_SILENCE_MS);

    expect(onDrained).toHaveBeenCalledTimes(1);
    expect(closed).toHaveBeenCalledTimes(1);
  });
});

describe('usePrefersReducedMotion', () => {
  it('returns false when window.matchMedia is unavailable', () => {
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: undefined });
    const { result } = renderHook(() => usePrefersReducedMotion());
    expect(result.current).toBe(false);
  });

  it('tracks initial matchMedia value, updates on change events, and cleans up on unmount', () => {
    let matches = true;
    const listeners = new Set<() => void>();
    const addEventListener = vi.fn((event: string, fn: () => void) => {
      if (event === 'change') listeners.add(fn);
    });
    const removeEventListener = vi.fn((event: string, fn: () => void) => {
      if (event === 'change') listeners.delete(fn);
    });

    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn(() => ({
        get matches() { return matches; },
        addEventListener,
        removeEventListener,
      })),
    });

    const { result, unmount } = renderHook(() => usePrefersReducedMotion());
    expect(result.current).toBe(true);
    expect(addEventListener).toHaveBeenCalledWith('change', expect.any(Function));

    act(() => {
      matches = false;
      for (const l of [...listeners]) l();
    });
    expect(result.current).toBe(false);

    act(() => {
      matches = true;
      for (const l of [...listeners]) l();
    });
    expect(result.current).toBe(true);

    unmount();
    expect(removeEventListener).toHaveBeenCalledWith('change', expect.any(Function));
    expect(listeners.size).toBe(0);
  });

  it('handles matchMedia objects without addEventListener/removeEventListener', () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn(() => ({ matches: true })),
    });
    const { result, unmount } = renderHook(() => usePrefersReducedMotion());
    expect(result.current).toBe(true);
    expect(() => unmount()).not.toThrow();
  });
});
