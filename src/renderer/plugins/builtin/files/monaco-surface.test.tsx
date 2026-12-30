import { act, render, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { resolveThemeSide, themeSidePalette } from '../../../../shared/theme-pairs';
import type { ThemeDefinition } from '../../../../shared/types';
import { useThemeStore } from '../../../stores/themeStore';
import { BUILTIN_THEMES, getTheme, registerTheme, unregisterTheme } from '../../../themes';
import { EDITOR_FONT, useMonacoSurface } from './monaco-surface';
import { generateMonacoTheme, monacoThemeName } from './monaco-theme';

const { editor } = vi.hoisted(() => ({
  editor: { defineTheme: vi.fn(), setTheme: vi.fn() },
}));

vi.mock('monaco-editor', () => ({ editor }));

it('defines the effective paired palette before creation and follows palette changes on the same editor', async () => {
  const previous = useThemeStore.getState();
  const seattle = BUILTIN_THEMES.seattle;
  const golden = themeSidePalette(resolveThemeSide('golden-hour', 'dark')!, seattle);
  const pair = (pairId: string) => ({ pairId, appearance: 'dark' as const, side: 'dark' as const });
  const pluginId = 'plugin:monaco-surface:editor';
  const dispose = vi.fn();
  const updateOptions = vi.fn();
  const create = vi.fn(() => ({ dispose, getRawOptions: () => ({ fontFamily: EDITOR_FONT }), updateOptions }));
  const editorName = 'paired-side-dark-golden-hour';
  function Surface() {
    const { containerRef } = useMonacoSurface({ name: 'Test editor', create });
    return <div ref={containerRef} />;
  }

  useThemeStore.setState({ themeId: 'seattle', theme: golden, paired: pair('golden-hour') });
  const view = render(<Surface />);
  try {
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(create).toHaveBeenCalledWith(expect.anything(), expect.any(HTMLDivElement), editorName);
    const definition = editor.defineTheme.mock.calls.find(([name]) => name === editorName)!;
    expect(definition[1]).toMatchObject({
      colors: { 'editor.background': '#172039' },
      rules: expect.arrayContaining([
        expect.objectContaining({ token: 'comment', foreground: 'b6bed3' }),
        expect.objectContaining({ token: 'string', foreground: 'aed897' }),
      ]),
    });
    const definitionIndex = editor.defineTheme.mock.calls.indexOf(definition);
    expect(editor.defineTheme.mock.invocationCallOrder[definitionIndex]).toBeLessThan(create.mock.invocationCallOrder[0]);
    const stockDefinitions = () => editor.defineTheme.mock.calls.filter(([name]) => name === monacoThemeName('seattle'));
    expect(stockDefinitions().every(([, data]) => data.colors['editor.background'] === seattle.colors.base)).toBe(true);

    const daffodil = themeSidePalette(resolveThemeSide('daffodil', 'dark')!, seattle);
    act(() => useThemeStore.setState({ theme: daffodil, paired: pair('daffodil') }));
    expect(editor.setTheme).toHaveBeenLastCalledWith('paired-side-dark-daffodil');
    expect(editor.defineTheme).toHaveBeenCalledWith('paired-side-dark-daffodil', generateMonacoTheme(daffodil));
    act(() => useThemeStore.setState({ theme: seattle, paired: pair('seattle') }));
    expect(editor.setTheme).toHaveBeenLastCalledWith(monacoThemeName('seattle'));
    act(() => useThemeStore.setState({ theme: golden, paired: pair('golden-hour') }));
    expect(editor.setTheme).toHaveBeenLastCalledWith(editorName);

    const plugin: ThemeDefinition = { ...seattle, id: pluginId, fonts: { mono: 'Fira Code' }, colors: { ...seattle.colors, base: '#181b24' } };
    act(() => registerTheme(plugin));
    expect(useThemeStore.getState().theme).toBe(golden);
    expect(editor.defineTheme).toHaveBeenCalledWith(editorName, generateMonacoTheme(golden));
    act(() => useThemeStore.setState({ themeId: pluginId, theme: getTheme(pluginId)!, paired: undefined, experimentalGradients: true }));
    act(() => registerTheme({ ...plugin, colors: { ...plugin.colors, base: '#222633' } }));
    expect(editor.defineTheme).toHaveBeenLastCalledWith(monacoThemeName(pluginId), expect.objectContaining({
      colors: expect.objectContaining({ 'editor.background': '#222633' }),
    }));
    expect(editor.setTheme).toHaveBeenLastCalledWith(monacoThemeName(pluginId));
    // With pairing off, a plugin's mono font must not change the editor's own settings.
    expect(useThemeStore.getState().theme.fonts?.mono).toBe('Fira Code');
    expect(updateOptions).not.toHaveBeenCalledWith(expect.objectContaining({ fontFamily: expect.any(String) }));

    act(() => useThemeStore.setState({ themeId: 'seattle', theme: seattle }));
    expect(editor.setTheme).toHaveBeenLastCalledWith(monacoThemeName('seattle'));
    expect(stockDefinitions().every(([, data]) => data.colors['editor.background'] === seattle.colors.base)).toBe(true);
    expect(create).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    useThemeStore.setState(previous);
    unregisterTheme(pluginId);
  }
});
