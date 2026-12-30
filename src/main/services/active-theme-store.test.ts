import { describe, it, expect, beforeEach } from 'vitest';
import { THEMES } from '../../renderer/themes';
import { _reset, getActiveTheme, getActiveThemeDefinition, resolveAnnexTheme, syncActiveTheme, validateActiveThemeSnapshot, type ActiveThemeSnapshot } from './active-theme-store';
import type { ThemeDefinition } from '../../shared/types';
import { completeThemePalette, emphasisSourceForSync } from '../../shared/theme-colors';
import { NEON_CYBERPUNK_THEME } from '../../shared/__fixtures__/neon-cyberpunk-theme';

const mocha = THEMES['catppuccin-mocha'];
const workshop: ActiveThemeSnapshot = {
  id: 'plugin:workshop:forge',
  type: 'dark',
  colors: { ...mocha.colors, base: '#1a1410', accent: '#ff8800' },
  terminal: { ...mocha.terminal, background: '#1a1410' },
  gradients: { accent: 'linear-gradient(90deg, #ff8800, #ffcc00)' },
};

describe('active-theme-store', () => {
  beforeEach(() => _reset());

  it('starts empty', () => {
    expect(getActiveTheme()).toBeNull();
  });

  it('reports a change only when the synced theme differs', () => {
    expect(syncActiveTheme(workshop)).toBe(true);
    expect(syncActiveTheme({ ...workshop })).toBe(false);
    expect(syncActiveTheme({ ...workshop, colors: { ...workshop.colors, accent: '#00ff00' } })).toBe(true);
    expect(getActiveTheme()?.colors.accent).toBe('#00ff00');
  });
});

describe('the pop-out definition (#5635)', () => {
  const definition = { ...workshop, name: 'Forge', hljs: mocha.hljs, fonts: { ui: 'Inter' } } as unknown as ThemeDefinition;
  const withDefinition: ActiveThemeSnapshot = { ...workshop, definition };

  beforeEach(() => _reset());

  it('hands out the definition only for the id it was synced for', () => {
    syncActiveTheme(withDefinition);
    expect(getActiveThemeDefinition(workshop.id)).toBe(definition);
    expect(getActiveThemeDefinition('catppuccin-mocha')).toBeUndefined();
  });

  it('rejects mismatched inner IDs, provisional definitions and built-in IDs', () => {
    syncActiveTheme({ ...withDefinition, definition: { ...definition, id: 'plugin:old:forge' } });
    expect(getActiveThemeDefinition(workshop.id)).toBeUndefined();
    syncActiveTheme({ ...withDefinition, provisional: true });
    expect(getActiveThemeDefinition(workshop.id)).toBeUndefined();
    syncActiveTheme({ ...withDefinition, id: mocha.id, definition: { ...definition, id: mocha.id } });
    expect(getActiveThemeDefinition(mocha.id)).toBeUndefined();
  });

  it('does not use an id-only definition as the registered palette', () => {
    syncActiveTheme({ ...withDefinition, definition: { id: workshop.id } as ThemeDefinition });
    expect(getActiveThemeDefinition(workshop.id)).toBeUndefined();
  });

  it('has none for a synced theme without one, or before anything is synced', () => {
    expect(getActiveThemeDefinition(workshop.id)).toBeUndefined();
    syncActiveTheme(workshop);
    expect(getActiveThemeDefinition(workshop.id)).toBeUndefined();
  });

  it('drops a definition when the next sync for the id has none', () => {
    syncActiveTheme(withDefinition);
    syncActiveTheme(workshop);
    expect(getActiveThemeDefinition(workshop.id)).toBeUndefined();
  });

  it('reports a change when only the definition changes', () => {
    syncActiveTheme(withDefinition);
    expect(syncActiveTheme({ ...withDefinition, definition: { ...definition, fonts: { ui: 'Roboto' } } })).toBe(true);
    expect(syncActiveTheme({ ...withDefinition, definition: { ...definition, fonts: { ui: 'Roboto' } } })).toBe(false);
  });

  it('leaves what Annex sends phones as it was', () => {
    expect(resolveAnnexTheme(workshop.id, withDefinition, THEMES)).toEqual(resolveAnnexTheme(workshop.id, workshop, THEMES));
  });

  it('refuses a definition that is not an object, and accepts none or an object', () => {
    expect(() => validateActiveThemeSnapshot({ ...workshop, definition: 'forge' as never }, 'theme')).toThrow(/definition must be an object/);
    expect(() => validateActiveThemeSnapshot({ ...workshop, definition: [] as never }, 'theme')).toThrow(/definition must be an object/);
    expect(() => validateActiveThemeSnapshot(workshop, 'theme')).not.toThrow();
    expect(() => validateActiveThemeSnapshot(withDefinition, 'theme')).not.toThrow();
  });
});

describe('resolveAnnexTheme', () => {
  it('uses the synced colors, terminal and gradients for the selected plugin theme', () => {
    expect(resolveAnnexTheme(workshop.id, workshop, THEMES)).toEqual({
      colors: workshop.colors,
      terminal: workshop.terminal,
      gradients: workshop.gradients,
    });
  });

  it('falls back to Mocha for a plugin theme the renderer has not synced', () => {
    expect(resolveAnnexTheme(workshop.id, null, THEMES)).toMatchObject({ colors: mocha.colors, terminal: mocha.terminal });
  });

  it('ignores a synced theme that is not the selected one', () => {
    const resolved = resolveAnnexTheme('catppuccin-latte', workshop, THEMES);
    expect(resolved.colors).toEqual(THEMES['catppuccin-latte'].colors);
    expect(resolved.terminal).toEqual(THEMES['catppuccin-latte'].terminal);
  });

  it('derives a missing synced terminal palette from the theme, the rest from the built-in', () => {
    const { terminal: _omit, ...noTerminal } = workshop;
    expect(resolveAnnexTheme(workshop.id, noTerminal, THEMES).terminal).toEqual({
      ...mocha.terminal,
      background: workshop.colors.base,
      cursor: workshop.colors.accent,
      cursorAccent: workshop.colors.base,
      foreground: mocha.colors.text,
      selectionBackground: mocha.colors.surface2,
      selectionForeground: mocha.colors.text,
      red: mocha.colors.error,
      green: mocha.colors.success,
      yellow: mocha.colors.warning,
      blue: mocha.colors.info,
    });
  });

  it('drops unknown and empty gradients', () => {
    expect(resolveAnnexTheme(workshop.id, { ...workshop, gradients: { glow: 'x', surface: '', accent: 'a' } }, THEMES).gradients)
      .toEqual({ accent: 'a' });
  });

  it.each(['#000, #12g', '#000, #fffffg', '#000', '#000, #badhex, #fff'])('uses the solid phone palette for a partial list (%s)', list => {
    const colors = { ...THEMES['catppuccin-latte'].colors, text: '#000', accent: '#000', emphasis: undefined };
    const plugin = { ...workshop, type: 'light', colors };
    const gradients = { ...plugin.gradients, background: `linear-gradient(${list})` };
    const resolved = resolveAnnexTheme(plugin.id, { ...plugin, gradients }, THEMES);
    expect(resolved).toEqual(resolveAnnexTheme(plugin.id, plugin, THEMES));
    expect(resolved.colors.emphasis).toBe('#202020');
  });

  it('uses the active desktop source without sending internal hints to a phone', () => {
    const sparse = { base: '#fff', text: '#111', link: '#116633', surface0: '#9a9a9a' };
    const { colors } = completeThemePalette({ type: 'light', colors: sparse });
    const synced = structuredClone({ id: workshop.id, type: 'light', colors, ...emphasisSourceForSync(colors) });
    const phone = resolveAnnexTheme(workshop.id, synced, THEMES);
    expect(phone.colors.emphasis).toBe('#09361b');
    expect(phone).not.toHaveProperty('emphasisSource');
    expect(phone.colors).not.toHaveProperty('emphasisSource');
    // Old metadata must not replace a newer explicit colour on a reused object.
    synced.colors.emphasis = '#010161';
    expect(resolveAnnexTheme(workshop.id, synced, THEMES).colors.emphasis).toBe('#010161');
  });

  it('uses a solid phone background when a plugin exceeds the gradient budget', () => {
    const background = `linear-gradient(${Array(129).fill('#fff').join(',')})`;
    const synced = { ...workshop, gradients: { ...workshop.gradients, background } };
    expect(resolveAnnexTheme(synced.id, synced, THEMES)).toEqual(resolveAnnexTheme(workshop.id, workshop, THEMES));
  });

  it('omits gradients when the theme defines none', () => {
    expect(resolveAnnexTheme(workshop.id, { ...workshop, gradients: {} }, THEMES)).not.toHaveProperty('gradients');
    expect(resolveAnnexTheme('catppuccin-mocha', null, THEMES).gradients).toEqual(mocha.gradients);
  });
});

describe('plugin pack themes without accent2/overlay* (#2472)', () => {
  const cyberpunk: ActiveThemeSnapshot = {
    id: 'plugin:neon-themes:cyberpunk',
    type: 'dark',
    colors: NEON_CYBERPUNK_THEME.colors,
    terminal: NEON_CYBERPUNK_THEME.terminal,
    gradients: NEON_CYBERPUNK_THEME.gradients,
  };

  it('passes validation', () => {
    expect(() => validateActiveThemeSnapshot(cyberpunk, 'theme')).not.toThrow();
  });

  it.each([
    ['colors with only base, text and accent', { base: '#101820', text: '#e0f0ff', accent: '#ff8800' }],
    ['empty colors', {}],
    ['malformed colors', { base: 'black', text: 3, accent: null }],
  ])('accepts %s', (_label, colors) => {
    expect(() => validateActiveThemeSnapshot({ ...cyberpunk, colors }, 'theme')).not.toThrow();
  });

  it.each([
    ['a missing id', { ...cyberpunk, id: '' }],
    ['colors that are not an object', { ...cyberpunk, colors: 'neon' }],
  ])('refuses a payload with %s', (_label, theme) => {
    expect(() => validateActiveThemeSnapshot(theme as ActiveThemeSnapshot, 'theme')).toThrow();
  });

  it('resolves a theme with only base, text and accent to a full palette', () => {
    const resolved = resolveAnnexTheme(cyberpunk.id, { ...cyberpunk, colors: { base: '#101820', text: '#e0f0ff', accent: '#ff8800' }, terminal: undefined }, THEMES);
    expect(Object.keys(resolved.colors).sort()).toEqual(Object.keys(mocha.colors).sort());
    expect(Object.keys(resolved.terminal).sort()).toEqual(Object.keys(mocha.terminal).sort());
    expect(resolved.colors).toMatchObject({ base: '#101820', text: '#e0f0ff', accent: '#ff8800', accent2: '#ff8800' });
  });

  it.each([
    ['an unknown type', 'sepia'],
    ['a missing type', undefined],
  ])('accepts %s and completes it as dark', (_label, type) => {
    const theme = { id: cyberpunk.id, type, colors: {} } as ActiveThemeSnapshot;
    expect(() => validateActiveThemeSnapshot(theme, 'theme')).not.toThrow();
    const resolved = resolveAnnexTheme(cyberpunk.id, theme, THEMES);
    expect(resolved.colors).toEqual(mocha.colors);
    expect(resolved.terminal).toEqual(mocha.terminal);
  });

  it('sends opaque emphasis to phones even when only a transparent accent has the right RGB', () => {
    const colors = { base: '#fff', text: '#000', accent: '#00000000', surface0: '#777', warning: '#fff' };
    const synced = { id: 'plugin:mono', type: 'light', colors };
    expect(resolveAnnexTheme(synced.id, synced, THEMES).colors).toMatchObject({
      emphasis: '#000000', accent: '#00000000', text: '#000000',
    });
  });

  it('resolves empty light colors to Latte', () => {
    const resolved = resolveAnnexTheme(cyberpunk.id, { id: cyberpunk.id, type: 'light', colors: {} }, THEMES);
    expect(resolved.colors).toEqual(THEMES['catppuccin-latte'].colors);
    expect(resolved.terminal).toEqual(THEMES['catppuccin-latte'].terminal);
  });

  it.each(Object.keys(THEMES))('resolves built-in %s unchanged', (id) => {
    const resolved = resolveAnnexTheme(id, null, THEMES);
    expect(resolved.colors).toBe(THEMES[id].colors);
    expect(resolved.terminal).toBe(THEMES[id].terminal);
  });

  it('resolves with the derived colors', () => {
    expect(resolveAnnexTheme(cyberpunk.id, cyberpunk, THEMES).colors).toEqual({
      ...NEON_CYBERPUNK_THEME.colors,
      accent2: '#ff2090',
      overlay: '#5d5d83',
      overlay0: '#434365',
      overlay1: '#5d5d83',
      emphasis: '#ff3c9e',
    });
  });
});

describe('a missing selection before the renderer syncs (#2755)', () => {
  it('gives a phone Latte for a known light theme, else Mocha', () => {
    const base = (type?: string) => resolveAnnexTheme('plugin:acme:gone', null, THEMES, type).colors.base;
    expect(base('light')).toBe(THEMES['catppuccin-latte'].colors.base);
    expect(base('dark')).toBe(THEMES['catppuccin-mocha'].colors.base);
    expect(base()).toBe(THEMES['catppuccin-mocha'].colors.base);
  });
});
