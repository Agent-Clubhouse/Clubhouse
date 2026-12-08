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
