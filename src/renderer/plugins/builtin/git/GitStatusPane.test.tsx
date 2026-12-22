import React from 'react';
import { cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitStatusPane, partitionGitStatus, useGitSelectionPersistence } from './GitStatusPane';
import type { GitInfo, GitStatusFile } from '../../../../shared/types';

afterEach(() => {
  cleanup();
});

const files: GitStatusFile[] = [
  { path: 'src/staged.ts', status: 'M', staged: true },
  { path: 'src/changed.ts', status: 'M', staged: false },
  { path: 'new.ts', status: '??', staged: false },
  { path: 'also-new.ts', status: '?', staged: false },
];

const paths = (list: GitStatusFile[]) => list.map((f) => f.path);

describe('partitionGitStatus', () => {
  it('splits staged, changed and both untracked codes', () => {
    const result = partitionGitStatus(files);
    expect(paths(result.staged)).toEqual(['src/staged.ts']);
    expect(paths(result.unstaged)).toEqual(['src/changed.ts']);
    expect(paths(result.untracked)).toEqual(['new.ts', 'also-new.ts']);
    expect(result.totalChanges).toBe(4);
  });

  it('is empty for a clean tree', () => {
    expect(partitionGitStatus([])).toEqual({ staged: [], unstaged: [], untracked: [], totalChanges: 0 });
  });
});

function cardPane(collapsedSections: Record<string, boolean> = {}, selectedFile: string | null = null) {
  const onSelect = vi.fn();
  const onToggle = vi.fn();
  const view = render(
    <GitStatusPane host="card" {...partitionGitStatus(files)} collapsedSections={collapsedSections} selectedFile={selectedFile} onSelect={onSelect} onToggle={onToggle} />,
  );
  return { view, onSelect, onToggle };
}

function tabPane(expandedSections: Record<string, boolean> = {}, selectedFile: string | null = null, shown: GitStatusFile[] = files) {
  const calls = { onSelect: vi.fn(), onToggle: vi.fn(), onStage: vi.fn(), onUnstage: vi.fn(), onStageAll: vi.fn(), onUnstageAll: vi.fn() };
  const view = render(
    <GitStatusPane host="tab" {...partitionGitStatus(shown)} expandedSections={expandedSections} selectedFile={selectedFile} {...calls} />,
  );
  return { view, ...calls };
}

describe('GitStatusPane in a canvas card', () => {
  it('renders the three sections with their files, card colors and no row actions', () => {
    const { onSelect, onToggle } = cardPane();
    for (const key of ['staged', 'changes', 'untracked']) {
      expect(screen.getByTestId(`section-${key}`)).toHaveAttribute('aria-expanded', 'true');
    }
    const row = screen.getByTestId('file-src/changed.ts');
    expect(row.querySelector('[aria-hidden="true"]')).toHaveClass('text-ctp-warning');
    expect(row).toHaveTextContent('Modified');
    expect(screen.queryByTitle('Stage')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stage All' })).not.toBeInTheDocument();

    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('src/changed.ts');
    fireEvent.click(screen.getByTestId('section-changes'));
    expect(onToggle).toHaveBeenCalledExactlyOnceWith('changes');
  });

  it('hides a collapsed section and marks the selected file as current', () => {
    cardPane({ changes: true }, 'src/staged.ts');
    expect(screen.getByTestId('section-changes')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('file-src/changed.ts')).not.toBeInTheDocument();
    expect(screen.getByTestId('file-src/staged.ts')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByTestId('file-new.ts')).not.toHaveAttribute('aria-current');
  });
});

describe('GitStatusPane in the Git tab', () => {
  it('renders the three sections with tab colors and highlights the selection', () => {
    const { view, onToggle } = tabPane({}, 'src/changed.ts');
    expect(screen.getByRole('button', { name: /Staged \(1\)/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Changes \(1\)/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Untracked \(2\)/ })).toBeInTheDocument();
    expect(screen.getAllByText('M')[0]).toHaveClass('text-ctp-yellow');
    expect(screen.getByText('changed.ts').closest('.cursor-pointer')).toHaveClass('bg-surface-1');
    expect(screen.getByText('staged.ts').closest('.cursor-pointer')).not.toHaveClass('bg-surface-1');
    expect(view.container.querySelector('[aria-current]')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Changes \(1\)/ }));
    expect(onToggle).toHaveBeenCalledExactlyOnceWith('unstaged');
  });

  it('hides a collapsed section', () => {
    tabPane({ unstaged: false });
    expect(screen.queryByText('changed.ts')).not.toBeInTheDocument();
    expect(screen.getByText('staged.ts')).toBeInTheDocument();
  });

  it('stages and unstages rows without selecting them, and everything at once', () => {
    const { onSelect, onStage, onUnstage, onStageAll, onUnstageAll } = tabPane();
    fireEvent.click(screen.getByTitle('Unstage'));
    expect(onUnstage).toHaveBeenCalledExactlyOnceWith('src/staged.ts');
    fireEvent.click(screen.getAllByTitle('Stage')[0]);
    expect(onStage).toHaveBeenCalledExactlyOnceWith('src/changed.ts');
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Stage All' }));
    fireEvent.click(screen.getByRole('button', { name: 'Unstage All' }));
    expect(onStageAll).toHaveBeenCalledTimes(1);
    expect(onUnstageAll).toHaveBeenCalledTimes(1);
  });

  it('renders nothing for a clean tree', () => {
    const { view } = tabPane({}, null, []);
    expect(view.container).toBeEmptyDOMElement();
  });
});

describe('useGitSelectionPersistence', () => {
  const info = (status: GitStatusFile[]): GitInfo => ({
    hasGit: true, branch: 'main', branches: ['main'], status, log: [], remote: 'origin', ahead: 0, behind: 0, stashCount: 0, hasConflicts: false,
  });

  it('drops the selection on the second status without the file, not on a re-render', () => {
    const onDrop = vi.fn();
    const first = info([files[1]]);
    const hook = renderHook(({ gitInfo }: { gitInfo: GitInfo }) => useGitSelectionPersistence(gitInfo, 'gone.ts', () => onDrop()), { initialProps: { gitInfo: first } });
    hook.rerender({ gitInfo: first });
    expect(onDrop).not.toHaveBeenCalled();
    hook.rerender({ gitInfo: info([files[1]]) });
    expect(onDrop).toHaveBeenCalledTimes(1);
  });
});
