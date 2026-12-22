import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FileNode } from '../../../shared/types';
import { FileTreeView, type FileTreeRowActions } from './FileTreeView';

const dir = (path: string, children?: FileNode[]): FileNode =>
  ({ name: path.split('/').pop()!, path, isDirectory: true, ...(children ? { children } : {}) });
const file = (path: string): FileNode => ({ name: path.split('/').pop()!, path, isDirectory: false });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const listing = (entries: Record<string, FileNode[]>) => vi.fn(async (path: string) => entries[path] ?? []);

function lazyTree(host: 'card' | 'panel', loadDir: (path: string) => Promise<FileNode[]>, options: {
  showHidden?: boolean; selectedPath?: string | null; onSelectFile?: (path: string) => void;
} = {}) {
  return (
    <FileTreeView host={host} loadDir={loadDir} showHidden={options.showHidden ?? false}
      selectedPath={options.selectedPath ?? null} onSelectFile={options.onSelectFile ?? (() => {})} />
  );
}

function rowActions(overrides: Partial<FileTreeRowActions> = {}): FileTreeRowActions {
  return {
    focused: null, gitMap: new Map(), projectPath: '/p', multiSelectedPaths: new Set(), dropTargetPath: null,
    filterMatchInfo: new Map(), onDoubleClick: vi.fn(), onClickWithMods: vi.fn(), onContextMenu: vi.fn(),
    onDragStart: vi.fn(), onDragOver: vi.fn(), onDragLeave: vi.fn(), onDrop: vi.fn(), ...overrides,
  };
}

function tabTree(nodes: FileNode[], options: {
  expanded?: Set<string>; selected?: string | null; onToggle?: (path: string) => void;
  onSelect?: (path: string) => void; actions?: FileTreeRowActions;
} = {}) {
  return (
    <FileTreeView host="tab" nodes={nodes} emptyText="No files found" expanded={options.expanded ?? new Set()}
      selected={options.selected ?? null} onToggle={options.onToggle ?? (() => {})}
      onSelect={options.onSelect ?? (() => {})} rowActions={options.actions ?? rowActions()} />
  );
}

describe.each(['card', 'panel'] as const)('FileTreeView host="%s"', (host) => {
  it('lists a folder on first open only, and reports the selected file', async () => {
    const loadDir = listing({ '': [dir('src')], src: [file('src/app.ts')] });
    const onSelectFile = vi.fn();
    render(lazyTree(host, loadDir, { onSelectFile }));

    fireEvent.click(await screen.findByTitle('src'));
    fireEvent.click(await screen.findByTitle('src/app.ts'));
    expect(onSelectFile).toHaveBeenCalledWith('src/app.ts');

    fireEvent.click(screen.getByTitle('src'));
    expect(screen.queryByText('app.ts')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTitle('src'));
    expect(screen.getByText('app.ts')).toBeInTheDocument();
    expect(loadDir.mock.calls).toEqual([[''], ['src']]);
  });

  it('hides dot entries unless asked and marks the selected row', async () => {
    const loadDir = listing({ '': [file('.env'), file('a.ts')] });
    const view = render(lazyTree(host, loadDir, { selectedPath: 'a.ts' }));

    expect(await screen.findByTitle('a.ts')).toHaveClass('bg-surface-1', 'text-[11px]');
    expect(screen.queryByText('.env')).not.toBeInTheDocument();
    view.rerender(lazyTree(host, loadDir, { showHidden: true }));
    expect(screen.getByText('.env')).toBeInTheDocument();
  });

  it('drops a root listing that answers after the loader changed', async () => {
    const old = deferred<FileNode[]>();
    const view = render(lazyTree(host, () => old.promise));
    view.rerender(lazyTree(host, listing({ '': [file('current.ts')] })));
    await screen.findByText('current.ts');

    await act(async () => { old.resolve([file('stale.ts')]); await old.promise; });
    expect(screen.queryByText('stale.ts')).not.toBeInTheDocument();
    expect(screen.getByText('current.ts')).toBeInTheDocument();
  });

  it('drops a folder listing that answers after the loader changed', async () => {
    const old = deferred<FileNode[]>();
    const view = render(lazyTree(host, (path) => path ? old.promise : Promise.resolve([dir('src')])));
    fireEvent.click(await screen.findByTitle('src'));

    view.rerender(lazyTree(host, listing({ '': [dir('src')] })));
    await screen.findByTitle('src');
    await act(async () => { old.resolve([file('src/stale.ts')]); await old.promise; });
    expect(screen.queryByText('stale.ts')).not.toBeInTheDocument();
  });
});

describe('FileTreeView host="tab"', () => {
  it('draws the rows it is given, with tree semantics, git status and toggling', () => {
    const onToggle = vi.fn();
    const onSelect = vi.fn();
    const onDoubleClick = vi.fn();
    render(tabTree([dir('/p/src', [file('/p/src/app.ts')])], {
      expanded: new Set(['/p/src']), selected: '/p/src/app.ts', onToggle, onSelect,
      actions: rowActions({ gitMap: new Map([['src/app.ts', 'M']]), onDoubleClick }),
    }));

    const [folder, leaf] = screen.getAllByRole('treeitem');
    expect(folder).toHaveAttribute('aria-expanded', 'true');
    expect(leaf).toHaveAttribute('aria-level', '2');
    expect(leaf).toHaveAttribute('aria-selected', 'true');
    expect(leaf).toHaveAttribute('draggable', 'true');
    expect(leaf).toHaveTextContent('app.tsM');
    fireEvent.click(folder);
    fireEvent.click(leaf);
    fireEvent.doubleClick(leaf);
    expect(onToggle).toHaveBeenCalledWith('/p/src');
    expect(onSelect).toHaveBeenCalledWith('/p/src/app.ts');
    expect(onDoubleClick).toHaveBeenCalledWith('/p/src/app.ts');
  });

  it('sends a modified click to multi-select instead of opening', () => {
    const onSelect = vi.fn();
    const onClickWithMods = vi.fn();
    render(tabTree([file('/p/a.ts')], { onSelect, actions: rowActions({ onClickWithMods }) }));

    fireEvent.click(screen.getByRole('treeitem'), { metaKey: true });
    expect(onClickWithMods).toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('shows the empty text when there is nothing to draw', () => {
    render(tabTree([]));
    expect(screen.getByText('No files found')).toBeInTheDocument();
  });
});

describe('FileTreeView icons', () => {
  const names = ['a.ts', 'b.md', 'c.json', 'Makefile', '.py'];
  const colors = ['text-ctp-info', 'text-ctp-success', 'text-ctp-warning', 'text-ctp-subtext0', 'text-ctp-subtext0'];

  it('colours a file the same in every host', async () => {
    const tab = render(tabTree(names.map(file)));
    screen.getAllByRole('treeitem').forEach((row, i) => expect(row.querySelector('svg')).toHaveClass(colors[i]));
    tab.unmount();

    for (const host of ['card', 'panel'] as const) {
      const view = render(lazyTree(host, listing({ '': names.map(file) }), { showHidden: true }));
      await screen.findByText('a.ts');
      names.forEach((name, i) => expect(screen.getByTitle(name).querySelector('svg')).toHaveClass(colors[i]));
      view.unmount();
    }
  });
});
