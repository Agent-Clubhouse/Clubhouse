/**
 * The frames desktop and phone compare to show they draw the cosmic orbital indicator
 * (src/shared/voice/cosmic-orbital-spec.ts) alike.
 */

/** One comparison fixture: render the same frames on both platforms. */
export interface CosmicFixture {
  id: string;
  /** Stage in CSS px and device pixel ratio. */
  width: number;
  height: number;
  dpr: number;
  /** Opaque backdrop behind the stage (sRGB). */
  backdrop: { r: number; g: number; b: number };
  /** Agent colour; with no picture this alone determines the palette. */
  agentColor: string;
  initials: string;
  highContrast: boolean;
  reducedMotion: boolean;
  muted: boolean;
  seed: number;
  /** State timeline: each entry holds from `fromS` until the next entry. Voice level is constant per entry. */
  timeline: ReadonlyArray<{ fromS: number; state: 'idle' | 'connecting' | 'listen' | 'speak' | 'think'; level: number }>;
  /** Frames are stepped at exactly 60 fps from t = 0; capture these times (s). */
  captureAtS: readonly number[];
}

const DARK = { r: 30, g: 30, b: 46 };
const LIGHT = { r: 239, g: 241, b: 245 };
const CALL = [
  { fromS: 0, state: 'connecting', level: 0 },
  { fromS: 3, state: 'listen', level: 0.1 },
  { fromS: 7, state: 'speak', level: 0.7 },
  { fromS: 11, state: 'listen', level: 0.1 },
] as const;
const LISTEN = [{ fromS: 0, state: 'listen', level: 0.1 }] as const;
const SPEAK = [{ fromS: 0, state: 'speak', level: 0.7 }] as const;
const base = { agentColor: '#e86f51', initials: 'NV', highContrast: false, reducedMotion: false, muted: false, seed: 1208 } as const;

/**
 * Fixed fixtures. The avatar is the initials disc (no picture), so the palette is fully determined by
 * `agentColor` + backdrop + contrast; `cosmic-orbital-fixtures.golden.json` holds the resolved palette and
 * sample particle poses at each capture time so the phone can check its math numerically before comparing frames.
 */
export const COSMIC_FIXTURES: readonly CosmicFixture[] = [
  { ...base, id: 'call-dark-wide', width: 1000, height: 360, dpr: 1, backdrop: DARK, timeline: CALL, captureAtS: [2, 4, 6, 9, 13] },
  { ...base, id: 'call-light-wide', width: 1000, height: 360, dpr: 1, backdrop: LIGHT, timeline: CALL, captureAtS: [6, 9] },
  { ...base, id: 'compact-pill-dark', width: 56, height: 56, dpr: 2, backdrop: DARK, timeline: CALL, captureAtS: [6, 9] },
  { ...base, id: 'ax-large-dark', width: 1400, height: 400, dpr: 2, backdrop: DARK, timeline: LISTEN, captureAtS: [5] },
  { ...base, id: 'narrow-dark', width: 320, height: 420, dpr: 2, backdrop: DARK, timeline: LISTEN, captureAtS: [5] },
  { ...base, id: 'high-contrast-dark', width: 1000, height: 360, dpr: 1, backdrop: DARK, highContrast: true, timeline: SPEAK, captureAtS: [5] },
  { ...base, id: 'high-contrast-light', width: 1000, height: 360, dpr: 1, backdrop: LIGHT, highContrast: true, timeline: SPEAK, captureAtS: [5] },
  { ...base, id: 'reduce-motion-dark', width: 1000, height: 360, dpr: 1, backdrop: DARK, reducedMotion: true, timeline: CALL, captureAtS: [6, 12] },
  { ...base, id: 'muted-dark', width: 1000, height: 360, dpr: 1, backdrop: DARK, muted: true, timeline: LISTEN, captureAtS: [5] },
  { ...base, id: 'muted-light', width: 1000, height: 360, dpr: 1, backdrop: LIGHT, muted: true, timeline: LISTEN, captureAtS: [5] },
];

/** State and level at time `t` for a fixture timeline. */
export function fixtureStateAt(f: CosmicFixture, t: number): { state: CosmicFixture['timeline'][number]['state']; level: number } {
  let cur = f.timeline[0];
  for (const e of f.timeline) if (t >= e.fromS) cur = e;
  return { state: cur.state, level: cur.level };
}
