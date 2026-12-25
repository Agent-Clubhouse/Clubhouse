import React from 'react';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { createMockAPI } from '../../testing';
import { createUIAPI } from '../../plugin-api-ui';
import { useToastStore } from '../../../stores/toastStore';
import { manifest as filesManifest } from './manifest';
import type { PluginAPI, PluginContext } from '../../../../shared/plugin-types';

const editorProps = vi.hoisted(() => ({
  current: null as null | { value: string; draft?: string; filePath: string; onSave?: (c: string) => unknown; onChange?: (c: string) => void },
}));

vi.mock('../canvas/ReadOnlyMonacoEditor', async (importOriginal) => ({
  ...await importOriginal<typeof import('../canvas/ReadOnlyMonacoEditor')>(),
  ReadOnlyMonacoEditor: (props: { value: string; draft?: string; filePath: string; onSave?: (c: string) => unknown; onChange?: (c: string) => void }) => {
    editorProps.current = props;
    return React.createElement('div', { 'data-testid': 'editor' }, `${props.filePath}:${props.value}`);
  },
}));
vi.mock('../canvas/CanvasFileTree', () => ({ CanvasFileTree: () => null }));
vi.mock('../canvas/ResizableSidebar', () => ({
  ResizableSidebar: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
}));
vi.mock('./MarkdownPreview', () => ({ MarkdownPreview: () => null }));
vi.mock('../../../../renderer/stores/editorSettingsStore', () => ({
  useEditorSettingsStore: (sel: (s: { editorName: string; loadSettings: () => void }) => unknown) =>
    sel({ editorName: 'Editor', loadSettings: () => {} }),
}));

import { FileViewerCanvasWidget, clearCanvasFileDrafts } from './FileViewerCanvasWidget';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function setup(uiOverride?: PluginAPI['ui']) {
  const reads = new Map<string, ReturnType<typeof deferred<string>>>();
  const writeFile = vi.fn(async () => {});
  const showError = vi.fn();
  const base = createMockAPI();
  const api = createMockAPI({
    context: { mode: 'project', projectId: 'p1', projectPath: '/p' } as PluginAPI['context'],
    projects: { list: () => [{ id: 'p1', name: 'Proj', path: '/p' }], getActive: () => null } as unknown as PluginAPI['projects'],
    project: {
      ...base.project,
      readFile: vi.fn((rel: string) => {
        const d = deferred<string>();
        reads.set(rel, d);
        return d.promise;
      }),
      writeFile,
    },
    ui: uiOverride ?? { ...base.ui, showError },
  });
  const props = (filePath: string) => ({
    widgetId: 'w1',
    api,
    metadata: { projectId: 'p1', filePath },
    onUpdateMetadata: vi.fn(),
    size: { width: 400, height: 300 },
  }) as unknown as React.ComponentProps<typeof FileViewerCanvasWidget>;
  return { api, reads, writeFile, showError, props };
}

describe('FileViewerCanvasWidget — stale reads', () => {
  beforeEach(() => {
    editorProps.current = null;
    clearCanvasFileDrafts();
    useToastStore.setState({ toasts: [] });
  });

  it('ignores a late read for a previously selected file and never saves it over the new file', async () => {
    const { reads, writeFile, props } = setup();
    const { rerender } = render(<FileViewerCanvasWidget {...props('a.ts')} />);
    await waitFor(() => expect(reads.has('a.ts')).toBe(true));

    // Switch to B before A's read resolves
    rerender(<FileViewerCanvasWidget {...props('b.ts')} />);
    await waitFor(() => expect(reads.has('b.ts')).toBe(true));

    await act(async () => { reads.get('a.ts')!.resolve('A content'); });
    expect(screen.queryByTestId('editor')).toBeNull();
    expect(screen.getByText(/Loading/)).toBeInTheDocument();

    await act(async () => { reads.get('b.ts')!.resolve('B content'); });
    expect(screen.getByTestId('editor').textContent).toBe('b.ts:B content');

    await act(async () => { await editorProps.current!.onSave!('B edited'); });
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile).toHaveBeenCalledWith('b.ts', 'B edited');
  });

  it('does not open a failed read in the editor, so the error text cannot be saved', async () => {
    const { reads, writeFile, props } = setup();
    render(<FileViewerCanvasWidget {...props('a.ts')} />);
    await waitFor(() => expect(reads.has('a.ts')).toBe(true));

    await act(async () => { reads.get('a.ts')!.reject(new Error('EIO')); });
    expect(screen.queryByTestId('editor')).toBeNull();
    expect(screen.getByText('EIO')).toBeInTheDocument();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('opens an out-of-project worktree file readonly after a scope denial and prevents saving', async () => {
    const { reads, writeFile, props } = setup();
    window.clubhouse.file.preview = vi.fn(async () => ({ path: '/scratch/a.ts', preview: { kind: 'text', name: 'a.ts', size: 7, text: 'outside' } }));
    render(<FileViewerCanvasWidget {...props('a.ts')} />);
    await waitFor(() => expect(reads.has('a.ts')).toBe(true));
    await act(async () => { reads.get('a.ts')!.reject(new Error('Access denied: path "/p/a.ts" is outside allowed project directories')); });
    expect(await screen.findByTestId('editor')).toHaveTextContent('outside');
    expect(window.clubhouse.file.preview).toHaveBeenCalledWith('/p/a.ts');
    expect(editorProps.current!.onSave).toBeUndefined();
    expect(screen.getByText('Read-only')).toBeInTheDocument();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('surfaces a failed save', async () => {
    const { reads, writeFile, showError, props } = setup();
    writeFile.mockRejectedValueOnce(new Error('EACCES'));
    render(<FileViewerCanvasWidget {...props('a.ts')} />);
    await waitFor(() => expect(reads.has('a.ts')).toBe(true));
    await act(async () => { reads.get('a.ts')!.resolve('A content'); });

    await act(async () => { await editorProps.current!.onSave!('A edited'); });
    expect(showError).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
  });

  it('shows an error toast with the plugin name via createUIAPI when saving fails and keeps the draft unsaved (#6413)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ctx: PluginContext = {
      pluginId: filesManifest.id,
      pluginPath: '',
      scope: 'project',
      projectId: 'p1',
      projectPath: '/p',
      subscriptions: [],
      settings: {},
    };
    const { reads, writeFile, props } = setup(createUIAPI(ctx, filesManifest));
    writeFile.mockRejectedValueOnce(new Error('EACCES'));

    try {
      render(<FileViewerCanvasWidget {...props('a.ts')} />);
      await waitFor(() => expect(reads.has('a.ts')).toBe(true));
      await act(async () => { reads.get('a.ts')!.resolve('A content'); });

      act(() => { editorProps.current!.onChange!('A edited'); });
      expect(editorProps.current!.draft).toBe('A edited');

      await act(async () => { await editorProps.current!.onSave!('A edited'); });

      expect(errorSpy).toHaveBeenCalledWith('[Plugin Error] Failed to save: Error: EACCES');
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({
          type: 'error',
          message: 'Files: Failed to save: Error: EACCES',
        }),
      ]);
      expect(editorProps.current!.draft).toBe('A edited');
      expect(editorProps.current!.value).toBe('A content');
    } finally {
      errorSpy.mockRestore();
    }
  });
});


it.each(['report.html', 'REPORT.HTM'])('keeps Canvas HTML source read-only and preserves its original text for %s', async name => {
  const { reads, props } = setup();
  const source = '<script>globalThis.attack=true</script>\r\n<p>é &amp; 漢</p>';
  render(<FileViewerCanvasWidget {...props(name)} />);
  await waitFor(() => expect(reads.has(name)).toBe(true));
  await act(async () => reads.get(name)!.resolve(source));
  expect(screen.getByTestId('html-preview')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Source' }));
  expect(editorProps.current!.value).toBe(source);
  expect(document.querySelector('script')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect(screen.getByTestId('html-preview')).toBeInTheDocument();
});
