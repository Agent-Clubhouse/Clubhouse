/**
 * Cosmic orbital indicator: the ONE shared visual and motion spec for desktop and phone.
 *
 * Desktop Cosmic V3 (`src/renderer/features/dispatcher/voice/indicator-v3/`) reads its ring
 * geometry, depth cues, state responses and variants from this file, and
 * `cosmic-orbital-spec.parity.test.ts` pins every value that still lives in shared desktop code
 * (clock rates, envelopes, mute dimming, palette contrast) to the numbers here. The phone (Go #1044)
 * ports the same numbers; when either side needs a different look, change this file and bump
 * `specVersion` so both platforms move together.
 *
 * Pure data and prose only: no DOM, no imports.
 */

export const COSMIC_ORBITAL_SPEC_VERSION = '1.0.0';

/** Stable, ordered ring identifiers. */
export type CosmicRingId = 'A' | 'B' | 'C';
export type CosmicTier = 'S' | 'M' | 'L';

export interface CosmicRingSpec {
  id: CosmicRingId;
  /** Ring centre radius as a fraction of the ring span [spanLo, spanHi] (see `rings.span`). */
  radiusFrac: number;
  /** Radial half-thickness of the dust volume, as a fraction of the span (triangular distribution). */
  thicknessFrac: number;
  /** Screen-plane tilt of the line of nodes, degrees (+ = clockwise), capped at asin(0.5 / a) so node tips stay inside the stage. */
  nodeDeg: number;
  /** Target projected minor half-axis of the REAR arc, as a fraction of the avatar radius (< 1 = the arc passes behind the face). Jittered × [0.8, 1.2] per mote. */
  rearFrac: number;
  /** Multiplier on the front-arc face clearance, so each ring's front arc passes at its own height (never stacked into one hoop). */
  frontLift: number;
  /** +1 prograde (counter-clockwise seen from the front), −1 retrograde. */
  dir: 1 | -1;
  /** Angular speed in rad per orbit-phase unit while on the ring (× [0.92, 1.08] per mote). */
  speed: number;
  /** Curl turbulence coupling in listen (0 = razor line, 1 = loose cloud). Speak adds +0.06. */
  scatter: number;
  /** Luminance multiplier in listen (× density gain). Speak × 1.08. */
  alpha: number;
}

export const COSMIC_ORBITAL_SPEC = {
  specVersion: COSMIC_ORBITAL_SPEC_VERSION,

  /** Read this first: what the indicator is meant to look and feel like, so each platform can adapt layout and performance without redesigning. */
  intent: [
    'The avatar is a planet seen from slightly above. Dust lives on several tilted orbital rings on DIFFERENT planes, never one flat halo around the picture.',
    'Every ring is a full 3D orbit: its rear (far) arc rises above the face and passes BEHIND it (the opaque avatar disc hides it), its front (near) arc sweeps beneath the face, clear of it. The same particles travel both arcs, every orbit.',
    'Depth is read from four continuous cues, all neutral at the face plane (z = 0) so nothing pops when a particle changes depth bucket: size (near larger), parallax (near arcs move faster across the screen), focus (depth of field focused on the face: near and far are softer) and light (near brighter; far dimmer but always legible; a shadow as a particle slips behind the face).',
    'The face stays clearly visible: ring particles never draw over it; only a sparse set of crossing particles do, tiny and faint, outside its middle third.',
    'Dust stays fluid (curl turbulence, radial thickness, per-particle speed spread) and takes its colours from the avatar. No glows, rims, halos or bars as decoration.',
    'States change the same particles continuously (no cross-fades or restarts): idle/connecting is a loose swirl; at call start the swirl visibly spirals into the rings; listening is calm rings; speaking widens, brightens and flexes the rings with the voice; muted dims and stills them; thinking forms crisp Saturn bands.',
    'Adapt freely: particle counts (tiers), backing resolution and sprite technique are per-platform performance choices. Keep the geometry, the front/back rule, the depth-cue curves, the state responses and the variants.',
  ],

  /** Coordinates: isotropic NDC, 1.0 = `unit` CSS px in both x and y; +y is DOWN the screen; +z is TOWARD the viewer. */
  stage: {
    /** Elliptical containment half-extents as fractions of the stage box; nothing has alpha at or beyond them. */
    containmentRx: 0.47,
    containmentRy: 0.46,
    /** unit = min(rx, ry); maxReachX = min(2.6, rx / unit). */
    maxReachX: 2.6,
    /** Smoothstep fade band at the containment edge, as a fraction of the elliptical radius (measured with the sprite radius subtracted). */
    edgeFadeBand: 0.24,
    /** Avatar radius: max(min(60 px, 0.31 unit), min(13 px, 0.43 unit)). */
    avatar: { desktopMaxPx: 60, desktopFrac: 0.31, compactFloorPx: 13, compactFrac: 0.43 },
    /** Particle tiers by min(stage w, h): S <= 140 px, M <= 300 px, else L. Counts are a performance choice; shares are not. */
    tiers: { S: { maxMinDimPx: 140, particles: 320 }, M: { maxMinDimPx: 300, particles: 1200 }, L: { maxMinDimPx: Infinity, particles: 2800 } },
    /** Orbit-radius floor so depth swaps happen outside the avatar: (pictureNdc + spriteNdc + 0.03 + 0.015) / 0.94. */
    minOrbitRule: 'minOrbitNdc = (pictureNdc + maxSpriteNdc + 1.25 * 0.024 + 0.015) / 0.94',
    seed: 1208,
  },

  /** Population shares (of all particles). Crossing particles are the only ones allowed over the face. */
  families: {
    halo: 0.364,
    beltA: 0.24,
    beltB: 0.19,
    outer: 0.13,
    crossingA: 0.044,
    crossingB: 0.032,
    /** The innermost share of the halo stays loose fluid dust near the rim in the call states (not ring-bound). */
    fluidHaloShare: 0.35,
    /** Ring membership in listen/speak (3 rings): halo (rest) -> A, beltA -> B, beltB + outer -> C. Two rings (tier S): halo + beltA -> A, beltB + outer -> C. */
    ringMembership: { three: { halo: 'A', beltA: 'B', beltB: 'C', outer: 'C' }, two: { halo: 'A', beltA: 'A', beltB: 'C', outer: 'C' } },
  },

  rings: {
    list: [
      { id: 'A', radiusFrac: 0.26, thicknessFrac: 0.07, nodeDeg: -24, rearFrac: 0.62, frontLift: 1.0, dir: 1, speed: 0.3, scatter: 0.42, alpha: 1.0 },
      { id: 'B', radiusFrac: 0.52, thicknessFrac: 0.08, nodeDeg: 16, rearFrac: 0.5, frontLift: 1.18, dir: -1, speed: 0.22, scatter: 0.48, alpha: 0.95 },
      { id: 'C', radiusFrac: 0.86, thicknessFrac: 0.12, nodeDeg: -7, rearFrac: 0.4, frontLift: 1.36, dir: 1, speed: 0.13, scatter: 0.72, alpha: 0.85 },
    ] as readonly CosmicRingSpec[],
    /** Rings shown per tier. */
    byTier: { S: ['A', 'C'], M: ['A', 'B', 'C'], L: ['A', 'B', 'C'] } as Readonly<Record<CosmicTier, readonly CosmicRingId[]>>,
    /** Ring radial span: lo = spanLoMul × minOrbitNdc; hi = max(lo + 0.18, spanHiMul × maxReachX). */
    span: { spanLoMul: 1.12, spanHiMul: 0.86, minWidth: 0.18 },
    /** Call-state perspective focal (NDC): F = max(aMax × focalMul, aMax + focalAdd), aMax = spanHi × (1 + ring C thickness). Stronger perspective than idle is what lets one ring pass behind the face yet clear it in front. */
    focal: { focalMul: 1.7, focalAdd: 0.9 },
    /** Listen radius = a × 0.97, speak radius = a × 1.05; eccentricity 0.015 listen, 0.03 speak. */
    listenRadiusMul: 0.97,
    speakRadiusMul: 1.05,
    listenEcc: 0.015,
    speakEcc: 0.03,
    /** Gentle libration of the node line (precession look), degrees. */
    librationDeg: { listen: 3, speak: 5 },
    /** Luminance normalised by linear density: gain = clamp(refDensity / (motes per CSS px of circumference), 0.32, 1). Prevents opaque hoops on small/narrow stages. */
    refDensity: 0.45,
    densityGainMin: 0.32,
  },

  /**
   * The front/back rule (solved per particle). With F the call-state focal and a circular orbit of radius a
   * at inclination i: rear = a cos(i) F / (F + a sin(i)), front = a cos(i) F / (F − a sin(i)) (persp clamped at F − z >= 0.5).
   * 1) Solve i so rear = rearFrac × pictureNdc (the rear arc passes behind the face; it rises above the face on the
   *    side the node tilt lifts, so the upper/rear arc is long and legible before it is occluded).
   * 2) If front > frontMaxNdc, raise i until front = frontMaxNdc (stay clear of the containment fade).
   * 3) If front < frontLift × (frontClear × pictureNdc + spriteNdc), lower i until it equals that (face safety wins).
   * Search i on [max(8°, asin(a / F)), 88°], where both axes decrease monotonically.
   * Where step 3 binds (the inner ring's inner edge on short stages), those particles skim just above the face
   * instead of behind it; the rest of the ring still passes behind.
   */
  frontBack: {
    frontClear: 1.3,
    frontMaxNdc: 0.6,
    /** Ring particles never draw over the face; the opaque avatar disc is drawn after the rear bucket and before the front bucket. */
    drawOrder: ['rear dust (z < 0)', 'opaque avatar disc + picture + 1px rim', 'front dust (z >= 0)', 'approval beacon (only when something needs the person)'],
    /** Idle/think orbits keep the old rule (the whole projected orbit stays outside 1.06 × pictureR); ring particles are released from it in proportion to the listen + speak weight. */
    legacyClearDiscMul: 1.06,
  },

  /** Depth cues. zCue = tanh(z / max(0.65, 0.55 × maxReachX)); persp = F / max(0.5, F − z). All equal their neutral value at z = 0. */
  depthCues: {
    size: { perspExp: 0.6, min: 0.62, max: 1.55, zTilt: 0.05 },
    light: { base: 0.84, zSlope: 0.16, frontEmit: 0.16, frontEmitExp: 1.5, rearShadow: 0.35, rearShadowFromR: 1.0, rearShadowToR: 1.35, rearShadowZRamp: 0.12 },
    focus: { frontGain: 0.95, frontExp: 1.4, rearGain: 0.3, rearExp: 1.6, defocusGrow: 0.7, defocusDimExp: 1.4, softFrom: 0.4, softTo: 0.6 },
    /** Prose for the cues above. */
    notes: [
      'size = clamp(persp^0.6, 0.62, 1.55) × (1 + 0.05 zCue)',
      'alphaDepth = 0.84 + 0.16 zCue (+ 0.16 zCue^1.5 when zCue > 0)',
      'blur = z >= 0 ? min(1, 0.95 zCue^1.4) : min(1, 0.3 (−zCue)^1.6); radius × (1 + 0.7 blur); alpha ÷ (1 + 0.7 blur)^1.4',
      'Sprite: cross-fade from the crisp star-dust sprite to a flat-topped defocus disc for blur in [0.4, 0.6] (smoothstep); only particles inside that band are stamped twice.',
      'Rear shadow: alpha × (1 − 0.35 × (1 − smoothstep(R, 1.35R, dist)) × smoothstep(0, 0.12, −z)).',
    ],
  },

  /** State responses. Weights [idle, listen, think, speak] ease with tau 0.16 s; orbital parameters then morph with tau 1.15 s of visual time. */
  states: {
    weightTauS: 0.16,
    morphTauS: 1.15,
    modifierTauS: 0.18,
    /** Phase rates per visual second (weights blend linearly). envSlow / envFast are the voice envelopes. */
    rates: {
      yaw: { base: 0.05, think: 0.14, speak: 0.05 },
      orbit: { idle: 0.35, listen: 0.72, listenEnvSlow: 0.35, think: 1.15, speak: 0.95, speakEnvSlow: 0.65 },
      fluid: { idle: 0.3, listen: 0.55, listenEnvFast: 0.5, think: 0.75, speak: 0.85, speakEnvFast: 0.9 },
    },
    envelopes: { fast: { attackS: 0.042, releaseS: 0.165 }, slow: { attackS: 0.175, releaseS: 0.62 } },
    /** Ring particles orbit at ring speed only for the phase accumulated in listen + speak (ringPhase += dOrbitPhase × (wListen + wSpeak)); elsewhere Keplerian 0.14 / a^1.5. */
    ringPhaseRule: 'theta = theta0 + phaseOffset + dir × (kepler × orbitPhase + (ringSpeed − kepler) × ringPhase)',
    /** Spiral sweep into the rings at call start: arc length in NDC (÷ a, clamped to [0.15, 0.9] rad, × [0.85, 1.15]). */
    callStartSweepNdc: 0.5,
    idle: 'Loose multi-belt swirl (V2 cloud). Also the connecting look, with inward arrival streams.',
    connecting: 'Idle swirl + per-particle inward gather streams (9 s cycle, golden-ratio phase offsets). On hand-off to listen the streams freeze and fade (tau 1.2 s) while the swirl spirals into the rings.',
    listen: 'The rings (radius × 0.97), calm: scatter per ring, gentle inward breath.',
    speak: 'The same rings (radius × 1.05), brighter (× 1.08), flexing radius/eccentricity/tilt with the voice envelope; faster orbit rate.',
    think: 'Crisp coaxial Saturn bands with a Cassini gap (not used on call surfaces today).',
    muted: { coronaDim: 0.45, ringScatterCalm: 0.6, note: 'Muted listening: outer dust alpha × (1 − 0.45 mutedWeight), ring scatter × (1 − 0.6 mutedWeight), plus the struck-through mic badge at the avatar’s lower right (>= 12 px).' },
  },

  /** Avatar palette derivation (desktop: indicator-v2-palette.ts, reused unchanged). */
  palette: {
    source: 'Only a local picture is sampled (data:/blob: URL). It is drawn into 48×48; pixels with alpha < 128 are ignored; hues vote into 24 bins weighted by chroma^1.35 (inner 78% of the disc weight 1, rim 0.35; near-black/near-white 0.18); the peak 3-bin cluster is primary. Low mean chroma or no picture falls back to the agent colour (secondary = primary + 38°, spark = primary + 135°).',
    tokens: [
      'primary: dominant hue, saturation clamped [0.52, 0.95], lightened until it meets the contrast floor against the backdrop',
      'secondary: next cluster >= 45° away holding >= 18% weight, else primary + 38°',
      'analogous: primary ∓ 32° (opposite side from secondary)',
      'flare: primary − 8°, near-white on dark (L 0.89, 0.94 in high contrast), deep on light',
      'spark: accent hue (primary + 135° when no second cluster)',
      'discFill: backdrop × 0.78 (dark) or × 0.92 (light) + primary × 0.08, rounded (opaque avatar backing)',
      'rimStroke: primary (dark) or flare (light), 1 px; attention: amber, approval beacon only',
    ],
    tintShares: { primary: 0.55, secondary: 0.2, analogous: 0.12, flare: 0.08, spark: 0.05 },
    contrast: { standard: 4.6, high: 7.0, note: 'Primary dust colour meets this WCAG contrast against the resolved backdrop (high contrast raises the floor).' },
    compositing: { dark: 'lighter (additive)', light: 'source-over' },
  },

  /** Variants: always the same particles and geometry, different response. */
  variants: {
    reduceMotion: { maxFps: 12, speed: 0.22, note: 'Same rings and depth, drawn at <= 12 fps with all phases at 0.22× speed; transitions glide over ~5 s; no new motion is added.' },
    highContrast: { note: 'Palette contrast floor 7.0 instead of 4.6. Geometry unchanged.' },
    lightDark: { note: 'Backdrop luminance picks the compositing mode and palette lightness; geometry unchanged.' },
    ax: { note: 'Large text / AX: the stage only grows; layout scales by unit and the avatar caps at 60 px, so rings gain room rather than crowding. The mute badge grows with the avatar (12–22 px).' },
    compact: { note: 'Tier S (the 56 px pill): two rings (A, C), 320 particles.' },
  },

  /** Face safety (all states). */
  faceSafety: { maxFaceRadiusPx: 1.48, maxFaceAlpha: 0.48, maxCoverage: 0.025, middleThirdExcluded: true, countCap: { S: 10, M: 24, L: 40 } },
} as const;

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
