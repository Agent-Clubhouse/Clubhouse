/**
 * How loud the Dispatcher's voice is right now, for the call screen's ring.
 *
 * Read in this window from the remote WebRTC track with a WebAudio
 * AnalyserNode. The analyser is a dead end: it is connected to nothing, so it
 * plays nothing (the call's audio element does that), and each frame's
 * samples are reduced to one number and dropped. No audio is stored,
 * recorded or sent anywhere.
 */
import { useEffect, useRef, useState } from 'react';

/** The parts of an AudioContext the meter uses, so tests can give a fake. */
export interface LevelContext {
  createMediaStreamSource(stream: MediaStream): { connect(node: unknown): unknown; disconnect(): void };
  createAnalyser(): { fftSize: number; getFloatTimeDomainData(array: Float32Array): void };
  close(): Promise<void> | void;
}

export interface LevelMeterDeps {
  /** Null where WebAudio isn't available: no meter, and the ring stays still. */
  createContext(): LevelContext | null;
  requestFrame(cb: () => void): number;
  cancelFrame(id: number): void;
}

export function browserLevelDeps(): LevelMeterDeps {
  return {
    createContext: () => {
      const Ctor = typeof AudioContext === 'function' ? AudioContext : null;
      return Ctor ? (new Ctor() as unknown as LevelContext) : null;
    },
    requestFrame: (cb) => requestAnimationFrame(cb),
    cancelFrame: (id) => cancelAnimationFrame(id),
  };
}

/** Above this level the Dispatcher counts as speaking. */
export const SPEAKING_LEVEL = 0.06;
/** Speaking stays on this long after the level drops, so the ring doesn't flicker between words. */
const SPEAKING_HOLD_MS = 350;

/** Root mean square of one frame, scaled so normal speech reaches most of 0..1. */
export function levelOf(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  const rms = samples.length ? Math.sqrt(sum / samples.length) : 0;
  return Math.min(1, rms * 4);
}

/**
 * Calls onLevel with the remote voice's level (0..1) every frame while there
 * is a stream, and answers whether the Dispatcher is speaking. onLevel is for
 * drawing straight to the DOM; the speaking answer changes only at the edges.
 */
export function useAudioLevel(stream: MediaStream | null, onLevel: (level: number) => void, deps: LevelMeterDeps = browserLevelDeps()): boolean {
  const [speaking, setSpeaking] = useState(false);
  const onLevelRef = useRef(onLevel);
  onLevelRef.current = onLevel;
  const depsRef = useRef(deps);
  depsRef.current = deps;

  useEffect(() => {
    setSpeaking(false);
    onLevelRef.current(0);
    if (!stream) return undefined;
    const d = depsRef.current;
    let ctx: LevelContext | null = null;
    let source: ReturnType<LevelContext['createMediaStreamSource']> | null = null;
    let analyser: ReturnType<LevelContext['createAnalyser']>;
    try {
      ctx = d.createContext();
      if (!ctx) return undefined;
      source = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      // Into the analyser only, never to a destination: nothing is played or kept from here.
      source.connect(analyser);
    } catch {
      // telemetry-exempt: without a meter the ring stays still; the call itself is unaffected.
      try { source?.disconnect(); } catch { /* telemetry-exempt: never connected. */ }
      void Promise.resolve(ctx?.close()).catch((): void => undefined);
      return undefined;
    }
    const samples = new Float32Array(analyser.fftSize);
    let smoothed = 0;
    let on = false;
    let lastLoud = 0;
    let frame = 0;
    let stopped = false;
    const tick = () => {
      if (stopped) return;
      analyser.getFloatTimeDomainData(samples);
      const level = levelOf(samples);
      // Quick to rise, slower to fall.
      smoothed = level > smoothed ? level : smoothed * 0.85 + level * 0.15;
      onLevelRef.current(smoothed);
      const now = Date.now();
      if (smoothed > SPEAKING_LEVEL) lastLoud = now;
      const next = smoothed > SPEAKING_LEVEL || (on && now - lastLoud < SPEAKING_HOLD_MS);
      if (next !== on) { on = next; setSpeaking(next); }
      frame = d.requestFrame(tick);
    };
    frame = d.requestFrame(tick);
    const context = ctx;
    const src = source;
    return () => {
      stopped = true;
      d.cancelFrame(frame);
      try { src.disconnect(); } catch { /* telemetry-exempt: already disconnected. */ }
      void Promise.resolve(context.close()).catch((): void => undefined);
      onLevelRef.current(0);
    };
  }, [stream]);

  return speaking;
}

/** How long remote output must stay near-silent (after speech started and provider output stopped) to count as drained. */
export const DRAIN_SILENCE_MS = 400;
/** Polling cadence for playback drain: uses a timer (not rAF) so it still runs if the window is hidden or minimized. */
export const DRAIN_POLL_MS = 50;
/** Consecutive quiet polls (~200 ms) required before a subsequent loud sample arms the drain watcher. */
export const DRAIN_ARM_QUIET_POLLS = 4;

export interface PlaybackDrainDeps {
  createContext(): LevelContext | null;
  setInterval(cb: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
  now(): number;
}

export function browserPlaybackDrainDeps(): PlaybackDrainDeps {
  return {
    createContext: () => {
      const Ctor = typeof AudioContext === 'function' ? AudioContext : null;
      return Ctor ? (new Ctor() as unknown as LevelContext) : null;
    },
    setInterval: (cb, ms) => setInterval(cb, ms),
    clearInterval: (id) => clearInterval(id as ReturnType<typeof setInterval>),
    now: () => Date.now(),
  };
}

export interface PlaybackDrainWatch {
  /** Provider output activity arrived; resets the quiet countdown. */
  noteOutputActivity(): void;
  stop(): void;
}

const NOOP_DRAIN_WATCH: PlaybackDrainWatch = { noteOutputActivity() {}, stop() {} };

/**
 * Watches a remote WebRTC stream for goodbye playback to finish: arms only on
 * a loud sample that follows sustained quiet (DRAIN_ARM_QUIET_POLLS consecutive
 * quiet polls, ~200 ms) after ending began — never on transcript activity alone
 * and never on a brief intra-phrase dip. Once armed, waits for the output level
 * to stay at/below SPEAKING_LEVEL for DRAIN_SILENCE_MS without new provider
 * output activity, then calls onDrained once. If nothing arms, main's safety
 * cap ends the call.
 */
export function watchPlaybackDrain(
  stream: MediaStream | null,
  onDrained: () => void,
  deps: PlaybackDrainDeps = browserPlaybackDrainDeps(),
): PlaybackDrainWatch {
  if (!stream) return NOOP_DRAIN_WATCH;
  let ctx: LevelContext | null = null;
  let source: ReturnType<LevelContext['createMediaStreamSource']> | null = null;
  let analyser: ReturnType<LevelContext['createAnalyser']>;
  try {
    ctx = deps.createContext();
    if (!ctx) return NOOP_DRAIN_WATCH;
    source = ctx.createMediaStreamSource(stream);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
  } catch {
    // telemetry-exempt: without a meter main's safety cap still ends the call.
    try { source?.disconnect(); } catch { /* telemetry-exempt: never connected. */ }
    void Promise.resolve(ctx?.close()).catch((): void => undefined);
    return NOOP_DRAIN_WATCH;
  }

  const samples = new Float32Array(analyser.fftSize);
  /** Consecutive quiet polls since ending began (or since the last loud sample). */
  let quietPolls = 0;
  /** Armed once a loud sample follows sustained quiet (>= DRAIN_ARM_QUIET_POLLS). */
  let armed = false;
  let silentSince: number | null = null;
  let stopped = false;
  let fired = false;
  const context = ctx;
  const src = source;
  let timer: unknown = null;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) { deps.clearInterval(timer); timer = null; }
    try { src.disconnect(); } catch { /* telemetry-exempt: already disconnected. */ }
    void Promise.resolve(context.close()).catch((): void => undefined);
  };

  timer = deps.setInterval(() => {
    if (stopped || fired) return;
    analyser.getFloatTimeDomainData(samples);
    const level = levelOf(samples);
    const now = deps.now();
    if (level > SPEAKING_LEVEL) {
      if (!armed && quietPolls >= DRAIN_ARM_QUIET_POLLS) armed = true;
      quietPolls = 0;
      silentSince = null;
      return;
    }
    quietPolls++;
    if (!armed) return;
    if (silentSince === null) {
      silentSince = now;
      return;
    }
    if (now - silentSince >= DRAIN_SILENCE_MS) {
      fired = true;
      stop();
      onDrained();
    }
  }, DRAIN_POLL_MS);

  return {
    noteOutputActivity() {
      if (stopped || fired) return;
      silentSince = null;
    },
    stop,
  };
}

const REDUCE_QUERY = '(prefers-reduced-motion: reduce)';

/** The system's Reduce Motion setting, followed as it changes. False where it can't be read. */
export function usePrefersReducedMotion(): boolean {
  const read = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(REDUCE_QUERY).matches;
  const [reduce, setReduce] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const query = window.matchMedia(REDUCE_QUERY);
    const onChange = () => setReduce(query.matches);
    onChange();
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []);
  return reduce;
}
