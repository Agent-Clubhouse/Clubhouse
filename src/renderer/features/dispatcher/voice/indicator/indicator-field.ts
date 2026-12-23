/**
 * The dust's building blocks (#5173), as pure functions, per the shared
 * contract §3 and §5: the seeded random sequence, the divergence-free curl
 * flow, and the radial fade that brings every alpha to 0 by r = 0.88.
 */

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
