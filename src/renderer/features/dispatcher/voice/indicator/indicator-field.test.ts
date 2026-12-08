import { describe, it, expect } from 'vitest';
import {
  DEFAULT_SEED, RIPPLE_LINE_NDC, RIPPLE_STYLE, TAU_PEAK, TIER_PARTICLES, barProfile, barTargets, curl, dustFor, emptyBars, moteAt, radialFade,
  ripplesAt, seededRandom, stepBars,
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
