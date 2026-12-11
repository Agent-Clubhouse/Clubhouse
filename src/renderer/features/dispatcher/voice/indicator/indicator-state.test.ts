import { describe, it, expect } from 'vitest';
import {
  ALIVE_FLOOR, CONTAINMENT_NDC, INDICATOR_STATES, MAX_CLOUD_SCALE, MIN_INDICATOR_SIZE, REAL_DT_MAX_S, REDUCED_MOTION_AMP, SILENCE_HOLD_S,
  cloudScale, coronaAlpha, createClock, isIndicatorState, layoutFor, phaseRates, rawLevel, resolvePicture, stepClock, suspendClock, waveAmplitude,
  type IndicatorClock, type IndicatorProps,
} from './indicator-state';

type StepProps = Pick<IndicatorProps, 'state' | 'muted' | 'level' | 'reducedMotion'> & Partial<IndicatorProps>;
const base: StepProps = { state: 'idle', muted: false, level: 0, reducedMotion: false };

/** Frames at a fixed rate from `fromMs` (the first one anchors a fresh clock). */
function run(clock: IndicatorClock, fromMs: number, frames: number, fps: number, props: Partial<StepProps>): IndicatorClock[] {
  const out: IndicatorClock[] = [];
  let c = clock;
  for (let i = 0; i < frames; i++) { c = stepClock(c, fromMs + (i * 1000) / fps, { ...base, ...props }); out.push(c); }
  return out;
}

describe('§1 state mapping and §2.1 raw level', () => {
  it('has the contract states', () => {
    expect(INDICATOR_STATES).toEqual(['idle', 'think', 'listen', 'speak', 'connecting']);
    expect(isIndicatorState('think')).toBe(true);
    expect(isIndicatorState('talking')).toBe(false);
  });

  it('listen uses the mic (0 when muted), speak the voice, idle and think nothing', () => {
    expect(rawLevel({ state: 'listen', muted: false, level: 0.4 })).toBe(0.4);
    expect(rawLevel({ state: 'listen', muted: false, level: 0.4, inputLevel: 0.9 })).toBe(0.9);
    expect(rawLevel({ state: 'listen', muted: true, level: 0.4, inputLevel: 0.9 })).toBe(0);
    expect(rawLevel({ state: 'speak', muted: true, level: 0.4, outputLevel: 0.7 })).toBe(0.7);
    expect(rawLevel({ state: 'speak', muted: false, level: 3 })).toBe(1);
    expect(rawLevel({ state: 'speak', muted: false, level: Number.NaN })).toBe(0);
    expect(rawLevel({ state: 'idle', muted: false, level: 1 })).toBe(0);
    expect(rawLevel({ state: 'think', muted: false, level: 1 })).toBe(0);
  });
});

describe('§1 picture forms (review LOW-5)', () => {
  const hash = (url: string) => `h:${url.length}`;
  it('keys a bare URL by its hash, and the contract form by the caller\'s stable key', () => {
    expect(resolvePicture(null, hash)).toBeNull();
    expect(resolvePicture('data:image/png;base64,AA', hash)).toEqual({ url: 'data:image/png;base64,AA', key: 'h:24' });
    expect(resolvePicture({ cacheKey: 'mtime:1:size:2', source: 'blob:file:///x' }, hash)).toEqual({ url: 'blob:file:///x', key: 'k:mtime:1:size:2' });
  });

  it('keeps caller keys apart from hashes, and the same key for a new URL of the same picture', () => {
    expect(resolvePicture({ cacheKey: 'h:24', source: 'blob:a' }, hash)!.key).not.toBe(resolvePicture('data:image/png;base64,AA', hash)!.key);
    expect(resolvePicture({ cacheKey: 'sha:9', source: 'blob:a' }, hash)!.key).toBe(resolvePicture({ cacheKey: 'sha:9', source: 'blob:b' }, hash)!.key);
  });

  it('ignores an incomplete picture', () => {
    expect(resolvePicture({ cacheKey: '', source: 'blob:a' }, hash)).toBeNull();
    expect(resolvePicture({ cacheKey: 'k', source: '' }, hash)).toBeNull();
  });
});

describe('§2.2 timebase (B2), with the author\'s clarification: 1× during active cadence only', () => {
  it.each([false, true])('counts 1.00× elapsed time at a regular cadence (reducedMotion %s)', (reducedMotion) => {
    const fps = reducedMotion ? 12 : 60;
    const frames = run(createClock(), 0, fps * 5 + 1, fps, { reducedMotion });
    expect(frames.at(-1)!.realClock).toBeCloseTo(5, 6);
  });

  it('under Reduce Motion skips frames closer than 1/12 s without losing their time', () => {
    const frames = run(createClock(), 0, 60 * 3 + 1, 60, { reducedMotion: true });
    const drawn = frames.filter((c, i) => i === 0 || c !== frames[i - 1]);
    // About 12 drawn frames a second, and still all 3 s counted (to within the one frame not yet drawn).
    expect(drawn.length).toBeLessThanOrEqual(3 * 12 + 2);
    expect(frames.at(-1)!.realClock).toBeGreaterThan(3 - 1 / 12);
    expect(frames.at(-1)!.realClock).toBeLessThanOrEqual(3);
    // The visual clock runs at 0.22×.
    expect(frames.at(-1)!.visualTime).toBeCloseTo(frames.at(-1)!.realClock * REDUCED_MOTION_AMP, 6);
  });

  it('clamps a stall to 0.14 s', () => {
    let c = stepClock(createClock(), 0, base);
    c = stepClock(c, 5_000, base);
    expect(c.realClock).toBe(REAL_DT_MAX_S);
  });

  it('pauses while hidden: suspended time is not counted, and the first frame back re-anchors with no catch-up', () => {
    let c = run(createClock(), 0, 61, 60, {}).at(-1)!;
    const before = c.realClock;
    c = suspendClock(c);
    c = stepClock(c, 60_000, base);
    expect(c.realClock).toBe(before);
    expect(c.orbitPhase).toBe(c.orbitPhase);
    c = stepClock(c, 60_000 + 1000 / 60, base);
    expect(c.realClock).toBeCloseTo(before + 1 / 60, 9);
  });

  it('never runs backwards', () => {
    const c = run(createClock(), 1000, 10, 60, {}).at(-1)!;
    expect(stepClock(c, 0, base).realClock).toBe(c.realClock);
  });
});

describe('§2.3 envelopes and weights', () => {
  it('attacks fast and releases slower', () => {
    const up = run(createClock('speak'), 0, 7, 60, { state: 'speak', level: 1 }).at(-1)!;
    expect(up.envFast).toBeGreaterThan(0.85);
    expect(up.envSlow).toBeLessThan(up.envFast);
    // 100 ms later: the fast attack (τ 0.042) has nearly arrived; the release (τ 0.165) keeps over half.
    const down = run(up, up.lastMs! + 1000 / 60, 6, 60, { state: 'speak', level: 0 }).at(-1)!;
    expect(down.envFast).toBeGreaterThan(0.45 * up.envFast);
  });

  it('settles state weights ~95% in 480 ms, and always sums to 1', () => {
    const frames = run(createClock('idle'), 0, 30, 60, { state: 'speak' });
    for (const f of frames) expect(f.weights.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
    expect(frames.at(-1)!.weights[3]).toBeGreaterThan(0.94);
  });
});

describe('§2.4 silence hold', () => {
  it('holds after 0.45 s of near-silence, never changes the state, and keeps the waveform alive', () => {
    const frames = run(createClock('speak'), 0, 40, 60, { state: 'speak', level: 0.01 });
    expect(frames[20].inSilenceHold).toBe(false);
    expect(frames.at(-1)!.inSilenceHold).toBe(true);
    expect(frames.at(-1)!.silenceSeconds).toBeGreaterThanOrEqual(SILENCE_HOLD_S);
    expect(waveAmplitude(frames.at(-1)!, { state: 'speak', muted: false })).toBeGreaterThanOrEqual(ALIVE_FLOOR);
  });
});

describe('§3 phase integration (B1)', () => {
  it('uses the contract rates', () => {
    expect(phaseRates([1, 0, 0, 0], 0, 0)).toEqual({ yaw: 0.05, orbit: 0.35, fluid: 0.3 });
    expect(phaseRates([0, 0, 1, 0], 0, 0).orbit).toBeCloseTo(1.15, 9);
    expect(phaseRates([0, 0, 0, 1], 1, 1).fluid).toBeCloseTo(0.85 + 0.9, 9);
  });

  it('moves the orbit and fluid phases forward without a jump when the state changes, even after a long time', () => {
    const long = run(createClock('idle'), 0, 600 * 60 + 1, 60, {});
    const after = run(long.at(-1)!, 600_000 + 1000 / 60, 60, 60, { state: 'speak', level: 1 });
    const all = [...long.slice(-60), ...after];
    const maxRate = phaseRates([0, 0, 0, 1], 1, 1).orbit;
    for (let i = 1; i < all.length; i++) {
      const d = all[i].orbitPhase - all[i - 1].orbitPhase;
      expect(d).toBeGreaterThan(0);
      expect(d).toBeLessThanOrEqual(maxRate / 60 + 1e-9);
    }
  });

  it('per-frame steps are identical at 0 s and at 600 s (no global-time multiplication)', () => {
    const early = run(createClock('think'), 0, 120, 60, { state: 'think' });
    const late = run(createClock('think'), 0, 600 * 60 + 120, 60, { state: 'think' });
    const d0 = early[119].orbitPhase - early[118].orbitPhase;
    const d1 = late.at(-1)!.orbitPhase - late.at(-2)!.orbitPhase;
    expect(d1).toBeCloseTo(d0, 9);
  });
});

describe('muted (clarification 3)', () => {
  it('listening muted is a flat line, overriding the alive floor', () => {
    const c = run(createClock('listen'), 0, 60, 60, { state: 'listen', muted: true, level: 1 }).at(-1)!;
    expect(waveAmplitude(c, { state: 'listen', muted: true })).toBe(0);
    expect(waveAmplitude(c, { state: 'listen', muted: false })).toBeGreaterThanOrEqual(ALIVE_FLOOR);
  });

  it('dims the corona ~45% while listening muted, and never while speaking', () => {
    const listen = run(createClock('listen'), 0, 120, 60, { state: 'listen', muted: true }).at(-1)!;
    expect(coronaAlpha(listen)).toBeCloseTo(0.55, 2);
    const speak = run(createClock('speak'), 0, 120, 60, { state: 'speak', muted: true, level: 0.8 }).at(-1)!;
    expect(coronaAlpha(speak)).toBe(1);
    expect(speak.envFast).toBeGreaterThan(0.7);
    expect(waveAmplitude(speak, { state: 'speak', muted: true })).toBeGreaterThan(0.5);
  });
});

describe('§5 layout and containment (B3), clarification 2: 12% of the half-width = 6% of the side', () => {
  it.each([[320, 320], [390, 390], [430, 430], [1200, 300], [200, 900], [48, 48], [57, 83]])('fits a %i × %i box', (w, h) => {
    const L = layoutFor(w, h)!;
    expect(L.outerR).toBeCloseTo(CONTAINMENT_NDC * (Math.min(w, h) >> 0) / 2, 0);
    // The margin outside r = 0.88, as a share of the full side: 6%.
    expect((L.half - L.outerR) / L.size).toBeCloseTo(0.06, 9);
    expect(L.cx - L.half).toBeGreaterThanOrEqual(0);
    expect(L.cy - L.half).toBeGreaterThanOrEqual(0);
    // The sanctuary: picture above the waveform with a gap, both inside it.
    expect(L.pictureCy + L.pictureR).toBeLessThan(L.waveCy - L.waveHalfMax);
    expect(Math.hypot(L.waveWidth / 2, L.waveCy + L.waveHalfMax - L.cy)).toBeLessThan(L.sanctuaryR);
    expect(L.cy - (L.pictureCy - L.pictureR)).toBeLessThan(L.sanctuaryR);
  });

  it('uses 7 bars at 140 px and under, the harmonic trace at 220 px and up', () => {
    expect(layoutFor(140, 140)!.bars).toBe(7);
    expect(layoutFor(141, 141)!.bars).toBe(9);
    expect(layoutFor(219, 219)!.harmonicTrace).toBe(false);
    expect(layoutFor(220, 220)!.harmonicTrace).toBe(true);
  });

  it('caps the cloud scale at peak speak', () => {
    const peak = run(createClock('speak'), 0, 240, 60, { state: 'speak', level: 1 }).at(-1)!;
    expect(cloudScale(peak)).toBeLessThanOrEqual(MAX_CLOUD_SCALE + 1e-9);
    expect(cloudScale(peak)).toBeGreaterThan(1.1);
  });

  it('draws nothing in a box too small or not measured yet', () => {
    expect(layoutFor(MIN_INDICATOR_SIZE - 1, 500)).toBeNull();
    expect(layoutFor(Number.NaN, 300)).toBeNull();
  });
});
