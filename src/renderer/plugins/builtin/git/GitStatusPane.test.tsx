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

function renderPane(collapsedSections: Record<string, boolean> = {}, selectedFile: string | null = null) {
  const onSelect = vi.fn();
  const onToggle = vi.fn();
  render(
    <GitStatusPane {...partitionGitStatus(files)} collapsedSections={collapsedSections} selectedFile={selectedFile} onSelect={onSelect} onToggle={onToggle} />,
  );
  return { onSelect, onToggle };
}

describe('GitStatusPane', () => {
  it('renders the three sections with their files and colors', () => {
    const { onSelect, onToggle } = renderPane();
    for (const key of ['staged', 'changes', 'untracked']) {
      expect(screen.getByTestId(`section-${key}`)).toHaveAttribute('aria-expanded', 'true');
    }
    const row = screen.getByTestId('file-src/changed.ts');
    expect(row.querySelector('[aria-hidden="true"]')).toHaveClass('text-ctp-warning');
    expect(row).toHaveTextContent('Modified');

    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('src/changed.ts');
    fireEvent.click(screen.getByTestId('section-changes'));
    expect(onToggle).toHaveBeenCalledExactlyOnceWith('changes');
  });

  it('hides a collapsed section and marks the selected file as current', () => {
    renderPane({ changes: true }, 'src/staged.ts');
    expect(screen.getByTestId('section-changes')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('file-src/changed.ts')).not.toBeInTheDocument();
    expect(screen.getByTestId('file-src/staged.ts')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByTestId('file-new.ts')).not.toHaveAttribute('aria-current');
  });
});

describe('GitStatusPane with a clean tree', () => {
  it('renders nothing', () => {
    const { container } = render(
      <GitStatusPane {...partitionGitStatus([])} collapsedSections={{}} selectedFile={null} onSelect={vi.fn()} onToggle={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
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
