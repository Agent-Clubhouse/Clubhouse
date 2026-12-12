import React from 'react';
import { render, act, waitFor, fireEvent, screen } from '@testing-library/react';
import { FileViewer, clearFileCache, fileKey } from './FileViewer';
import { disposeAllModels, getModelContent, isModelDirty } from './MonacoEditor';
import { fileState } from './state';
import { createMockAPI } from '../../testing';

// The real FileViewer and MonacoEditor over a fake model that, like Monaco's, drops
// the BOM and holds one line ending.
const fake = vi.hoisted(() => ({
  editors: [] as Array<{ type: (text: string) => void; commands: Map<number, () => void> }>,
}));

vi.mock('./monaco-theme', () => {
  const noop = () => {};
  const subscription = () => ({ dispose: noop });
  const monaco = {
    KeyMod: { CtrlCmd: 0x0800, Alt: 0x0100, Shift: 0x0400 },
    KeyCode: { KeyS: 49, KeyF: 36, KeyH: 38, KeyG: 37, KeyD: 34, KeyL: 42, KeyZ: 56 },
    Uri: { parse: (value: string) => value },
    editor: {
      getModel: () => null,
      createModel: (initial: string) => {
        const hold = (text: string) => {
          const endings = text.match(/\r\n?|\n/g) ?? [];
          const eol = endings.filter((ending) => ending !== '\n').length > endings.length / 2 ? '\r\n' : '\n';
          return { text: text.replace(/^\uFEFF/, '').replace(/\r\n?|\n/g, eol), eol };
        };
        let held = hold(initial);
        return { getValue: () => held.text, getEOL: () => held.eol, setValue: (next: string) => { held = hold(next); }, dispose: noop };
      },
      setModelLanguage: noop,
      create: (_element: unknown, options: { model: { getValue(): string; setValue(next: string): void } }) => {
        const listeners: Array<() => void> = [];
        const commands = new Map<number, () => void>();
        const editor = {
          commands,
          addCommand: (key: number, run: () => void) => { commands.set(key, run); },
          type: (text: string) => { options.model.setValue(text); listeners.forEach((listener) => listener()); },
          getValue: () => options.model.getValue(),
          getModel: () => options.model,
          onDidChangeModelContent: (listener: () => void) => { listeners.push(listener); return { dispose: noop }; },
          onDidChangeCursorPosition: subscription,
          getSelections: () => null,
          getPosition: () => ({ lineNumber: 1, column: 1 }),
          getScrollTop: () => 0,
          getScrollLeft: () => 0,
          trigger: noop, updateOptions: noop, setModel: noop, setPosition: noop,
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

afterEach(() => {
  vi.restoreAllMocks();
});

/** Count scroll-state saves, passing on only a few so that a render feedback loop ends. */
function countScrollSaves() {
  const count = { saves: 0 };
  const original = fileState.setTabScrollState.bind(fileState);
  vi.spyOn(fileState, 'setTabScrollState').mockImplementation((id, state) => {
    if (++count.saves <= 10) original(id, state);
  });
  return count;
}

it.each([
  ['a BOM', '\uFEFFone\ntwo\n', '\uFEFFchanged\ntwo\n', 'changed\ntwo\n'],
  ['mixed line endings', 'one\r\ntwo\nthree\r\n', 'changed\r\ntwo\nthree\r\n', 'changed\r\ntwo\r\nthree\r\n'],
])('reloads an unedited local file with %s', async (_name, opened, changed, held) => {
  let disk = opened;
  let report = () => {};
  const api = createMockAPI({
    files: {
      ...createMockAPI().files,
      readFile: vi.fn(async () => disk),
      stat: vi.fn(async () => ({ size: 10, isDirectory: false, isFile: true, modifiedAt: disk === opened ? 1 : 2 })),
      watch: vi.fn((_glob: string, listener: (events: Array<{ type: 'modified'; path: string }>) => void) => {
        report = () => listener([{ type: 'modified', path: '/project/a.ts' }]);
        return { dispose: () => {} };
      }),
    },
    context: { mode: 'project', projectId: 'p1', projectPath: '/project' },
  });
  render(<FileViewer api={api} />);
  act(() => { fileState.openTab('a.ts', { preview: false }); });
  await waitFor(() => expect(fake.editors).toHaveLength(1));
  const key = fileKey('/project', 'a.ts');
  expect(isModelDirty(key)).toBe(false);

  const scroll = countScrollSaves();
  disk = changed;
  await act(async () => { report(); });
  await waitFor(() => expect(getModelContent(key)).toBe(held));
  expect(isModelDirty(key)).toBe(false);
  // New content for a showing editor must not feed back into another render.
  expect(scroll.saves).toBe(0);
});

it('settles after a save', async () => {
  const api = createMockAPI({
    files: {
      ...createMockAPI().files,
      readFile: vi.fn(async () => 'AS OPENED'),
      writeFile: vi.fn(async () => {}),
      stat: vi.fn(async () => ({ size: 10, isDirectory: false, isFile: true, modifiedAt: 1 })),
      watch: vi.fn(() => ({ dispose: () => {} })),
    },
    context: { mode: 'project', projectId: 'p1', projectPath: '/project' },
  });
  render(<FileViewer api={api} />);
  act(() => { fileState.openTab('a.ts', { preview: false }); });
  await waitFor(() => expect(fake.editors).toHaveLength(1));
  act(() => fake.editors[0].type('EDITED'));

  const scroll = countScrollSaves();
  await act(async () => { fake.editors[0].commands.get(0x0800 | 49)!(); });
  await waitFor(() => expect(api.files.writeFile).toHaveBeenCalledWith('a.ts', 'EDITED'));
  await waitFor(() => expect(fileState.getTabByPath('a.ts')!.isDirty).toBe(false));
  expect(scroll.saves).toBe(0);
});

async function openMixedFile() {
  const api = createMockAPI({
    files: {
      ...createMockAPI().files,
      readFile: vi.fn(async () => '\uFEFFone\r\ntwo\n'),
      writeFile: vi.fn(async () => {}),
      stat: vi.fn(async () => ({ size: 12, isDirectory: false, isFile: true, modifiedAt: 1 })),
      watch: vi.fn(() => ({ dispose: () => {} })),
    },
    ui: { ...createMockAPI().ui, showConfirm: vi.fn(async () => false) },
    context: { mode: 'project', projectId: 'p1', projectPath: '/project' },
  });
  render(<FileViewer api={api} />);
  act(() => { fileState.openTab('a.ts', { preview: false }); });
  await waitFor(() => expect(fake.editors).toHaveLength(1));
  return api;
}

it('preserves the BOM and mixed line endings when saving through the close dialog', async () => {
  const api = await openMixedFile();
  act(() => fake.editors[0].type('edited\ntwo\n'));
  fireEvent.click(screen.getByTitle('Close tab'));
  await act(async () => { fireEvent.click(screen.getByText('Save')); });
  expect(api.files.writeFile).toHaveBeenCalledWith('a.ts', '\uFEFFedited\r\ntwo\n');
  expect(api.ui.showConfirm).not.toHaveBeenCalled();
  expect(fileState.getTabByPath('a.ts')).toBeUndefined();
});

it.each(['shortcut', 'close dialog'])('asks before converting mixed endings after adding lines via %s', async (via) => {
  const api = await openMixedFile();
  act(() => fake.editors[0].type('one\nadded\ntwo\n'));
  const save = async () => {
    if (via === 'shortcut') {
      await act(async () => { fake.editors[0].commands.get(0x0800 | 49)!(); });
    } else {
      fireEvent.click(screen.getByTitle('Close tab'));
      await act(async () => { fireEvent.click(screen.getByText('Save')); });
    }
  };
  await save();
  expect(api.ui.showConfirm).toHaveBeenCalledWith(expect.stringContaining('convert them to LF'), expect.anything());
  expect(api.files.writeFile).not.toHaveBeenCalled();
  expect(fileState.getTabByPath('a.ts')!.isDirty).toBe(true);

  vi.mocked(api.ui.showConfirm).mockResolvedValueOnce(true);
  await save();
  expect(api.files.writeFile).toHaveBeenCalledExactlyOnceWith('a.ts', '\uFEFFone\nadded\ntwo\n');
  expect(fileState.getTabByPath('a.ts')?.isDirty).toBeFalsy();
});
