import { describe, expect, it } from 'vitest';
import { BUILTIN_THEMES } from '../../themes';
import type { ThemeDefinition } from '../../../shared/types';
import { groupThemePairs, groupThemes, pluginIdOf, themeSource } from './theme-picker';

const builtins = Object.values(BUILTIN_THEMES);
const plugin = (pluginId: string, id: string, name: string, type: 'dark' | 'light'): ThemeDefinition =>
  ({ ...BUILTIN_THEMES[type === 'dark' ? 'nord' : 'catppuccin-latte'], id: `plugin:${pluginId}:${id}`, name, collection: undefined });
const pluginThemes = [
  plugin('acme-pack', 'dusk', 'Dusk', 'dark'),
  plugin('acme-pack', 'dawn', 'Dawn', 'light'),
  plugin('zeta-pack', 'zinc', 'Zinc', 'dark'),
  plugin('beta-pack', 'birch', 'Birch', 'light'),
  plugin('unnamed-pack', 'plain', 'Plain', 'dark'),
];
const names: Record<string, string> = { 'acme-pack': 'Acme Themes', 'zeta-pack': 'Zeta', 'beta-pack': 'Beta Colors' };
const pluginName = (id: string) => names[id];
const all = [...builtins, ...pluginThemes];

describe('theme picker grouping (#2754)', () => {
  it('reads the plugin id of a plugin theme only', () => {
    expect(pluginIdOf('plugin:acme-pack:dusk')).toBe('acme-pack');
    expect(pluginIdOf('frost')).toBeNull();
    expect(pluginIdOf('plugin:')).toBeNull();
  });

  it('groups the originals, then the eight collections, then plugins by name, with no theme lost', () => {
    const groups = groupThemes(all, { query: '', kind: 'all', pluginName });
    expect(groups.map((g) => g.label)).toEqual([
      'Clubhouse', 'Gradients', 'Fall', 'Winter', 'Spring', 'Summer', 'Ocean', 'Tech Modern', 'Neon',
      'Acme', 'Beta Colors', 'unnamed-pack', 'Zeta',
    ]);
    expect(groups[0].themes).toHaveLength(9);
    expect(groups.flatMap((g) => g.themes)).toHaveLength(61);
    expect(themeSource(pluginThemes[4], pluginName).label).toBe('unnamed-pack');
  });

  it('matches every word against the name, the group and the type', () => {
    const ids = (query: string) => groupThemes(all, { query, kind: 'all', pluginName }).flatMap((g) => g.themes.map((t) => t.id));
    expect(ids('frost')).toEqual(['frost']);
    // A word matches inside names too: "light" also finds Northern Lights. The Light filter is exact.
    expect(ids('winter light')).toEqual(['frost', 'evergreen', 'northern-lights', 'snowfall']);
    expect(groupThemes(all, { query: 'winter', kind: 'light', pluginName }).flatMap((g) => g.themes.map((t) => t.id))).toEqual(['frost', 'evergreen', 'snowfall']);
    expect(ids('ACME')).toEqual(['plugin:acme-pack:dusk', 'plugin:acme-pack:dawn']);
    expect(ids('cyberpunk')).toEqual(['cyberpunk', 'neon-cyberpunk']);
    expect(ids('no such theme')).toEqual([]);
  });

  it('filters by light or dark, and a theme with no type counts as dark', () => {
    const light = groupThemes(all, { query: '', kind: 'light', pluginName }).flatMap((g) => g.themes);
    expect(light.every((t) => t.type === 'light')).toBe(true);
    const typeless = { ...pluginThemes[0], id: 'plugin:x:y', type: undefined } as unknown as ThemeDefinition;
    expect(groupThemes([typeless], { query: '', kind: 'dark', pluginName }).flatMap((g) => g.themes)).toEqual([typeless]);
  });
});

describe('one section for each collection (#2755)', () => {
  const themes = [
    ...builtins,
    plugin('fall-themes', 'new-leaf', 'New Leaf', 'light'),
    plugin('their-fall', 'maple', 'Maple', 'dark'),
    plugin('solo-pack', 'one', 'One', 'dark'),
  ];
  const packNames: Record<string, string> = { 'fall-themes': 'Fall Themes', 'their-fall': 'Fall Themes', 'solo-pack': 'Solo Themes' };
  const options = { query: '', kind: 'all' as const, pluginName: (id: string) => packNames[id] };
  const labels = (query: string, kind: 'all' | 'dark' | 'light' = 'all') => groupThemes(themes, { ...options, query, kind }).map((g) => g.label);

  it('puts an official pack addition in its collection', () => {
    const fall = groupThemes(themes, options).filter((g) => g.key === 'collection:Fall');
    expect(fall).toHaveLength(1);
    expect(fall[0].themes.map((t) => t.name)).toContain('New Leaf');
  });

  it('drops a trailing "Themes" unless another section has that name', () => {
    expect(labels('').slice(-2)).toEqual(['Fall Themes', 'Solo']);
  });

  it('keeps each name and place while searching and filtering', () => {
    expect(labels('maple')).toEqual(['Fall', 'Fall Themes']);
    expect(labels('fall themes')).toEqual(['Fall', 'Fall Themes']);
    expect(labels('  FALL   Themes ')).toEqual(['Fall', 'Fall Themes']);
    expect(labels('solo themes', 'dark')).toEqual(['Solo']);
    expect(labels('new leaf')).toEqual(['Fall']);
    expect(labels('fall themes', 'light')).toEqual(['Fall']);
    expect(labels('fall themes', 'dark')).toEqual(['Fall', 'Fall Themes']);
    expect(labels('neon themes')).toEqual(['Neon']);
  });

  it.each([
    ['fall themes', 'Fall'],
    ['winter themes', 'Winter'],
    ['spring themes', 'Spring'],
    ['summer themes', 'Summer'],
    ['ocean themes', 'Ocean'],
    ['tech modern', 'Tech Modern'],
    ['neon themes', 'Neon'],
  ])('finds exactly its section for the old pack group "%s"', (query, collection) => {
    for (const kind of ['all', 'dark', 'light'] as const) {
      const found = groupThemes(builtins, { ...options, query, kind }).flatMap((g) => g.themes.map((t) => t.id));
      expect(found).toEqual(builtins.filter((t) => t.collection === collection && (kind === 'all' || t.type === kind)).map((t) => t.id));
    }
  });

  it('matches part of a word only against real names, groups and types', () => {
    const ids = (query: string, kind: 'all' | 'dark' | 'light' = 'all') =>
      groupThemes(themes, { ...options, query, kind }).flatMap((g) => g.themes.map((t) => t.id));
    for (const [query, found] of [['me', 'sunset-beach'], ['the', 'northern-lights'], ['em', 'twilight-ember']]) {
      expect(ids(query)).toContain(found);
      expect(ids(query)).not.toContain('nord');
    }
    // A plugin's real name still matches in part: "Solo Themes" and "Fall Themes".
    expect(ids('them')).toEqual(expect.arrayContaining(['plugin:solo-pack:one', 'plugin:their-fall:maple']));
    expect(ids('them')).not.toContain('nord');
    expect(ids('me', 'light')).toContain('sunset-beach');
    expect(ids('me', 'dark')).not.toContain('sunset-beach');
    expect(ids('em', 'light')).not.toContain('twilight-ember');
    expect(ids('the', 'light')).not.toContain('northern-lights');
  });

  it('takes the whole word "themes" as matching every theme', () => {
    const ids = (query: string) => groupThemes(builtins, { ...options, query }).flatMap((g) => g.themes.map((t) => t.id));
    expect(ids('themes')).toEqual(builtins.map((t) => t.id));
    expect(ids('nord themes')).toEqual(['nord']);
    expect(ids('nord theme')).toEqual([]);
  });

  it('still matches inside names for any other search', () => {
    const ids = (query: string) => groupThemes(builtins, { ...options, query }).flatMap((g) => g.themes.map((t) => t.id));
    expect(ids('fall')).toContain('snowfall');
    expect(ids('winter light')).toContain('northern-lights');
  });
});

it('searches original and authored pair names without borrowing the fallback name', () => {
  const find = (query: string) => groupThemePairs(all, query, 'dark').flatMap((group) => group.themes);
  expect(find('polar night').map(({ id }) => id)).toContain('pair:frost');
  expect(find('alucard').map(({ id }) => id)).toEqual(['pair:dracula']);
  expect(find('tokyo night day').map(({ id }) => id)).toEqual(['pair:tokyo-night']);
  expect(find('spring meadow').map(({ id }) => id)).toEqual(['pair:spring-meadow']);
  expect(find('golden hour')).toEqual([expect.objectContaining({
    id: 'pair:golden-hour',
    colors: expect.objectContaining({ base: '#172039' }),
  })]);
  expect(find('seattle').map(({ id }) => id)).toEqual(['pair:seattle']);
});
