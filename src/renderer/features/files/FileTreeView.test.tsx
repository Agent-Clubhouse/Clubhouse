import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FileNode } from '../../../shared/types';
import { FileTreeView } from './FileTreeView';

const dir = (path: string, children?: FileNode[]): FileNode =>
  ({ name: path.split('/').pop()!, path, isDirectory: true, ...(children ? { children } : {}) });
const file = (path: string): FileNode => ({ name: path.split('/').pop()!, path, isDirectory: false });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const listing = (entries: Record<string, FileNode[]>) => vi.fn(async (path: string) => entries[path] ?? []);

function fileTree(loadDir: (path: string) => Promise<FileNode[]>, options: {
  showHidden?: boolean; selectedPath?: string | null; onSelectFile?: (path: string) => void;
} = {}) {
  return (
    <FileTreeView loadDir={loadDir} showHidden={options.showHidden ?? false}
      selectedPath={options.selectedPath ?? null} onSelectFile={options.onSelectFile ?? (() => {})} />
  );
}

describe('FileTreeView', () => {
  it('lists a folder on first open only, and reports the selected file', async () => {
    const loadDir = listing({ '': [dir('src')], src: [file('src/app.ts')] });
    const onSelectFile = vi.fn();
    render(fileTree(loadDir, { onSelectFile }));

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
    const view = render(fileTree(loadDir, { selectedPath: 'a.ts' }));

    expect(await screen.findByTitle('a.ts')).toHaveClass('bg-surface-1', 'text-[11px]');
    expect(screen.queryByText('.env')).not.toBeInTheDocument();
    view.rerender(fileTree(loadDir, { showHidden: true }));
    expect(screen.getByText('.env')).toBeInTheDocument();
  });

  it('drops a root listing that answers after the loader changed', async () => {
    const old = deferred<FileNode[]>();
    const view = render(fileTree(() => old.promise));
    view.rerender(fileTree(listing({ '': [file('current.ts')] })));
    await screen.findByText('current.ts');

    await act(async () => { old.resolve([file('stale.ts')]); await old.promise; });
    expect(screen.queryByText('stale.ts')).not.toBeInTheDocument();
    expect(screen.getByText('current.ts')).toBeInTheDocument();
  });

  it('drops a folder listing that answers after the loader changed', async () => {
    const old = deferred<FileNode[]>();
    const view = render(fileTree((path) => path ? old.promise : Promise.resolve([dir('src')])));
    fireEvent.click(await screen.findByTitle('src'));

    view.rerender(fileTree(listing({ '': [dir('src')] })));
    await screen.findByTitle('src');
    await act(async () => { old.resolve([file('src/stale.ts')]); await old.promise; });
    expect(screen.queryByText('stale.ts')).not.toBeInTheDocument();
  });
});

describe('FileTreeView icons', () => {
  const names = ['a.ts', 'b.md', 'c.json', 'Makefile', '.py'];
  const colors = ['text-ctp-info', 'text-ctp-success', 'text-ctp-warning', 'text-ctp-subtext0', 'text-ctp-subtext0'];

  it('colours a file by its extension', async () => {
    render(fileTree(listing({ '': names.map(file) }), { showHidden: true }));
    await screen.findByText('a.ts');
    names.forEach((name, i) => expect(screen.getByTitle(name).querySelector('svg')).toHaveClass(colors[i]));
  });
});
