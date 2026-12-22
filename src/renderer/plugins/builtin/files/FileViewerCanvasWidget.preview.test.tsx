import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMockAPI } from '../../testing';
import { guarded } from '../../../stores/navigationGuard';
import { UNSAVED_CHANGES_QUERY_EVENT } from '../../../../shared/unsaved-changes';
import { fileState } from './state';
import type { CanvasWidgetMetadata, PluginAPI } from '../../../../shared/plugin-types';

const editor = vi.hoisted(() => ({
  current: null as null | { value: string; draft?: string; readOnly?: boolean; onChange?: (c: string) => void; onSave?: (c: string) => unknown },
}));

vi.mock('../canvas/ReadOnlyMonacoEditor', () => ({
  languageFromPath: () => 'plaintext',
  ReadOnlyMonacoEditor: (props: NonNullable<typeof editor.current>) => {
    editor.current = props;
    return React.createElement('div', { 'data-testid': 'editor' }, props.draft ?? props.value);
  },
}));
vi.mock('../canvas/CanvasFileTree', () => ({
  CanvasFileTree: ({ onSelectFile }: { onSelectFile: (path: string) => void }) =>
    React.createElement('button', { type: 'button', onClick: () => onSelectFile('other.ts') }, 'open other'),
}));
vi.mock('../canvas/ResizableSidebar', () => ({
  ResizableSidebar: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
}));
vi.mock('../../../features/agents/chat/rich/PdfPreview', () => ({
  PdfPreview: () => React.createElement('div', { 'data-testid': 'pdf-preview' }),
}));
vi.mock('../../../../renderer/stores/editorSettingsStore', () => ({
  useEditorSettingsStore: (sel: (s: { editorName: string; loadSettings: () => void }) => unknown) =>
    sel({ editorName: 'Editor', loadSettings: () => {} }),
}));

import { FileViewerCanvasWidget, clearCanvasFileDrafts } from './FileViewerCanvasWidget';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>';
let disk: Record<string, string>;
let watches: Array<{ watchId: string; path: string }>;
let watchListeners: Set<(event: unknown, data: unknown) => void>;

afterEach(() => {
  clearCanvasFileDrafts();
  fileState.reset();
});

beforeEach(() => {
  clearCanvasFileDrafts();
  fileState.reset();
  editor.current = null;
  disk = { 'a.ts': 'one', 'logo.svg': SVG };
  watches = [];
  watchListeners = new Set();
  window.clubhouse.git.listWorktrees = vi.fn(async () => []);
  window.clubhouse.file.readBinary = vi.fn(async () => 'data:image/png;base64,abc');
  window.clubhouse.file.read = vi.fn(async (path: string) => disk[path.split('/').pop()!]);
  window.clubhouse.file.watchStart = vi.fn(async (watchId: string, path: string) => { watches.push({ watchId, path }); });
  window.clubhouse.file.onWatchEvent = vi.fn((listener) => { watchListeners.add(listener); return undefined as never; });
  window.clubhouse.file.offWatchEvent = vi.fn((listener) => { watchListeners.delete(listener); return undefined as never; });
});

function setup({ mode = 'project', confirm = false }: { mode?: 'project' | 'app'; confirm?: boolean } = {}) {
  const base = createMockAPI();
  const showConfirm = vi.fn(async () => confirm);
  const readFile = vi.fn(async (path: string) => disk[path]);
  const writeFile = vi.fn(async (path: string, content: string) => { disk[path] = content; });
  const api = createMockAPI({
    context: { mode, projectId: 'p1', projectPath: '/p' } as PluginAPI['context'],
    projects: { list: () => [{ id: 'p1', name: 'Proj', path: '/p' }], getActive: () => null } as unknown as PluginAPI['projects'],
    project: { ...base.project, readFile, writeFile },
    ui: { ...base.ui, showConfirm },
  });
  const onUpdateMetadata = vi.fn();
  const widget = (filePath: string, metadata: CanvasWidgetMetadata = {}, widgetId = 'w1') => (
    <FileViewerCanvasWidget widgetId={widgetId} api={api} metadata={{ projectId: 'p1', filePath, ...metadata }} onUpdateMetadata={onUpdateMetadata} size={{ width: 400, height: 300 }} />
  );
  return { widget, showConfirm, readFile, writeFile, onUpdateMetadata };
}

async function type(text: string) {
  await screen.findByTestId('editor');
  act(() => { editor.current!.onChange!(text); });
}

async function changeOnDisk(path: string, content: string) {
  disk[path] = content;
  await waitFor(() => expect(watches.length).toBeGreaterThan(0));
  const { watchId } = watches[watches.length - 1];
  await act(async () => { watchListeners.forEach((listener) => listener(null, { watchId, events: [] })); });
}

describe('FileViewerCanvasWidget previews', () => {
  it('shows an image as an image, not as decoded text', async () => {
    const { widget, readFile } = setup();
    render(widget('photo.png'));
    expect(await screen.findByRole('img')).toHaveAttribute('src', 'data:image/png;base64,abc');
    expect(screen.queryByTestId('editor')).toBeNull();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('says a binary file cannot be shown', async () => {
    const { widget, readFile } = setup();
    render(widget('data.bin'));
    expect(await screen.findByText('Cannot display binary file')).toBeInTheDocument();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('previews a PDF from the read-only preview, keeping its header', async () => {
    window.clubhouse.file.preview = vi.fn(async () => ({ path: '/p/a.pdf', preview: { kind: 'pdf' as const, name: 'a.pdf', size: 1, data: new Uint8Array([1]) } }));
    const { widget, readFile } = setup();
    render(widget('a.pdf'));
    expect(await screen.findByTestId('pdf-preview')).toBeInTheDocument();
    expect(window.clubhouse.file.preview).toHaveBeenCalledWith('/p/a.pdf');
    expect(screen.getByRole('button', { name: 'Reveal in Finder' })).toBeInTheDocument();
    expect(screen.queryByText('Read-only')).toBeNull();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('gives an SVG Preview and Source, and previews unsaved edits', async () => {
    const { widget } = setup();
    render(widget('logo.svg'));
    expect((await screen.findByRole('img')).getAttribute('src')).toMatch(/^data:image\/svg\+xml;base64,/);
    fireEvent.click(screen.getByRole('button', { name: 'Source' }));
    await type('<svg id="edited"/>');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.getByRole('img').getAttribute('src')).toBe(`data:image/svg+xml;base64,${btoa('<svg id="edited"/>')}`);
    fireEvent.click(screen.getByRole('button', { name: 'Source' }));
    expect(screen.getByTestId('editor')).toHaveTextContent('<svg id="edited"/>');
  });
});

describe('FileViewerCanvasWidget unsaved edits', () => {
  it('switches files without asking when clean', async () => {
    const { widget, showConfirm, onUpdateMetadata } = setup();
    render(widget('a.ts'));
    await screen.findByTestId('editor');
    fireEvent.click(screen.getByText('open other'));
    expect(showConfirm).not.toHaveBeenCalled();
    expect(onUpdateMetadata).toHaveBeenCalledWith({ filePath: 'other.ts', projectId: 'p1' });
  });

  it('counts an edit that was undone as clean', async () => {
    const { widget, showConfirm } = setup();
    render(widget('a.ts'));
    await type('two');
    await type('one');
    fireEvent.click(screen.getByText('open other'));
    expect(showConfirm).not.toHaveBeenCalled();
  });

  it.each([true, false])('asks before switching files with unsaved edits (discard: %s)', async (confirm) => {
    const { widget, showConfirm, onUpdateMetadata } = setup({ confirm });
    render(widget('a.ts'));
    await type('two');
    await act(async () => { fireEvent.click(screen.getByText('open other')); });
    expect(showConfirm).toHaveBeenCalledTimes(1);
    expect(onUpdateMetadata).toHaveBeenCalledTimes(confirm ? 1 : 0);
  });

  it('asks before switching worktrees', async () => {
    window.clubhouse.git.listWorktrees = vi.fn(async () => [
      { path: '/p', label: 'p', branch: 'main', isBare: true },
      { path: '/wt', label: 'wt', branch: 'b', isBare: false },
    ]);
    const { widget, showConfirm, onUpdateMetadata } = setup();
    render(widget('a.ts'));
    await type('two');
    const select = await screen.findByRole('combobox', { name: 'Switch worktree root' });
    await act(async () => { fireEvent.change(select, { target: { value: '/wt' } }); });
    expect(showConfirm).toHaveBeenCalledTimes(1);
    expect(onUpdateMetadata).not.toHaveBeenCalled();
  });

  it('asks before going back to projects', async () => {
    const { widget, showConfirm, onUpdateMetadata } = setup({ mode: 'app' });
    render(widget('a.ts'));
    await type('two');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Back to projects' })); });
    expect(showConfirm).toHaveBeenCalledTimes(1);
    expect(onUpdateMetadata).not.toHaveBeenCalled();
  });

  const unload = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const quitBlocked = () => !window.dispatchEvent(new Event(UNSAVED_CHANGES_QUERY_EVENT, { cancelable: true }));
  const answer = (which: 'confirm' | 'cancel') => act(async () => {
    fireEvent.click(screen.getByTestId(`plugin-dialog-${which}`));
  });

  it('still guards the window and a project switch after the card is unmounted', async () => {
    const { widget } = setup();
    const card = render(widget('a.ts'));
    await screen.findByTestId('editor');
    expect(unload()).toBe(false);
    expect(quitBlocked()).toBe(false);
    await type('two');
    card.unmount();

    expect(unload()).toBe(true);
    expect(quitBlocked()).toBe(true);
    const switchProject = vi.fn();
    await act(async () => { guarded(switchProject, undefined, 'project'); });
    expect(screen.getByTestId('plugin-dialog-message').textContent).toContain('a.ts');
    await answer('cancel');
    expect(switchProject).not.toHaveBeenCalled();
    expect(unload()).toBe(true);
  });

  it('reopens a saved draft in Edit mode', async () => {
    const { widget } = setup();
    const first = render(widget('a.ts'));
    await screen.findByTestId('editor');
    expect(editor.current!.readOnly).toBe(true);
    await type('two');
    first.unmount();
    render(widget('a.ts'));
    expect(await screen.findByTestId('editor')).toHaveTextContent('two');
    expect(editor.current!.readOnly).toBe(false);
  });

  it('asks once for two cards and a Files tab, dropping drafts only on Discard', async () => {
    const { widget } = setup();
    const first = render(widget('a.ts'));
    await type('card one');
    first.unmount();
    const second = render(widget('logo.svg', {}, 'w2'));
    fireEvent.click(await screen.findByRole('button', { name: 'Source' }));
    await type('<svg id="two"/>');
    second.unmount();
    fileState.setTabDirty(fileState.openTab('tab.ts').id, true);

    const switchProject = vi.fn();
    await act(async () => { guarded(switchProject, undefined, 'project'); });
    expect(screen.getAllByTestId('plugin-dialog-message')).toHaveLength(1);
    const message = screen.getByTestId('plugin-dialog-message').textContent;
    for (const name of ['tab.ts', 'a.ts', 'logo.svg']) expect(message).toContain(name);
    await answer('cancel');
    const restored = render(widget('a.ts'));
    expect(await screen.findByTestId('editor')).toHaveTextContent('card one');
    restored.unmount();

    await act(async () => { guarded(switchProject, undefined, 'project'); });
    await answer('confirm');
    expect(switchProject).toHaveBeenCalledTimes(1);
    render(widget('a.ts'));
    expect(await screen.findByTestId('editor')).toHaveTextContent('one');
    expect(editor.current!.draft).toBeUndefined();
  });
});

describe('FileViewerCanvasWidget external changes', () => {
  it('reloads a clean file that changed on disk', async () => {
    const { widget } = setup();
    render(widget('a.ts'));
    await screen.findByTestId('editor');
    await changeOnDisk('a.ts', 'from an agent');
    expect(watches[0].path).toBe('/p/a.ts');
    expect(screen.getByTestId('editor')).toHaveTextContent('from an agent');
  });

  it('keeps unsaved edits and asks before saving over a newer file', async () => {
    const { widget, showConfirm, writeFile } = setup();
    render(widget('a.ts'));
    await type('mine');
    await changeOnDisk('a.ts', 'theirs');
    expect(editor.current!.value).toBe('one');
    await act(async () => { await editor.current!.onSave!('mine'); });
    expect(showConfirm).toHaveBeenCalledTimes(1);
    expect(writeFile).not.toHaveBeenCalled();
    showConfirm.mockResolvedValueOnce(true);
    await act(async () => { await editor.current!.onSave!('mine'); });
    expect(writeFile).toHaveBeenCalledWith('a.ts', 'mine');
  });
});
