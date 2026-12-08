/**
 * The indicator's geometry (#5173), as pure functions of the clock and the
 * layout, per the shared contract §3 and §5: seeded dust on Keplerian orbits
 * advected by a divergence-free curl flow, in bg/mid/fg depth layers; the
 * bar waveform with peak-hold ticks; the state ripples; and the radial fade
 * that brings every alpha to 0 by r = 0.88.
 */
import { cloudScale, type IndicatorClock, type IndicatorLayout, type IndicatorState } from './indicator-state';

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

export type DustLayer = 'bg' | 'mid' | 'fg';
export const LAYER_DEPTH: Readonly<Record<DustLayer, number>> = Object.freeze({ bg: 0.25, mid: 0.6, fg: 1 });

export interface DustMote {
  theta0: number;
  /** Orbit radius, in NDC. */
  r: number;
  /** keplerK = (0.14 / r^1.5) × (0.85 + 0.30 × jitter). */
  kepler: number;
  layer: DustLayer;
  /** Sprite radius at depth 1, as a fraction of the half-width. */
  size: number;
  /** Which sprite it is stamped with. */
  tint: 'deep' | 'primary' | 'flare';
}

/** Particle counts: the contract's tier targets (targets, not measured GPU acceptance), and never more. */
export const TIER_PARTICLES: Readonly<Record<IndicatorLayout['tier'], number>> = Object.freeze({ S: 320, M: 900, L: 1600 });

/** Each depth layer's share of the dust, the same at every size. */
export const LAYER_SHARE: Readonly<Record<DustLayer, number>> = Object.freeze({ bg: 0.5, mid: 0.35, fg: 0.15 });
export const DUST_LAYERS: readonly DustLayer[] = ['bg', 'mid', 'fg'];

/**
 * How many motes each layer gets at a tier. Smaller sizes are stratified,
 * not truncated: every layer keeps its share (the compact size still has a
 * foreground), and the counts sum to exactly the tier's target.
 */
export function layerCounts(tier: IndicatorLayout['tier']): Record<DustLayer, number> {
  const n = TIER_PARTICLES[tier];
  const fg = Math.round(n * LAYER_SHARE.fg);
  const mid = Math.round(n * LAYER_SHARE.mid);
  return { bg: n - fg - mid, mid, fg };
}

export function dustFor(layout: IndicatorLayout, seed: number): DustMote[] {
  const rand = seededRandom(seed);
  const counts = layerCounts(layout.tier);
  const inner = layout.sanctuaryR / layout.half + 0.04;
  const outer = 0.8;
  const motes: DustMote[] = [];
  // Interleaved, so any slice of the list holds every layer in proportion.
  const order = interleave(counts);
  for (const layer of order) {
    // Denser near the sanctuary, thinning into the void.
    const r = inner + Math.pow(rand(), 1.5) * (outer - inner);
    const jitter = rand();
    const t = rand();
    motes.push({
      theta0: rand() * Math.PI * 2,
      r,
      kepler: (0.14 / Math.pow(r, 1.5)) * (0.85 + 0.3 * jitter),
      layer,
      size: (layer === 'fg' ? 0.018 : layer === 'mid' ? 0.012 : 0.009) * (0.7 + rand() * 0.6),
      tint: layer === 'bg' ? 'deep' : t < 0.12 ? 'flare' : 'primary',
    });
  }
  return motes;
}

/** Layers spread evenly through the list (largest remainder first), in a fixed order. */
function interleave(counts: Record<DustLayer, number>): DustLayer[] {
  const total = counts.bg + counts.mid + counts.fg;
  const placed: Record<DustLayer, number> = { bg: 0, mid: 0, fg: 0 };
  const out: DustLayer[] = [];
  for (let i = 1; i <= total; i++) {
    let pick: DustLayer = 'bg'; let lag = -Infinity;
    for (const l of DUST_LAYERS) {
      const d = (counts[l] * i) / total - placed[l];
      if (placed[l] < counts[l] && d > lag) { lag = d; pick = l; }
    }
    placed[pick]++;
    out.push(pick);
  }
  return out;
}

/**
 * The swarm: one smooth field every mote samples, so neighbours move
 * together like a single nanite cloud without any mote looking at another
 * (O(N) per frame; no neighbour search). In NDC, before the curl flow:
 * - a radial pulse travelling out from the centre with the voice (speaking
 *   swells the cloud in rings, listening breathes it inward);
 * - two slow spiral arms that gather motes into bands while thinking;
 * - a turn: listening and speaking spin the cloud with the level.
 */
export interface Swarm { dx: number; dy: number; turn: number }

/** Pass `out` to fill a reused object instead of allocating one (the per-mote path). */
export function swarmAt(x: number, y: number, clock: IndicatorClock, out: Swarm = { dx: 0, dy: 0, turn: 0 }): Swarm {
  const wListen = clock.weights[1]; const wThink = clock.weights[2]; const wSpeak = clock.weights[3];
  const r = Math.hypot(x, y) || 1e-6;
  const theta = Math.atan2(y, x);
  // Speaking rings travel out, listening ones in; blended by weight so a turn change never jumps.
  const pulse = 0.028 * clock.envFast * (wSpeak * Math.sin(9 * r - clock.pulsePhase) - 0.6 * wListen * Math.sin(9 * r + clock.pulsePhase));
  const arms = 0.022 * wThink * Math.sin(2 * theta - 5 * r + clock.thinkPhase);
  const radial = (pulse + arms * 0.4) * clock.motionAmp;
  const tangential = arms * clock.motionAmp;
  const ux = x / r; const uy = y / r;
  out.dx = ux * radial - uy * tangential;
  out.dy = uy * radial + ux * tangential;
  out.turn = 0.08 * clock.envSlow * (wSpeak + wListen) * clock.motionAmp;
  return out;
}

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

export interface MoteFrame { x: number; y: number; r: number; alpha: number }

// Scratch for the per-mote path: the draw loop runs one mote at a time, so these are reused, not allocated ~290k times a second.
const swarmScratch: Swarm = { dx: 0, dy: 0, turn: 0 };
const flowScratch: Flow = { vx: 0, vy: 0 };

/**
 * Where a mote is this frame, in CSS pixels. Its alpha is 0 if any part of
 * it would reach past r = 0.88. Pass `out` to fill a reused object (the draw
 * loop does); the result is only valid until the next call that fills it.
 */
export function moteAt(m: DustMote, L: IndicatorLayout, clock: IndicatorClock, corona = 1, out: MoteFrame = { x: 0, y: 0, r: 0, alpha: 0 }): MoteFrame {
  const depth = LAYER_DEPTH[m.layer];
  const theta0 = m.theta0 + m.kepler * clock.orbitPhase + clock.yawPhase * (0.3 + 0.7 * depth);
  const rr = m.r * cloudScale(clock);
  const sw = swarmAt(Math.cos(theta0) * rr, Math.sin(theta0) * rr, clock, swarmScratch);
  // Inner motes turn further than outer ones, so the turn reads as a swirl.
  const theta = theta0 + sw.turn * (1 - m.r);
  const bx = Math.cos(theta) * rr + sw.dx; const by = Math.sin(theta) * rr + sw.dy;
  const flow = curl(bx, by, clock.fluidPhase, 1e-3, flowScratch);
  const push = 0.035 * depth * clock.motionAmp;
  const x = bx + flow.vx * push; const y = by + flow.vy * push;
  const spriteR = m.size * L.half * (0.6 + 0.4 * depth);
  const d = Math.hypot(x, y) * L.half;
  const fade = radialFade(d, L.outerR - spriteR, L.half * 0.14);
  const outer = m.r > 0.55 ? corona : 1;
  out.x = L.cx + x * L.half; out.y = L.cy + y * L.half; out.r = spriteR; out.alpha = (0.22 + 0.6 * depth) * fade * outer;
  return out;
}

/** The identity profile: a symmetric, seeded multiplier per bar, so the same agent has the same waveform shape. */
export function barProfile(bars: number, seed: number): number[] {
  const rand = seededRandom(seed ^ 0x5bd1e995);
  const halfN = Math.ceil(bars / 2);
  const side = Array.from({ length: halfN }, (_, i) => {
    const centre = 1 - (i / Math.max(1, halfN - 1)) * 0.45;
    return centre * (0.8 + rand() * 0.2);
  });
  // Mirror around the centre bar.
  return Array.from({ length: bars }, (_, i) => side[Math.abs(i - Math.floor(bars / 2))]);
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

/** How ripples look per state, so states differ by shape and direction, not colour. */
export const RIPPLE_STYLE: Readonly<Record<IndicatorState, { count: number; dash: number[]; dir: -1 | 1 } | null>> = Object.freeze({
  connecting: null,
  idle: null,
  think: null,
  // Listening: dashed reception rings drawing in.
  listen: { count: 3, dash: [2, 5], dir: -1 },
  // Speaking: solid rings spreading out.
  speak: { count: 3, dash: [], dir: 1 },
});

export interface Ripple { r: number; alpha: number }

/** A ripple's stroke width, as a fraction of the half-width. */
export const RIPPLE_LINE_NDC = 0.008;

/** The state's ripples, positioned by the integrated orbit phase. None while listening muted. All fade to 0 before r = 0.88. */
export function ripplesAt(L: IndicatorLayout, state: IndicatorState, clock: IndicatorClock, muted: boolean): Ripple[] {
  const style = RIPPLE_STYLE[state];
  if (!style || (state === 'listen' && muted)) return [];
  const near = L.sanctuaryR * 1.05;
  const far = L.outerR * 0.97;
  const travel = clock.orbitPhase * 0.12;
  const out: Ripple[] = [];
  for (let i = 0; i < style.count; i++) {
    const f = (((travel + i / style.count) % 1) + 1) % 1;
    const r = style.dir > 0 ? near + f * (far - near) : far - f * (far - near);
    // The stroke's own half-width (RIPPLE_LINE_NDC) is kept inside too.
    const fade = radialFade(r, L.outerR - RIPPLE_LINE_NDC * L.half, L.half * 0.2);
    out.push({ r, alpha: (0.1 + 0.35 * clock.envSlow) * fade * (style.dir > 0 ? 1 - f * 0.6 : 0.4 + f * 0.6) });
  }
  return out;
}
