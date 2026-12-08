/**
 * Cosmic V2 backdrop-aware multi-color palette and sprite cache.
 *
 * Key upgrades over v1:
 * - Zero black void/sanctuary: contrast is checked against the pane's actual
 *   computed backdrop luminance rather than assuming pure black.
 * - Hue collision avoidance: when the backdrop itself has chroma (e.g., Aurora's
 *   navy/teal gradient), tints whose hue sits within ~25 deg of the backdrop hue
 *   are nudged away or lifted toward luminous highlight so particles stay crisp.
 * - Light-backdrop adaptation: switches composite mode from 'lighter' to
 *   'source-over' and derives darker, saturated tints so dust never washes out.
 * - Five rich local-palette tints (primary, secondary, analogous, flare, spark)
 *   replacing v1's muddy L=19% `deep` tint. Depth comes from z-driven alpha and
 *   size, not dark muddy colours.
 * - Local-only picture reading (`isLocalPicture`), bounded LRU cache, and sprite
 *   bitmap release on eviction/unmount preserved identically from v1.
 */
import { getAgentColorHex } from '../../../../../shared/name-generator';
import {
  ATTENTION,
  CONTRAST_HIGH,
  CONTRAST_STD,
  HUE_BINS,
  LruCache,
  MIN_MEAN_CHROMA,
  PALETTE_CACHE_MAX,
  SAMPLE_SIZE,
  hexToRgb,
  hslToRgb,
  identitySeed,
  isLocalPicture,
  luminance,
  pictureCacheKey,
  rgbCss,
  rgbToHsl,
  type Rgb,
} from '../indicator/indicator-palette';
import { SPRITE_PX, type CreateCanvas, type SpriteCanvas } from '../indicator/indicator-resources';
import { COSMIC_V2_CONTRACT_VERSION } from './indicator-v2-state';

export {
  ATTENTION,
  PALETTE_CACHE_MAX,
  SAMPLE_SIZE,
  SPRITE_PX,
  hexToRgb,
  identitySeed,
  isLocalPicture,
  luminance,
  pictureCacheKey,
  rgbCss,
  type CreateCanvas,
  type Rgb,
  type SpriteCanvas,
};

export type MoteTintV2 = 'primary' | 'secondary' | 'analogous' | 'flare' | 'spark';
export const MOTE_TINTS_V2: readonly MoteTintV2[] = ['primary', 'secondary', 'analogous', 'flare', 'spark'];

export type BackdropMode = 'dark' | 'light';

export interface BackdropInfo {
  rgb: Rgb;
  lum: number;
  hue: number;
  chroma: number;
  mode: BackdropMode;
  /** Quantized cache key so tiny sub-pixel or rounding differences share cache entries. */
  key: string;
}

export const DEFAULT_BACKDROP_RGB: Rgb = Object.freeze({ r: 0x0b, g: 0x1a, b: 0x24 });

/** Analyze a backdrop RGB colour once (per measure or theme change, never per frame). */
export function backdropFromRgb(rgb: Rgb): BackdropInfo {
  const r = Math.min(255, Math.max(0, Math.round(rgb.r)));
  const g = Math.min(255, Math.max(0, Math.round(rgb.g)));
  const b = Math.min(255, Math.max(0, Math.round(rgb.b)));
  const clean: Rgb = { r, g, b };
  const lum = luminance(clean);
  const chroma = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
  const { h } = rgbToHsl(clean);
  const mode: BackdropMode = lum >= 0.35 ? 'light' : 'dark';
  // Quantize to 4-unit buckets to avoid cache churn on subtle transitions.
  const qr = r >> 2;
  const qg = g >> 2;
  const qb = b >> 2;
  return { rgb: clean, lum, hue: h, chroma, mode, key: `${qr},${qg},${qb}` };
}

export const DEFAULT_BACKDROP: BackdropInfo = backdropFromRgb(DEFAULT_BACKDROP_RGB);

/**
 * Parse a CSS rgb()/rgba() string, space-separated CSS var RGB ("11 26 36"), or #rrggbb hex.
 * Returns null if fully transparent (alpha < 0.05) or unparseable.
 */
export function parseCssColor(css: string | null | undefined): Rgb | null {
  if (!css) return null;
  const trimmed = css.trim();
  if (!trimmed || trimmed === 'transparent') return null;

  const hex = hexToRgb(trimmed);
  if (hex) return hex;

  // rgb(r, g, b) / rgba(r, g, b, a) / rgb(r g b / a)
  const fn = /^rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i.exec(trimmed);
  if (fn) {
    let alpha = 1;
    if (fn[4] !== undefined) {
      alpha = fn[4].endsWith('%') ? parseFloat(fn[4]) / 100 : parseFloat(fn[4]);
    }
    if (!Number.isFinite(alpha) || alpha < 0.05) return null;
    return { r: Number(fn[1]), g: Number(fn[2]), b: Number(fn[3]) };
  }

  // Space-separated RGB channel triplet (e.g. Clubhouse's --ctp-base: "11 26 36").
  const triplet = /^([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)$/.exec(trimmed);
  if (triplet) {
    return { r: Number(triplet[1]), g: Number(triplet[2]), b: Number(triplet[3]) };
  }
  return null;
}

/** WCAG contrast ratio between two RGB colours. */
export function contrastBetween(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

const wrapHue = (h: number) => ((h % 360) + 360) % 360;

const hueDist = (a: number, b: number) => {
  const d = Math.abs(wrapHue(a) - wrapHue(b));
  return Math.min(d, 360 - d);
};

/**
 * Signed shortest hue delta from `from` to `to` in [-180, 180].
 */
function signedHueDelta(from: number, to: number): number {
  const d = wrapHue(to - from);
  return d > 180 ? d - 360 : d;
}

/**
 * If the backdrop itself has noticeable colour (e.g. Aurora's teal-navy) and `hue`
 * lands within 25 deg of the backdrop hue, nudge it away to preserve separation.
 */
function separateFromBackdropHue(hue: number, backdrop: BackdropInfo, minSeparation = 26): number {
  if (backdrop.chroma < 0.045) return wrapHue(hue);
  const dist = hueDist(hue, backdrop.hue);
  if (dist >= minSeparation) return wrapHue(hue);
  const delta = signedHueDelta(backdrop.hue, hue);
  const dir = delta >= 0 ? 1 : -1;
  return wrapHue(backdrop.hue + dir * minSeparation);
}

/** Tune a hue/sat/lig tint to meet contrast floor against the actual backdrop. */
function contrastSafeTint(
  h: number,
  s: number,
  l: number,
  backdrop: BackdropInfo,
  floor: number,
): Rgb {
  const hue = wrapHue(h);
  const sat = Math.max(0.42, Math.min(1, s));
  if (backdrop.mode === 'dark') {
    // Blue/indigo read perceptually darker: give them a slight lift.
    let lig = Math.max(0.54, Math.min(0.84, l)) + (hue >= 210 && hue <= 285 ? 0.07 : 0);
    let c = hslToRgb(hue, sat, lig);
    while (contrastBetween(c, backdrop.rgb) < floor && lig < 0.96) {
      lig += 0.025;
      c = hslToRgb(hue, sat, lig);
    }
    return c;
  }
  // Light backdrop: use richer, darker, saturated tints with source-over compositing.
  let lig = Math.min(0.46, Math.max(0.18, l * 0.65));
  let c = hslToRgb(hue, Math.max(0.55, sat), lig);
  while (contrastBetween(c, backdrop.rgb) < floor && lig > 0.08) {
    lig -= 0.025;
    c = hslToRgb(hue, Math.max(0.55, sat), lig);
  }
  return c;
}

export interface IndicatorV2Palette {
  /** Dominant dust tint (~55%). */
  primary: Rgb;
  /** Second cluster from picture (>=45 deg away) or harmonic +36 deg (~20%). */
  secondary: Rgb;
  /** Analogous harmonic shift (~12%) for richer cosmic depth. */
  analogous: Rgb;
  /** Luminous highlight / crest emitter (~8%). */
  flare: Rgb;
  /** Sparse jewel-like counterpoint spark (~5%). */
  spark: Rgb;
  /** Calm amber approval beacon. */
  attention: Rgb;
  /** Opaque backing fill behind the avatar disc so transparent PNGs occlude rear dust. */
  discFill: Rgb;
  /** Subtle 1px rim around the avatar disc. */
  rimStroke: Rgb;
  /** Dark vs light backdrop rendering mode. */
  mode: BackdropMode;
  /** Canvas composite mode: 'lighter' on dark backdrops, 'source-over' on light backdrops. */
  composite: 'lighter' | 'source-over';
  source: 'picture' | 'agent_color_fallback';
}

function buildTokens(
  h: number,
  s: number,
  l: number,
  secondaryHue: number,
  sparkHue: number,
  highContrast: boolean,
  backdrop: BackdropInfo,
  source: IndicatorV2Palette['source'],
): IndicatorV2Palette {
  const floor = highContrast ? CONTRAST_HIGH : CONTRAST_STD;
  const dark = backdrop.mode === 'dark';

  // Primary stays faithful to the avatar's identity; if it collides with a chromatic backdrop,
  // nudge gently (18 deg) and lift brightness so it gleams clearly over teal/green panes.
  const primaryHue = separateFromBackdropHue(h, backdrop, 22);
  const primarySat = Math.max(0.52, Math.min(0.95, s));
  const primary = contrastSafeTint(primaryHue, primarySat, dark ? Math.max(0.62, l) : l, backdrop, floor);
  const ps = rgbToHsl(primary);

  const secHue = separateFromBackdropHue(secondaryHue, backdrop, 26);
  const secondary = contrastSafeTint(secHue, Math.max(0.5, primarySat * 0.92), dark ? Math.max(0.6, ps.l * 0.95) : ps.l, backdrop, Math.max(3.6, floor - 0.8));

  // Analogous shifted to the opposite side from secondary for balanced multi-hue spread.
  const secDelta = signedHueDelta(primaryHue, secHue);
  const rawAnaHue = primaryHue + (secDelta >= 0 ? -32 : 32);
  const anaHue = separateFromBackdropHue(rawAnaHue, backdrop, 26);
  const analogous = contrastSafeTint(anaHue, Math.max(0.48, primarySat * 0.88), dark ? Math.max(0.58, ps.l * 0.92) : ps.l, backdrop, Math.max(3.4, floor - 1.0));

  // Flare: bright incandescent core on dark, deep high-contrast core on light.
  const flareHue = wrapHue(primaryHue - 8);
  const flare = dark
    ? hslToRgb(flareHue, Math.max(0.45, primarySat * 0.72), highContrast ? 0.94 : 0.89)
    : contrastSafeTint(flareHue, Math.max(0.68, primarySat), 0.22, backdrop, floor);

  // Spark: sparse jewel counterpoint (from picture's 3rd hue cluster or triadic accent).
  const spHue = separateFromBackdropHue(sparkHue, backdrop, 28);
  const spark = contrastSafeTint(spHue, Math.max(0.62, primarySat), dark ? 0.74 : 0.34, backdrop, Math.max(4.0, floor - 0.5));

  // Opaque avatar disc fill: blends backdrop with a whisper of the avatar hue so transparent PNGs
  // completely occlude rear dust without looking like a harsh black hole.
  const discFill: Rgb = dark
    ? {
        r: Math.round(backdrop.rgb.r * 0.78 + primary.r * 0.08),
        g: Math.round(backdrop.rgb.g * 0.78 + primary.g * 0.08),
        b: Math.round(backdrop.rgb.b * 0.78 + primary.b * 0.08),
      }
    : {
        r: Math.round(backdrop.rgb.r * 0.92 + primary.r * 0.08),
        g: Math.round(backdrop.rgb.g * 0.92 + primary.g * 0.08),
        b: Math.round(backdrop.rgb.b * 0.92 + primary.b * 0.08),
      };

  const rimStroke = dark ? primary : flare;

  return {
    primary,
    secondary,
    analogous,
    flare,
    spark,
    attention: { ...ATTENTION },
    discFill,
    rimStroke,
    mode: backdrop.mode,
    composite: dark ? 'lighter' : 'source-over',
    source,
  };
}

/** Build a backdrop-aware V2 palette from an agent colour id or hex string. */
export function paletteV2FromColor(
  color: string,
  highContrast = false,
  backdrop: BackdropInfo = DEFAULT_BACKDROP,
): IndicatorV2Palette {
  const base = hexToRgb(color) ?? hexToRgb(getAgentColorHex(color)) ?? { r: 99, g: 102, b: 241 };
  const { h, s, l } = rgbToHsl(base);
  return buildTokens(h, s, l, h + 38, h + 135, highContrast, backdrop, 'agent_color_fallback');
}

interface Bin { w: number; x: number; y: number; s: number; l: number }

/**
 * Extract a backdrop-aware multi-colour palette from a locally cached picture's RGBA buffer.
 * Transparent pixels are ignored; low-chroma pictures fall back to the agent colour.
 */
export function paletteV2FromPixels(
  data: ArrayLike<number>,
  fallbackColor: string,
  highContrast = false,
  backdrop: BackdropInfo = DEFAULT_BACKDROP,
): IndicatorV2Palette {
  const count = Math.floor(data.length / 4);
  const side = Math.round(Math.sqrt(count));
  if (side < 2 || side * side !== count) return paletteV2FromColor(fallbackColor, highContrast, backdrop);

  const c0 = (side - 1) / 2;
  const bins: Bin[] = Array.from({ length: HUE_BINS }, () => ({ w: 0, x: 0, y: 0, s: 0, l: 0 }));
  let chromaSum = 0;
  let voters = 0;

  for (let i = 0; i < count; i++) {
    const a = data[i * 4 + 3];
    if (a < 128) continue;
    const c: Rgb = { r: data[i * 4], g: data[i * 4 + 1], b: data[i * 4 + 2] };
    const chroma = (Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b)) / 255;
    const { h, s, l } = rgbToHsl(c);
    voters++;
    chromaSum += chroma;
    const px = i % side;
    const py = Math.floor(i / side);
    const rad = Math.hypot(px - c0, py - c0) / (side / 2);
    const maskW = rad <= 0.78 ? 1 : 0.35;
    const midW = l < 0.08 || l > 0.92 ? 0.18 : 1;
    const w = maskW * midW * (0.12 + 0.88 * Math.pow(chroma, 1.35));
    const bin = bins[Math.min(HUE_BINS - 1, Math.floor(wrapHue(h) / (360 / HUE_BINS)))];
    const rad2 = (h * Math.PI) / 180;
    bin.w += w;
    bin.x += Math.cos(rad2) * w;
    bin.y += Math.sin(rad2) * w;
    bin.s += s * w;
    bin.l += l * w;
  }

  if (voters === 0 || chromaSum / voters < MIN_MEAN_CHROMA) {
    return paletteV2FromColor(fallbackColor, highContrast, backdrop);
  }

  const cluster = (i: number) => [i - 1, i, i + 1].map((k) => bins[(k + HUE_BINS) % HUE_BINS]);
  const clusterW = (i: number) => cluster(i).reduce((n, b) => n + b.w, 0);
  const mean = (i: number) => {
    const bs = cluster(i);
    const w = clusterW(i) || 1;
    const x = bs.reduce((n, b) => n + b.x, 0);
    const y = bs.reduce((n, b) => n + b.y, 0);
    return {
      h: wrapHue((Math.atan2(y, x) * 180) / Math.PI),
      s: bs.reduce((n, b) => n + b.s, 0) / w,
      l: bs.reduce((n, b) => n + b.l, 0) / w,
      w: clusterW(i),
    };
  };

  const total = bins.reduce((n, b) => n + b.w, 0) || 1;
  let peak = 0;
  for (let i = 1; i < HUE_BINS; i++) if (clusterW(i) > clusterW(peak)) peak = i;
  const primary = mean(peak);

  // Secondary: next hue cluster >= 45 deg away holding >= 18% weight; else analogous +38 deg.
  let secondaryHue = primary.h + 38;
  let bestSec = 0;
  for (let i = 0; i < HUE_BINS; i++) {
    const m = mean(i);
    if (m.w > bestSec && m.w / total >= 0.18 && hueDist(m.h, primary.h) >= 45) {
      bestSec = m.w;
      secondaryHue = m.h;
    }
  }

  // Spark: optional 3rd cluster >= 75 deg from primary and >= 35 deg from secondary; else warm/cool triadic +135 deg.
  let sparkHue = primary.h + 135;
  let bestSpark = 0;
  for (let i = 0; i < HUE_BINS; i++) {
    const m = mean(i);
    if (
      m.w > bestSpark &&
      m.w / total >= 0.08 &&
      hueDist(m.h, primary.h) >= 75 &&
      hueDist(m.h, secondaryHue) >= 35
    ) {
      bestSpark = m.w;
      sparkHue = m.h;
    }
  }

  return buildTokens(primary.h, primary.s, primary.l, secondaryHue, sparkHue, highContrast, backdrop, 'picture');
}

export function paletteV2CacheKey(
  pictureKey: string | null,
  fallbackColor: string,
  highContrast: boolean,
  backdropKey: string,
): string {
  return `${pictureKey ?? 'none'}|${fallbackColor}|${highContrast ? 'hc' : 'std'}|${backdropKey}|${COSMIC_V2_CONTRACT_VERSION}`;
}

export type SpritesV2 = Record<MoteTintV2, SpriteCanvas>;

export interface PaletteEntryV2 {
  palette: IndicatorV2Palette;
  sprites: SpritesV2 | null;
}

function makeDustSprite(create: CreateCanvas, color: Rgb, mode: BackdropMode): SpriteCanvas {
  const c = create(SPRITE_PX, SPRITE_PX);
  const ctx = c.getContext('2d');
  if (ctx) {
    const mid = SPRITE_PX / 2;
    const g = ctx.createRadialGradient(mid, mid, 0, mid, mid, mid);
    if (mode === 'dark') {
      // Crisp bright star-dust core with a whisper-soft halo that reaches alpha 0 well before the rim.
      g.addColorStop(0, rgbCss(color, 1));
      g.addColorStop(0.24, rgbCss(color, 0.78));
      g.addColorStop(0.55, rgbCss(color, 0.22));
      g.addColorStop(1, rgbCss(color, 0));
    } else {
      // Slightly tighter core for crisp source-over dust on light themes.
      g.addColorStop(0, rgbCss(color, 0.95));
      g.addColorStop(0.32, rgbCss(color, 0.65));
      g.addColorStop(0.65, rgbCss(color, 0.16));
      g.addColorStop(1, rgbCss(color, 0));
    }
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, SPRITE_PX, SPRITE_PX);
  }
  return c;
}

export function makeSpritesV2(palette: IndicatorV2Palette, create: CreateCanvas): SpritesV2 {
  return {
    primary: makeDustSprite(create, palette.primary, palette.mode),
    secondary: makeDustSprite(create, palette.secondary, palette.mode),
    analogous: makeDustSprite(create, palette.analogous, palette.mode),
    flare: makeDustSprite(create, palette.flare, palette.mode),
    spark: makeDustSprite(create, palette.spark, palette.mode),
  };
}

export function releaseSpritesV2(s: SpritesV2 | null): void {
  if (!s) return;
  for (const key of MOTE_TINTS_V2) {
    s[key].width = 0;
    s[key].height = 0;
  }
}

export function createPaletteStoreV2(max = PALETTE_CACHE_MAX): LruCache<PaletteEntryV2> {
  return new LruCache<PaletteEntryV2>(max, (entry) => releaseSpritesV2(entry.sprites));
}

/**
 * Read the effective opaque backdrop colour behind `el` once (on measure or theme mutation).
 * Walks up ancestors until an opaque backgroundColor is found; falls back to CSS var `--ctp-base`,
 * then DEFAULT_BACKDROP. Never called per frame and never reads pixel buffers.
 */
export function resolveElementBackdrop(el: HTMLElement | null): BackdropInfo {
  if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return DEFAULT_BACKDROP;
  }
  let cur: HTMLElement | null = el;
  while (cur) {
    const bg = window.getComputedStyle(cur).backgroundColor;
    const parsed = parseCssColor(bg);
    if (parsed) return backdropFromRgb(parsed);
    cur = cur.parentElement;
  }
  const rootVar = window.getComputedStyle(document.documentElement).getPropertyValue('--ctp-base');
  const parsedVar = parseCssColor(rootVar);
  if (parsedVar) return backdropFromRgb(parsedVar);
  return DEFAULT_BACKDROP;
}
