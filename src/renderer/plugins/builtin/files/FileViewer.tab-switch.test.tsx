import React from 'react';
import { render, act, waitFor } from '@testing-library/react';
import { FileViewer, clearFileCache, fileKey } from './FileViewer';
import { disposeAllModels, getModelContent, isModelDirty } from './MonacoEditor';
import { fileState } from './state';
import { createMockAPI } from '../../testing';
import { useChromeFlagStore } from '../../../chrome/chromeFlag';
import { useChromeStore } from '../../../chrome/chromeStore';
import { useProjectStore } from '../../../stores/projectStore';
import { useAgentStore } from '../../../stores/agentStore';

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
        return { getValue: () => value, getEOL: () => '\n', setValue: (next: string) => { value = next; }, dispose: noop };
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

afterEach(() => {
  useChromeFlagStore.setState({ enabled: false });
});

const KEY = fileKey('/project', 'a.ts');

/** The viewer over a fake disk, optionally with unsaved edits in a.ts. */
async function openFile(edit: boolean) {
  let modifiedAt = 1;
  const disk: Record<string, string> = { 'a.ts': 'AS OPENED', 'b.ts': 'OTHER FILE' };
  let report = () => {};
  const api = createMockAPI({
    files: {
      ...createMockAPI().files,
      readFile: vi.fn(async (path: string) => disk[path]),
      stat: vi.fn(async () => ({ size: 10, isDirectory: false, isFile: true, modifiedAt })),
      watch: vi.fn((_glob: string, listener: (events: Array<{ type: 'modified'; path: string }>) => void) => {
        report = () => listener([{ type: 'modified', path: 'a.ts' }]);
        return { dispose: () => {} };
      }),
    },
    context: { mode: 'project', projectId: 'p1', projectPath: '/project' },
  });
  render(<FileViewer api={api} />);
  /** Open or return to a tab, and wait until its editor shows. */
  const show = async (path: string) => {
    const before = fake.editors.length;
    act(() => { fileState.openTab(path, { preview: false }); });
    await waitFor(() => expect(fake.editors.length).toBeGreaterThan(before));
  };
  await show('a.ts');
  if (edit) act(() => fake.editors[fake.editors.length - 1].type('MY UNSAVED EDIT'));
  return { api, disk, show, reportChange: () => act(async () => { modifiedAt++; await report(); }) };
}

function expectDraftKept() {
  expect(getModelContent(KEY)).toBe('MY UNSAVED EDIT');
  expect(isModelDirty(KEY)).toBe(true);
  expect(fileState.getTabByPath('a.ts')!.isDirty).toBe(true);
}

it.each([false, true])('handles two completed changes while the tab is away (edited: %s)', async (edit) => {
  const { api, disk, show, reportChange } = await openFile(edit);
  await show('b.ts');
  vi.mocked(api.files.readFile).mockClear();
  disk['a.ts'] = 'FIRST';
  await reportChange();
  disk['a.ts'] = 'SECOND';
  await reportChange();
  expect(api.files.readFile).toHaveBeenCalledTimes(2);
  await show('a.ts');

  if (edit) {
    expectDraftKept();
  } else {
    expect(getModelContent(KEY)).toBe('SECOND');
    expect(isModelDirty(KEY)).toBe(false);
    expect(fileState.getTabByPath('a.ts')!.isDirty).toBe(false);
  }
});

it('keeps unsaved edits across switching away, a change on disk, and switching back', async () => {
  const { api, disk, show, reportChange } = await openFile(true);
  await show('b.ts');
  disk['a.ts'] = 'CHANGED ON DISK';
  vi.mocked(api.files.readFile).mockClear();
  // The watch reads the new content. However the viewer caches it, the draft must survive.
  await reportChange();
  expect(api.files.readFile).toHaveBeenCalledWith('a.ts');
  await show('a.ts');
  expectDraftKept();
});

it('keeps unsaved edits across switching checkout scope and back', async () => {
  window.clubhouse.file = {
    ...window.clubhouse.file,
    watchStart: vi.fn(async () => {}),
    watchStop: vi.fn(async () => {}),
    onWatchEvent: vi.fn(),
    offWatchEvent: vi.fn(),
  } as never;
  useChromeFlagStore.setState({ enabled: true });
  useProjectStore.setState({ projects: [{ id: 'p1', name: 'fixture', path: '/project' }] as never, activeProjectId: 'p1' });
  useAgentStore.setState({
    agents: { a1: { id: 'a1', projectId: 'p1', name: 'agent', kind: 'durable', status: 'running', color: 'blue', worktreePath: '/elsewhere/wt' } as never },
    activeAgentId: 'a1',
  });
  useChromeStore.setState({ projectScopeId: 'p1' });
  const { api, disk } = await openFile(true);

  // Select the agent: its worktree has its own set of tabs.
  act(() => useChromeStore.setState({ projectScopeId: null }));
  await waitFor(() => expect(fileState.getTabByPath('a.ts')).toBeUndefined());
  disk['a.ts'] = 'CHANGED ON DISK';
  const before = fake.editors.length;
  vi.mocked(api.files.readFile).mockClear();
  act(() => useChromeStore.setState({ projectScopeId: 'p1' }));
  await waitFor(() => expect(api.files.readFile).toHaveBeenCalledWith('a.ts'));
  await waitFor(() => expect(fake.editors.length).toBeGreaterThan(before));
  expectDraftKept();
});
