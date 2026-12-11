import React from 'react';
import { render, act, waitFor } from '@testing-library/react';
import { FileViewer, clearFileCache, fileKey } from './FileViewer';
import { disposeAllModels, getModelContent, isModelDirty } from './MonacoEditor';
import { fileState } from './state';
import { createMockAPI } from '../../testing';

// The real FileViewer and MonacoEditor over a small stateful Monaco fake.
const fake = vi.hoisted(() => ({ editors: [] as Array<{ type: (text: string) => void }> }));

vi.mock('./monaco-theme', () => {
  const noop = () => {};
  const subscription = () => ({ dispose: noop });
  const monaco = {
    KeyMod: { CtrlCmd: 0x0800, Alt: 0x0100, Shift: 0x0400 },
    KeyCode: {},
    Uri: { parse: (value: string) => value },
    editor: {
      getModel: () => null,
      createModel: (initial: string) => {
        let value = initial;
        return { getValue: () => value, setValue: (next: string) => { value = next; }, dispose: noop };
      },
      setModelLanguage: noop,
      create: (_element: unknown, options: { model: { getValue(): string; setValue(next: string): void } }) => {
        const listeners: Array<() => void> = [];
        const editor = {
          type: (text: string) => { options.model.setValue(text); listeners.forEach((listener) => listener()); },
          getValue: () => options.model.getValue(),
          getModel: () => options.model,
          onDidChangeModelContent: (listener: () => void) => { listeners.push(listener); return { dispose: noop }; },
          onDidChangeCursorPosition: subscription,
          getPosition: () => ({ lineNumber: 1, column: 1 }),
          getScrollTop: () => 0,
          getScrollLeft: () => 0,
          addCommand: noop, trigger: noop, updateOptions: noop, setModel: noop, setPosition: noop,
          setScrollTop: noop, setScrollLeft: noop, revealLineInCenter: noop, setSelection: noop,
          focus: noop, dispose: noop,
        };
        fake.editors.push(editor);
        return editor;
      },
    },
  };
  return {
    loadMonaco: async () => monaco,
    ensureThemes: async () => {},
    applyMonacoTheme: noop,
    monacoThemeName: (id: string) => id,
  };
});
vi.mock('../../../stores/themeStore', () => ({
  useThemeStore: (select: (state: { themeId: string; theme: { id: string } }) => unknown) => select({ themeId: 'theme', theme: { id: 'theme' } }),
}));
vi.mock('../../../features/agents/chat/rich/FileChips', () => ({ PreviewBody: () => null }));
vi.mock('./MarkdownPreview', () => ({ MarkdownPreview: () => null }));

beforeEach(() => {
  fileState.reset();
  clearFileCache();
  disposeAllModels();
  fake.editors.length = 0;
});

it('keeps unsaved edits across switching away, a change on disk, and switching back', async () => {
  const disk: Record<string, string> = { 'a.ts': 'AS OPENED', 'b.ts': 'OTHER FILE' };
  const api = createMockAPI({
    files: {
      ...createMockAPI().files,
      readFile: vi.fn(async (path: string) => disk[path]),
      stat: vi.fn(async () => ({ size: 10, isDirectory: false, isFile: true, modifiedAt: 1 })),
    },
    context: { mode: 'project', projectId: 'test-project', projectPath: '/project' },
  });
  render(<FileViewer api={api} />);

  const show = async (path: string, editors: number) => {
    act(() => { fileState.openTab(path, { preview: false }); });
    await waitFor(() => expect(fake.editors).toHaveLength(editors));
  };
  await show('a.ts', 1);
  act(() => fake.editors[0].type('MY UNSAVED EDIT'));
  await show('b.ts', 2);
  disk['a.ts'] = 'CHANGED ON DISK';
  await show('a.ts', 3);

  expect(api.files.readFile).toHaveBeenLastCalledWith('a.ts');
  const key = fileKey('/project', 'a.ts');
  expect(getModelContent(key)).toBe('MY UNSAVED EDIT');
  expect(isModelDirty(key)).toBe(true);
  expect(fileState.getTabByPath('a.ts')!.isDirty).toBe(true);
});
