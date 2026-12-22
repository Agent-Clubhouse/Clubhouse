import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { FileViewer, clearFileCache, revealLabel } from './FileViewer';
import { fileState } from './state';
import { createMockAPI } from '../../testing';
import { tel } from '../../../telemetry';
import { formatShortcut } from '../../../components/Tooltip';

// Track the last onSave callback passed to MonacoEditor so tests can trigger saves
let lastOnSave: ((content: string) => unknown) | null = null;
let lastOnScrolledTo: (() => void) | null = null;

// Mock MonacoEditor and MarkdownPreview to avoid themes/require issues in jsdom
vi.mock('./MonacoEditor', () => ({
  MonacoEditor: ({ value, language, onSave, scrollTo, onScrolledTo }: { value: string; language: string; onSave?: (content: string) => unknown; onCursorChange?: (line: number, column: number) => void; scrollTo?: { line: number; column?: number } | null; onScrolledTo?: () => void }) => {
    lastOnSave = onSave || null;
    lastOnScrolledTo = onScrolledTo || null;
    return React.createElement('div', { 'data-testid': 'monaco-editor', 'data-source': value, 'data-scroll-to': scrollTo ? `${scrollTo.line}:${scrollTo.column ?? ''}` : undefined }, `Monaco: ${language}`);
  },
  disposeModel: vi.fn(),
  disposeAllModels: vi.fn(),
  disposeCleanModels: vi.fn(),
  updateSavedContent: vi.fn(),
  getModelContent: vi.fn(() => 'console.log("updated")'),
  getSaveContent: vi.fn(() => ({ content: 'console.log("updated")' })),
  isModelDirty: vi.fn(() => false),
  getOrCreateModel: vi.fn(),
}));

vi.mock('../../../features/agents/chat/rich/FileChips', () => ({
  PreviewBody: ({ preview, allowHtmlPreview }: { preview: { text?: string }; allowHtmlPreview?: boolean }) => <div data-testid="readonly-preview" data-allow-html={!!allowHtmlPreview}>{preview.text}</div>,
}));

vi.mock('./MarkdownPreview', () => ({
  MarkdownPreview: ({ content }: { content: string }) =>
    React.createElement('div', { 'data-testid': 'markdown-preview' }, content),
}));

function createViewerAPI() {
  return createMockAPI({
    files: {
      ...createMockAPI().files,
      readFile: vi.fn(async (path: string) => {
        if (path === 'hello.ts') return 'console.log("hello")';
        if (path === 'readme.md') return '# Hello\nWorld';
        return '';
      }),
      readBinary: vi.fn(async () => 'data:image/png;base64,abc'),
      writeFile: vi.fn(async () => {}),
      stat: vi.fn(async () => ({ size: 100, isDirectory: false, isFile: true, modifiedAt: Date.now() })),
      showInFolder: vi.fn(async () => {}),
    },
    context: {
      mode: 'project',
      projectId: 'test-project',
      projectPath: '/project',
    },
    ui: {
      ...createMockAPI().ui,
      showError: vi.fn(),
    },
    storage: {
      project: {
        read: vi.fn(async () => null),
        write: vi.fn(async () => {}),
      },
    },
  });
}

/** Open a file via the tab system */
function selectFile(path: string) {
  act(() => {
    fileState.openTab(path, { preview: true });
  });
}

describe('FileViewer', () => {
  beforeEach(() => {
    fileState.reset();
    clearFileCache();
    lastOnSave = null;
  });

  it('preserves local watch filenames and refuses a delayed read after scope replacement', async () => {
    const api = createViewerAPI();
    let callback!: Parameters<typeof api.files.watch>[1];
    api.files.watch = vi.fn((_glob, listener) => { callback = listener; return { dispose: vi.fn() }; });
    const { rerender } = render(<FileViewer api={api} />); selectFile('hello.ts');
    await waitFor(() => expect(lastOnSave).not.toBeNull());
    const { updateSavedContent } = await import('./MonacoEditor'); vi.mocked(updateSavedContent).mockClear();
    let release!: (value: string) => void;
    vi.mocked(api.files.stat).mockResolvedValue({ size: 5, isFile: true, isDirectory: false, modifiedAt: 99 } as never);
    vi.mocked(api.files.readFile).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    act(() => { callback([{ type: 'modified', path: 'hello.ts' }]); });
    await waitFor(() => expect(release).toBeTypeOf('function'));
    const other = createViewerAPI(); other.context.projectPath = '/other'; rerender(<FileViewer api={other} />);
    await act(async () => release('RETIRED-OLD-HOST-CONTENT'));
    expect(updateSavedContent).not.toHaveBeenCalled();
  });
  it.each([
    ['a POSIX path', '/project', '/project/dir/hello.ts', 'dir/hello.ts', 'modified'],
    ['a Windows path', 'C:\\project', 'C:\\project\\dir\\hello.ts', 'dir\\hello.ts', 'modified'],
    ['a file replaced by rename', '/project', '/project/dir/hello.ts', 'dir/hello.ts', 'created'],
    ['a relative path', '/project', 'dir/hello.ts', 'dir/hello.ts', 'modified'],
  ] as const)('reloads an open local file changed on disk: %s', async (_name, projectPath, eventPath, tabPath, type) => {
    const api = createViewerAPI(); api.context.projectPath = projectPath;
    let callback!: Parameters<typeof api.files.watch>[1];
    api.files.watch = vi.fn((_glob, listener) => { callback = listener; return { dispose() {} }; });
    render(<FileViewer api={api} />); selectFile(tabPath); await waitFor(() => expect(lastOnSave).not.toBeNull());
    const { updateSavedContent } = await import('./MonacoEditor'); vi.mocked(updateSavedContent).mockClear();
    vi.mocked(api.files.readFile).mockResolvedValue('CHANGED ON DISK');
    await act(async () => { callback([{ type, path: eventPath }]); });
    expect(api.files.stat).toHaveBeenLastCalledWith(tabPath);
    expect(updateSavedContent).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(tabPath), 'CHANGED ON DISK');
  });
  it.each([
    ['a sibling folder with the same prefix', { type: 'modified', path: '/project-other/dir/hello.ts' }],
    ['a deletion', { type: 'deleted', path: '/project/dir/hello.ts' }],
  ] as const)('leaves the open file alone for %s', async (_name, event) => {
    const api = createViewerAPI(); let callback!: Parameters<typeof api.files.watch>[1];
    api.files.watch = vi.fn((_glob, listener) => { callback = listener; return { dispose() {} }; });
    render(<FileViewer api={api} />); selectFile('dir/hello.ts'); await waitFor(() => expect(lastOnSave).not.toBeNull());
    vi.mocked(api.files.stat).mockClear();
    await act(async () => { callback([event]); });
    expect(api.files.stat).not.toHaveBeenCalled();
  });
  /** Open `tabPath` in a local project and return a way to report a change to it on disk. */
  async function openWatched(tabPath: string, projectPath = '/project') {
    const api = createViewerAPI(); api.context.projectPath = projectPath;
    let callback!: Parameters<typeof api.files.watch>[1];
    api.files.watch = vi.fn((_glob, listener) => { callback = listener; return { dispose() {} }; });
    vi.mocked(api.files.readFile).mockResolvedValue('AS OPENED');
    render(<FileViewer api={api} />); selectFile(tabPath);
    await waitFor(() => expect(screen.getByTestId('monaco-editor')).toHaveAttribute('data-source', 'AS OPENED'));
    let modifiedAt = 1;
    const change = async (content: string, eventPath: string, onRead?: () => void, read?: () => Promise<string>) => {
      vi.mocked(api.files.stat).mockResolvedValue({ size: 5, isFile: true, isDirectory: false, modifiedAt: ++modifiedAt } as never);
      vi.mocked(api.files.readFile).mockImplementation(async () => { onRead?.(); return read ? read() : content; });
      await act(async () => { callback([{ type: 'modified', path: eventPath }]); });
    };
    return { api, change };
  }

  it('hands the editor each new version of a file without unsaved edits', async () => {
    const { change } = await openWatched('dir/hello.ts');
    await change('FIRST CHANGE', '/project/dir/hello.ts');
    expect(screen.getByTestId('monaco-editor')).toHaveAttribute('data-source', 'FIRST CHANGE');
    await change('SECOND CHANGE', '/project/dir/hello.ts');
    expect(screen.getByTestId('monaco-editor')).toHaveAttribute('data-source', 'SECOND CHANGE');
  });

  it('leaves the editor alone when there are unsaved edits, including ones typed during the read', async () => {
    const { api, change } = await openWatched('dir/hello.ts');
    const { isModelDirty } = await import('./MonacoEditor');
    vi.mocked(api.files.readFile).mockClear();
    try {
      await change('CHANGED ON DISK', '/project/dir/hello.ts', () => { vi.mocked(isModelDirty).mockReturnValue(true); });
      expect(api.files.readFile).toHaveBeenCalledExactlyOnceWith('dir/hello.ts');
      // Any later render must still pass the content the edits were made on.
      act(() => fileState.setTabDirty(fileState.getTabByPath('dir/hello.ts')!.id, true));
      expect(screen.getByTestId('monaco-editor')).toHaveAttribute('data-source', 'AS OPENED');
    } finally {
      vi.mocked(isModelDirty).mockReturnValue(false);
    }
  });

  it('does not restore a file dropped from the cache during the read', async () => {
    const { change } = await openWatched('dir/hello.ts');
    const { updateSavedContent } = await import('./MonacoEditor'); vi.mocked(updateSavedContent).mockClear();
    await change('CHANGED ON DISK', '/project/dir/hello.ts', () => { clearFileCache(); });
    expect(updateSavedContent).not.toHaveBeenCalled();
    expect(screen.getByTestId('monaco-editor')).toHaveAttribute('data-source', 'AS OPENED');
  });

  it('a cancelled activation cannot displace the entry being reloaded by the watcher', async () => {
    const api = createViewerAPI();
    let callback!: Parameters<typeof api.files.watch>[1];
    api.files.watch = vi.fn((_glob, listener) => { callback = listener; return { dispose() {} }; });
    let finishOldLoad!: (value: string) => void;
    let finishWatch!: (value: string) => void;
    vi.mocked(api.files.readFile).mockImplementationOnce(() => new Promise(resolve => { finishOldLoad = resolve; }));
    render(<FileViewer api={api} />);
    selectFile('hello.ts');
    await waitFor(() => expect(finishOldLoad).toBeTypeOf('function'));
    selectFile('other.ts');
    await screen.findByTestId('monaco-editor');
    selectFile('hello.ts');
    await waitFor(() => expect(screen.getByTestId('monaco-editor')).toHaveAttribute('data-source', 'console.log("hello")'));

    vi.mocked(api.files.readFile).mockImplementationOnce(() => new Promise(resolve => { finishWatch = resolve; }));
    act(() => { callback([{ type: 'modified', path: '/project/hello.ts' }]); });
    await waitFor(() => expect(finishWatch).toBeTypeOf('function'));
    await act(async () => { finishOldLoad('STALE'); });
    await act(async () => { finishWatch('LATEST'); });
    expect(screen.getByTestId('monaco-editor')).toHaveAttribute('data-source', 'LATEST');
  });

  it('only reports a save conflict for the reload that survives', async () => {
    const { change } = await openWatched('dir/hello.ts');
    act(() => fileState.setTabDirty(fileState.getTabByPath('dir/hello.ts')!.id, true));
    const event = vi.spyOn(tel, 'event');
    let release!: (content: string) => void;
    await change('FIRST', 'dir/hello.ts', undefined, () => new Promise(resolve => { release = resolve; }));
    await change('SECOND', 'dir/hello.ts');
    await act(async () => { release('FIRST'); });
    expect(event.mock.calls.filter(([name]) => name === 'clubhouse.editor.save_conflict')).toHaveLength(1);
  });

  it('skips the stale read when the earlier stat completes last', async () => {
    const { api, change } = await openWatched('dir/hello.ts');
    let finish!: () => void;
    vi.mocked(api.files.stat).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ size: 5, isFile: true, isDirectory: false, modifiedAt: 2 });
    }));
    vi.mocked(api.files.readFile).mockClear();
    await change('FIRST', '/project/dir/hello.ts');
    await change('SECOND', '/project/dir/hello.ts');
    await act(async () => { finish(); });
    expect(api.files.readFile).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('monaco-editor')).toHaveAttribute('data-source', 'SECOND');
  });

  it.each([[0, 1], [1, 0]])('keeps the newer reload when overlapping reads finish in order %i, %i', async (first, last) => {
    const { api, change } = await openWatched('dir/hello.ts');
    const releases: Array<() => void> = [];
    const read = (content: string) => new Promise<string>((resolve) => { releases.push(() => resolve(content)); });
    await change('FIRST', '/project/dir/hello.ts', undefined, () => read('FIRST'));
    await change('SECOND', '/project/dir/hello.ts', undefined, () => read('SECOND'));
    expect(releases).toHaveLength(2);
    const { updateSavedContent } = await import('./MonacoEditor');
    vi.mocked(updateSavedContent).mockClear();
    await act(async () => { releases[first](); });
    await act(async () => { releases[last](); });
    expect(updateSavedContent).toHaveBeenLastCalledWith('/project/dir/hello.ts', 'SECOND');
    expect(api.files.readFile).toHaveBeenLastCalledWith('dir/hello.ts');
    expect(screen.getByTestId('monaco-editor')).toHaveAttribute('data-source', 'SECOND');
  });

  it.each([
    ['dir/hello.ts', 'C:\\project\\dir\\hello.ts', 'C:\\project'],
    ['dir\\hello.ts', '/project/dir/hello.ts', '/project'],
  ])('matches the tab %s whichever separator the event uses', async (tabPath, eventPath, projectPath) => {
    const { api, change } = await openWatched(tabPath, projectPath);
    await change('CHANGED ON DISK', eventPath);
    expect(api.files.stat).toHaveBeenLastCalledWith(tabPath);
    expect(api.files.readFile).toHaveBeenLastCalledWith(tabPath);
    expect(screen.getByTestId('monaco-editor')).toHaveAttribute('data-source', 'CHANGED ON DISK');
  });
  it('shows truthful paused/retry feedback for a remote API without an admitted watch factory', async () => {
    const api = createViewerAPI(); api.context.projectId = 'remote||satellite||p1'; api.context.projectPath = '__remote__';
    render(<FileViewer api={api} />);
    expect(await screen.findByText('Live updates paused.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Live updates paused.')).toBeInTheDocument();
  });

  it('shows empty state when no file selected', () => {
    const api = createViewerAPI();
    render(<FileViewer api={api} />);
    expect(screen.getByText('Select a file to view')).toBeInTheDocument();
  });

  it('loads text file content from API', async () => {
    const api = createViewerAPI();
    render(<FileViewer api={api} />);

    selectFile('hello.ts');

    await waitFor(() => {
      expect(api.files.readFile).toHaveBeenCalledWith('hello.ts');
    });
  });

  it('opens a tree symlink through the readonly route only after a scope denial', async () => {
    const api = createViewerAPI();
    vi.mocked(api.files.stat).mockRejectedValueOnce(new Error('Error invoking remote method: Error: Access denied: path "/project/link.ts" is outside allowed project directories'));
    window.clubhouse.file.preview = vi.fn(async () => ({ path: '/scratch/target.ts', preview: { kind: 'text', name: 'target.ts', size: 7, text: 'outside' } }));
    render(<FileViewer api={api} />);
    selectFile('link.ts');
    expect(await screen.findByTestId('readonly-preview')).toHaveTextContent('outside');
    expect(screen.getByTestId('readonly-preview')).toHaveAttribute('data-allow-html', 'true');
    expect(window.clubhouse.file.preview).toHaveBeenCalledWith('/project/link.ts');
    expect(screen.queryByTestId('monaco-editor')).toBeNull();
    expect(lastOnSave).toBeNull();
    expect(api.files.writeFile).not.toHaveBeenCalled();
  });

  it('keeps OS read errors visible without retrying them through the broad preview route', async () => {
    const api = createViewerAPI();
    vi.mocked(api.files.stat).mockRejectedValueOnce(new Error('EACCES: permission denied'));
    window.clubhouse.file.preview = vi.fn();
    render(<FileViewer api={api} />);
    selectFile('unreadable.ts');
    expect(await screen.findByRole('alert')).toHaveTextContent('EACCES: permission denied');
    expect(window.clubhouse.file.preview).not.toHaveBeenCalled();
    expect(screen.queryByTestId('monaco-editor')).toBeNull();
  });

  it('never retries a remote project scope denial on the local desktop', async () => {
    const api = createViewerAPI();
    api.context.projectId = 'remote||satellite||p1';
    window.clubhouse.annexClient.fileOperation = vi.fn().mockRejectedValue(new Error('Path traversal is not allowed'));
    window.clubhouse.file.preview = vi.fn();
    render(<FileViewer api={api} />);
    selectFile('remote.ts');
    expect(await screen.findByRole('alert')).toHaveTextContent('Path traversal is not allowed');
    expect(window.clubhouse.file.preview).not.toHaveBeenCalled();
  });

  it('keeps the ordinary local text opening limit', async () => {
    const api = createViewerAPI();
    vi.mocked(api.files.stat).mockResolvedValue({ size: 2 * 1024 * 1024, isFile: true, isDirectory: false, modifiedAt: 1 });
    render(<FileViewer api={api} />);
    selectFile('large-local.txt');
    expect(await screen.findByText('File too large to display')).toBeInTheDocument();
    expect(api.files.readFile).not.toHaveBeenCalled();
    expect(screen.queryByTestId('monaco-editor')).toBeNull();
  });

  it('shows the remote save limit before save and keeps an oversized draft dirty', async () => {
    const api = createViewerAPI();
    api.context.projectId = 'remote||satellite||p1';
    api.context.projectPath = '__remote__';
    window.clubhouse.annexClient.fileOperation = vi.fn(async (_host, _project, req) => {
      if (req.op === 'stat') return { size: 5, isFile: true, isDirectory: false, modifiedAt: 1 };
      return { data: btoa('hello'), offset: 0, length: 5, total: 5, eof: true, version: 'v1' };
    }) as typeof window.clubhouse.annexClient.fileOperation;
    render(<FileViewer api={api} />);
    selectFile('draft.ts');
    await waitFor(() => expect(lastOnSave).not.toBeNull());
    expect(screen.getByRole('note')).toHaveTextContent('8 MiB');
    const tab = fileState.getTabByPath('draft.ts')!;
    act(() => fileState.setTabDirty(tab.id, true));
    vi.mocked(window.clubhouse.annexClient.fileOperation).mockClear();
    let result: unknown;
    await act(async () => { result = await lastOnSave!('x'.repeat(8 * 1024 * 1024 + 1)); });
    expect(result).toBe(false);
    expect(window.clubhouse.annexClient.fileOperation).not.toHaveBeenCalled();
    expect(fileState.getTab(tab.id)?.isDirty).toBe(true);
    expect(api.ui.showError).toHaveBeenCalledWith(expect.stringContaining('host file is unchanged'));
    expect(screen.getByTestId('monaco-editor')).toBeInTheDocument();
  });

  it('surfaces preview refusal after a scope denial without enabling an editor', async () => {
    const api = createViewerAPI();
    vi.mocked(api.files.stat).mockRejectedValueOnce(new Error('Path traversal is not allowed'));
    window.clubhouse.file.preview = vi.fn(async () => { throw new Error('That file is not available'); });
    render(<FileViewer api={api} />);
    selectFile('/scratch/gone.ts');
    expect(await screen.findByRole('alert')).toHaveTextContent('That file is not available');
    expect(screen.queryByTestId('monaco-editor')).toBeNull();
  });

  it('shows markdown preview for .md files', async () => {
    const api = createViewerAPI();
    render(<FileViewer api={api} />);

    selectFile('readme.md');

    await waitFor(() => {
      expect(api.files.readFile).toHaveBeenCalledWith('readme.md');
    });

    // Should show Preview/Source toggle for markdown
    await waitFor(() => {
      expect(screen.getByText('Preview')).toBeInTheDocument();
      expect(screen.getByText('Source')).toBeInTheDocument();
    });
  });

  it('goes to a line and column asked for before it mounted, and forgets it on another file', async () => {
    const api = createViewerAPI();
    act(() => { fileState.navigateToMatch('hello.ts', 12, 5); });
    render(<FileViewer api={api} />);
    await waitFor(() => expect(screen.getByTestId('monaco-editor').getAttribute('data-scroll-to')).toBe('12:5'));
    act(() => { fileState.openTab('other.ts'); });
    await waitFor(() => expect(api.files.readFile).toHaveBeenCalledWith('other.ts'));
    await waitFor(() => expect(screen.getByTestId('monaco-editor').getAttribute('data-scroll-to')).toBeNull());
  });

  it('shows a markdown file\'s source to go to a line in it', async () => {
    const api = createViewerAPI();
    render(<FileViewer api={api} />);
    act(() => { fileState.navigateToMatch('readme.md', 2); });
    await waitFor(() => expect(screen.getByTestId('monaco-editor').getAttribute('data-scroll-to')).toBe('2:'));
    expect(screen.queryByTestId('markdown-preview')).toBeNull();
    // Once the editor has gone there, the target is spent: a remount (Preview, then Source) stays put.
    act(() => { lastOnScrolledTo!(); });
    await waitFor(() => expect(screen.getByTestId('monaco-editor').getAttribute('data-scroll-to')).toBeNull());
  });

  it('shows image preview for image files', async () => {
    const api = createViewerAPI();
    render(<FileViewer api={api} />);

    selectFile('photo.png');

    await waitFor(() => {
      expect(api.files.readBinary).toHaveBeenCalledWith('photo.png');
    });
  });

  it('save calls api.files.writeFile()', async () => {
    const api = createViewerAPI();
    render(<FileViewer api={api} />);

    selectFile('hello.ts');

    await waitFor(() => {
      expect(api.files.readFile).toHaveBeenCalledWith('hello.ts');
    });

    // Wait for the MonacoEditor to render and capture the onSave callback
    await waitFor(() => {
      expect(lastOnSave).not.toBeNull();
    });

    // Trigger save via the onSave callback (simulates Cmd+S in Monaco)
    await act(async () => {
      lastOnSave!('console.log("updated")');
    });

    expect(api.files.writeFile).toHaveBeenCalledWith('hello.ts', 'console.log("updated")');
  });

  it('save resolves false and surfaces the error when the write fails', async () => {
    const api = createViewerAPI();
    (api.files.writeFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('EACCES'));
    render(<FileViewer api={api} />);
    selectFile('hello.ts');
    await waitFor(() => expect(lastOnSave).not.toBeNull());

    let result: unknown;
    await act(async () => { result = await lastOnSave!('draft'); });

    expect(result).toBe(false);
    expect(api.ui.showError).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
  });

  describe('unsaved-changes dialog', () => {
    async function openDirtyTab(api: ReturnType<typeof createViewerAPI>) {
      render(<FileViewer api={api} />);
      selectFile('hello.ts');
      await waitFor(() => expect(screen.getByTestId('monaco-editor')).toBeInTheDocument());
      const tab = fileState.getTabByPath('hello.ts')!;
      act(() => fileState.setTabDirty(tab.id, true));
      fireEvent.click(screen.getByTitle('Close tab'));
      await waitFor(() => expect(screen.getByText('Unsaved Changes')).toBeInTheDocument());
      return tab;
    }

    it('keeps the tab open and dirty when Save fails', async () => {
      const api = createViewerAPI();
      (api.files.writeFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('disk full'));
      const tab = await openDirtyTab(api);

      await act(async () => { fireEvent.click(screen.getByText('Save')); });

      expect(api.ui.showError).toHaveBeenCalledWith(expect.stringContaining('disk full'));
      expect(fileState.getTab(tab.id)).toBeDefined();
      expect(fileState.getTab(tab.id)!.isDirty).toBe(true);
    });

    it('closes the tab after a successful Save', async () => {
      const api = createViewerAPI();
      const tab = await openDirtyTab(api);

      await act(async () => { fireEvent.click(screen.getByText('Save')); });

      expect(api.files.writeFile).toHaveBeenCalledWith('hello.ts', 'console.log("updated")');
      expect(fileState.getTab(tab.id)).toBeUndefined();
    });
  });

  it('the strip menu reveals the file with api.files.showInFolder()', async () => {
    const api = createViewerAPI();
    render(<FileViewer api={api} />);

    selectFile('hello.ts');

    fireEvent.click(await screen.findByTestId('files-file-menu-btn'));
    fireEvent.click(screen.getByRole('menuitem', { name: revealLabel() }));
    expect(api.files.showInFolder).toHaveBeenCalledWith('hello.ts');
  });

  it('shows the reveal button on the binary file message', async () => {
    const api = createViewerAPI();
    render(<FileViewer api={api} />);

    selectFile('data.bin');

    fireEvent.click(await screen.findByText(revealLabel()));
    expect(api.files.showInFolder).toHaveBeenCalledWith('data.bin');
  });

  it('shows binary file message for unsupported formats', async () => {
    const api = createViewerAPI();
    render(<FileViewer api={api} />);

    selectFile('data.bin');

    await waitFor(() => {
      expect(screen.getByText('Cannot display binary file')).toBeInTheDocument();
    });
  });

  it('puts the path and cursor position in the one tab strip, with no header or status bar', async () => {
    const api = createViewerAPI();
    render(<FileViewer api={api} />);

    selectFile('hello.ts');

    await waitFor(() => {
      expect(screen.getByText('Ln 1, Col 1')).toBeInTheDocument();
    });

    const strip = screen.getByTestId('files-tab-strip');
    expect(strip).toContainElement(screen.getByTestId('files-cursor'));
    expect(strip).toContainElement(screen.getByTestId('files-active-path'));
    expect(screen.getByTestId('files-active-path')).toHaveTextContent('hello.ts');
    expect(screen.queryByText('UTF-8')).not.toBeInTheDocument();
  });

  it('does not show the cursor position for binary files', async () => {
    const api = createViewerAPI();
    render(<FileViewer api={api} />);

    selectFile('data.bin');

    await waitFor(() => {
      expect(screen.getByText('Cannot display binary file')).toBeInTheDocument();
    });

    expect(screen.queryByText('Ln 1, Col 1')).not.toBeInTheDocument();
  });

  describe('LB-PU-001: module-level cache cleared on deactivate', () => {
    it('clearFileCache is exported and callable without throwing', () => {
      expect(() => clearFileCache()).not.toThrow();
    });

    it('clearFileCache causes next file load to re-fetch from API', async () => {
      const api = createViewerAPI();
      const { unmount } = render(<FileViewer api={api} />);

      // Load a file — populates the module-level cache
      selectFile('hello.ts');
      await waitFor(() => expect(screen.getByTestId('monaco-editor')).toBeInTheDocument());
      expect(api.files.readFile).toHaveBeenCalledTimes(1);

      unmount();

      // Simulate plugin deactivation: clear the module-level cache
      clearFileCache();

      // Re-mount with the same file already selected in state
      const api2 = createViewerAPI();
      render(<FileViewer api={api2} />);

      selectFile('hello.ts');
      await waitFor(() => expect(api2.files.readFile).toHaveBeenCalledTimes(1));
      // api2 must have been called — proves the cache was cleared and re-fetched
    });
  });
});

describe('FileViewer tab menu shortcuts', () => {
  beforeEach(() => {
    fileState.reset();
    clearFileCache();
  });

  it('shows the Close binding the user has now, not a hard-coded one', async () => {
    const api = createViewerAPI();
    api.commands.getBinding = vi.fn((id: string) => (id === 'close-tab' ? 'Meta+Alt+W' : null));
    render(<FileViewer api={api} />);
    selectFile('hello.ts');

    fireEvent.contextMenu(await screen.findByTitle('hello.ts'));
    const close = await screen.findByTestId('files-tab-menu-close');
    expect(close).toHaveTextContent(formatShortcut('Meta+Alt+W'));
    expect(api.commands.getBinding).toHaveBeenCalledWith('close-tab');
  });
});


it.each(['report.html', 'REPORT.HTM'])('keeps editable HTML source and the saved preview snapshot for %s', async name => {
  const api = createViewerAPI();
  const source = '<script>globalThis.attack=true</script>\r\n<p>é &amp; 漢</p>';
  vi.mocked(api.files.readFile).mockResolvedValue(source);
  fileState.reset(); clearFileCache();
  selectFile(name);
  render(React.createElement(FileViewer, { api }));
  await screen.findByTestId('html-preview');
  fireEvent.click(screen.getByText('Source'));
  expect(screen.getByTestId('monaco-editor')).toHaveAttribute('data-source', source);
  expect(lastOnSave).toBeTypeOf('function');
  await act(async () => { await lastOnSave!('<p>saved</p>'); });
  expect(api.files.writeFile).toHaveBeenCalledWith(name, '<p>saved</p>');
  fireEvent.click(screen.getByText('Preview'));
  expect(screen.getByTestId('html-preview')).toBeInTheDocument();
  expect(document.querySelector('script')).toBeNull();
});
