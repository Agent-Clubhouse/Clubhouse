import React from 'react';
import { render, act, waitFor, fireEvent, screen } from '@testing-library/react';
import { FileViewer, clearFileCache, fileKey } from './FileViewer';
import { disposeAllModels, getModelContent, isModelDirty } from './MonacoEditor';
import { fileState } from './state';
import { createMockAPI } from '../../testing';
import type { FileEvent } from '../../../../shared/plugin-types';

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

const ONE = '<svg><title>one</title></svg>';
const TWO = '<svg><title>two</title></svg>';
const url = (text: string) => `data:image/svg+xml;base64,${btoa(text)}`;

/** The viewer with `path` open over a fake disk that can change behind it. */
function openFile(path: string, initial: string | null) {
  const disk = { text: initial, size: 10, modifiedAt: 1 };
  const read = async () => {
    if (disk.text === null) throw new Error('ENOENT: no such file');
    return disk.text;
  };
  let report = () => {};
  const api = createMockAPI({
    files: {
      ...createMockAPI().files,
      readFile: vi.fn(read),
      readBinary: vi.fn(read),
      writeFile: vi.fn(async (_path: string, content: string) => { disk.text = content; disk.modifiedAt++; }),
      stat: vi.fn(async () => {
        await read();
        return { size: disk.size, isDirectory: false, isFile: true, modifiedAt: disk.modifiedAt };
      }),
      watch: vi.fn((_glob: string, listener: (events: FileEvent[]) => void) => {
        report = () => listener([{ type: 'modified', path: `/project/${path}` }]);
        return { dispose: () => {} };
      }),
    },
    context: { mode: 'project', projectId: 'p1', projectPath: '/project' },
  });
  render(<FileViewer api={api} />);
  act(() => { fileState.openTab(path, { preview: false }); });
  const changeOnDisk = async (text: string, size = 10) => {
    disk.text = text;
    disk.size = size;
    disk.modifiedAt++;
    await act(async () => { report(); });
  };
  return { api, changeOnDisk };
}

const preview = (name: string) => screen.getByAltText(name);
const show = (mode: 'Preview' | 'Source') => fireEvent.click(screen.getByText(mode));

/** Open icon.svg and move to its editor. */
async function openSvgSource() {
  const file = openFile('icon.svg', ONE);
  await waitFor(() => expect(preview('icon.svg')).toHaveAttribute('src', url(ONE)));
  show('Source');
  await waitFor(() => expect(fake.editors).toHaveLength(1));
  return file;
}

const KEY = fileKey('/project', 'icon.svg');

it('draws the saved SVG in Preview straight after a save from Source', async () => {
  const { api } = await openSvgSource();
  act(() => fake.editors[0].type(TWO));
  await act(async () => { fake.editors[0].commands.get(0x0800 | 49)!(); });
  await waitFor(() => expect(api.files.writeFile).toHaveBeenCalledWith('icon.svg', TWO));
  await waitFor(() => expect(fileState.getTabByPath('icon.svg')!.isDirty).toBe(false));
  show('Preview');
  expect(preview('icon.svg')).toHaveAttribute('src', url(TWO));
});

it('reloads the Source and Preview of an unedited SVG changed on disk', async () => {
  const { changeOnDisk } = await openSvgSource();
  await changeOnDisk(TWO);
  await waitFor(() => expect(getModelContent(KEY)).toBe(TWO));
  expect(isModelDirty(KEY)).toBe(false);
  show('Preview');
  expect(preview('icon.svg')).toHaveAttribute('src', url(TWO));
});

it('keeps unsaved SVG edits when the file changes on disk', async () => {
  const { api, changeOnDisk } = await openSvgSource();
  act(() => fake.editors[0].type('MY UNSAVED EDIT'));
  vi.mocked(api.files.readFile).mockClear();
  await changeOnDisk(TWO);
  expect(api.files.readFile).toHaveBeenCalledWith('icon.svg');
  expect(getModelContent(KEY)).toBe('MY UNSAVED EDIT');
  expect(isModelDirty(KEY)).toBe(true);
  expect(fileState.getTabByPath('icon.svg')!.isDirty).toBe(true);
});

it('reloads an open image changed on disk, including through a spell over the size limit', async () => {
  const { changeOnDisk } = openFile('photo.png', 'data:image/png;base64,one');
  await waitFor(() => expect(preview('photo.png')).toHaveAttribute('src', 'data:image/png;base64,one'));
  await changeOnDisk('data:image/png;base64,two');
  await waitFor(() => expect(preview('photo.png')).toHaveAttribute('src', 'data:image/png;base64,two'));
  await changeOnDisk('data:image/png;base64,huge', 10_000_001);
  expect(await screen.findByText('File too large to display')).toBeInTheDocument();
  await changeOnDisk('data:image/png;base64,small');
  await waitFor(() => expect(preview('photo.png')).toHaveAttribute('src', 'data:image/png;base64,small'));
});

it('clears a cached load error once the file can be read', async () => {
  const { changeOnDisk } = openFile('new.svg', null);
  expect(await screen.findByRole('alert')).toHaveTextContent('ENOENT');
  await changeOnDisk(ONE);
  await waitFor(() => expect(preview('new.svg')).toHaveAttribute('src', url(ONE)));
  expect(screen.queryByRole('alert')).toBeNull();
});
