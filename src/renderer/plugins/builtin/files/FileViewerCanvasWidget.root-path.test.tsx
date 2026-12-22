import React from 'react';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { createMockAPI } from '../../testing';
import type { CanvasWidgetMetadata, PluginAPI } from '../../../../shared/plugin-types';

// The widget and its file tree are real; only the editor and layout around them are stubbed.
const editorProps = vi.hoisted(() => ({ current: null as null | { onSave?: (c: string) => unknown } }));

vi.mock('../canvas/ReadOnlyMonacoEditor', () => ({
  ReadOnlyMonacoEditor: (props: { value: string; onSave?: (c: string) => unknown }) => {
    editorProps.current = props;
    return React.createElement('div', { 'data-testid': 'editor' }, props.value);
  },
}));
vi.mock('../canvas/ResizableSidebar', () => ({
  ResizableSidebar: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
}));
vi.mock('../../../../renderer/stores/editorSettingsStore', () => ({
  useEditorSettingsStore: (sel: (s: { editorName: string; loadSettings: () => void }) => unknown) =>
    sel({ editorName: 'Editor', loadSettings: () => {} }),
}));

import { FileViewerCanvasWidget } from './FileViewerCanvasWidget';

function setup(projectId: string, projectPath: string) {
  const project = {
    ...createMockAPI().project,
    projectId,
    projectPath,
    listDirectory: vi.fn(async () => [{ name: 'a.ts', path: `${projectPath}/a.ts`, isDirectory: false }]),
    readFile: vi.fn(async () => 'from plugin api'),
    writeFile: vi.fn(async () => {}),
  };
  const api = createMockAPI({
    context: { mode: 'project', projectId, projectPath } as PluginAPI['context'],
    projects: {
      list: () => [
        { id: 'proj-a', name: 'A', path: '/proj-a' },
        { id: 'proj-b', name: 'B', path: '/proj-b' },
      ],
      getActive: () => null,
    } as PluginAPI['projects'],
    project,
  });
  const widget = (metadata: CanvasWidgetMetadata) => (
    <FileViewerCanvasWidget widgetId="w1" api={api} metadata={metadata} onUpdateMetadata={vi.fn()} size={{ width: 400, height: 300 }} />
  );
  return { project, widget };
}

describe('FileViewerCanvasWidget — the chosen folder under the project-scoped API (#6129)', () => {
  const readTree = vi.fn(async (_dirPath: string) => [{ name: 'a.ts', path: 'unused', isDirectory: false }]);
  const read = vi.fn(async (_filePath: string) => 'from disk');
  const write = vi.fn(async (_filePath: string, _content: string) => {});

  beforeEach(() => {
    editorProps.current = null;
    readTree.mockClear();
    read.mockClear();
    write.mockClear();
    window.clubhouse.file.readTree = readTree;
    window.clubhouse.file.read = read;
    window.clubhouse.file.write = write;
    window.clubhouse.git.listWorktrees = vi.fn(async () => []);
  });

  async function openAndSave() {
    expect(await screen.findByTitle('a.ts')).toBeInTheDocument();
    await screen.findByTestId('editor');
    await act(async () => { await editorProps.current!.onSave!('edited'); });
  }

  it.each([
    ['a selected worktree', 'proj-a', '/proj-a', { projectId: 'proj-a', rootPath: '/proj-a/.clubhouse/agents/w1' } as CanvasWidgetMetadata, '/proj-a/.clubhouse/agents/w1'],
    ['another project than the active one', 'proj-b', '/proj-b', { projectId: 'proj-a' } as CanvasWidgetMetadata, '/proj-a'],
  ])('lists, reads and saves in %s', async (_label, activeId, activePath, metadata, root) => {
    const { project, widget } = setup(activeId, activePath);
    render(widget({ ...metadata, filePath: 'a.ts' }));
    await openAndSave();

    expect(readTree).toHaveBeenCalledWith(root);
    expect(read).toHaveBeenCalledWith(`${root}/a.ts`);
    expect(write).toHaveBeenCalledWith(`${root}/a.ts`, 'edited');
    expect(project.listDirectory).not.toHaveBeenCalled();
    expect(project.readFile).not.toHaveBeenCalled();
    expect(project.writeFile).not.toHaveBeenCalled();
  });

  it.each(['/proj-a', '/proj-a/'])('keeps the plugin API for the active main checkout (%s)', async (rootPath) => {
    const { project, widget } = setup('proj-a', '/proj-a');
    render(widget({ projectId: 'proj-a', rootPath, filePath: 'a.ts' }));
    await openAndSave();

    expect(project.listDirectory).toHaveBeenCalledWith('.');
    expect(project.readFile).toHaveBeenCalledWith('a.ts');
    expect(project.writeFile).toHaveBeenCalledWith('a.ts', 'edited');
    expect(readTree).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('reloads the tree when the folder changes, in both directions', async () => {
    const { project, widget } = setup('proj-a', '/proj-a');
    const { rerender } = render(widget({ projectId: 'proj-a' }));
    await waitFor(() => expect(project.listDirectory).toHaveBeenCalledTimes(1));

    rerender(widget({ projectId: 'proj-a', rootPath: '/proj-a/.clubhouse/agents/w1' }));
    await waitFor(() => expect(readTree).toHaveBeenCalledWith('/proj-a/.clubhouse/agents/w1'));

    rerender(widget({ projectId: 'proj-a', rootPath: '/proj-a' }));
    await waitFor(() => expect(project.listDirectory).toHaveBeenCalledTimes(2));
  });

  it('lists a subfolder under the selected worktree', async () => {
    readTree.mockResolvedValueOnce([{ name: 'src', path: 'unused', isDirectory: true }]);
    const { project, widget } = setup('proj-a', '/proj-a');
    render(widget({ projectId: 'proj-a', rootPath: '/wt/' }));

    fireEvent.click(await screen.findByTitle('src'));
    await screen.findByTitle('src/a.ts');
    expect(readTree).toHaveBeenLastCalledWith('/wt/src');
    expect(project.listDirectory).not.toHaveBeenCalled();
  });

  it('lists and reads nothing for a project that is not open', async () => {
    const { project, widget } = setup('proj-b', '/proj-b');
    render(widget({ projectId: 'closed', filePath: 'a.ts' }));
    await screen.findByText(/Loading/);
    await waitFor(() => expect(screen.getAllByText(/Loading/)).toHaveLength(1));

    expect(project.listDirectory).not.toHaveBeenCalled();
    expect(project.readFile).not.toHaveBeenCalled();
    expect(readTree).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});
