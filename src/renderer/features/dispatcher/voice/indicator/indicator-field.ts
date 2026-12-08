/**
 * The indicator's geometry, as pure functions of the clock and layout: the
 * cosmic dust (seeded, with a curl flow and depth parallax), the identity
 * waveform ring, and the state ripples. The component only draws what these
 * return.
 */
import { STATE_MOTION, type IndicatorLayout, type IndicatorState } from './indicator-state';

/** A small seeded random source (mulberry32): the same seed gives the same dust and waveform every call. */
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

export interface DustMote {
  /** Starting angle around the centre, radians. */
  angle: number;
  /** Distance as a fraction of the space between the ring and the outer edge, 0..1. */
  band: number;
  /** 0 far .. 1 near: near motes are larger, brighter and move more (parallax). */
  depth: number;
  /** Radius in CSS pixels at depth 1. */
  size: number;
  /** Uses the accent colour instead of the primary. */
  accent: boolean;
}

/** Fine dust: many small motes. Fewer on small indicators, so it stays fine rather than crowded. */
export function dustCount(size: number): number {
  return Math.max(60, Math.min(420, Math.round(size * 1.4)));
}

export function seedDust(seed: number, count: number): DustMote[] {
  const rand = seededRandom(seed ^ 0x9e3779b9);
  const motes: DustMote[] = [];
  for (let i = 0; i < count; i++) {
    const depth = rand();
    motes.push({
      angle: rand() * Math.PI * 2,
      // More dust close to the ring, thinning out into the void.
      band: Math.pow(rand(), 1.6),
      depth,
      size: 0.35 + rand() * 0.9,
      accent: rand() < 0.35 - depth * 0.2,
    });
  }
  return motes;
}

/**
 * A divergence-free flow (the curl of a smooth stream function), so dust
 * swirls without bunching up or thinning out. x and y are in units of the
 * outer radius; t is the integrated phase.
 */
export function curl(x: number, y: number, t: number): { vx: number; vy: number } {
  // ψ = sin(1.7x + 0.6t)·cos(1.3y − 0.4t) + 0.5·sin(2.9y + 1.1x + 0.3t)
  const a = 1.7 * x + 0.6 * t; const b = 1.3 * y - 0.4 * t; const c = 2.9 * y + 1.1 * x + 0.3 * t;
  const dPsiDx = 1.7 * Math.cos(a) * Math.cos(b) + 0.5 * 1.1 * Math.cos(c);
  const dPsiDy = -1.3 * Math.sin(a) * Math.sin(b) + 0.5 * 2.9 * Math.cos(c);
  return { vx: dPsiDy, vy: -dPsiDx };
}

export interface MoteFrame { x: number; y: number; r: number; alpha: number }

/**
 * Where a mote is this frame. It orbits slowly (near motes faster, for
 * parallax) and is pushed along the curl flow by an amount that grows with
 * the state's dust speed. `drift` is the integrated phase scaled by the
 * state's dust speed; under Reduce Motion it stops, and the dust holds still.
 */
export function moteAt(m: DustMote, layout: IndicatorLayout, drift: number, rotation: number): MoteFrame {
  const inner = layout.ringR * 1.12;
  const span = Math.max(0, layout.outerR - inner);
  const parallax = 0.35 + m.depth * 0.65;
  const theta = m.angle + rotation * parallax + drift * 0.05 * parallax;
  const baseR = inner + m.band * span;
  const bx = Math.cos(theta) * baseR; const by = Math.sin(theta) * baseR;
  const flow = curl(bx / layout.outerR, by / layout.outerR, drift * 0.35 + m.angle);
  const push = span * 0.08 * parallax;
  let x = bx + flow.vx * push; let y = by + flow.vy * push;
  const r = m.size * (0.5 + m.depth * 0.8) * Math.max(0.6, layout.size / 320);
  // Kept inside the outer edge, whatever the flow does.
  const d = Math.hypot(x, y);
  const max = Math.max(0, layout.outerR - r);
  if (d > max && d > 0) { x = (x / d) * max; y = (y / d) * max; }
  return { x: layout.cx + x, y: layout.cy + y, r, alpha: 0.18 + m.depth * 0.55 };
}

/** The identity waveform: three harmonics chosen by the seed. The same agent always has the same shape. */
export interface IdentityShape { harmonics: Array<{ k: number; amp: number; offset: number }> }

export function identityShape(seed: number): IdentityShape {
  const rand = seededRandom(seed);
  const ks = new Set<number>();
  while (ks.size < 3) ks.add(2 + Math.floor(rand() * 7));
  const harmonics = [...ks].map((k, i) => ({ k, amp: [1, 0.6, 0.35][i], offset: rand() * Math.PI * 2 }));
  return { harmonics };
}

/** The shape's value at angle θ, normalised to -1..1. Moves with the phase, never with time directly. */
export function shapeAt(shape: IdentityShape, theta: number, phase: number): number {
  let v = 0; let total = 0;
  for (const [i, h] of shape.harmonics.entries()) {
    // Each harmonic travels at its own speed, so the ring ripples instead of turning rigidly.
    v += h.amp * Math.sin(h.k * theta + h.offset + phase * (1 + i * 0.5));
    total += h.amp;
  }
  return total > 0 ? v / total : 0;
}

/** The waveform ring's radius at θ, for a state and an eased level 0..1. Never beyond the layout's reach. */
export function waveRadius(layout: IndicatorLayout, shape: IdentityShape, state: IndicatorState, level: number, theta: number, phase: number): number {
  const m = STATE_MOTION[state];
  const amount = m.waveFloor + m.waveReach * Math.min(1, Math.max(0, level));
  // Speaking swells outward only; listening and the quiet states move both ways around the ring.
  const v = shapeAt(shape, theta, phase);
  const swing = state === 'speak' ? (v + 1) / 2 : v;
  return layout.ringR * (1 + amount * swing);
}

/** How ripples look in each state, so they differ by shape as well as direction. */
export const RIPPLE_STYLE: Readonly<Record<IndicatorState, { count: number; dash: number[] } | null>> = Object.freeze({
  idle: null,
  think: null,
  // Listening: dashed rings drawing in toward the picture.
  listen: { count: 3, dash: [2, 5] },
  // Speaking: solid rings spreading out.
  speak: { count: 3, dash: [] },
});

export interface Ripple { r: number; alpha: number }

/**
 * The state's ripples this frame. Their position comes from the integrated
 * phase, so they keep moving smoothly through a state change, and stop (but
 * still show, in place) under Reduce Motion.
 */
export function ripplesAt(layout: IndicatorLayout, state: IndicatorState, phase: number, level: number, muted = false): Ripple[] {
  const style = RIPPLE_STYLE[state];
  const dir = STATE_MOTION[state].ripple;
  // Muted: nothing is listening to the mic, so nothing draws in.
  if (!style || dir === 0 || (state === 'listen' && muted)) return [];
  const near = layout.ringR * 1.08;
  const far = layout.outerR * 0.96;
  const travel = phase / (Math.PI * 2) * 0.6;
  const out: Ripple[] = [];
  for (let i = 0; i < style.count; i++) {
    const f = (((travel + i / style.count) % 1) + 1) % 1;
    // Outward: from the ring to the edge, fading as it goes. Inward: from the edge to the ring, brightening as it arrives.
    const r = dir > 0 ? near + f * (far - near) : far - f * (far - near);
    const fade = dir > 0 ? 1 - f : f;
    out.push({ r, alpha: (0.12 + 0.4 * Math.min(1, Math.max(0, level))) * fade });
  }
  return out;
}
