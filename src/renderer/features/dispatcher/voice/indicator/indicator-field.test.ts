import { describe, it, expect } from 'vitest';
import {
  DEFAULT_SEED, DUST_LAYERS, LAYER_SHARE, RIPPLE_LINE_NDC, RIPPLE_STYLE, TAU_PEAK, TIER_PARTICLES, barProfile, barTargets, curl, dustFor, emptyBars,
  layerCounts, moteAt, radialFade, ripplesAt, seededRandom, stepBars, swarmAt,
} from './indicator-field';
import { createClock, layoutFor, stepClock, waveAmplitude, type IndicatorClock, type IndicatorProps } from './indicator-state';

function settle(props: Partial<IndicatorProps> & Pick<IndicatorProps, 'state'>, seconds = 3): IndicatorClock[] {
  const out: IndicatorClock[] = [];
  let c = createClock(props.state);
  for (let i = 0; i <= seconds * 60; i++) {
    c = stepClock(c, (i * 1000) / 60, { muted: false, level: 0, reducedMotion: false, ...props });
    out.push(c);
  }
  return out;
}

describe('dust (§3)', () => {
  it('is seeded once: same seed, same dust; nothing random per frame', () => {
    const L = layoutFor(320, 320)!;
    expect(dustFor(L, DEFAULT_SEED)).toEqual(dustFor(L, DEFAULT_SEED));
    expect(dustFor(L, 1)).not.toEqual(dustFor(L, 2));
    expect(seededRandom(5)()).toBe(seededRandom(5)());
  });

  it('uses the tier targets and never more (bounded memory)', () => {
    expect(dustFor(layoutFor(120, 120)!, 1)).toHaveLength(TIER_PARTICLES.S);
    expect(dustFor(layoutFor(320, 320)!, 1)).toHaveLength(TIER_PARTICLES.M);
    expect(dustFor(layoutFor(3000, 3000)!, 1)).toHaveLength(TIER_PARTICLES.L);
  });

  it('stratifies every depth layer at every size, never truncating one away (caution 1)', () => {
    for (const tier of ['S', 'M', 'L'] as const) {
      const c = layerCounts(tier);
      expect(c.bg + c.mid + c.fg).toBe(TIER_PARTICLES[tier]);
      for (const l of DUST_LAYERS) expect(c[l] / TIER_PARTICLES[tier]).toBeCloseTo(LAYER_SHARE[l], 2);
    }
    // The compact size (the prototype dropped its whole foreground at ≤ 260 px).
    for (const size of [48, 120, 140, 260]) {
      const dust = dustFor(layoutFor(size, size)!, DEFAULT_SEED);
      const counts = { bg: 0, mid: 0, fg: 0 };
      for (const m of dust) counts[m.layer]++;
      expect(counts).toEqual(layerCounts(layoutFor(size, size)!.tier));
      expect(counts.fg).toBeGreaterThan(0);
      // Interleaved: the first and last tenth each hold every layer.
      for (const part of [dust.slice(0, dust.length / 10), dust.slice(-dust.length / 10)]) {
        expect(new Set(part.map((m) => m.layer))).toEqual(new Set(DUST_LAYERS));
      }
    }
  });

  it('follows Kepler: keplerK = (0.14 / r^1.5) × (0.85..1.15)', () => {
    for (const m of dustFor(layoutFor(320, 320)!, 3)) {
      const k = 0.14 / Math.pow(m.r, 1.5);
      expect(m.kepler).toBeGreaterThanOrEqual(k * 0.85 - 1e-12);
      expect(m.kepler).toBeLessThanOrEqual(k * 1.15 + 1e-12);
    }
  });

  it('flows without bunching: the curl field is divergence-free', () => {
    const h = 1e-3;
    for (const [x, y, t] of [[0.1, 0.2, 0], [-0.7, 0.4, 3], [0.6, -0.5, 11]]) {
      const div = (curl(x + h, y, t).vx - curl(x - h, y, t).vx) / (2 * h) + (curl(x, y + h, t).vy - curl(x, y - h, t).vy) / (2 * h);
      expect(Math.abs(div)).toBeLessThan(1e-4);
    }
  });

  it('fades smoothly to exactly 0 at its edge', () => {
    expect(radialFade(10, 100, 20)).toBe(1);
    expect(radialFade(90, 100, 20)).toBeGreaterThan(0);
    expect(radialFade(90, 100, 20)).toBeLessThan(1);
    expect(radialFade(100, 100, 20)).toBe(0);
    expect(radialFade(140, 100, 20)).toBe(0);
  });
});

describe('the swarm field', () => {
  // Where dust lives: outside the sanctuary.
  const grid = Array.from({ length: 81 }, (_, i) => [((i % 9) - 4) / 5, (Math.floor(i / 9) - 4) / 5]).filter(([x, y]) => Math.hypot(x, y) >= 0.4);

  it('is still at rest and moves the cloud as one when a voice is heard', () => {
    const idle = settle({ state: 'idle' }, 2).at(-1)!;
    for (const [x, y] of grid) {
      const s = swarmAt(x, y, idle);
      expect(Math.hypot(s.dx, s.dy)).toBeLessThan(1e-9);
      expect(s.turn).toBe(0);
    }
    for (const state of ['speak', 'listen', 'think'] as const) {
      const c = settle({ state, level: 0.8 }, 2).at(-1)!;
      expect(Math.max(...grid.map(([x, y]) => Math.hypot(swarmAt(x, y, c).dx, swarmAt(x, y, c).dy)))).toBeGreaterThan(0.005);
    }
  });

  it('is cohesive: nearby motes get nearly the same push (a smooth field, not per-mote noise)', () => {
    const c = settle({ state: 'speak', level: 1 }, 2).at(-1)!;
    for (const [x, y] of grid) {
      const a = swarmAt(x, y, c); const b = swarmAt(x + 0.01, y + 0.01, c);
      expect(Math.hypot(a.dx - b.dx, a.dy - b.dy)).toBeLessThan(0.01);
    }
  });

  it('stays small and never jumps from frame to frame, across a turn change', () => {
    const frames = [...settle({ state: 'speak', level: 1 }, 1), ...settle({ state: 'listen', level: 1 }, 1)];
    for (const c of frames) for (const [x, y] of grid) expect(Math.hypot(swarmAt(x, y, c).dx, swarmAt(x, y, c).dy)).toBeLessThan(0.06);
    // Within one run the push changes smoothly.
    const run = settle({ state: 'listen', level: 1 }, 1);
    for (let i = 1; i < run.length; i++) {
      const a = swarmAt(0.5, 0.2, run[i - 1]); const b = swarmAt(0.5, 0.2, run[i]);
      expect(Math.hypot(a.dx - b.dx, a.dy - b.dy)).toBeLessThan(0.01);
    }
  });
});

describe('scratch objects in the per-mote path (review LOW-2)', () => {
  it('fills a reused object with the same values a fresh call returns', () => {
    const L = layoutFor(320, 320)!;
    const c = settle({ state: 'speak', level: 1 }, 1).at(-1)!;
    const out = { x: 0, y: 0, r: 0, alpha: 0 };
    for (const m of dustFor(L, DEFAULT_SEED).slice(0, 50)) {
      expect(moteAt(m, L, c, 0.8, out)).toBe(out);
      expect(out).toEqual(moteAt(m, L, c, 0.8));
    }
    const s = { dx: 0, dy: 0, turn: 0 };
    expect(swarmAt(0.5, 0.3, c, s)).toBe(s);
    expect(s).toEqual(swarmAt(0.5, 0.3, c));
    const f = { vx: 0, vy: 0 };
    expect(curl(0.5, 0.3, 2, 1e-3, f)).toBe(f);
    expect(f).toEqual(curl(0.5, 0.3, 2));
  });
});

describe('containment at peak speak, level 1 (§5, B3)', () => {
  it.each([[320, 320], [390, 390], [430, 430], [120, 120], [900, 240]])('no dust or ripple has alpha at or beyond r = 0.88 in a %i × %i box', (w, h) => {
    const L = layoutFor(w, h)!;
    const dust = dustFor(L, DEFAULT_SEED);
    const frames = settle({ state: 'speak', level: 1 }, 3);
    for (const c of frames.filter((_, i) => i % 30 === 0)) {
      for (const m of dust) {
        const at = moteAt(m, L, c);
        if (at.alpha > 0) expect(Math.hypot(at.x - L.cx, at.y - L.cy) + at.r).toBeLessThanOrEqual(L.outerR + 1e-6);
      }
      for (const r of ripplesAt(L, 'speak', c, false)) {
        if (r.alpha > 0) expect(r.r + (RIPPLE_LINE_NDC * L.half)).toBeLessThanOrEqual(L.outerR + 1e-6);
      }
    }
  });
});

describe('waveform (§3)', () => {
  it('is symmetric and the agent\'s own', () => {
    const p = barProfile(9, 42);
    expect(p).toEqual([...p].reverse());
    expect(barProfile(9, 42)).toEqual(p);
    expect(barProfile(9, 43)).not.toEqual(p);
    expect(barProfile(7, 42)).toHaveLength(7);
  });

  it('eases bars (τ 0.055 s) and decays peak ticks (τ 0.48 s)', () => {
    let b = emptyBars(3);
    b = stepBars(b, [1, 1, 1], 0.055, false);
    expect(b.heights[0]).toBeCloseTo(1 - Math.exp(-1), 6);
    b = { heights: [0, 0, 0], peaks: [1, 1, 1] };
    b = stepBars(b, [0, 0, 0], TAU_PEAK, false);
    expect(b.peaks[0]).toBeCloseTo(Math.exp(-1), 6);
  });

  it('goes flat at once while listening muted', () => {
    const b = stepBars({ heights: [0.8, 0.9], peaks: [1, 1] }, [0.5, 0.5], 0.016, true);
    expect(b).toEqual(emptyBars(2));
  });

  it('stays alive (≥ the floor through the profile) in every unmuted state', () => {
    const profile = barProfile(9, 1);
    for (const state of ['idle', 'think', 'listen', 'speak'] as const) {
      const c = settle({ state, level: 0 }, 1).at(-1)!;
      const t = barTargets(state, waveAmplitude(c, { state, muted: false }), profile, c);
      expect(Math.max(...t)).toBeGreaterThan(0.1);
    }
  });
});

describe('ripples: states differ by direction and shape, not colour', () => {
  const L = layoutFor(320, 320)!;
  it('has none in the quiet states or while listening muted', () => {
    const c = settle({ state: 'listen', level: 0.5 }, 1).at(-1)!;
    expect(ripplesAt(L, 'idle', c, false)).toEqual([]);
    expect(ripplesAt(L, 'think', c, false)).toEqual([]);
    expect(ripplesAt(L, 'listen', c, true)).toEqual([]);
    expect(ripplesAt(L, 'speak', c, true)).toHaveLength(3);
  });

  it('dashes listening rings, draws speaking rings solid, and moves them in and out', () => {
    expect(RIPPLE_STYLE.listen?.dash.length).toBeGreaterThan(0);
    expect(RIPPLE_STYLE.speak?.dash).toEqual([]);
    const a = { ...createClock(), orbitPhase: 1 }; const b = { ...a, orbitPhase: 1.2 };
    expect(ripplesAt(L, 'listen', b, false)[0].r).toBeLessThan(ripplesAt(L, 'listen', a, false)[0].r);
    expect(ripplesAt(L, 'speak', b, false)[0].r).toBeGreaterThan(ripplesAt(L, 'speak', a, false)[0].r);
  });
});
