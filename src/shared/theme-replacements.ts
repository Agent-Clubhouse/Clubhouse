/**
 * Old theme ids and the ids that replace them (#2755).
 *
 * The seven Workshop theme packs are built in (#2753), so a pack's copy of a
 * theme is not listed twice and a choice that names it moves to the built-in.
 * Removing or renaming a shipped theme takes an entry here, from the old id to
 * the new one. Ids match exactly: never by name or by prefix.
 */
import { BUILTIN_THEME_IDS } from './types';

/** The built-in collection each official Workshop theme pack became. */
export const OFFICIAL_PACK_COLLECTIONS: Readonly<Record<string, string>> = {
  'fall-themes': 'Fall',
  'winter-themes': 'Winter',
  'spring-themes': 'Spring',
  'summer-themes': 'Summer',
  'ocean-themes': 'Ocean',
  'tech-modern': 'Tech Modern',
  'neon-themes': 'Neon',
};

/** The themes each pack shipped with (Workshop 1.0.0 and 1.1.0-beta.1). */
const PACK_THEME_IDS: Readonly<Record<string, readonly string[]>> = {
  'fall-themes': ['maple', 'harvest', 'pumpkin-spice', 'amber-forest', 'twilight-ember'],
  'winter-themes': ['frost', 'evergreen', 'northern-lights', 'snowfall', 'polar-night'],
  'spring-themes': ['cherry-blossom', 'spring-meadow', 'wisteria', 'daffodil', 'moonlit-garden'],
  'summer-themes': ['sunset-beach', 'ocean-breeze', 'tropical', 'golden-hour', 'midnight-swim'],
  'ocean-themes': ['coral-reef', 'tide-pool', 'pacific', 'deep-sea', 'abyssal'],
  'tech-modern': ['redmond', 'mountain-view', 'cupertino', 'ai-lab', 'seattle'],
  'neon-themes': ['cyberpunk', 'synthwave', 'neon-tokyo', 'electric', 'vaporwave'],
};

/**
 * Built-ins renamed or removed since they shipped, one line each:
 * `'old-id': 'new-id',`. Pack aliases follow through them.
 */
const BUILTIN_REPLACEMENTS: Readonly<Record<string, string>> = {
};

export const THEME_REPLACEMENTS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.entries(PACK_THEME_IDS).flatMap(([pack, ids]) => ids.map((id) => [
    `plugin:${pack}:${id}`,
    // The pack's Cyberpunk is not the original built-in Cyberpunk.
    pack === 'neon-themes' && id === 'cyberpunk' ? 'neon-cyberpunk' : id,
  ]))),
  ...BUILTIN_REPLACEMENTS,
};

const has = (record: object, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);

const isBuiltin = (id: string): boolean => (BUILTIN_THEME_IDS as readonly string[]).includes(id);

/**
 * The id to use for `id`: the end of its chain of replacements, when that theme
 * exists. Otherwise (no entry, a cycle, a bad entry, a missing target) `id`
 * itself, so a choice is never moved to something that isn't there.
 */
export function resolveThemeReplacement(
  id: string,
  table: Readonly<Record<string, string>> = THEME_REPLACEMENTS,
  exists: (id: string) => boolean = isBuiltin,
): string {
  const seen = new Set([id]);
  let current = id;
  while (has(table, current)) {
    const next: unknown = table[current];
    if (typeof next !== 'string' || !next || seen.has(next)) return id;
    seen.add(next);
    current = next;
  }
  return current !== id && exists(current) ? current : id;
}

/** Whether `id` has a replacement here, so its own entry should not be listed. */
export function isReplacedThemeId(id: string): boolean {
  return resolveThemeReplacement(id) !== id;
}
