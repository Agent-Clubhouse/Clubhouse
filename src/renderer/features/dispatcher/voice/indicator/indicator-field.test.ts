import { describe, it, expect } from 'vitest';
import { curl, radialFade, seededRandom } from './indicator-field';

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
