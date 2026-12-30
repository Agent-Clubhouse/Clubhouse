/**
 * The theme picker with the real 56 built-ins plus plugin themes (#2754),
 * and a larger set, so the design isn't tuned to one count.
 */
import { act, fireEvent, render, screen, within, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DisplaySettingsView } from './DisplaySettingsView';
import { useThemeStore } from '../../stores/themeStore';
import { usePluginStore } from '../../plugins/plugin-store';
import { BUILTIN_THEMES, registerTheme, unregisterTheme } from '../../themes';
import { contrastRatio } from '../../../shared/theme-colors';
import type { ThemeDefinition, ThemeId } from '../../../shared/types';

const setTheme = vi.fn();
const builtinIds = Object.keys(BUILTIN_THEMES) as ThemeId[];
const registered: string[] = [];

function addPluginTheme(pluginId: string, id: string, name: string, type: 'dark' | 'light'): ThemeId {
  const base = BUILTIN_THEMES[type === 'dark' ? 'nord' : 'catppuccin-latte'];
  const theme: ThemeDefinition = { ...base, id: `plugin:${pluginId}:${id}`, name, collection: undefined };
  registerTheme(theme);
  registered.push(theme.id);
  return theme.id;
}

async function show(ids: ThemeId[], current: ThemeId = 'catppuccin-mocha') {
  useThemeStore.setState({ themeId: current, availableThemeIds: ids, setTheme, experimentalGradients: true });
  return await renderSettled(<DisplaySettingsView />);
}

const cards = () => screen.getAllByRole('button', { pressed: false }).concat(screen.queryAllByRole('button', { pressed: true }))
  .filter((b) => b.dataset.testid?.startsWith('theme-card-'));
const search = () => screen.getByRole('searchbox', { name: 'Search themes' });

describe('theme picker with 56 built-ins and plugin themes (#2754)', () => {
  let pluginIds: ThemeId[];

  beforeEach(() => {
    setTheme.mockReset();
    usePluginStore.setState({
      plugins: {
        'acme-pack': { manifest: { id: 'acme-pack', name: 'Acme Themes' } },
        'beta-pack': { manifest: { id: 'beta-pack', name: 'Beta Colors' } },
      } as never,
    });
    pluginIds = [
      addPluginTheme('acme-pack', 'dusk', 'Dusk', 'dark'),
      addPluginTheme('acme-pack', 'dawn', 'Dawn', 'light'),
      addPluginTheme('acme-pack', 'ember', 'Ember', 'dark'),
      addPluginTheme('beta-pack', 'birch', 'Birch', 'light'),
      addPluginTheme('beta-pack', 'slate', 'Slate', 'dark'),
    ];
  });

  it('shows one mood card per pair, labels stand-ins and searches original names', async () => {
    const originalChange = useThemeStore.getState().changeSelection;
    const changeSelection = vi.fn(async () => {});
    const previous = useThemeStore.getState().paired;
    useThemeStore.setState({ paired: { pairId: 'golden-hour', appearance: 'dark', side: 'dark' }, changeSelection });
    try {
      await show([...builtinIds, ...pluginIds], 'seattle');
      expect(cards()).toHaveLength(39 + pluginIds.length);
      const goldenHour = screen.getByTestId('theme-card-pair:golden-hour');
      expect(goldenHour).not.toHaveTextContent('stand-in');
      expect(screen.getByTestId('theme-card-pair:terminal')).not.toHaveTextContent('stand-in');
      expect(screen.getByTestId('theme-card-pair:seattle')).not.toHaveTextContent('stand-in');
      expect(screen.getByTestId('theme-card-pair:electric')).toHaveTextContent('Light uses Mountain View as a stand-in');
      expect(goldenHour).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('theme-card-pair:daffodil')).toHaveAttribute('aria-pressed', 'false');
      fireEvent.change(search(), { target: { value: 'Polar Night' } });
      expect(cards()).toEqual([screen.getByTestId('theme-card-pair:frost')]);
      const user = userEvent.setup();
      await user.click(search());
      await user.tab();
      expect(screen.getByRole('combobox', { name: 'Appearance' })).toHaveFocus();
      await user.tab();
      expect(screen.getByRole('button', { name: 'Show all themes' })).toHaveFocus();
      await user.tab();
      expect(cards()[0]).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(changeSelection).toHaveBeenCalledWith({ pairId: 'frost' });
      fireEvent.change(search(), { target: { value: 'Seattle' } });
      expect(cards()).toEqual([screen.getByTestId('theme-card-pair:seattle')]);
      fireEvent.change(screen.getByRole('combobox', { name: 'Appearance' }), { target: { value: 'system' } });
      expect(changeSelection).toHaveBeenCalledWith({ appearance: 'system' });
    } finally {
      cleanup();
      useThemeStore.setState({ paired: previous, changeSelection: originalChange });
    }
  });

  it('marks the concrete card when the saved pair is unavailable', async () => {
    useThemeStore.setState({ paired: { appearance: 'dark', side: 'dark' } });
    try {
      await show(builtinIds, 'polar-night');
      expect(screen.getByTestId('theme-card-polar-night')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('theme-card-pair:frost')).toHaveAttribute('aria-pressed', 'false');
      expect(screen.getByTestId('current-theme')).toHaveTextContent('Using Polar Night');
      expect(screen.getByTestId('current-theme')).not.toHaveTextContent('hidden');
    } finally {
      cleanup();
      useThemeStore.setState({ paired: undefined });
    }
  });

  afterEach(() => {

    cleanup();
    for (const id of registered.splice(0)) unregisterTheme(id);
    usePluginStore.setState({ plugins: {} });
  });

  it('shows every built-in and plugin theme, grouped by where it comes from', async () => {
    await show([...builtinIds, ...pluginIds]);
    expect(cards()).toHaveLength(61);
    const headings = within(screen.getByTestId('theme-picker')).getAllByRole('heading', { level: 4 }).map((h) => h.textContent);
    expect(headings).toEqual(['Clubhouse', 'Gradients', 'Fall', 'Winter', 'Spring', 'Summer', 'Ocean', 'Tech Modern', 'Neon', 'Acme', 'Beta Colors']);
    // Every group is a named region, Tech Modern's space included.
    for (const name of ['Clubhouse', 'Tech Modern', 'Acme']) expect(screen.getByRole('region', { name })).toBeInTheDocument();
    const gradients = screen.getByRole('region', { name: 'Gradients' });
    expect(within(gradients).getAllByRole('button').map((b) => b.textContent)).toEqual(['Aurora', 'Canyon', 'Nightbloom', 'Orchid Dusk', 'Mulberry', 'Moonrise', 'Seaglass', 'Daybreak', 'Peony', 'Sweet Pea', 'Mist', 'Bluebell']);
    const winter = screen.getByRole('region', { name: 'Winter' });
    expect(within(winter).getAllByRole('button').map((b) => b.textContent)).toEqual(['Frost', 'Evergreen', 'Northern Lights', 'Snowfall', 'Polar Night']);
  });

  it('finds a theme by name, collection or plugin, and says what is current', async () => {
    await show([...builtinIds, ...pluginIds], 'frost');
    expect(screen.getByTestId('current-theme')).toHaveTextContent('Using Frost, from Winter.');
    await act(async () => { fireEvent.change(search(), { target: { value: 'acme' } }); });
    expect(cards().map((c) => c.textContent)).toEqual(['Dusk', 'Dawn', 'Ember']);
    expect(screen.getByRole('status')).toHaveTextContent('3 themes');
    await act(async () => { fireEvent.change(search(), { target: { value: 'polar' } }); });
    expect(cards().map((c) => c.textContent)).toEqual(['Polar Night']);
  });

  it('filters to light or dark themes', async () => {
    await show([...builtinIds, ...pluginIds]);
    await act(async () => { fireEvent.change(screen.getByRole('combobox', { name: 'Show' }), { target: { value: 'light' } }); });
    const shown = cards().map((c) => c.dataset.testid!.replace('theme-card-', ''));
    expect(shown.length).toBeGreaterThan(0);
    for (const id of shown) {
      const theme = (BUILTIN_THEMES as Record<string, ThemeDefinition>)[id];
      if (theme) expect(theme.type).toBe('light');
    }
    expect(shown).toContain('plugin:beta-pack:birch');
    expect(shown).not.toContain('plugin:beta-pack:slate');
  });

  it('keeps the current theme findable when the search hides it, and clears back to everything', async () => {
    await show([...builtinIds, ...pluginIds], 'nord');
    await act(async () => { fireEvent.change(search(), { target: { value: 'frost' } }); });
    expect(screen.getByTestId('current-theme')).toHaveTextContent("It's hidden by the search or filter.");
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Show all themes' })); });
    expect(search()).toHaveValue('');
    expect(search()).toHaveFocus();
    expect(cards()).toHaveLength(61);
    expect(screen.getByTestId('theme-card-nord')).toHaveAttribute('aria-pressed', 'true');
  });

  it('says when nothing matches, and clears search and filter together', async () => {
    await show([...builtinIds, ...pluginIds]);
    await act(async () => { fireEvent.change(screen.getByRole('combobox', { name: 'Show' }), { target: { value: 'light' } }); });
    await act(async () => { fireEvent.change(search(), { target: { value: 'synthwave' } }); });
    expect(screen.getByTestId('theme-picker-empty')).toHaveTextContent('No themes match "synthwave" among light themes.');
    expect(screen.getByRole('status')).toHaveTextContent('No themes match');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Clear search and filter' })); });
    expect(search()).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('');
    expect(screen.getByRole('combobox', { name: 'Show' })).toHaveValue('all');
    expect(cards()).toHaveLength(61);
  });

  it('picks with the keyboard: search, then filter, then the cards in order', async () => {
    const user = userEvent.setup();
    await show([...builtinIds, ...pluginIds]);
    await user.click(search());
    await user.keyboard('maple');
    await user.tab();
    expect(screen.getByRole('combobox', { name: 'Show' })).toHaveFocus();
    // The current theme (Mocha) is hidden by the search, so its way back comes next.
    await user.tab();
    expect(screen.getByRole('button', { name: 'Show all themes' })).toHaveFocus();
    await user.tab();
    expect(screen.getByTestId('theme-card-maple')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(setTheme).toHaveBeenCalledWith('maple');
  });

  it('says when the saved theme is not installed, and marks the theme that is showing', async () => {
    await act(async () => { useThemeStore.setState({ theme: BUILTIN_THEMES['catppuccin-mocha'] }); });
    await show([...builtinIds, ...pluginIds], 'plugin:gone-pack:old');
    expect(screen.getByTestId('current-theme')).toHaveTextContent("Your saved theme isn't installed, so Catppuccin Mocha is showing. Pick a theme below.");
    expect(screen.getByTestId('theme-card-catppuccin-mocha')).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps the selection it is given when filters change', async () => {
    await show([...builtinIds, ...pluginIds], 'electric');
    await act(async () => { fireEvent.change(screen.getByRole('combobox', { name: 'Show' }), { target: { value: 'dark' } }); });
    expect(screen.getByTestId('theme-card-electric')).toHaveAttribute('aria-pressed', 'true');
    expect(setTheme).not.toHaveBeenCalled();
  });

  // jsdom applies no stylesheet, so this pins the classes and the colors behind them; real hover is checked in the app.
  it.each(['catppuccin-mocha', 'bluebell', 'sweet-pea'] as const)('marks selection, hover and focus apart on the cards with %s current', async (current) => {
    await show([...builtinIds, ...pluginIds], current);
    const selected = screen.getByTestId(`theme-card-${current}`);
    expect(selected).toHaveAttribute('aria-pressed', 'true');
    expect(selected).toHaveClass('border-ctp-accent', 'focus-ring');
    expect(selected.className).not.toMatch(/hover:border-/);
    for (const card of cards().filter((c) => c !== selected)) {
      expect(card).toHaveAttribute('aria-pressed', 'false');
      expect(card).toHaveClass('border-surface-1', 'hover:border-ctp-subtext0', 'focus-ring');
      expect(card).not.toHaveClass('border-ctp-accent');
    }
    // The hover border stands out from the idle one and from the page under the cards.
    const { colors } = BUILTIN_THEMES[current];
    for (const bg of [colors.surface1, colors.base, colors.mantle]) expect(contrastRatio(colors.subtext0, bg)).toBeGreaterThanOrEqual(3);
  });

  it('handles a larger set the same way (72 themes)', async () => {
    const extra: ThemeId[] = [];
    for (let i = 0; i < 11; i++) extra.push(addPluginTheme('beta-pack', `extra-${i}`, `Extra ${i}`, i % 2 ? 'light' : 'dark'));
    await show([...builtinIds, ...pluginIds, ...extra]);
    expect(cards()).toHaveLength(72);
    act(() => { fireEvent.change(search(), { target: { value: 'extra 1' } }); });
    expect(cards().map((c) => c.textContent)).toEqual(['Extra 1', 'Extra 10']);
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}
