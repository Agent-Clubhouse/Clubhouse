import { describe, expect, it } from 'vitest';
import { BUILTIN_THEMES } from '../renderer/themes';
import { BUILTIN_THEME_IDS } from './types';
import { OFFICIAL_PACK_COLLECTIONS, THEME_REPLACEMENTS, isReplacedThemeId, resolveThemeReplacement } from './theme-replacements';

/**
 * History, written out by hand and never derived from the code under test.
 * Add to these lists; never edit or delete a line. A theme that is removed or
 * renamed stays here, and needs a replacement in THEME_REPLACEMENTS.
 */
const SHIPPED_PACK_THEMES: Record<string, string[]> = {
  'fall-themes': ['maple', 'harvest', 'pumpkin-spice', 'amber-forest', 'twilight-ember'],
  'neon-themes': ['cyberpunk', 'synthwave', 'neon-tokyo', 'electric', 'vaporwave'],
  'ocean-themes': ['coral-reef', 'tide-pool', 'pacific', 'deep-sea', 'abyssal'],
  'spring-themes': ['cherry-blossom', 'spring-meadow', 'wisteria', 'daffodil', 'moonlit-garden'],
  'summer-themes': ['sunset-beach', 'ocean-breeze', 'tropical', 'golden-hour', 'midnight-swim'],
  'tech-modern': ['redmond', 'mountain-view', 'cupertino', 'ai-lab', 'seattle'],
  'winter-themes': ['frost', 'evergreen', 'northern-lights', 'snowfall', 'polar-night'],
};

const SHIPPED_BUILTIN_IDS = [
  'catppuccin-mocha', 'catppuccin-latte', 'solarized-dark', 'terminal', 'nord', 'dracula', 'tokyo-night', 'gruvbox-dark', 'cyberpunk',
  'aurora', 'canyon', 'daybreak', 'mist',
  'nightbloom', 'orchid-dusk', 'mulberry', 'moonrise', 'seaglass', 'peony', 'sweet-pea', 'bluebell',
  'maple', 'harvest', 'pumpkin-spice', 'amber-forest', 'twilight-ember',
  'frost', 'evergreen', 'northern-lights', 'snowfall', 'polar-night',
  'cherry-blossom', 'spring-meadow', 'wisteria', 'daffodil', 'moonlit-garden',
  'sunset-beach', 'ocean-breeze', 'tropical', 'golden-hour', 'midnight-swim',
  'coral-reef', 'tide-pool', 'pacific', 'deep-sea', 'abyssal',
  'redmond', 'mountain-view', 'cupertino', 'ai-lab', 'seattle',
  'neon-cyberpunk', 'synthwave', 'neon-tokyo', 'electric', 'vaporwave',
];

const current = BUILTIN_THEME_IDS as readonly string[];
const oldPackIds = Object.entries(SHIPPED_PACK_THEMES).flatMap(([pack, ids]) => ids.map((id) => `plugin:${pack}:${id}`));

describe('theme replacements (#2755)', () => {
  /** A theme the app can actually show, not only an id in a list. */
  const reachable = (id: string) => Object.prototype.hasOwnProperty.call(BUILTIN_THEMES, id);

  it('points every official pack theme at its built-in', () => {
    expect(oldPackIds).toHaveLength(35);
    for (const id of oldPackIds) {
      const inner = id.split(':')[2];
      expect(THEME_REPLACEMENTS[id], id).toBe(id === 'plugin:neon-themes:cyberpunk' ? 'neon-cyberpunk' : inner);
      expect(isReplacedThemeId(id)).toBe(true);
    }
    // Other lines are built-in renames; there are no other pack aliases.
    expect(Object.keys(THEME_REPLACEMENTS).filter((id) => id.startsWith('plugin:')).sort()).toEqual([...oldPackIds].sort());
    expect(Object.keys(OFFICIAL_PACK_COLLECTIONS).sort()).toEqual(Object.keys(SHIPPED_PACK_THEMES).sort());
  });

  it('ends every replacement chain at a theme that exists', () => {
    for (const id of Object.keys(THEME_REPLACEMENTS)) {
      const final = resolveThemeReplacement(id);
      expect(final, id).not.toBe(id);
      expect(reachable(final), `${id} -> ${final}`).toBe(true);
    }
  });

  it('every theme ever shipped still resolves to one that exists', () => {
    expect(SHIPPED_BUILTIN_IDS).toHaveLength(56);
    for (const id of SHIPPED_BUILTIN_IDS) expect(reachable(resolveThemeReplacement(id)), id).toBe(true);
  });

  it('carries a pack alias on through a later built-in rename', () => {
    const table = { ...THEME_REPLACEMENTS, maple: 'red-maple' };
    const exists = (id: string) => id === 'red-maple';
    expect(resolveThemeReplacement('plugin:fall-themes:maple', table, exists)).toBe('red-maple');
    expect(resolveThemeReplacement('maple', table, exists)).toBe('red-maple');
  });

  it('a new built-in is added to the shipped list here', () => {
    expect(current.filter((id) => !SHIPPED_BUILTIN_IDS.includes(id))).toEqual([]);
  });

  it('keeps the original Cyberpunk and third-party lookalikes', () => {
    for (const id of [
      'cyberpunk', 'maple', 'plugin:acme:maple', 'plugin:fall-themes-extra:maple', 'plugin:fall-themes:maple-2',
      'plugin:fall-themes:Maple', 'plugin:neon-themes:neon-cyberpunk', 'plugin:fall-themes', 'maple ', '',
    ]) expect(resolveThemeReplacement(id), id).toBe(id);
  });

  it('follows chains to the final theme', () => {
    const table = { a: 'b', b: 'c' };
    expect(resolveThemeReplacement('a', table, (id) => id === 'c')).toBe('c');
    expect(resolveThemeReplacement('b', table, (id) => id === 'c')).toBe('c');
  });

  it('keeps the id for a cycle, a self entry, a bad entry or a missing target', () => {
    const yes = () => true;
    expect(resolveThemeReplacement('a', { a: 'b', b: 'a' }, yes)).toBe('a');
    expect(resolveThemeReplacement('a', { a: 'b', b: 'c', c: 'b' }, yes)).toBe('a');
    expect(resolveThemeReplacement('a', { a: 'a' }, yes)).toBe('a');
    expect(resolveThemeReplacement('a', { a: '' }, yes)).toBe('a');
    expect(resolveThemeReplacement('a', { a: 7 } as never, yes)).toBe('a');
    expect(resolveThemeReplacement('a', { a: 'gone' }, () => false)).toBe('a');
  });

  it('is not fooled by object prototype names', () => {
    for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) expect(resolveThemeReplacement(id)).toBe(id);
  });
});
