import { act, render, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { resolveThemeSide, themeSidePalette } from '../../../../shared/theme-pairs';
import type { ThemeDefinition } from '../../../../shared/types';
import { useThemeStore } from '../../../stores/themeStore';
import { BUILTIN_THEMES, getTheme, registerTheme, unregisterTheme } from '../../../themes';
import { EDITOR_FONT, useMonacoSurface } from './monaco-surface';
import { ensureThemes, generateMonacoTheme, monacoThemeName } from './monaco-theme';

const { editor } = vi.hoisted(() => ({
  editor: { defineTheme: vi.fn(), setTheme: vi.fn() },
}));

vi.mock('monaco-editor', () => ({ editor }));
vi.mock('./monaco-theme', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./monaco-theme')>();
  return { ...actual, ensureThemes: vi.fn(actual.ensureThemes) };
});

function codeEditor(initialFont = EDITOR_FONT) {
  const options = { fontFamily: initialFont };
  return {
    dispose: vi.fn(),
    getRawOptions: () => options,
    updateOptions: vi.fn((next: { fontFamily: string }) => Object.assign(options, next)),
  };
}

function renderSurface(instance: object) {
  const create = vi.fn(() => instance);
  const onReady = vi.fn();
  function Surface() {
    const { containerRef } = useMonacoSurface({ name: 'Test editor', create, onReady });
    return <div ref={containerRef} />;
  }
  return { ...render(<Surface />), create, onReady };
}

function selectFonts(fonts: ThemeDefinition['fonts'], experimentalGradients = true) {
  const theme = { ...BUILTIN_THEMES.seattle, fonts };
  useThemeStore.setState({ themeId: theme.id, theme, paired: undefined, experimentalGradients });
}

it('defines the effective paired palette before creation and follows palette changes on the same editor', async () => {
  const previous = useThemeStore.getState();
  const seattle = BUILTIN_THEMES.seattle;
  const golden = themeSidePalette(resolveThemeSide('golden-hour', 'dark')!, seattle);
  const pair = (pairId: string) => ({ pairId, appearance: 'dark' as const, side: 'dark' as const });
  const pluginId = 'plugin:monaco-surface:editor';
  const instance = codeEditor();
  const create = vi.fn(() => instance);
  const editorName = 'paired-side-dark-golden-hour';
  function Surface() {
    const { containerRef } = useMonacoSurface({ name: 'Test editor', create });
    return <div ref={containerRef} />;
  }

  useThemeStore.setState({ themeId: 'seattle', theme: golden, paired: pair('golden-hour'), experimentalGradients: true });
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

    act(() => useThemeStore.setState({ theme: seattle, paired: pair('daffodil') }));
    expect(editor.setTheme).toHaveBeenLastCalledWith(monacoThemeName('seattle'));
    act(() => useThemeStore.setState({ theme: golden, paired: pair('golden-hour') }));
    expect(editor.setTheme).toHaveBeenLastCalledWith(editorName);

    const plugin: ThemeDefinition = {
      ...seattle,
      id: pluginId,
      colors: { ...seattle.colors, base: '#181b24' },
      fonts: { mono: 'Fira Code' },
    };
    act(() => registerTheme(plugin));
    expect(useThemeStore.getState().theme).toBe(golden);
    expect(editor.defineTheme).toHaveBeenCalledWith(editorName, generateMonacoTheme(golden));
    act(() => useThemeStore.setState({ themeId: pluginId, theme: getTheme(pluginId)!, paired: undefined }));
    expect(instance.updateOptions).toHaveBeenLastCalledWith({ fontFamily: 'Fira Code' });
    act(() => registerTheme({ ...plugin, colors: { ...plugin.colors, base: '#222633' }, fonts: { mono: 'JetBrains Mono' } }));
    expect(editor.defineTheme).toHaveBeenLastCalledWith(monacoThemeName(pluginId), expect.objectContaining({
      colors: expect.objectContaining({ 'editor.background': '#222633' }),
    }));
    expect(editor.setTheme).toHaveBeenLastCalledWith(monacoThemeName(pluginId));
    expect(instance.updateOptions).toHaveBeenLastCalledWith({ fontFamily: 'JetBrains Mono' });

    act(() => useThemeStore.setState({ themeId: 'seattle', theme: seattle }));
    expect(editor.setTheme).toHaveBeenLastCalledWith(monacoThemeName('seattle'));
    expect(instance.updateOptions).toHaveBeenLastCalledWith({ fontFamily: EDITOR_FONT });
    expect(stockDefinitions().every(([, data]) => data.colors['editor.background'] === seattle.colors.base)).toBe(true);
    expect(create).toHaveBeenCalledOnce();
    expect(instance.dispose).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    useThemeStore.setState(previous);
    unregisterTheme(pluginId);
  }
});

it('applies active mono before onReady and follows font changes and clearing on the same editor', async () => {
  const previous = useThemeStore.getState();
  const instance = codeEditor();
  const mono = "'JetBrains Mono', monospace";
  selectFonts({ mono, ui: 'Inter' });
  const view = renderSurface(instance);
  try {
    await waitFor(() => expect(view.onReady).toHaveBeenCalledOnce());
    expect(instance.updateOptions).toHaveBeenCalledExactlyOnceWith({ fontFamily: mono });
    expect(instance.updateOptions.mock.invocationCallOrder[0]).toBeLessThan(view.onReady.mock.invocationCallOrder[0]);

    act(() => selectFonts({ mono: 'Fira Code' }));
    expect(instance.updateOptions).toHaveBeenLastCalledWith({ fontFamily: 'Fira Code' });
    act(() => selectFonts({ ui: 'Inter' }));
    expect(instance.updateOptions).toHaveBeenLastCalledWith({ fontFamily: EDITOR_FONT });
    expect(instance.updateOptions).toHaveBeenCalledTimes(3);
    expect(view.create).toHaveBeenCalledOnce();
    expect(instance.dispose).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    useThemeStore.setState(previous);
  }
});

it.each([
  { fonts: { ui: 'Inter' }, enabled: true },
  { fonts: { mono: 'Fira Code' }, enabled: false },
])('keeps the original metrics with $fonts and experiment enabled=$enabled', async ({ fonts, enabled }) => {
  const previous = useThemeStore.getState();
  const instance = codeEditor();
  selectFonts(fonts, enabled);
  const view = renderSurface(instance);
  try {
    await waitFor(() => expect(view.onReady).toHaveBeenCalledOnce());
    expect(instance.updateOptions).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    useThemeStore.setState(previous);
  }
});

it('clears an active override when a font fails the bounded family grammar', async () => {
  const previous = useThemeStore.getState();
  const instance = codeEditor();
  selectFonts({ mono: 'Fira Code' });
  const view = renderSurface(instance);
  try {
    await waitFor(() => expect(view.onReady).toHaveBeenCalledOnce());
    for (const invalid of ['url(example)', 'Fira Code; color: red', 'Fira Code\n', 'a'.repeat(257), 42]) {
      act(() => selectFonts({ mono: invalid as string }));
      expect(instance.getRawOptions().fontFamily).toBe(EDITOR_FONT);
    }
    expect(instance.updateOptions.mock.calls).toEqual([[{ fontFamily: 'Fira Code' }], [{ fontFamily: EDITOR_FONT }]]);
  } finally {
    view.unmount();
    useThemeStore.setState(previous);
  }
});

it('updates both diff panes, restores the default when disabled and respects caller font changes', async () => {
  const previous = useThemeStore.getState();
  const original = codeEditor();
  const modified = codeEditor();
  const diff = { getOriginalEditor: () => original, getModifiedEditor: () => modified, dispose: vi.fn() };
  const fonts = { mono: 'Fira Code' };
  selectFonts(fonts);
  const view = renderSurface(diff);
  try {
    await waitFor(() => expect(view.onReady).toHaveBeenCalledOnce());
    for (const pane of [original, modified]) {
      expect(pane.updateOptions).toHaveBeenCalledExactlyOnceWith({ fontFamily: fonts.mono });
    }
    act(() => useThemeStore.setState({ experimentalGradients: false }));
    for (const pane of [original, modified]) {
      expect(pane.updateOptions).toHaveBeenLastCalledWith({ fontFamily: EDITOR_FONT });
    }
    original.updateOptions({ fontFamily: 'Caller Mono' });
    act(() => useThemeStore.setState({ experimentalGradients: true }));
    expect(original.getRawOptions().fontFamily).toBe('Caller Mono');
    expect(modified.getRawOptions().fontFamily).toBe(fonts.mono);
    expect(view.create).toHaveBeenCalledOnce();
  } finally {
    view.unmount();
    useThemeStore.setState(previous);
  }
});

it.each([false, true])('uses the latest state after deferred loading (unmount=%s)', async (unmount) => {
  const previous = useThemeStore.getState();
  const instance = codeEditor();
  let finishLoading!: () => void;
  const pending = new Promise<void>((resolve) => { finishLoading = resolve; });
  const waiting = vi.fn(() => pending);
  vi.mocked(ensureThemes).mockImplementationOnce(waiting);
  selectFonts({ mono: 'Fira Code' });
  const view = renderSurface(instance);
  try {
    await waitFor(() => expect(waiting).toHaveBeenCalledOnce());
    act(() => selectFonts({ mono: 'JetBrains Mono' }));
    if (unmount) view.unmount();
    await act(async () => { finishLoading(); });
    if (unmount) {
      expect(view.create).not.toHaveBeenCalled();
      expect(instance.updateOptions).not.toHaveBeenCalled();
    } else {
      expect(view.create).toHaveBeenCalledOnce();
      expect(instance.updateOptions).toHaveBeenCalledExactlyOnceWith({ fontFamily: 'JetBrains Mono' });
    }
  } finally {
    view.unmount();
    finishLoading();
    useThemeStore.setState(previous);
  }
});
