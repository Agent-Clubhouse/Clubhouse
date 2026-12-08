import { describe, it, expect } from 'vitest';
import { curl, dustCount, identityShape, moteAt, RIPPLE_STYLE, ripplesAt, seedDust, shapeAt, waveRadius } from './indicator-field';
import { INDICATOR_STATES, STATE_MOTION, layoutFor } from './indicator-state';

const L = layoutFor(320, 240)!;

describe('dust', () => {
  it('is seeded: the same seed gives the same dust', () => {
    expect(seedDust(7, 50)).toEqual(seedDust(7, 50));
    expect(seedDust(7, 50)).not.toEqual(seedDust(8, 50));
  });

  it('stays fine on small indicators and bounded on large ones', () => {
    expect(dustCount(20)).toBe(60);
    expect(dustCount(48)).toBeLessThan(dustCount(320));
    expect(dustCount(2000)).toBe(420);
  });

  it('never leaves the indicator, at any phase (B3)', () => {
    for (const box of [[320, 240], [48, 48], [900, 120], [1600, 1400]] as const) {
      const lay = layoutFor(box[0], box[1])!;
      for (const m of seedDust(3, dustCount(lay.size))) {
        for (const t of [0, 1.3, 17, 400]) {
          const at = moteAt(m, lay, t, t * 0.2);
          expect(Math.hypot(at.x - lay.cx, at.y - lay.cy) + at.r).toBeLessThanOrEqual(lay.outerR + 1e-6);
        }
      }
    }
  });

  it('holds still when the phase and rotation do (Reduce Motion)', () => {
    const m = seedDust(1, 1)[0];
    expect(moteAt(m, L, 2, 0.5)).toEqual(moteAt(m, L, 2, 0.5));
  });

  it('gives near motes more size and brightness than far ones (parallax)', () => {
    const near = moteAt({ angle: 0, band: 0.5, depth: 1, size: 1, accent: false }, L, 0, 0);
    const far = moteAt({ angle: 0, band: 0.5, depth: 0, size: 1, accent: false }, L, 0, 0);
    expect(near.r).toBeGreaterThan(far.r);
    expect(near.alpha).toBeGreaterThan(far.alpha);
  });

  it('flows without bunching: the curl field is divergence-free', () => {
    const h = 1e-4;
    for (const [x, y, t] of [[0.1, 0.2, 0], [-0.7, 0.4, 3], [0.9, -0.9, 11]]) {
      const div = (curl(x + h, y, t).vx - curl(x - h, y, t).vx) / (2 * h) + (curl(x, y + h, t).vy - curl(x, y - h, t).vy) / (2 * h);
      expect(Math.abs(div)).toBeLessThan(1e-5);
    }
  });
});

describe('identity waveform', () => {
  it('is the same shape for the same agent, and a different one for another', () => {
    expect(identityShape(42)).toEqual(identityShape(42));
    expect(identityShape(42)).not.toEqual(identityShape(43));
  });

  it('stays within -1..1', () => {
    const s = identityShape(9);
    for (let i = 0; i < 64; i++) expect(Math.abs(shapeAt(s, i / 10, i))).toBeLessThanOrEqual(1);
  });

  it('shows even at level 0, swells with the level while speaking, and never passes the outer edge', () => {
    const s = identityShape(5);
    const spread = (state: (typeof INDICATOR_STATES)[number], level: number) => {
      const rs = Array.from({ length: 90 }, (_, i) => waveRadius(L, s, state, level, (i / 90) * Math.PI * 2, 0.7));
      return { min: Math.min(...rs), max: Math.max(...rs) };
    };
    expect(spread('idle', 0).max - spread('idle', 0).min).toBeGreaterThan(0);
    expect(spread('speak', 1).max).toBeGreaterThan(spread('speak', 0).max);
    // Speaking swells outward only.
    expect(spread('speak', 1).min).toBeGreaterThanOrEqual(L.ringR - 1e-9);
    for (const state of INDICATOR_STATES) expect(spread(state, 1).max).toBeLessThanOrEqual(L.outerR);
  });
});

describe('ripples: the states differ by direction and shape, not colour', () => {
  it('has none in the quiet states', () => {
    expect(ripplesAt(L, 'idle', 3, 1)).toEqual([]);
    expect(ripplesAt(L, 'think', 3, 1)).toEqual([]);
  });

  it('dashes listening ripples and draws speaking ones solid', () => {
    expect(RIPPLE_STYLE.listen?.dash.length).toBeGreaterThan(0);
    expect(RIPPLE_STYLE.speak?.dash).toEqual([]);
  });

  it('moves listening ripples inward and speaking ripples outward as the phase advances', () => {
    const at = (state: 'listen' | 'speak', phase: number) => ripplesAt(L, state, phase, 0.5)[0].r;
    expect(at('listen', 0.2)).toBeLessThan(at('listen', 0.1));
    expect(at('speak', 0.2)).toBeGreaterThan(at('speak', 0.1));
    expect(STATE_MOTION.listen.ripple).toBe(-1);
  });

  it('shows no listening ripples while muted', () => {
    expect(ripplesAt(L, 'listen', 1, 0.9, true)).toEqual([]);
    expect(ripplesAt(L, 'speak', 1, 0.9, true)).toHaveLength(3);
  });

  it('keeps every ripple between the ring and the outer edge (B3)', () => {
    for (const state of ['listen', 'speak'] as const) {
      for (const phase of [0, 1, 2.5, 50]) {
        for (const r of ripplesAt(L, state, phase, 1)) {
          expect(r.r).toBeGreaterThanOrEqual(L.ringR);
          expect(r.r).toBeLessThanOrEqual(L.outerR);
        }
      }
    }
  });
});
