import { describe, expect, it } from 'vitest';
import { coronaAlpha, createClock, stepClock, type IndicatorProps, type IndicatorState } from '../indicator/indicator-state';
import { DEFAULT_SEED } from '../indicator/indicator-field';
import {
  ORBITAL_RINGS,
  RING_FRONT_CLEAR,
  RING_FRONT_MAX_NDC,
  allocatePoses,
  dustForV3,
  evaluatePosesV3,
  motePoseV3,
  ringFocalNdc,
  ringMinorAxes,
  ringsForTier,
  solveRingInc,
} from './indicator-v3-orbit';
import { createMorphState, layoutForV3, stepMorphState } from './indicator-v3-state';

const props = (state: IndicatorState, extra: Partial<IndicatorProps> = {}): IndicatorProps => ({
  state,
  muted: false,
  level: state === 'speak' ? 0.8 : 0.1,
  reducedMotion: false,
  picture: null,
  fallbackColor: 'cyan',
  ...extra,
});

const VIEWPORTS: Array<[number, number]> = [
  [1160, 400],
  [1000, 208],
  [320, 320],
  [56, 56],
];

describe('Cosmic V3 tilted orbital rings (listen/speak)', () => {
  it('puts the call-state dust on several rings with distinct tilted planes (3 rings, 2 in the pill)', () => {
    for (const [w, h] of VIEWPORTS) {
      const L = layoutForV3(w, h)!;
      const rings = ringsForTier(L.tier);
      expect(rings.length).toBe(L.tier === 'S' ? 2 : 3);
      const dust = dustForV3(L, DEFAULT_SEED);
      const ringIdx = new Set(dust.filter((m) => m.ring >= 0).map((m) => m.ring));
      expect(ringIdx.size).toBe(rings.length);
      // Most dust is ring-bound; a loose fluid halo remains.
      const bound = dust.filter((m) => m.ring >= 0).length / dust.length;
      expect(bound).toBeGreaterThan(0.7);
      expect(bound).toBeLessThan(0.85);

      // Distinct planes: mean node angles differ by >= 10 degrees between every pair of rings, and every ring is steeply inclined.
      const meanOf = (r: number, f: (m: (typeof dust)[number]) => number) => {
        const ms = dust.filter((m) => m.ring === r);
        return ms.reduce((s, m) => s + f(m), 0) / ms.length;
      };
      const nodes = rings.map((_, r) => meanOf(r, (m) => m.targets[1].omega));
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) expect(Math.abs(nodes[i] - nodes[j])).toBeGreaterThan((10 * Math.PI) / 180);
      }
      // Every ring is clearly tilted; the outermost ring is steep (its long sweep reads as an orbit seen from the side).
      for (let r = 0; r < rings.length; r++) expect(meanOf(r, (m) => m.targets[1].inc)).toBeGreaterThan((35 * Math.PI) / 180);
      expect(meanOf(rings.length - 1, (m) => m.targets[1].inc)).toBeGreaterThan((60 * Math.PI) / 180);
    }
  });

  it('solves each ring inclination so the rear arc passes behind the face and the front arc clears it', () => {
    for (const [w, h] of VIEWPORTS) {
      const L = layoutForV3(w, h)!;
      const F = ringFocalNdc(L);
      const frontMin = L.pictureNdc * RING_FRONT_CLEAR + L.maxInnerSpriteNdc;
      const behind = new Map<number, { n: number; hidden: number }>();
      for (const m of dustForV3(L, DEFAULT_SEED)) {
        if (m.ring < 0) continue;
        const tally = behind.get(m.ring) ?? { n: 0, hidden: 0 };
        for (const t of [m.targets[1], m.targets[3]]) {
          const ax = ringMinorAxes(t.a, t.inc, F);
          tally.n++;
          if (ax.rear < L.pictureNdc) tally.hidden++;
          // The front arc always clears the face (face safety wins over everything else).
          expect(ax.front).toBeGreaterThanOrEqual(frontMin - 1e-6);
          expect(ax.front).toBeLessThanOrEqual(Math.max(RING_FRONT_MAX_NDC * 1.08, frontMin * 1.08) + 1e-6);
        }
        behind.set(m.ring, tally);
      }
      // Most ring motes' rear arcs pass behind the face. Where face clearance binds (the inner ring, whose inner edge
      // has the weakest perspective, on the shortest 208 px overlay), the innermost motes skim just above it instead.
      let sum = 0;
      for (const [ring, { n, hidden }] of behind) {
        expect(hidden / n, `${w}x${h} ring ${ring}`).toBeGreaterThan(ring === 0 ? 0.65 : 0.85);
        sum += hidden / n;
      }
      expect(sum / behind.size, `${w}x${h} mean`).toBeGreaterThan(0.85);
    }
    // The solver: a compatible rear target is met exactly with the front arc inside its band ...
    const ok = ringMinorAxes(1.4, solveRingInc(1.4, 3.5, 0.25, 0.45, 0.68), 3.5);
    expect(ok.rear).toBeCloseTo(0.25, 4);
    expect(ok.front).toBeGreaterThanOrEqual(0.45);
    expect(ok.front).toBeLessThanOrEqual(0.68);
    // ... and when the rear target would push the front arc into the face, face clearance wins.
    const clash = ringMinorAxes(1.4, solveRingInc(1.4, 3.5, 0.15, 0.45, 0.68), 3.5);
    expect(clash.front).toBeCloseTo(0.45, 4);
    expect(clash.rear).toBeGreaterThan(0.15);
  });

  it.each(VIEWPORTS)('in %i x %i the same ring motes travel behind the face (occluded) and in front of it, never over the face', (w, h) => {
    const L = layoutForV3(w, h)!;
    const dust = dustForV3(L, DEFAULT_SEED);
    const poses = allocatePoses(dust.length);
    const p = props('listen');
    let clock = createClock('listen', false);
    const rings = ringsForTier(L.tier);
    const sawBehind = new Array(rings.length).fill(false);
    const sawFront = new Array(rings.length).fill(false);
    const sawRearAbove = new Array(rings.length).fill(false);
    const occludedBy = new Set<number>();
    const frontBy = new Set<number>();
    // 60 s at 4 Hz covers more than one revolution of every ring at listen speed.
    for (let f = 0; f <= 240; f++) {
      clock = stepClock(clock, f * 250, p);
      evaluatePosesV3(dust, poses, L, clock, coronaAlpha(clock));
      for (let i = 0; i < dust.length; i++) {
        const m = dust[i];
        if (m.ring < 0) continue;
        const q = poses[i];
        // Ring motes never draw over the face.
        expect(q.overFace).toBe(false);
        if (q.occluded) { sawBehind[m.ring] = true; occludedBy.add(i); }
        if (q.z > 0.05 && q.alpha > 0.05) { sawFront[m.ring] = true; frontBy.add(i); }
        if (q.z < 0 && q.y < L.cy - L.pictureR && q.alpha > 0.05) sawRearAbove[m.ring] = true;
      }
    }
    expect(sawBehind).toEqual(rings.map(() => true));
    expect(sawFront).toEqual(rings.map(() => true));
    // The inner rings' rear arcs rise above the top of the face before passing behind it. The outermost ring is the
    // far, nearly flat dust volume: its rear arc (height ~sqrt((a sin node)^2 + rear^2) < pictureR) passes behind mid-face.
    expect(sawRearAbove.slice(0, -1)).toEqual(rings.slice(0, -1).map(() => true));
    // The SAME particles do both (not separate front and back populations).
    let both = 0;
    for (const i of occludedBy) if (frontBy.has(i)) both++;
    expect(both).toBeGreaterThan(occludedBy.size * 0.5);
  });

  it('gives each mote continuous size, parallax, focus and light cues by depth (neutral at z = 0)', () => {
    const L = layoutForV3(1160, 400)!;
    const dust = dustForV3(L, DEFAULT_SEED);
    const m = dust.find((d) => d.ring === 2)!;
    const p = props('listen');
    let clock = createClock('listen', false);
    let near = { r: 0, blur: 0, alpha: 0, speed: 0 };
    let far = { r: Infinity, blur: 0, alpha: 1, speed: Infinity };
    let swapAlpha = 0;
    let prev = motePoseV3(m, L, clock, 1);
    let maxBlurNearSwap = 0;
    for (let f = 1; f <= 60 * 70; f++) {
      clock = stepClock(clock, (f * 1000) / 60, p);
      const q = motePoseV3(m, L, clock, 1);
      const speed = Math.hypot(q.x - prev.x, q.y - prev.y);
      if (Math.abs(q.z) < 0.04) {
        maxBlurNearSwap = Math.max(maxBlurNearSwap, q.blur);
        swapAlpha = Math.max(swapAlpha, q.alpha);
      }
      if (q.z > 1.2 && q.r > near.r) near = { r: q.r, blur: q.blur, alpha: q.alpha, speed };
      // Far sample away from the avatar's shadow zone (<= 1.35 R), which dims on purpose.
      if (q.z < -1.2 && Math.hypot(q.x - L.cx, q.y - L.cy) > L.pictureR * 1.4 && q.r < far.r) far = { r: q.r, blur: q.blur, alpha: q.alpha, speed };
      prev = q;
    }
    // Size: near motes are clearly larger than far ones.
    expect(near.r).toBeGreaterThan(far.r * 1.8);
    // Parallax: the near arc moves faster across the screen than the far arc.
    expect(near.speed).toBeGreaterThan(far.speed * 1.5);
    // Focus: both are defocused away from the face plane; near more than far; in focus at the swap.
    expect(near.blur).toBeGreaterThan(0.6);
    expect(far.blur).toBeGreaterThan(0.05);
    expect(near.blur).toBeGreaterThan(far.blur);
    expect(maxBlurNearSwap).toBeLessThan(0.02);
    // Light: the far arc is dimmer than at the face plane but stays legible (the rear orbit must read).
    expect(far.alpha).toBeLessThan(swapAlpha);
    expect(far.alpha).toBeGreaterThan(swapAlpha * 0.5);
  });

  it('makes a very visible swirl -> orbit change at call start (connecting -> listen), and a gentle one under Reduce Motion', () => {
    const L = layoutForV3(1160, 400)!;
    const dust = dustForV3(L, DEFAULT_SEED);
    const run = (reducedMotion: boolean) => {
      let clock = createClock('connecting', reducedMotion);
      let morph = createMorphState('connecting');
      const before = allocatePoses(dust.length);
      const after = allocatePoses(dust.length);
      let maxStep = 0;
      const prev = allocatePoses(dust.length);
      for (let f = 0; f <= 60 * 9; f++) {
        const ms = (f * 1000) / 60;
        const next = stepClock(clock, ms, props(ms < 4000 ? 'connecting' : 'listen', { reducedMotion }));
        if (next === clock) continue;
        clock = next;
        morph = stepMorphState(morph, clock);
        const target = ms < 4000 ? before : after;
        evaluatePosesV3(dust, target, L, clock, coronaAlpha(clock), morph.weights, morph.ringPhase);
        if (ms >= 4000) {
          for (let i = 0; i < dust.length; i++) {
            if (prev[i].alpha > 0 || prev[i].x !== 0) maxStep = Math.max(maxStep, Math.hypot(after[i].x - prev[i].x, after[i].y - prev[i].y));
            prev[i].x = after[i].x;
            prev[i].y = after[i].y;
            prev[i].alpha = 1;
          }
        }
      }
      // Mean displacement of ring motes between the end of connecting and 5 s into listening.
      let disp = 0;
      let n = 0;
      for (let i = 0; i < dust.length; i++) {
        if (dust[i].ring < 0) continue;
        disp += Math.hypot(after[i].x - before[i].x, after[i].y - before[i].y);
        n++;
      }
      return { meanDisp: disp / n, maxStep, weights: morph.weights };
    };
    const full = run(false);
    expect(full.weights[1]).toBeGreaterThan(0.95);
    expect(full.meanDisp).toBeGreaterThan(L.pictureR * 0.8);
    // Same bound as the existing state-transition smoothness checks: visible, but never a leap.
    expect(full.maxStep).toBeLessThanOrEqual(6);
    const reduced = run(true);
    expect(reduced.maxStep).toBeLessThan(4);
  });

  it('exports a ring table consistent with the phone hand-off (ids, tilts, speeds)', () => {
    expect(ORBITAL_RINGS.map((r) => r.id)).toEqual(['A', 'B', 'C']);
    for (const r of ORBITAL_RINGS) {
      expect(r.rearFrac).toBeLessThan(1);
      expect(Math.abs(r.nodeDeg)).toBeLessThanOrEqual(30);
      expect(r.speed).toBeGreaterThan(0);
    }
  });
});
