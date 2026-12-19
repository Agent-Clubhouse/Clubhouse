import React from 'react';
import { render, act, waitFor } from '@testing-library/react';
import { FileViewer, clearFileCache, fileKey } from './FileViewer';
import { disposeAllModels, getModelContent, isModelDirty } from './MonacoEditor';
import { fileState } from './state';
import { createMockAPI } from '../../testing';
import { attachRemoteWatch } from '../../remote-file-watch';

// The real FileViewer and MonacoEditor over a small fake model.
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

type Listener = (events: Array<{ type: 'modified'; path: string }>) => void;

/** The viewer over a fake disk, recording every watch it asks for. */
function setup(disk: Record<string, string>) {
  const watches: Array<{ glob: string; listener: Listener; dispose: ReturnType<typeof vi.fn> }> = [];
  let modifiedAt = 1;
  const api = createMockAPI({
    files: {
      ...createMockAPI().files,
      readFile: vi.fn(async (path: string) => disk[path]),
      stat: vi.fn(async () => ({ size: 10, isDirectory: false, isFile: true, modifiedAt })),
      watch: vi.fn((glob: string, listener: Listener) => {
        const dispose = vi.fn();
        watches.push({ glob, listener, dispose });
        return { dispose };
      }),
    },
    context: { mode: 'project', projectId: 'p1', projectPath: '/project' },
  });
  render(<FileViewer api={api} />);
  const open = async (path: string) => {
    const before = fake.editors.length;
    act(() => { fileState.openTab(path, { preview: false }); });
    await waitFor(() => expect(fake.editors.length).toBeGreaterThan(before));
  };
  const globs = () => watches.map((watch) => watch.glob);
  return { api, watches, globs, open, touch: () => { modifiedAt++; } };
}

it('watches an open file inside an excluded folder by name, and reloads it when it changes', async () => {
  const disk = { 'node_modules/pkg/index.js': 'AS OPENED' };
  const { api, watches, globs, open, touch } = setup(disk);
  await open('node_modules/pkg/index.js');
  await waitFor(() => expect(globs()).toEqual(['**/*', 'node_modules/pkg/index.js']));
  const key = fileKey('/project', 'node_modules/pkg/index.js');
  expect(getModelContent(key)).toBe('AS OPENED');

  disk['node_modules/pkg/index.js'] = 'CHANGED ON DISK';
  touch();
  vi.mocked(api.files.readFile).mockClear();
  await act(async () => { watches[1].listener([{ type: 'modified', path: '/project/node_modules/pkg/index.js' }]); });
  await waitFor(() => expect(getModelContent(key)).toBe('CHANGED ON DISK'));
  expect(api.files.readFile).toHaveBeenCalledWith('node_modules/pkg/index.js');
  expect(isModelDirty(key)).toBe(false);
});

it.each(['dist/app.js', 'pkg/__pycache__/mod.py', 'coverage/lcov.info', 'a/node_modules/b/c.js'])(
  'watches %s by name',
  async (path) => {
    const { globs, open } = setup({ [path]: 'x' });
    await open(path);
    await waitFor(() => expect(globs()).toEqual(['**/*', path]));
  },
);

it('leaves the project-wide watch alone for files it already reports, including a file named like an excluded folder', async () => {
  const { globs, open } = setup({ 'src/a.ts': 'a', dist: 'a file called dist', 'src/distance.ts': 'b' });
  await open('src/a.ts');
  await open('dist');
  await open('src/distance.ts');
  expect(globs()).toEqual(['**/*']);
});

it('skips a path that would be read as a pattern rather than a name', async () => {
  const { globs, open } = setup({ 'dist/[id].js': 'x', 'dist/a(1).js': 'y' });
  await open('dist/[id].js');
  await open('dist/a(1).js');
  expect(globs()).toEqual(['**/*']);
});

it('stops watching a file when its tab closes, and does not restart the project-wide watch', async () => {
  const { watches, globs, open } = setup({ 'dist/app.js': 'x', 'src/a.ts': 'a' });
  await open('dist/app.js');
  await waitFor(() => expect(globs()).toEqual(['**/*', 'dist/app.js']));
  await open('src/a.ts');
  // Opening another ordinary file changes nothing.
  expect(globs()).toEqual(['**/*', 'dist/app.js']);

  act(() => { fileState.closeTab(fileState.getTabByPath('dist/app.js')!.id); });
  await waitFor(() => expect(watches[1].dispose).toHaveBeenCalledTimes(1));
  expect(watches[0].dispose).not.toHaveBeenCalled();
  expect(globs()).toEqual(['**/*', 'dist/app.js']);
});

it('watches a Windows-style tab path with forward slashes, once', async () => {
  const { globs, open } = setup({ 'dist\\app.js': 'x' });
  await open('dist\\app.js');
  await waitFor(() => expect(globs()).toEqual(['**/*', 'dist/app.js']));
});

it('makes no per-file watch in a remote project, where a failed watch would pause every update', async () => {
  const api = createMockAPI({
    context: { mode: 'project', projectId: 'remote||satellite||p1', projectPath: '__remote__' },
  });
  // A remote watch factory that is allowed to start watches.
  attachRemoteWatch(api.files, 'satellite', { projectId: 'p1' }, '__remote__', () => true);
  const started: string[] = [];
  window.clubhouse.annexClient.fileOperation = vi.fn(async (_host, _project, req) => {
    if (req.op === 'stat') return { size: 5, isFile: true, isDirectory: false, modifiedAt: 1 };
    return { data: btoa('hello'), offset: 0, length: 5, total: 5, eof: true, version: 'v1' };
  }) as typeof window.clubhouse.annexClient.fileOperation;
  window.clubhouse.annexClient.onFileWatchEvent = vi.fn(() => () => {}) as never;
  window.clubhouse.annexClient.fileWatchStop = vi.fn(async () => {}) as never;
  window.clubhouse.annexClient.fileWatchStart = vi.fn(async (_host: string, _watch: string, intent: { glob: string }) => { started.push(intent.glob); }) as never;

  render(<FileViewer api={api} />);
  await waitFor(() => expect(started).toEqual(['**/*']));
  act(() => { fileState.openTab('dist/app.js', { preview: false }); });
  await waitFor(() => expect(fake.editors.length).toBeGreaterThan(0));
  await act(async () => {});

  expect(started).toEqual(['**/*']);
});
