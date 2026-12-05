import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { CanvasFileTree } from './CanvasFileTree';
import type { PluginAPI } from '../../../../shared/plugin-types';
import type { FileNode } from '../../../../shared/types';

function makeStubApi(): PluginAPI {
  return {
    project: {
      listDirectory: vi.fn(async () => []),
    },
  } as unknown as PluginAPI;
}

function renderTree(options: {
  fileLoader: (dirPath: string) => Promise<FileNode[]>;
  showHidden?: boolean;
  selectedPath?: string | null;
  onSelectFile?: (path: string) => void;
}) {
  const onSelectFile = options.onSelectFile ?? vi.fn();
  const result = render(
    <CanvasFileTree
      api={makeStubApi()}
      projectPath="/project"
      isAppMode={false}
      selectedPath={options.selectedPath ?? null}
      showHidden={options.showHidden ?? false}
      onSelectFile={onSelectFile}
      fileLoader={options.fileLoader}
    />,
  );
  return { ...result, onSelectFile };
}

describe('CanvasFileTree — extension icon mapping', () => {
  it('maps standard, multi-dot, uppercase, extensionless, and dotfile names to expected icon classes', async () => {
    const fileLoader = vi.fn(async () => [
      { name: 'file.ts', path: 'file.ts', isDirectory: false },
      { name: 'style.scss', path: 'style.scss', isDirectory: false },
      { name: 'README.md', path: 'README.md', isDirectory: false },
      { name: 'Makefile', path: 'Makefile', isDirectory: false },
      { name: 'my.config.json', path: 'my.config.json', isDirectory: false },
      { name: 'FILE.TS', path: 'FILE.TS', isDirectory: false },
      { name: '.py', path: '.py', isDirectory: false },
    ]);

    renderTree({ fileLoader, showHidden: true });
    await screen.findByText('file.ts');

    const iconClass = (title: string) => {
      const svg = screen.getByTitle(title).querySelector('svg');
      return svg?.getAttribute('class') ?? '';
    };

    expect(iconClass('file.ts')).toContain('text-ctp-info');
    expect(iconClass('style.scss')).toContain('text-ctp-info');
    expect(iconClass('README.md')).toContain('text-ctp-success');
    expect(iconClass('Makefile')).toContain('text-ctp-subtext0');
    expect(iconClass('my.config.json')).toContain('text-ctp-warning');
    expect(iconClass('FILE.TS')).toContain('text-ctp-info');
    // Dot at index 0 yields empty extension (not "py" -> text-ctp-success)
    expect(iconClass('.py')).toContain('text-ctp-subtext0');
  });
});

describe('CanvasFileTree — hidden file filtering', () => {
  const treeWithHidden: FileNode[] = [
    { name: '.git', path: '.git', isDirectory: true },
    { name: '.env', path: '.env', isDirectory: false },
    {
      name: 'src',
      path: 'src',
      isDirectory: true,
      children: [
        { name: '.hidden', path: 'src/.hidden', isDirectory: false },
        { name: 'app.ts', path: 'src/app.ts', isDirectory: false },
      ],
    },
    { name: 'index.ts', path: 'index.ts', isDirectory: false },
  ];

  it('filters dot-prefixed entries at root and recursively within directories when showHidden is false', async () => {
    const fileLoader = vi.fn(async () => treeWithHidden);
    renderTree({ fileLoader, showHidden: false });

    await screen.findByText('src');
    expect(screen.getByText('index.ts')).toBeInTheDocument();
    expect(screen.queryByText('.git')).not.toBeInTheDocument();
    expect(screen.queryByText('.env')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTitle('src'));
    expect(screen.getByText('app.ts')).toBeInTheDocument();
    expect(screen.queryByText('.hidden')).not.toBeInTheDocument();
  });

  it('renders dot-prefixed entries at root and within directories when showHidden is true', async () => {
    const fileLoader = vi.fn(async () => treeWithHidden);
    renderTree({ fileLoader, showHidden: true });

    await screen.findByText('.git');
    expect(screen.getByText('.env')).toBeInTheDocument();

    fireEvent.click(screen.getByTitle('src'));
    expect(screen.getByText('.hidden')).toBeInTheDocument();
    expect(screen.getByText('app.ts')).toBeInTheDocument();
  });
});

describe('CanvasFileTree — expand, collapse, and lazy loading', () => {
  it('lazy-loads directory children on first expand and preserves sibling nodes', async () => {
    const fileLoader = vi.fn(async (dirPath: string): Promise<FileNode[]> => {
      if (dirPath === '') {
        return [
          { name: 'src', path: 'src', isDirectory: true },
          { name: 'index.ts', path: 'index.ts', isDirectory: false },
        ];
      }
      if (dirPath === 'src') {
        return [
          { name: 'app.ts', path: 'src/app.ts', isDirectory: false },
          { name: 'utils', path: 'src/utils', isDirectory: true },
        ];
      }
      if (dirPath === 'src/utils') {
        return [{ name: 'helpers.ts', path: 'src/utils/helpers.ts', isDirectory: false }];
      }
      return [];
    });

    const { onSelectFile } = renderTree({ fileLoader });
    await screen.findByText('src');
    expect(fileLoader).toHaveBeenCalledTimes(1);
    expect(fileLoader).toHaveBeenCalledWith('');

    // Expand root directory -> lazy loads children
    fireEvent.click(screen.getByTitle('src'));
    await screen.findByText('app.ts');
    expect(screen.getByText('utils')).toBeInTheDocument();
    expect(screen.getByText('index.ts')).toBeInTheDocument();
    expect(fileLoader).toHaveBeenCalledWith('src');

    // Expand nested directory -> updates nested children
    fireEvent.click(screen.getByTitle('src/utils'));
    await screen.findByText('helpers.ts');
    expect(fileLoader).toHaveBeenCalledWith('src/utils');

    // Clicking a file reports its path
    fireEvent.click(screen.getByTitle('src/utils/helpers.ts'));
    expect(onSelectFile).toHaveBeenCalledWith('src/utils/helpers.ts');

    // Collapse and re-expand already loaded directory -> does not re-fetch
    fireEvent.click(screen.getByTitle('src'));
    expect(screen.queryByText('app.ts')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTitle('src'));
    expect(screen.getByText('app.ts')).toBeInTheDocument();
    expect(fileLoader).toHaveBeenCalledTimes(3);
  });

  it('tracks multiple expanded directories independently', async () => {
    const fileLoader = vi.fn(async (dirPath: string): Promise<FileNode[]> => {
      if (dirPath === '') {
        return [
          { name: 'src', path: 'src', isDirectory: true, children: [{ name: 'a.ts', path: 'src/a.ts', isDirectory: false }] },
          { name: 'lib', path: 'lib', isDirectory: true, children: [{ name: 'b.ts', path: 'lib/b.ts', isDirectory: false }] },
        ];
      }
      return [];
    });

    renderTree({ fileLoader });
    await screen.findByText('src');

    fireEvent.click(screen.getByTitle('src'));
    fireEvent.click(screen.getByTitle('lib'));
    expect(screen.getByText('a.ts')).toBeInTheDocument();
    expect(screen.getByText('b.ts')).toBeInTheDocument();

    // Collapsing src leaves lib expanded
    fireEvent.click(screen.getByTitle('src'));
    expect(screen.queryByText('a.ts')).not.toBeInTheDocument();
    expect(screen.getByText('b.ts')).toBeInTheDocument();
  });

  it('does not lazy-load directories whose children array is already loaded (even when empty)', async () => {
    const fileLoader = vi.fn(async () => [
      { name: 'empty', path: 'empty', isDirectory: true, children: [] },
      { name: 'preloaded', path: 'preloaded', isDirectory: true, children: [{ name: 'x.ts', path: 'preloaded/x.ts', isDirectory: false }] },
    ]);

    renderTree({ fileLoader });
    await screen.findByText('empty');

    fireEvent.click(screen.getByTitle('empty'));
    fireEvent.click(screen.getByTitle('preloaded'));

    await waitFor(() => {
      expect(screen.getByText('x.ts')).toBeInTheDocument();
    });
    expect(fileLoader).toHaveBeenCalledTimes(1);
  });
});
