/**
 * The indicator's geometry (#5173), as pure functions of the clock and the
 * layout, per the shared contract §3 and §5: seeded dust on Keplerian orbits
 * advected by a divergence-free curl flow, in bg/mid/fg depth layers; the
 * bar waveform with peak-hold ticks; the state ripples; and the radial fade
 * that brings every alpha to 0 by r = 0.88.
 */
import { type IndicatorClock, type IndicatorState } from './indicator-state';

/** mulberry32: seeded once; nothing per frame uses Math.random(). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const DEFAULT_SEED = 1208;

/**
 * A divergence-free flow: the curl (∂ψ/∂y, −∂ψ/∂x) of a smooth stream
 * function ψ(x, y, phase), taken by central finite differences as the
 * contract specifies.
 */
export function streamFn(x: number, y: number, t: number): number {
  return Math.sin(1.7 * x + 0.6 * t) * Math.cos(1.3 * y - 0.4 * t) + 0.5 * Math.sin(2.9 * y + 1.1 * x + 0.3 * t);
}

export interface Flow { vx: number; vy: number }

/** Pass `out` to fill a reused object instead of allocating one (the per-mote path). */
export function curl(x: number, y: number, t: number, h = 1e-3, out: Flow = { vx: 0, vy: 0 }): Flow {
  const dy = (streamFn(x, y + h, t) - streamFn(x, y - h, t)) / (2 * h);
  const dx = (streamFn(x + h, y, t) - streamFn(x - h, y, t)) / (2 * h);
  out.vx = dy; out.vy = -dx;
  return out;
}

/**
 * Alpha falloff so nothing glows past r = 0.88: 1 inside, easing to exactly
 * 0 at `edge` (the containment radius less the sprite's own radius).
 */
export function radialFade(d: number, edge: number, band: number): number {
  if (d >= edge) return 0;
  if (d <= edge - band) return 1;
  const x = (edge - d) / band;
  return x * x * (3 - 2 * x);
}

/** The waveform this frame: each bar's half-height (0..1) and its peak-hold tick. */
export interface Bars { heights: number[]; peaks: number[] }

export const TAU_BAR = 0.055;
export const TAU_PEAK = 0.48;

export function emptyBars(n: number): Bars {
  return { heights: Array(n).fill(0), peaks: Array(n).fill(0) };
}

/** What each bar aims for: the amplitude through the profile, moving per state (listen nimble, think a travelling wave, speak swelling). */
export function barTargets(state: IndicatorState, amp: number, profile: number[], clock: IndicatorClock): number[] {
  const n = profile.length;
  return profile.map((p, i) => {
    const x = i - (n - 1) / 2;
    let wave: number;
    if (state === 'think') wave = 0.6 + 0.4 * Math.sin(clock.thinkPhase * 2 - x * 0.8);
    else if (state === 'listen') wave = 0.7 + 0.3 * Math.sin(clock.fluidPhase * 3.1 + i * 1.7);
    else if (state === 'speak') wave = 0.75 + 0.25 * Math.sin(clock.fluidPhase * 2.3 + Math.abs(x) * 0.9);
    else wave = 0.85 + 0.15 * Math.sin(clock.thinkPhase + x * 0.5);
    return Math.min(1, amp * p * wave);
  });
}

/** Ease bars toward their targets (τ 0.055 s) and decay peak ticks (τ 0.48 s), by real time. A flat target (muted) wins at once. */
export function stepBars(prev: Bars, targets: number[], realDt: number, flat: boolean): Bars {
  if (flat) return emptyBars(targets.length);
  const k = realDt > 0 ? 1 - Math.exp(-realDt / TAU_BAR) : 0;
  const decay = realDt > 0 ? Math.exp(-realDt / TAU_PEAK) : 1;
  const heights = targets.map((t, i) => (prev.heights[i] ?? 0) + (t - (prev.heights[i] ?? 0)) * k);
  const peaks = heights.map((h, i) => Math.max(h, (prev.peaks[i] ?? 0) * decay));
  return { heights, peaks };
}

