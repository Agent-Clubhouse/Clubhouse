/**
 * Grouping, search and the light/dark filter for the theme picker (#2754).
 * Pure, so the picker's rules are tested without rendering.
 */
import type { ThemeDefinition } from '../../../shared/types';
import { OFFICIAL_PACK_COLLECTIONS } from '../../../shared/theme-replacements';

import { THEME_MOOD_GROUPS, THEME_PAIRS, resolveThemeSide, themeSidePalette, type PairSide, type ThemeSide } from '../../../shared/theme-pairs';

export type ThemeKindFilter = 'all' | 'dark' | 'light';

export interface ThemeGroup {
  key: string;
  label: string;
  themes: ThemeDefinition[];
}

/** The label for the original built-ins, which have no collection. */
export const ORIGINAL_THEMES_LABEL = 'Clubhouse';

const PLUGIN_PREFIX = 'plugin:';

/** The plugin id of a plugin theme (`plugin:<pluginId>:<themeId>`), else null. */
export function pluginIdOf(themeId: string): string | null {
  if (!themeId.startsWith(PLUGIN_PREFIX)) return null;
  const rest = themeId.slice(PLUGIN_PREFIX.length);
  const end = rest.indexOf(':');
  return end > 0 ? rest.slice(0, end) : null;
}

type PluginName = (pluginId: string) => string | undefined;

/** The collection an official pack's theme belongs to, when it is from one. */
function packCollection(pluginId: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(OFFICIAL_PACK_COLLECTIONS, pluginId) ? OFFICIAL_PACK_COLLECTIONS[pluginId] : undefined;
}

const withoutSuffix = (label: string): string => label.replace(/ Themes$/, '');

/**
 * A plugin group's name: without a trailing " Themes", unless that would read
 * the same as another group. `themes` is every theme, not just the shown ones,
 * so a search never renames a group.
 */
function pluginLabel(pluginId: string, themes: readonly ThemeDefinition[], pluginName: PluginName): string {
  const full = pluginName(pluginId) ?? pluginId;
  const short = withoutSuffix(full);
  const taken = [ORIGINAL_THEMES_LABEL, ...Object.values(OFFICIAL_PACK_COLLECTIONS)];
  for (const theme of themes) {
    const other = pluginIdOf(theme.id);
    if (!other) taken.push(theme.collection ?? ORIGINAL_THEMES_LABEL);
    else if (other !== pluginId && !packCollection(other)) taken.push(withoutSuffix(pluginName(other) ?? other), pluginName(other) ?? other);
  }
  return taken.some((label) => label.toLowerCase() === short.toLowerCase()) ? full : short;
}

/**
 * Where a theme comes from: the originals, a built-in collection, or a plugin,
 * by its name when known. A theme an official pack has added since it was
 * built in joins that pack's collection, so a collection has one section.
 */
export function themeSource(
  theme: ThemeDefinition,
  pluginName: PluginName,
  themes: readonly ThemeDefinition[] = [theme],
): { key: string; label: string } {
  const pluginId = pluginIdOf(theme.id);
  const collection = pluginId ? packCollection(pluginId) : theme.collection;
  if (collection) return { key: `collection:${collection}`, label: collection };
  if (pluginId) return { key: `plugin:${pluginId}`, label: pluginLabel(pluginId, themes, pluginName) };
  return { key: 'original', label: ORIGINAL_THEMES_LABEL };
}

/**
 * The themes that match, in groups. Every word of the query must appear in
 * the theme's name, its group's label (or its plugin's full name), or its type
 * (`light`, `dark`). The whole word "themes" matches every theme. An official pack's old group name, such as
 * "fall themes", is taken as a whole and finds that section. Groups keep the order themes first appear in,
 * which puts the originals and the built-in collections first, and plugin
 * groups follow, by name.
 */
export function groupThemes(
  themes: readonly ThemeDefinition[],
  options: { query: string; kind: ThemeKindFilter; pluginName: PluginName },
): ThemeGroup[] {
  const words = options.query.toLowerCase().split(/\s+/).filter(Boolean);
  const query = words.join(' ');
  // Word by word, "fall themes" would also find Snowfall, in "Winter themes".
  const oldPackGroup = Object.values(OFFICIAL_PACK_COLLECTIONS).find((c) => `${c} themes`.toLowerCase() === query);
  const builtIn: ThemeGroup[] = [];
  const plugins: ThemeGroup[] = [];
  const byKey = new Map<string, ThemeGroup>();
  for (const theme of themes) {
    const source = themeSource(theme, options.pluginName, themes);
    let group = byKey.get(source.key);
    if (!group) {
      group = { key: source.key, label: source.label, themes: [] };
      byKey.set(source.key, group);
      (source.key.startsWith('plugin:') ? plugins : builtIn).push(group);
    }
    if (options.kind !== 'all' && (theme.type ?? 'dark') !== options.kind) continue;
    const pluginId = pluginIdOf(theme.id);
    const fullName = pluginId ? options.pluginName(pluginId) ?? pluginId : '';
    const haystack = `${theme.name} ${source.label} ${fullName} ${theme.type ?? 'dark'}`.toLowerCase();
    const matches = oldPackGroup
      ? source.key === `collection:${oldPackGroup}`
        || [source.label, fullName, theme.name].some((name) => name.toLowerCase().includes(query))
      : words.every((w) => w === 'themes' || haystack.includes(w));
    if (matches) group.themes.push(theme);
  }
  plugins.sort((a, b) => a.label.localeCompare(b.label));
  return [...builtIn, ...plugins].filter((group) => group.themes.length > 0);
}


/** Pair cards have a picker-only identity, independent of their preview palette. */
export function groupThemePairs(themes: readonly ThemeDefinition[], query: string, side: ThemeSide): ThemeGroup[] {
  const byId = new Map(themes.map((theme) => [theme.id, theme]));
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const sideName = ({ standIn, palette, id }: PairSide) => standIn ? undefined : (palette?.name ?? byId.get(id)?.name);
  return THEME_MOOD_GROUPS.map((group) => ({
    key: `mood:${group}`,
    label: group,
    themes: THEME_PAIRS.filter((pair) => pair.group === group).flatMap((pair) => {
      const palette = resolveThemeSide(pair.id, side);
      const theme = palette && byId.get(palette.id);
      const names = [pair.name, group, sideName(pair.light), sideName(pair.dark)].join(' ').toLowerCase();
      return palette && theme && words.every((word) => word === 'themes' || names.includes(word))
        ? [{ ...themeSidePalette(palette, theme), id: `pair:${pair.id}`, name: pair.name }]
        : [];
    }),
  })).filter((group) => group.themes.length > 0);
}
