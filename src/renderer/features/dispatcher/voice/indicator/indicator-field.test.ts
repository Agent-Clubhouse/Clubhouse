import { describe, it, expect } from 'vitest';
import {
  TAU_PEAK, barTargets, curl, emptyBars,
  radialFade, seededRandom, stepBars,
} from './indicator-field';
import { createClock, stepClock, waveAmplitude, type IndicatorClock, type IndicatorProps } from './indicator-state';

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
  it('draws the same random sequence from the same seed', () => {
    const three = (seed: number) => { const next = seededRandom(seed); return [next(), next(), next()]; };
    expect(three(5)).toEqual(three(5));
    expect(three(5)).not.toEqual(three(6));
  });

  it('fills a reused flow object with the same values a fresh call returns', () => {
    const f = { vx: 0, vy: 0 };
    expect(curl(0.5, 0.3, 2, 1e-3, f)).toBe(f);
    expect(f).toEqual(curl(0.5, 0.3, 2));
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

describe('waveform (§3)', () => {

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
    const profile = [0.5, 1, 0.5];
    for (const state of ['idle', 'think', 'listen', 'speak'] as const) {
      const c = settle({ state, level: 0 }, 1).at(-1)!;
      const t = barTargets(state, waveAmplitude(c, { state, muted: false }), profile, c);
      expect(Math.max(...t)).toBeGreaterThan(0.1);
    }
  });
});

