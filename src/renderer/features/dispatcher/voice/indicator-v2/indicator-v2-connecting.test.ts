import { describe, expect, it } from 'vitest';
import { createClock, stepClock, type IndicatorProps } from '../indicator/indicator-state';
import { connectingGather } from './indicator-v2-orbit';

const props: IndicatorProps = { state: 'connecting', muted: false, level: 0, reducedMotion: false, picture: null, fallbackColor: 'cyan' };
describe('connecting arrival', () => {
  it('gathers inward at independent phases, without a shared radial pulse', () => {
    for (let t = 0; t < 20; t += 0.1) {
      let inward = 0;
      let returning = 0;
      for (let i = 0; i < 320; i++) {
        const a = connectingGather(i, t), b = connectingGather(i, t + 0.001);
        if (b.offset < a.offset) inward++;
        if (b.offset > a.offset) { returning++; expect(b.alpha).toBeLessThan(0.001); }
      }
      expect(inward).toBeGreaterThan(230);
      expect(returning).toBeGreaterThan(15);
    }
  });
  it('uses a slow monotonic Reduce Motion fade and freezes gathering on hand-off', () => {
    let clock = stepClock(createClock('connecting', true), 0, { ...props, reducedMotion: true });
    for (let i = 1; i <= 60; i++) {
      const next = stepClock(clock, i * 100, { ...props, reducedMotion: true });
      expect(next.connectingFade).toBeGreaterThan(clock.connectingFade);
      expect(next.connectingFade - clock.connectingFade).toBeLessThan(0.042);
      if (i === 10) expect(next.connectingFade).toBeLessThan(0.4);
      clock = next;
    }
    const next = stepClock(clock, 6100, { ...props, state: 'listen', reducedMotion: true });
    expect(next.connectingTime).toBe(clock.connectingTime);
    expect(next.connectingWeight).toBeLessThan(clock.connectingWeight);
  });
});
