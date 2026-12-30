import { CLASSIC_LIGHT_SIDES } from './theme-palettes/classic-light-sides';
import { PAIRED_DARK_PALETTES } from './theme-palettes/paired-dark-palettes';
import { PAIRED_LIGHT_SIDES } from './theme-palettes/paired-light-sides';
import type { BuiltinTheme, BuiltinThemeId, ThemeColors, ThemeDefinition } from './types';
import { resolveThemeReplacement } from './theme-replacements';

export const THEME_MOOD_GROUPS = ['Classics', 'Garden', 'Firelight', 'Sky', 'Water', 'Workspace', 'Neon'] as const;
export type ThemeSide = 'light' | 'dark';
export type ThemeAppearance = ThemeSide | 'system';
export const THEME_PREVIEW_CHANGED_MESSAGE = 'Preview changed while saving the theme. Refresh the selection and try again.';

export const THEME_APPEARANCES = ['light', 'dark', 'system'] as const;

export interface PairSide {
  /** Original single or legacy fallback ID used by stored settings and older clients. */
  readonly id: BuiltinThemeId;
  readonly palette?: BuiltinTheme;
  readonly standIn: boolean;
  readonly colorOverrides?: Readonly<Partial<ThemeColors>>;
}

export interface ThemePair {
  readonly id: string;
  readonly name: string;
  readonly group: (typeof THEME_MOOD_GROUPS)[number];
  readonly light: PairSide;
  readonly dark: PairSide;
}

export const THEME_PAIRS: readonly ThemePair[] = [
  { id: 'catppuccin', name: 'Catppuccin', group: 'Classics', light: { id: 'catppuccin-latte', standIn: false }, dark: { id: 'catppuccin-mocha', standIn: false } },
  { id: 'nord', name: 'Nord', group: 'Classics', light: { id: 'snowfall', standIn: false }, dark: { id: 'nord', standIn: false } },
  { id: 'gruvbox', name: 'Gruvbox', group: 'Classics', light: CLASSIC_LIGHT_SIDES.gruvbox, dark: { id: 'gruvbox-dark', standIn: false } },
  { id: 'solarized', name: 'Solarized', group: 'Classics', light: CLASSIC_LIGHT_SIDES.solarized, dark: { id: 'solarized-dark', standIn: false } },
  { id: 'dracula', name: 'Dracula', group: 'Classics', light: CLASSIC_LIGHT_SIDES.dracula, dark: { id: 'dracula', standIn: false } },
  { id: 'tokyo-night', name: 'Tokyo Night', group: 'Classics', light: CLASSIC_LIGHT_SIDES.tokyoNight, dark: { id: 'tokyo-night', standIn: false } },
  { id: 'terminal', name: 'Terminal', group: 'Classics', light: CLASSIC_LIGHT_SIDES.terminal, dark: { id: 'terminal', standIn: false } },
  { id: 'peony', name: 'Peony', group: 'Garden', light: { id: 'peony', standIn: false }, dark: { id: 'nightbloom', standIn: false } },
  { id: 'orchid', name: 'Orchid', group: 'Garden', light: { id: 'sweet-pea', standIn: false }, dark: { id: 'orchid-dusk', standIn: false } },
  { id: 'cherry-blossom', name: 'Cherry Blossom', group: 'Garden', light: { id: 'cherry-blossom', standIn: false }, dark: { id: 'mulberry', standIn: false } },
  { id: 'wisteria', name: 'Wisteria', group: 'Garden', light: { id: 'wisteria', standIn: false }, dark: { id: 'moonlit-garden', standIn: false } },
  { id: 'spring-meadow', name: 'Spring Meadow', group: 'Garden', light: { id: 'spring-meadow', standIn: false }, dark: { id: 'northern-lights', standIn: false, palette: PAIRED_DARK_PALETTES['spring-meadow'] } },
  { id: 'daffodil', name: 'Daffodil', group: 'Garden', light: { id: 'daffodil', standIn: false }, dark: { id: 'seattle', standIn: false, palette: PAIRED_DARK_PALETTES['daffodil'] } },
  { id: 'mist', name: 'Mist', group: 'Garden', light: { id: 'mist', standIn: false }, dark: { id: 'nord', standIn: false, palette: PAIRED_DARK_PALETTES['mist'] } },
  { id: 'tropical', name: 'Tropical', group: 'Garden', light: { id: 'tropical', standIn: false }, dark: { id: 'neon-cyberpunk', standIn: false, palette: PAIRED_DARK_PALETTES['tropical'] } },
  { id: 'canyon', name: 'Canyon', group: 'Firelight', light: { id: 'daybreak', standIn: false }, dark: { id: 'canyon', standIn: false } },
  { id: 'maple', name: 'Maple', group: 'Firelight', light: { id: 'maple', standIn: false }, dark: { id: 'twilight-ember', standIn: false } },
  { id: 'golden-hour', name: 'Golden Hour', group: 'Firelight', light: { id: 'golden-hour', standIn: false }, dark: { id: 'seattle', standIn: false, palette: PAIRED_DARK_PALETTES['golden-hour'] } },
  { id: 'harvest', name: 'Harvest', group: 'Firelight', light: { id: 'harvest', standIn: false }, dark: { id: 'gruvbox-dark', standIn: false, palette: PAIRED_DARK_PALETTES['harvest'] } },
  { id: 'pumpkin-spice', name: 'Pumpkin Spice', group: 'Firelight', light: { id: 'pumpkin-spice', standIn: false }, dark: { id: 'canyon', standIn: false, palette: PAIRED_DARK_PALETTES['pumpkin-spice'] } },
  { id: 'amber-forest', name: 'Amber Forest', group: 'Firelight', light: { id: 'amber-forest', standIn: false }, dark: { id: 'gruvbox-dark', standIn: false, palette: PAIRED_DARK_PALETTES['amber-forest'] } },
  { id: 'sunset-beach', name: 'Sunset Beach', group: 'Firelight', light: { id: 'sunset-beach', standIn: false }, dark: { id: 'canyon', standIn: false, palette: PAIRED_DARK_PALETTES['sunset-beach'] } },
  { id: 'aurora', name: 'Aurora', group: 'Sky', light: { id: 'seaglass', standIn: false }, dark: { id: 'aurora', standIn: false } },
  { id: 'horizon', name: 'Horizon', group: 'Sky', light: { id: 'bluebell', standIn: false }, dark: { id: 'moonrise', standIn: false } },
  { id: 'frost', name: 'Frost', group: 'Sky', light: { id: 'frost', standIn: false }, dark: { id: 'polar-night', standIn: false } },
  { id: 'evergreen', name: 'Evergreen', group: 'Sky', light: { id: 'evergreen', standIn: false }, dark: { id: 'northern-lights', standIn: false } },
  { id: 'lagoon', name: 'Lagoon', group: 'Water', light: { id: 'ocean-breeze', standIn: false }, dark: { id: 'midnight-swim', standIn: false } },
  { id: 'tide-pool', name: 'Tide Pool', group: 'Water', light: { id: 'tide-pool', standIn: false }, dark: { id: 'deep-sea', standIn: false } },
  { id: 'pacific', name: 'Pacific', group: 'Water', light: { id: 'pacific', standIn: false }, dark: { id: 'abyssal', standIn: false } },
  { id: 'coral-reef', name: 'Coral Reef', group: 'Water', light: { id: 'coral-reef', standIn: false }, dark: { id: 'neon-tokyo', standIn: false, palette: PAIRED_DARK_PALETTES['coral-reef'] } },
  { id: 'graphite', name: 'Graphite', group: 'Workspace',
    // Cupertino's blue is pulled toward Redmond's so the two sides read as one theme.
    light: { id: 'cupertino', standIn: false, colorOverrides: { accent: '#0067ad', link: '#0067ad', emphasis: '#00497d' } }, dark: { id: 'redmond', standIn: false } },
  { id: 'seattle', name: 'Seattle', group: 'Workspace', light: PAIRED_LIGHT_SIDES.seattle, dark: { id: 'seattle', standIn: false } },
  { id: 'mountain-view', name: 'Mountain View', group: 'Workspace', light: { id: 'mountain-view', standIn: false }, dark: { id: 'electric', standIn: false, palette: PAIRED_DARK_PALETTES['mountain-view'] } },
  { id: 'ai-lab', name: 'AI Lab', group: 'Workspace', light: { id: 'ai-lab', standIn: false }, dark: { id: 'canyon', standIn: false, palette: PAIRED_DARK_PALETTES['ai-lab'] } },
  { id: 'retrowave', name: 'Retrowave', group: 'Neon',
    // Vaporwave's pink and second color lean toward Synthwave's magenta and mint.
    light: { id: 'vaporwave', standIn: false, colorOverrides: { accent: '#a82d84', accent2: '#0a6b57', link: '#0a6b57' } }, dark: { id: 'synthwave', standIn: false } },
  { id: 'electric', name: 'Electric', group: 'Neon', light: { id: 'mountain-view', standIn: true }, dark: { id: 'electric', standIn: false } },
  { id: 'neon-tokyo', name: 'Neon Tokyo', group: 'Neon', light: { id: 'coral-reef', standIn: true }, dark: { id: 'neon-tokyo', standIn: false } },
  { id: 'cyberpunk', name: 'Cyberpunk', group: 'Neon', light: { id: 'tropical', standIn: true }, dark: { id: 'cyberpunk', standIn: false } },
  { id: 'neon-cyberpunk', name: 'Neon Cyberpunk', group: 'Neon', light: { id: 'tropical', standIn: true }, dark: { id: 'neon-cyberpunk', standIn: false } },
];

const pairsById = new Map(THEME_PAIRS.map((pair) => [pair.id, pair]));
const originalSides = new Map<string, { pairId: string; side: ThemeSide }>();
for (const pair of THEME_PAIRS) {
  for (const side of ['light', 'dark'] as const) {
    const reference = pair[side];
    if (!reference.standIn && !reference.palette) originalSides.set(reference.id, { pairId: pair.id, side });
  }
}

export function getThemePair(id: string): ThemePair | undefined {
  return pairsById.get(id);
}

export function originalThemePair(id: string) {
  return originalSides.get(resolveThemeReplacement(id));
}

export function resolveThemeSide(pairId: string, side: ThemeSide): PairSide | undefined {
  return getThemePair(pairId)?.[side];
}

const resolvedSides = new WeakMap<PairSide, WeakMap<ThemeDefinition, ThemeDefinition>>();
const authoredPalettes = new WeakSet<ThemeDefinition>();

/** In-process presentation metadata for a resolved side. The effective ID stays legacy-safe. */
export function isAuthoredPairPalette(theme: ThemeDefinition): boolean {
  return authoredPalettes.has(theme);
}

export function themeSidePalette(reference: PairSide, source: ThemeDefinition): ThemeDefinition {
  if (!reference.palette && !reference.colorOverrides) return source;
  let bySource = resolvedSides.get(reference);
  if (!bySource) {
    bySource = new WeakMap();
    resolvedSides.set(reference, bySource);
  }
  const cached = bySource.get(source);
  if (cached) return cached;
  const theme = reference.palette ? { ...reference.palette, id: source.id } : source;
  const resolved = reference.colorOverrides ? { ...theme, colors: { ...theme.colors, ...reference.colorOverrides } } : theme;
  bySource.set(source, resolved);
  if (reference.palette) authoredPalettes.add(resolved);
  return resolved;
}

/** Resolve the side only when the host's selected ID still matches its fallback. */
export function selectedThemeSide(themeId: string, paired?: PairedAppearance): PairSide | undefined {
  const reference = paired?.pairId ? resolveThemeSide(paired.pairId, paired.side) : undefined;
  return reference?.id === themeId ? reference : undefined;
}

export function themePairStandIn(pair: ThemePair): { side: ThemeSide; id: BuiltinThemeId } | undefined {
  if (pair.light.standIn) return { side: 'light', id: pair.light.id };
  if (pair.dark.standIn) return { side: 'dark', id: pair.dark.id };
  return undefined;
}

export function appearanceSide(appearance: ThemeAppearance, systemDark: boolean): ThemeSide {
  return appearance === 'system' ? (systemDark ? 'dark' : 'light') : appearance;
}

export interface PairedAppearance {
  pairId?: string;
  appearance: ThemeAppearance;
  side: ThemeSide;
}

export type ThemeSelectionChange =
  | { themeId: string }
  | { pairedThemes: boolean }
  | { pairId: string }
  | { appearance: ThemeAppearance };

export function resolveCanvasThemeId(id: string, side?: ThemeSide): string {
  const original = originalThemePair(id);
  return (side && original ? resolveThemeSide(original.pairId, side)?.id : undefined) ?? resolveThemeReplacement(id);
}

/** Store a real original in Canvas so older clients can render it too. */
export function canvasPairSelection(pair: ThemePair, side: ThemeSide): BuiltinThemeId {
  const reference = pair[side];
  return (reference.standIn || reference.palette ? pair[side === 'dark' ? 'light' : 'dark'] : reference).id;
}
