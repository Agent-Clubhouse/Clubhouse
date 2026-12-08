import { describe, expect, it } from 'vitest';
import { createClock, stepClock, type IndicatorProps } from '../indicator/indicator-state';
import { connectingGather, dustForV2, motePose } from './indicator-v2-orbit';
import { layoutForV2 } from './indicator-v2-state';

const props: IndicatorProps = { state: 'connecting', muted: false, level: 0, reducedMotion: false, picture: null, fallbackColor: 'cyan' };
describe('connecting arrival', () => {
  it('stays continuous through arbitrary hand-offs, including stream recycling', () => {
    const L = layoutForV2(1160, 400)!;
    const dust = dustForV2(L);
    for (const wait of [1, 4.5, 9, 20]) {
      let clock = stepClock(createClock('connecting'), 0, props);
      for (let frame = 1; frame <= wait * 60; frame++) clock = stepClock(clock, frame * 1000 / 60, props);
      let before = dust.map(m => motePose(m, L, clock));
      // One assertion per hand-off: an expect() for every mote on every frame times out on CI.
      // Math.max keeps a NaN, so an unusable pose still fails.
      let move = 0;
      let fade = 0;
      for (let frame = 1; frame <= 240; frame++) {
        clock = stepClock(clock, wait * 1000 + frame * 1000 / 60, { ...props, state: 'listen' });
        const after = dust.map(m => motePose(m, L, clock));
        for (let i = 0; i < after.length; i++) {
          move = Math.max(move, Math.hypot(after[i].x - before[i].x, after[i].y - before[i].y));
          fade = Math.max(fade, Math.abs(after[i].alpha - before[i].alpha));
        }
        before = after;
      }
      expect(move, `largest step after waiting ${wait}s`).toBeLessThan(5);
      expect(fade, `largest alpha change after waiting ${wait}s`).toBeLessThan(0.09);
    }
  });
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
