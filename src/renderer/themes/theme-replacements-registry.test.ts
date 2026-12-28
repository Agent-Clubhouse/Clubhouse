import { afterEach, describe, expect, it } from 'vitest';
import type { ThemeDefinition } from '../../shared/types';
import { THEME_REPLACEMENTS } from '../../shared/theme-replacements';
import { BUILTIN_THEMES, getAllThemeIds, getTheme, registerTheme, unregisterTheme } from '.';
import { groupThemes } from '../features/settings/theme-picker';

const copy = (id: string, name: string): ThemeDefinition => ({ ...BUILTIN_THEMES.nord, id, name, collection: undefined });
const registered: string[] = [];
const add = (id: string, name = id) => { registered.push(id); registerTheme(copy(id, name)); };
const groups = () => groupThemes(getAllThemeIds().map((id) => getTheme(id)!), { query: '', kind: 'all', pluginName: () => undefined });

describe('registry with the official packs installed (#2755)', () => {
  afterEach(() => { for (const id of registered.splice(0)) unregisterTheme(id); });

  it('lists the same themes and sections with all seven packs on as with them off', () => {
    const before = getAllThemeIds();
    const packIds = Object.keys(THEME_REPLACEMENTS).filter((id) => id.startsWith('plugin:'));
    // What listed before: 56 built-ins and 35 pack copies, in 9 sections and 7 more.
    expect(before).toHaveLength(56);
    expect(packIds).toHaveLength(35);
    expect(new Set(packIds.map((id) => id.split(':')[1])).size).toBe(7);
    for (const id of packIds) add(id);
    expect(getAllThemeIds()).toEqual(before);
    expect(groups()).toHaveLength(9);
  });

  it('gives the built-in for an old id, with the pack on, off or removed', () => {
    expect(getTheme('plugin:fall-themes:maple')).toBe(BUILTIN_THEMES.maple);
    add('plugin:neon-themes:cyberpunk');
    expect(getTheme('plugin:neon-themes:cyberpunk')).toBe(BUILTIN_THEMES['neon-cyberpunk']);
    unregisterTheme('plugin:neon-themes:cyberpunk');
    expect(getTheme('plugin:neon-themes:cyberpunk')).toBe(BUILTIN_THEMES['neon-cyberpunk']);
  });

  it('keeps a pack addition in its collection, and a third-party lookalike in its own group', () => {
    add('plugin:fall-themes:new-leaf', 'New Leaf');
    add('plugin:acme:maple', 'Maple');
    const all = groups();
    expect(all.filter((g) => g.label === 'Fall')).toHaveLength(1);
    expect(all.find((g) => g.label === 'Fall')!.themes.map((t) => t.name)).toContain('New Leaf');
    expect(all.find((g) => g.key === 'plugin:acme')!.themes.map((t) => t.id)).toEqual(['plugin:acme:maple']);
  });
});
