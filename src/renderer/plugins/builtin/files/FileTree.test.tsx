import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { FileTree } from './FileTree';
import { fileState } from './state';
import { createMockAPI } from '../../testing';
import type { FileNode } from '../../../../shared/types';

/** A tree row's highlight for the selected or keyboard-focused item (hover: variants excluded). */
const ACTIVE = /(^|\s)bg-surface-0(\s|$)/;

function activeRow(container: HTMLElement): Element | null {
  return Array.from(container.querySelectorAll('[role="treeitem"]')).find((el) => ACTIVE.test(el.className)) ?? null;
}

/**
 * The toolbar's buttons: New file stays visible; the rest live in the More menu.
 * Returns an element to click: the menu item (opening the menu first).
 */
function getByTitleOrMenu(label: string): HTMLElement {
  if (!screen.queryByRole('menu', { name: 'More file actions' })) {
    fireEvent.click(screen.getByTestId('files-more-btn'));
  }
  // Items with a shortcut include it in their accessible name.
  return screen.getByRole('menuitem', { name: new RegExp(`^${label}`) });
}

const MOCK_TREE: FileNode[] = [
  {
    name: 'src',
    path: '/project/src',
    isDirectory: true,
    children: [
      { name: 'index.ts', path: '/project/src/index.ts', isDirectory: false },
      { name: 'utils.ts', path: '/project/src/utils.ts', isDirectory: false },
    ],
  },
  { name: 'README.md', path: '/project/README.md', isDirectory: false },
  { name: 'package.json', path: '/project/package.json', isDirectory: false },
];

/** Creates a readTree mock that returns MOCK_TREE for root and [] for other paths (like worktree listing). */
function mockReadTree(overrideFn?: (...args: unknown[]) => Promise<FileNode[]>) {
  return vi.fn(async (path: string, _opts?: unknown) => {
    if (overrideFn) return overrideFn(path, _opts);
    // Return tree only for root path, empty for worktree listing
    if (path === '.' || path === '/project') return MOCK_TREE;
    return [];
  });
}

function createFilesAPI(overrides?: Partial<ReturnType<typeof createMockAPI>>) {
  const base = createMockAPI();
  return createMockAPI({
    files: {
      ...base.files,
      readTree: mockReadTree(),
      ...overrides?.files,
    },
    git: {
      ...base.git,
      status: vi.fn(async () => [
        { path: 'src/index.ts', status: 'M', staged: false },
        { path: 'README.md', status: '?', staged: false },
        { path: 'deleted.ts', status: 'D', staged: true },
      ]),
      currentBranch: vi.fn(async () => 'main'),
      ...overrides?.git,
    },
    context: {
      mode: 'project',
      projectId: 'test-project',
      projectPath: '/project',
      ...overrides?.context,
    },
    settings: {
      get: () => false,
      getAll: () => ({}),
      onChange: () => ({ dispose: () => {} }),
      ...overrides?.settings,
    },
    storage: {
      ...base.storage,
      ...overrides?.storage,
    },
    ...overrides,
  });
}

describe('FileTree', () => {
  beforeEach(() => {
    fileState.reset();
  });

  it('renders tree from api.files.readTree()', async () => {
    const api = createFilesAPI();
    render(<FileTree api={api} />);

    expect(await screen.findByText('src')).toBeInTheDocument();
    expect(screen.getByText('README.md')).toBeInTheDocument();
    expect(screen.getByText('package.json')).toBeInTheDocument();
  });

  it('shows directory chevrons, expand on click shows children', async () => {
    const api = createFilesAPI();
    render(<FileTree api={api} />);

    const srcDir = await screen.findByText('src');
    expect(srcDir).toBeInTheDocument();

    // Click the directory to expand
    fireEvent.click(srcDir);

    await waitFor(() => {
      expect(screen.getByText('index.ts')).toBeInTheDocument();
      expect(screen.getByText('utils.ts')).toBeInTheDocument();
    });
  });

  it('clicking file calls fileState.setSelectedPath()', async () => {
    const api = createFilesAPI();
    render(<FileTree api={api} />);

    const readme = await screen.findByText('README.md');
    fireEvent.click(readme);

    expect(fileState.selectedPath).toBe('README.md');
  });

  it('opens Windows file paths relative to the project root', async () => {
    const projectPath = 'C:\\project';
    const readTree = vi.fn(async (path: string) => {
      if (path === '.') {
        return [{ name: 'sample.ts', path: `${projectPath}\\sample.ts`, isDirectory: false }];
      }
      return [];
    });
    const api = createFilesAPI({
      files: { ...createMockAPI().files, readTree },
      context: { mode: 'project', projectId: 'test-project', projectPath },
    });

    render(<FileTree api={api} />);
    fireEvent.click(await screen.findByText('sample.ts'));

    expect(fileState.selectedPath).toBe('sample.ts');
  });

  it('refresh button calls api.files.readTree()', async () => {
    const readTree = mockReadTree();
    const api = createFilesAPI({
      files: { ...createMockAPI().files, readTree },
    });

    render(<FileTree api={api} />);
    await screen.findByText('src'); // wait for initial load

    const refreshBtn = getByTitleOrMenu('Refresh');
    fireEvent.click(refreshBtn);

    // readTree is called on mount (root + worktrees) and on refresh
    await waitFor(() => {
      const rootCalls = readTree.mock.calls.filter((c: unknown[]) => c[0] === '.');
      expect(rootCalls.length).toBeGreaterThanOrEqual(2);
    });
  });

  it('shows git status badges (M for modified, U for untracked)', async () => {
    const api = createFilesAPI();
    render(<FileTree api={api} />);

    // Expand src to see index.ts which has status 'M'
    const srcDir = await screen.findByText('src');
    fireEvent.click(srcDir);

    await waitFor(() => {
      expect(screen.getByText('M')).toBeInTheDocument(); // Modified
      expect(screen.getByText('U')).toBeInTheDocument(); // Untracked (? -> U)
    });
  });

  it('context menu: new file calls api.files.writeFile()', async () => {
    const writeFile = vi.fn(async () => {});
    const showInput = vi.fn(async () => 'newfile.ts');
    const api = createFilesAPI({
      files: { ...createMockAPI().files, readTree: mockReadTree(), writeFile },
      ui: { ...createMockAPI().ui, showInput },
    });

    render(<FileTree api={api} />);

    // Right-click on the src directory (which is a directory, so new file goes inside it)
    const srcDir = await screen.findByText('src');
    fireEvent.contextMenu(srcDir);

    await waitFor(() => {
      expect(screen.getByText('New file')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('New file'));

    await waitFor(() => {
      expect(showInput).toHaveBeenCalledWith('File name');
      expect(writeFile).toHaveBeenCalledWith('src/newfile.ts', '');
    });
  });

  it('context menu: delete moves a local file to the Trash, not api.files.delete() (#4513)', async () => {
    const deleteFn = vi.fn(async () => {});
    const trash = vi.spyOn(window.clubhouse.file, 'trash').mockResolvedValue(undefined);
    const showConfirm = vi.fn(async () => true);
    const api = createFilesAPI({
      files: { ...createMockAPI().files, readTree: mockReadTree(), delete: deleteFn },
      ui: { ...createMockAPI().ui, showConfirm },
    });

    render(<FileTree api={api} />);
    const readme = await screen.findByText('README.md');

    fireEvent.contextMenu(readme);

    await waitFor(() => {
      expect(screen.getByText('Delete')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Delete'));

    await waitFor(() => {
      expect(showConfirm).toHaveBeenCalledWith(expect.stringMatching(/^Move "README\.md" to the (Trash|Recycle Bin)\?$/), expect.objectContaining({ destructive: true }));
      expect(trash).toHaveBeenCalledWith(expect.stringMatching(/README\.md$/));
    });
    expect(deleteFn).not.toHaveBeenCalled();
    trash.mockRestore();
  });

  it('keyboard nav: ArrowDown moves focus', async () => {
    const api = createFilesAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const treeContainer = container.querySelector('[tabindex="0"]')!;
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' });

    // Focus should move to the first item with the visible highlight
    await waitFor(() => {
      const focused = activeRow(container);
      expect(focused).not.toBeNull();
    });
  });

  it('shows branch indicator', async () => {
    const api = createFilesAPI();
    render(<FileTree api={api} />);

    await waitFor(() => {
      expect(screen.getByText('main')).toBeInTheDocument();
    });
  });

  it('shows worktree branch when an agent worktree is selected', async () => {
    const currentBranch = vi.fn(async (subPath?: string) => {
      if (subPath === '.clubhouse/agents/my-agent') return 'my-agent/standby';
      return 'main';
    });
    const readTree = vi.fn(async (path: string) => {
      if (path === '.clubhouse/agents') {
        return [{ name: 'my-agent', path: '/project/.clubhouse/agents/my-agent', isDirectory: true }];
      }
      if (path === '.' || path === '.clubhouse/agents/my-agent') return MOCK_TREE;
      return [];
    });
    const api = createFilesAPI({
      files: { ...createMockAPI().files, readTree },
      git: { ...createMockAPI().git, currentBranch, status: vi.fn(async () => []) },
    });

    render(<FileTree api={api} />);

    // Wait for worktree selector to appear, then switch to agent worktree
    await waitFor(() => {
      expect(screen.getByTitle('Switch worktree root')).toBeInTheDocument();
    });
    fireEvent.change(screen.getByTitle('Switch worktree root'), {
      target: { value: '.clubhouse/agents/my-agent' },
    });

    await waitFor(() => {
      expect(screen.getByText('my-agent/standby')).toBeInTheDocument();
    });
    expect(currentBranch).toHaveBeenCalledWith('.clubhouse/agents/my-agent');
  });

  it('refresh button reloads the worktree dropdown so newly-created agent worktrees appear', async () => {
    // Regression: clicking Refresh only reloaded the tree/git status/branch.
    // The worktree dropdown was populated by a separate loadWorktrees() that
    // only ran when rootPath changed, so a freshly created agent worktree
    // didn't show up until you switched roots and back.
    let agentDirs = [
      { name: 'agent-one', path: '/project/.clubhouse/agents/agent-one', isDirectory: true },
    ];
    const readTree = vi.fn(async (path: string) => {
      if (path === '.clubhouse/agents') return agentDirs;
      if (path === '.') return MOCK_TREE;
      return [];
    });
    const api = createFilesAPI({
      files: { ...createMockAPI().files, readTree },
      git: { ...createMockAPI().git, status: vi.fn(async () => []), currentBranch: vi.fn(async () => 'main') },
    });

    render(<FileTree api={api} />);
    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'agent-one' })).toBeInTheDocument();
    });

    // Simulate a new agent worktree appearing on disk (created in another window).
    agentDirs = [
      { name: 'agent-one', path: '/project/.clubhouse/agents/agent-one', isDirectory: true },
      { name: 'agent-two', path: '/project/.clubhouse/agents/agent-two', isDirectory: true },
    ];

    fireEvent.click(getByTitleOrMenu('Refresh'));

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'agent-two' })).toBeInTheDocument();
    });
  });

  it('shows "No Worktree" when agent directory has no git info', async () => {
    const currentBranch = vi.fn(async (subPath?: string) => {
      if (subPath === '.clubhouse/agents/no-wt-agent') return '';
      return 'main';
    });
    const readTree = vi.fn(async (path: string) => {
      if (path === '.clubhouse/agents') {
        return [{ name: 'no-wt-agent', path: '/project/.clubhouse/agents/no-wt-agent', isDirectory: true }];
      }
      if (path === '.' || path === '.clubhouse/agents/no-wt-agent') return MOCK_TREE;
      return [];
    });
    const api = createFilesAPI({
      files: { ...createMockAPI().files, readTree },
      git: { ...createMockAPI().git, currentBranch, status: vi.fn(async () => []) },
    });

    render(<FileTree api={api} />);

    await waitFor(() => {
      expect(screen.getByTitle('Switch worktree root')).toBeInTheDocument();
    });
    fireEvent.change(screen.getByTitle('Switch worktree root'), {
      target: { value: '.clubhouse/agents/no-wt-agent' },
    });

    await waitFor(() => {
      expect(screen.getByText('No worktree')).toBeInTheDocument();
    });
  });

  it('opens preview tab on file select', async () => {
    const api = createFilesAPI();

    render(<FileTree api={api} />);
    const readme = await screen.findByText('README.md');
    fireEvent.click(readme);

    // Should open a preview tab in fileState
    await waitFor(() => {
      const tab = fileState.getTabByPath('README.md');
      expect(tab).toBeDefined();
      expect(tab!.isPreview).toBe(true);
      expect(fileState.activeTabId).toBe(tab!.id);
    });
  });

  it('shows toolbar buttons (new file, new folder, expand all, collapse all)', async () => {
    const api = createFilesAPI();
    render(<FileTree api={api} />);

    await screen.findByText('src');

    expect(screen.getByTitle('New file')).toBeInTheDocument();
    expect(getByTitleOrMenu('New folder')).toBeInTheDocument();
    expect(getByTitleOrMenu('Expand all')).toBeInTheDocument();
    expect(getByTitleOrMenu('Collapse all')).toBeInTheDocument();
    expect(getByTitleOrMenu('Refresh')).toBeInTheDocument();
  });

  it('does not show the "changes won\'t appear" footer', async () => {
    const api = createFilesAPI();
    render(<FileTree api={api} />);

    await screen.findByText('src');

    expect(screen.queryByText(/changes made outside/i)).not.toBeInTheDocument();
  });
});

// ── Realistic shallow-load mock data ──────────────────────────────────

/** Root tree returned by readTree('.', { depth: 1 }) — directories have NO children */
const SHALLOW_ROOT: FileNode[] = [
  { name: 'src', path: '/project/src', isDirectory: true },
  { name: 'docs', path: '/project/docs', isDirectory: true },
  { name: 'README.md', path: '/project/README.md', isDirectory: false },
  { name: 'package.json', path: '/project/package.json', isDirectory: false },
];

/** Children returned when readTree('src', { depth: 1 }) is called */
const SRC_CHILDREN: FileNode[] = [
  { name: 'components', path: '/project/src/components', isDirectory: true },
  { name: 'index.ts', path: '/project/src/index.ts', isDirectory: false },
  { name: 'utils.ts', path: '/project/src/utils.ts', isDirectory: false },
];

/** Children of src/components */
const COMPONENTS_CHILDREN: FileNode[] = [
  { name: 'App.tsx', path: '/project/src/components/App.tsx', isDirectory: false },
  { name: 'Button.tsx', path: '/project/src/components/Button.tsx', isDirectory: false },
];

/** Children of docs */
const DOCS_CHILDREN: FileNode[] = [
  { name: 'guide.md', path: '/project/docs/guide.md', isDirectory: false },
];

/**
 * Realistic readTree mock that simulates depth:1 behavior:
 * - Root returns shallow nodes (no children on directories)
 * - Folder paths return that folder's children
 */
function realisticReadTree() {
  return vi.fn(async (path: string, _opts?: unknown) => {
    if (path === '.' || path === '/project') return SHALLOW_ROOT;
    if (path === 'src') return SRC_CHILDREN;
    if (path === 'src/components') return COMPONENTS_CHILDREN;
    if (path === 'docs') return DOCS_CHILDREN;
    if (path === '.clubhouse/agents') return [];
    return [];
  });
}

function createRealisticAPI(overrides?: Partial<ReturnType<typeof createMockAPI>>) {
  const base = createMockAPI();
  return createMockAPI({
    files: {
      ...base.files,
      readTree: realisticReadTree(),
      ...overrides?.files,
    },
    git: {
      ...base.git,
      status: vi.fn(async () => []),
      currentBranch: vi.fn(async () => 'main'),
      ...overrides?.git,
    },
    context: {
      mode: 'project',
      projectId: 'test-project',
      projectPath: '/project',
      ...overrides?.context,
    },
    settings: {
      get: () => false,
      getAll: () => ({}),
      onChange: () => ({ dispose: () => {} }),
      ...overrides?.settings,
    },
    storage: { ...base.storage, ...overrides?.storage },
    ...overrides,
  });
}

// ── Folder expansion stability (bug fix) ──────────────────────────────

describe('FileTree — folder expansion stability', () => {
  beforeEach(() => {
    fileState.reset();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('expanded folder children survive a loadTree refresh', async () => {
    const readTree = realisticReadTree();
    const api = createRealisticAPI({ files: { ...createMockAPI().files, readTree } });
    render(<FileTree api={api} />);

    // Wait for initial shallow load
    expect(await screen.findByText('src')).toBeInTheDocument();
    expect(screen.queryByText('index.ts')).not.toBeInTheDocument(); // No children yet

    // Expand src folder — triggers lazy load
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => {
      expect(screen.getByText('index.ts')).toBeInTheDocument();
      expect(screen.getByText('utils.ts')).toBeInTheDocument();
    });

    // Trigger a refresh (simulates manual refresh button click)
    fireEvent.click(getByTitleOrMenu('Refresh'));

    // Children should still be visible after refresh
    await waitFor(() => {
      expect(screen.getByText('index.ts')).toBeInTheDocument();
      expect(screen.getByText('utils.ts')).toBeInTheDocument();
    });
  });

  it('file watcher refresh preserves expanded folder children', async () => {
    let watchCallback: (() => void) | null = null;
    const watch = vi.fn((_pattern: string, cb: () => void) => {
      watchCallback = cb;
      return { dispose: () => {} };
    });

    const readTree = realisticReadTree();
    const api = createRealisticAPI({
      files: { ...createMockAPI().files, readTree, watch },
    });
    render(<FileTree api={api} />);

    // Wait for initial load and expand src
    expect(await screen.findByText('src')).toBeInTheDocument();
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => {
      expect(screen.getByText('index.ts')).toBeInTheDocument();
    });

    // Simulate file watcher event (e.g., external file change)
    expect(watchCallback).not.toBeNull();
    watchCallback!();

    // Advance past the 500ms debounce
    await vi.advanceTimersByTimeAsync(600);

    // Children should still be visible
    await waitFor(() => {
      expect(screen.getByText('index.ts')).toBeInTheDocument();
      expect(screen.getByText('utils.ts')).toBeInTheDocument();
    });
  });

  it('multiple expanded folders all survive refresh', async () => {
    const readTree = realisticReadTree();
    const api = createRealisticAPI({ files: { ...createMockAPI().files, readTree } });
    render(<FileTree api={api} />);

    expect(await screen.findByText('src')).toBeInTheDocument();

    // Expand src
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.getByText('index.ts')).toBeInTheDocument());

    // Expand docs
    fireEvent.click(screen.getByText('docs'));
    await waitFor(() => expect(screen.getByText('guide.md')).toBeInTheDocument());

    // Trigger refresh
    fireEvent.click(getByTitleOrMenu('Refresh'));

    // Both expanded folders should preserve their children
    await waitFor(() => {
      expect(screen.getByText('index.ts')).toBeInTheDocument();
      expect(screen.getByText('utils.ts')).toBeInTheDocument();
      expect(screen.getByText('guide.md')).toBeInTheDocument();
    });
  });

  it('collapsed folder does not re-expand after refresh', async () => {
    const readTree = realisticReadTree();
    const api = createRealisticAPI({ files: { ...createMockAPI().files, readTree } });
    render(<FileTree api={api} />);

    expect(await screen.findByText('src')).toBeInTheDocument();

    // Expand then collapse src
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.getByText('index.ts')).toBeInTheDocument());
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.queryByText('index.ts')).not.toBeInTheDocument());

    // Trigger refresh
    fireEvent.click(getByTitleOrMenu('Refresh'));

    // src should remain collapsed
    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });
    expect(screen.queryByText('index.ts')).not.toBeInTheDocument();
  });

  it('retires a watch debounce and its in-flight tree read across API replacement', async () => {
    let callback!: () => void;
    const readTree = realisticReadTree(), watch = vi.fn((_glob: string, listener: () => void) => { callback = listener; return { dispose: vi.fn() }; });
    const api = createRealisticAPI({ files: { ...createMockAPI().files, readTree, watch } });
    const { rerender } = render(<FileTree api={api} />); await screen.findByText('src');
    let release!: (value: FileNode[]) => void;
    readTree.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const stale = callback; act(() => callback()); await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(release).toBeTypeOf('function');
    const next = createRealisticAPI({ context: { mode: 'project', projectId: 'other', projectPath: '/other' }, files: { ...createMockAPI().files, readTree: vi.fn(async () => [{ name: 'current.txt', path: '/other/current.txt', isDirectory: false }]) } });
    rerender(<FileTree api={next} />); await screen.findByText('current.txt');
    await act(async () => { release([{ name: 'RETIRED-OLD-HOST', path: '/project/RETIRED-OLD-HOST', isDirectory: false }]); stale(); await vi.advanceTimersByTimeAsync(600); });
    expect(screen.queryByText('RETIRED-OLD-HOST')).not.toBeInTheDocument(); expect(screen.getByText('current.txt')).toBeInTheDocument();
  });

  it('file watcher debounces multiple rapid changes into one refresh', async () => {
    let watchCallback: (() => void) | null = null;
    const watch = vi.fn((_pattern: string, cb: () => void) => {
      watchCallback = cb;
      return { dispose: () => {} };
    });

    const readTree = realisticReadTree();
    const api = createRealisticAPI({
      files: { ...createMockAPI().files, readTree, watch },
    });
    render(<FileTree api={api} />);

    await screen.findByText('src');
    const callCountAfterMount = readTree.mock.calls.filter((c: unknown[]) => c[0] === '.').length;

    // Fire watcher 5 times in rapid succession
    for (let i = 0; i < 5; i++) {
      watchCallback!();
      await vi.advanceTimersByTimeAsync(100);
    }

    // Advance past the final 500ms debounce
    await vi.advanceTimersByTimeAsync(600);

    // Should have only triggered one additional root refresh, not 5
    const rootCallsAfter = readTree.mock.calls.filter((c: unknown[]) => c[0] === '.').length;
    expect(rootCallsAfter - callCountAfterMount).toBe(1);
  });
});

// ── File structure rendering ──────────────────────────────────────────

describe('FileTree — file structure rendering', () => {
  beforeEach(() => {
    fileState.reset();
  });

  it('renders root-level directories and files', async () => {
    const api = createRealisticAPI();
    render(<FileTree api={api} />);

    expect(await screen.findByText('src')).toBeInTheDocument();
    expect(screen.getByText('docs')).toBeInTheDocument();
    expect(screen.getByText('README.md')).toBeInTheDocument();
    expect(screen.getByText('package.json')).toBeInTheDocument();
  });

  it('directories do not show children until expanded', async () => {
    const api = createRealisticAPI();
    render(<FileTree api={api} />);

    expect(await screen.findByText('src')).toBeInTheDocument();
    expect(screen.queryByText('index.ts')).not.toBeInTheDocument();
    expect(screen.queryByText('components')).not.toBeInTheDocument();
  });

  it('expanding a folder lazy-loads and shows its children', async () => {
    const readTree = realisticReadTree();
    const api = createRealisticAPI({ files: { ...createMockAPI().files, readTree } });
    render(<FileTree api={api} />);

    expect(await screen.findByText('src')).toBeInTheDocument();
    fireEvent.click(screen.getByText('src'));

    await waitFor(() => {
      expect(screen.getByText('index.ts')).toBeInTheDocument();
      expect(screen.getByText('utils.ts')).toBeInTheDocument();
      expect(screen.getByText('components')).toBeInTheDocument();
    });

    // readTree should have been called for 'src' to lazy-load children
    expect(readTree).toHaveBeenCalledWith('src', expect.objectContaining({ depth: 1 }));
  });

  it('collapsing a folder hides its children', async () => {
    const api = createRealisticAPI();
    render(<FileTree api={api} />);

    expect(await screen.findByText('src')).toBeInTheDocument();

    // Expand
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.getByText('index.ts')).toBeInTheDocument());

    // Collapse
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.queryByText('index.ts')).not.toBeInTheDocument());
  });

  it('nested folder expansion works (expand parent then child)', async () => {
    const api = createRealisticAPI();
    render(<FileTree api={api} />);

    expect(await screen.findByText('src')).toBeInTheDocument();

    // Expand src
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.getByText('components')).toBeInTheDocument());

    // Expand src/components
    fireEvent.click(screen.getByText('components'));
    await waitFor(() => {
      expect(screen.getByText('App.tsx')).toBeInTheDocument();
      expect(screen.getByText('Button.tsx')).toBeInTheDocument();
    });
  });

  it('collapsing parent hides all nested children', async () => {
    const api = createRealisticAPI();
    render(<FileTree api={api} />);

    expect(await screen.findByText('src')).toBeInTheDocument();

    // Expand src → components
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.getByText('components')).toBeInTheDocument());
    fireEvent.click(screen.getByText('components'));
    await waitFor(() => expect(screen.getByText('App.tsx')).toBeInTheDocument());

    // Collapse src — should hide components AND its children
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => {
      expect(screen.queryByText('components')).not.toBeInTheDocument();
      expect(screen.queryByText('App.tsx')).not.toBeInTheDocument();
      expect(screen.queryByText('Button.tsx')).not.toBeInTheDocument();
    });
  });

  it('expand-collapse-expand cycle re-shows children', async () => {
    const api = createRealisticAPI();
    render(<FileTree api={api} />);

    expect(await screen.findByText('src')).toBeInTheDocument();

    // Expand
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.getByText('index.ts')).toBeInTheDocument());

    // Collapse
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.queryByText('index.ts')).not.toBeInTheDocument());

    // Re-expand — children should come back
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => {
      expect(screen.getByText('index.ts')).toBeInTheDocument();
      expect(screen.getByText('utils.ts')).toBeInTheDocument();
    });
  });

  it('expand all shows all nested directory contents', async () => {
    // expandAll uses depth:10, so build a readTree that returns the full tree
    const fullTree: FileNode[] = [
      {
        name: 'src', path: '/project/src', isDirectory: true,
        children: [
          {
            name: 'components', path: '/project/src/components', isDirectory: true,
            children: COMPONENTS_CHILDREN,
          },
          { name: 'index.ts', path: '/project/src/index.ts', isDirectory: false },
          { name: 'utils.ts', path: '/project/src/utils.ts', isDirectory: false },
        ],
      },
      {
        name: 'docs', path: '/project/docs', isDirectory: true,
        children: DOCS_CHILDREN,
      },
      { name: 'README.md', path: '/project/README.md', isDirectory: false },
      { name: 'package.json', path: '/project/package.json', isDirectory: false },
    ];

    const readTree = vi.fn(async (path: string, opts?: { depth?: number }) => {
      if (path === '.clubhouse/agents') return [];
      // expandAll uses depth:10
      if ((path === '.' || path === '/project') && opts?.depth && opts.depth >= 10) return fullTree;
      if (path === '.' || path === '/project') return SHALLOW_ROOT;
      if (path === 'src') return SRC_CHILDREN;
      if (path === 'src/components') return COMPONENTS_CHILDREN;
      if (path === 'docs') return DOCS_CHILDREN;
      return [];
    });

    const api = createRealisticAPI({ files: { ...createMockAPI().files, readTree } });
    render(<FileTree api={api} />);

    expect(await screen.findByText('src')).toBeInTheDocument();

    // Click expand all
    fireEvent.click(getByTitleOrMenu('Expand all'));

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
      expect(screen.getByText('components')).toBeInTheDocument();
      expect(screen.getByText('App.tsx')).toBeInTheDocument();
      expect(screen.getByText('Button.tsx')).toBeInTheDocument();
      expect(screen.getByText('index.ts')).toBeInTheDocument();
      expect(screen.getByText('docs')).toBeInTheDocument();
      expect(screen.getByText('guide.md')).toBeInTheDocument();
    });
  });

  it('collapse all hides all expanded children', async () => {
    const api = createRealisticAPI();
    render(<FileTree api={api} />);

    expect(await screen.findByText('src')).toBeInTheDocument();

    // Expand src and docs
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.getByText('index.ts')).toBeInTheDocument());
    fireEvent.click(screen.getByText('docs'));
    await waitFor(() => expect(screen.getByText('guide.md')).toBeInTheDocument());

    // Collapse all
    fireEvent.click(getByTitleOrMenu('Collapse all'));

    await waitFor(() => {
      expect(screen.queryByText('index.ts')).not.toBeInTheDocument();
      expect(screen.queryByText('utils.ts')).not.toBeInTheDocument();
      expect(screen.queryByText('guide.md')).not.toBeInTheDocument();
    });

    // Root items still visible
    expect(screen.getByText('src')).toBeInTheDocument();
    expect(screen.getByText('docs')).toBeInTheDocument();
  });

  it('empty tree shows "No files found" message', async () => {
    const readTree = vi.fn(async () => []);
    const api = createRealisticAPI({ files: { ...createMockAPI().files, readTree } });
    render(<FileTree api={api} />);

    await waitFor(() => {
      expect(screen.getByText('No files found')).toBeInTheDocument();
    });
  });

  it('keyboard Enter on directory toggles expansion', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const treeContainer = container.querySelector('[tabindex="0"]')!;

    // Move focus to first item (src)
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' });

    // Press Enter to expand
    fireEvent.keyDown(treeContainer, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByText('index.ts')).toBeInTheDocument();
    });

    // Press Enter again to collapse
    fireEvent.keyDown(treeContainer, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.queryByText('index.ts')).not.toBeInTheDocument();
    });
  });

  it('nested expanded folders survive refresh after parent re-expand', async () => {
    const readTree = realisticReadTree();
    const api = createRealisticAPI({ files: { ...createMockAPI().files, readTree } });
    render(<FileTree api={api} />);

    expect(await screen.findByText('src')).toBeInTheDocument();

    // Expand src → components
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.getByText('components')).toBeInTheDocument());
    fireEvent.click(screen.getByText('components'));
    await waitFor(() => expect(screen.getByText('App.tsx')).toBeInTheDocument());

    // Refresh — both levels should survive
    fireEvent.click(getByTitleOrMenu('Refresh'));

    await waitFor(() => {
      expect(screen.getByText('components')).toBeInTheDocument();
      expect(screen.getByText('App.tsx')).toBeInTheDocument();
      expect(screen.getByText('Button.tsx')).toBeInTheDocument();
    });
  });
});

// ── Flicker prevention ────────────────────────────────────────────────

describe('FileTree — flicker prevention', () => {
  beforeEach(() => {
    fileState.reset();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('selection is preserved across file watcher refreshes', async () => {
    let watchCallback: (() => void) | null = null;
    const watch = vi.fn((_pattern: string, cb: () => void) => {
      watchCallback = cb;
      return { dispose: () => {} };
    });

    const readTree = realisticReadTree();
    const api = createRealisticAPI({
      files: { ...createMockAPI().files, readTree, watch },
    });
    render(<FileTree api={api} />);

    // Select a file
    const readme = await screen.findByText('README.md');
    fireEvent.click(readme);
    expect(fileState.selectedPath).toBe('README.md');

    // Trigger file watcher
    watchCallback!();
    await vi.advanceTimersByTimeAsync(600);

    // Selection should be preserved
    await waitFor(() => {
      expect(fileState.selectedPath).toBe('README.md');
      // The selected node should still have the selected background
      const selected = document.querySelector('[data-path="/project/README.md"]');
      expect(selected?.className).toMatch(ACTIVE);
    });
  });

  it('file watcher does not re-register when expanded state changes', async () => {
    const watch = vi.fn((_pattern: string, _cb: () => void) => {
      return { dispose: vi.fn() };
    });

    const readTree = realisticReadTree();
    const api = createRealisticAPI({
      files: { ...createMockAPI().files, readTree, watch },
    });
    render(<FileTree api={api} />);

    await screen.findByText('src');
    const initialWatchCalls = watch.mock.calls.length;

    // Expand/collapse folders — should NOT re-register the watcher
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.getByText('index.ts')).toBeInTheDocument());
    fireEvent.click(screen.getByText('docs'));
    await waitFor(() => expect(screen.getByText('guide.md')).toBeInTheDocument());
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.queryByText('index.ts')).not.toBeInTheDocument());

    // Watch should only have been called once (on mount)
    expect(watch.mock.calls.length).toBe(initialWatchCalls);
  });

  it('concurrent loadTree calls discard stale results', async () => {
    let finishFirstRead!: (nodes: FileNode[]) => void;
    const firstRead = new Promise<FileNode[]>(resolve => { finishFirstRead = resolve; });
    // Differs from the newer result, so applying it late would be visible.
    const staleRoot: FileNode[] = [{ name: 'stale.txt', path: '/project/stale.txt', isDirectory: false }];
    let holdRootRead = true;
    const readTree = vi.fn((path: string) => {
      if (path !== '.') return Promise.resolve<FileNode[]>([]);
      if (!holdRootRead) return Promise.resolve(SHALLOW_ROOT);
      holdRootRead = false;
      return firstRead;
    });

    const api = createRealisticAPI({ files: { ...createMockAPI().files, readTree } });
    const { unmount } = render(<FileTree api={api} />);
    try {
      expect(holdRootRead).toBe(false);
      expect(screen.queryByText('README.md')).not.toBeInTheDocument();

      // The second load completes while the first is still pending
      fireEvent.click(getByTitleOrMenu('Refresh'));
      expect(await screen.findByText('README.md')).toBeInTheDocument();

      // FileTree awaited firstRead before this does, so it has handled the result by now
      await act(async () => {
        finishFirstRead(staleRoot);
        await firstRead;
      });

      expect(screen.queryByText('stale.txt')).not.toBeInTheDocument();
      expect(screen.getByText('src')).toBeInTheDocument();
      expect(screen.getByText('README.md')).toBeInTheDocument();
    } finally {
      unmount();
      finishFirstRead(staleRoot);
    }
  });
});

// ── Keyboard navigation ───────────────────────────────────────────────

describe('FileTree — keyboard navigation', () => {
  beforeEach(() => {
    fileState.reset();
  });

  it('onFocus initializes focusedPath to first visible node', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const treeContainer = container.querySelector('[role="tree"]')!;
    fireEvent.focus(treeContainer);

    // After focus, first ArrowDown should move to the second item (docs)
    // because focus was initialized to the first item (src)
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' });

    await waitFor(() => {
      const docsNode = container.querySelector('[data-path="/project/docs"]');
      expect(docsNode?.className).toMatch(ACTIVE);
    });
  });

  it('onFocus initializes focusedPath to selected item when one exists', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    // Click to select README.md
    const readme = await screen.findByText('README.md');
    fireEvent.click(readme);

    // Clear focus by blurring, then refocus
    const treeContainer = container.querySelector('[role="tree"]')!;
    fireEvent.blur(treeContainer);
    // Reset focusedPath — simulate losing focus state
    fireEvent.keyDown(treeContainer, { key: 'Escape' }); // no-op key, just so handleFocus triggers fresh

    fireEvent.focus(treeContainer);

    // ArrowDown from selected README.md should move to package.json (next item)
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' });

    await waitFor(() => {
      const pkgNode = container.querySelector('[data-path="/project/package.json"]');
      expect(pkgNode?.className).toMatch(ACTIVE);
    });
  });

  it('ArrowDown wraps around to first item at end of list', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const treeContainer = container.querySelector('[role="tree"]')!;

    // Move to last item: src, docs, README.md, package.json (4 items)
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' }); // → src
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' }); // → docs
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' }); // → README.md
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' }); // → package.json
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' }); // → wraps to src

    await waitFor(() => {
      const srcNode = container.querySelector('[data-path="/project/src"]');
      expect(srcNode?.className).toMatch(ACTIVE);
    });
  });

  it('ArrowUp wraps around to last item at beginning of list', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const treeContainer = container.querySelector('[role="tree"]')!;

    // Move focus to first item, then up to wrap
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' }); // → src
    fireEvent.keyDown(treeContainer, { key: 'ArrowUp' });   // → wraps to package.json

    await waitFor(() => {
      const pkgNode = container.querySelector('[data-path="/project/package.json"]');
      expect(pkgNode?.className).toMatch(ACTIVE);
    });
  });

  it('ArrowRight expands a collapsed directory', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const treeContainer = container.querySelector('[role="tree"]')!;

    // Focus on src (first item)
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' });

    // ArrowRight should expand src
    fireEvent.keyDown(treeContainer, { key: 'ArrowRight' });

    await waitFor(() => {
      expect(screen.getByText('index.ts')).toBeInTheDocument();
    });
  });

  it('ArrowLeft collapses an expanded directory', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const treeContainer = container.querySelector('[role="tree"]')!;

    // Focus on src and expand it
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' });
    fireEvent.keyDown(treeContainer, { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByText('index.ts')).toBeInTheDocument());

    // ArrowLeft should collapse src
    fireEvent.keyDown(treeContainer, { key: 'ArrowLeft' });

    await waitFor(() => {
      expect(screen.queryByText('index.ts')).not.toBeInTheDocument();
    });
  });

  it('ArrowRight does nothing on an already expanded directory', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const treeContainer = container.querySelector('[role="tree"]')!;

    // Focus on src and expand it
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' });
    fireEvent.keyDown(treeContainer, { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByText('index.ts')).toBeInTheDocument());

    // ArrowRight again should do nothing (already expanded)
    fireEvent.keyDown(treeContainer, { key: 'ArrowRight' });

    // Still expanded, children visible
    expect(screen.getByText('index.ts')).toBeInTheDocument();
  });

  it('ArrowLeft does nothing on a collapsed directory', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const treeContainer = container.querySelector('[role="tree"]')!;

    // Focus on src (collapsed by default)
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' });

    // ArrowLeft should do nothing (already collapsed)
    fireEvent.keyDown(treeContainer, { key: 'ArrowLeft' });

    expect(screen.queryByText('index.ts')).not.toBeInTheDocument();
  });

  it('Space key opens preview tab for focused file', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const treeContainer = container.querySelector('[role="tree"]')!;

    // Navigate to README.md (3rd item: src, docs, README.md)
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' }); // → src
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' }); // → docs
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' }); // → README.md

    // Space should open preview tab
    fireEvent.keyDown(treeContainer, { key: ' ' });

    await waitFor(() => {
      const tab = fileState.getTabByPath('README.md');
      expect(tab).toBeDefined();
      expect(tab!.isPreview).toBe(true);
    });
  });

  it('focus indicator is visually distinct from hover style', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const treeContainer = container.querySelector('[role="tree"]')!;

    // Focus on src
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' });

    await waitFor(() => {
      const srcNode = container.querySelector('[data-path="/project/src"]');
      // Focused items use the same solid highlight as the explorer pane
      expect(srcNode?.className).toMatch(ACTIVE);
      expect(srcNode?.className).toContain('text-ctp-text');
    });

    // Non-focused items should NOT have the highlight background
    const docsNode = container.querySelector('[data-path="/project/docs"]');
    expect(docsNode?.className).not.toMatch(ACTIVE);
  });
});

// ── ARIA and accessibility ────────────────────────────────────────────

describe('FileTree — accessibility', () => {
  beforeEach(() => {
    fileState.reset();
  });

  it('container has role="tree" and tabIndex', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const treeContainer = container.querySelector('[role="tree"]');
    expect(treeContainer).not.toBeNull();
    expect(treeContainer?.getAttribute('tabindex')).toBe('0');
  });

  it('container has focus ring classes', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const treeContainer = container.querySelector('[role="tree"]');
    // Migrated to canonical focus-ring-inset utility (VQ-FI-01)
    expect(treeContainer?.className).toContain('focus-ring-inset');
  });

  it('tree items have role="treeitem" and aria attributes', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    // Check directory node
    const srcNode = container.querySelector('[data-path="/project/src"]');
    expect(srcNode?.getAttribute('role')).toBe('treeitem');
    expect(srcNode?.getAttribute('tabindex')).toBe('-1');
    expect(srcNode?.getAttribute('aria-expanded')).toBe('false');
    expect(srcNode?.getAttribute('aria-level')).toBe('1');
    expect(srcNode?.getAttribute('aria-selected')).toBe('false');

    // Check file node
    const readmeNode = container.querySelector('[data-path="/project/README.md"]');
    expect(readmeNode?.getAttribute('role')).toBe('treeitem');
    expect(readmeNode?.getAttribute('aria-expanded')).toBeNull(); // files don't have aria-expanded
    expect(readmeNode?.getAttribute('aria-selected')).toBe('false');
  });

  it('expanded directory has aria-expanded="true"', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    // Expand src
    fireEvent.click(screen.getByText('src'));

    await waitFor(() => {
      const srcNode = container.querySelector('[data-path="/project/src"]');
      expect(srcNode?.getAttribute('aria-expanded')).toBe('true');
    });
  });

  it('selected file has aria-selected="true"', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    const readme = await screen.findByText('README.md');
    fireEvent.click(readme);

    await waitFor(() => {
      const readmeNode = container.querySelector('[data-path="/project/README.md"]');
      expect(readmeNode?.getAttribute('aria-selected')).toBe('true');
    });
  });

  it('nested tree items have correct aria-level', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    // Expand src to see children
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.getByText('index.ts')).toBeInTheDocument());

    const indexNode = container.querySelector('[data-path="/project/src/index.ts"]');
    expect(indexNode?.getAttribute('aria-level')).toBe('2');
  });

  it('scrollIntoView is called when focused path changes', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    // Mock scrollIntoView on the target element
    const srcNode = container.querySelector('[data-path="/project/src"]') as HTMLElement;
    srcNode.scrollIntoView = vi.fn();

    const treeContainer = container.querySelector('[role="tree"]')!;
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' });

    await waitFor(() => {
      expect(srcNode.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', behavior: 'smooth' });
    });
  });

  // ── Hover state tests ──────────────────────────────────────────────

  it('tree items have hover class when not selected', async () => {
    const api = createFilesAPI();
    const { container } = render(<FileTree api={api} />);
    await screen.findByText('README.md');

    const readmeNode = container.querySelector('[data-path="/project/README.md"]') as HTMLElement;
    expect(readmeNode.className).toContain('hover:bg-surface-0');
    expect(readmeNode.className).toContain('hover:text-ctp-text');
    expect(readmeNode.className).toContain('rounded-md');
    expect(readmeNode.className).toContain('transition-colors');
  });

  it('selected tree items have solid background', async () => {
    const api = createFilesAPI();
    const { container } = render(<FileTree api={api} />);

    const readme = await screen.findByText('README.md');
    fireEvent.click(readme);

    await waitFor(() => {
      const readmeNode = container.querySelector('[data-path="/project/README.md"]') as HTMLElement;
      expect(readmeNode.className).toMatch(ACTIVE);
    });
  });

  it('context menu uses the shared PopupMenu', async () => {
    const api = createFilesAPI();
    render(<FileTree api={api} />);

    const readme = await screen.findByText('README.md');
    fireEvent.contextMenu(readme);

    const menu = await screen.findByRole('menu', { name: 'File actions' });
    expect(menu).toHaveAttribute('data-testid', 'files-tree-menu');
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveClass('text-ctp-red');
  });
});

// ── Focus follows click ─────────────────────────────────────────────

describe('FileTree — focus follows click', () => {
  beforeEach(() => {
    fileState.reset();
  });

  it('clicking a file sets focus to that item (no stale focus ring)', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');
    const treeContainer = container.querySelector('[role="tree"]')!;

    // Use keyboard to focus on src
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' });
    await waitFor(() => {
      const srcNode = container.querySelector('[data-path="/project/src"]');
      expect(srcNode?.className).toMatch(ACTIVE);
    });

    // Now click README.md — focus should move there, src should lose highlight
    fireEvent.click(screen.getByText('README.md'));

    await waitFor(() => {
      const readmeNode = container.querySelector('[data-path="/project/README.md"]');
      expect(readmeNode?.className).toMatch(ACTIVE);

      const srcNode = container.querySelector('[data-path="/project/src"]');
      expect(srcNode?.className).not.toMatch(ACTIVE);
    });
  });

  it('clicking a directory moves focus to that directory', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');
    const treeContainer = container.querySelector('[role="tree"]')!;

    // Use keyboard to move focus to docs
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' }); // → src
    fireEvent.keyDown(treeContainer, { key: 'ArrowDown' }); // → docs

    await waitFor(() => {
      const docsNode = container.querySelector('[data-path="/project/docs"]');
      expect(docsNode?.className).toMatch(ACTIVE);
    });

    // Click src directory — focus should move to src
    fireEvent.click(screen.getByText('src'));

    await waitFor(() => {
      // src gets the focused highlight (toggleExpand sets focusedPath)
      const srcNode = container.querySelector('[data-path="/project/src"]');
      expect(srcNode?.className).toMatch(ACTIVE);

      // docs should lose highlight
      const docsNode = container.querySelector('[data-path="/project/docs"]');
      expect(docsNode?.className).not.toMatch(ACTIVE);
    });
  });

  it('double-clicking a file moves focus to that item', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('README.md');

    fireEvent.doubleClick(screen.getByText('README.md'));

    await waitFor(() => {
      const readmeNode = container.querySelector('[data-path="/project/README.md"]');
      expect(readmeNode?.className).toMatch(ACTIVE);
    });

    // Verify fileState tab was opened permanently
    const tab = fileState.getTabByPath('README.md');
    expect(tab).toBeDefined();
    expect(tab!.isPreview).toBe(false);
  });

  it('unselected items use dimmer text that brightens on hover class', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('README.md');

    const readmeNode = container.querySelector('[data-path="/project/README.md"]') as HTMLElement;
    expect(readmeNode.className).toContain('text-ctp-subtext1');
    expect(readmeNode.className).toContain('hover:text-ctp-text');
  });
});

// ── Filter/Search ─────────────────────────────────────────────────────

describe('FileTree — filter/search', () => {
  beforeEach(() => {
    fileState.reset();
  });

  it('renders a filter input', async () => {
    const api = createRealisticAPI();
    render(<FileTree api={api} />);

    await screen.findByText('src');
    expect(screen.getByPlaceholderText('Filter files')).toBeInTheDocument();
  });

  it('typing in filter shows only matching files', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const filterInput = screen.getByPlaceholderText('Filter files');
    fireEvent.change(filterInput, { target: { value: 'README' } });

    await waitFor(() => {
      // Use data-path since HighlightedName splits the filename across spans
      expect(container.querySelector('[data-path="/project/README.md"]')).toBeInTheDocument();
      // Non-matching files should not appear
      expect(container.querySelector('[data-path="/project/package.json"]')).not.toBeInTheDocument();
    });
  });

  it('shows "No matching files" when filter has no results', async () => {
    const api = createRealisticAPI();
    render(<FileTree api={api} />);

    await screen.findByText('src');

    const filterInput = screen.getByPlaceholderText('Filter files');
    fireEvent.change(filterInput, { target: { value: 'xyznotexists' } });

    await waitFor(() => {
      expect(screen.getByText('No matching files')).toBeInTheDocument();
    });
  });

  it('clear button resets filter and shows all files', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const filterInput = screen.getByPlaceholderText('Filter files');
    fireEvent.change(filterInput, { target: { value: 'README' } });

    await waitFor(() => {
      expect(container.querySelector('[data-path="/project/package.json"]')).not.toBeInTheDocument();
    });

    const clearBtn = screen.getByTitle('Clear filter');
    fireEvent.click(clearBtn);

    await waitFor(() => {
      expect(screen.getByText('package.json')).toBeInTheDocument();
      expect(screen.getByText('README.md')).toBeInTheDocument();
    });
  });

  it('Escape key clears the filter', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const filterInput = screen.getByPlaceholderText('Filter files');
    fireEvent.change(filterInput, { target: { value: 'README' } });

    await waitFor(() => {
      expect(container.querySelector('[data-path="/project/package.json"]')).not.toBeInTheDocument();
    });

    // Press Escape on the tree container
    const treeContainer = container.querySelector('[role="tree"]')!;
    fireEvent.keyDown(treeContainer, { key: 'Escape' });

    await waitFor(() => {
      expect(screen.getByText('package.json')).toBeInTheDocument();
    });
  });

  it('filter auto-expands directories that contain matches', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    // Expand src to load its children (lazy load), then collapse it
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.getByText('index.ts')).toBeInTheDocument());
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.queryByText('index.ts')).not.toBeInTheDocument());

    // Now filter — src's children are loaded, so filter can find them
    const filterInput = screen.getByPlaceholderText('Filter files');
    fireEvent.change(filterInput, { target: { value: 'index' } });

    await waitFor(() => {
      expect(container.querySelector('[data-path="/project/src/index.ts"]')).toBeInTheDocument();
    });
  });

  it('filter input does not propagate keyboard events to tree nav', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    const filterInput = screen.getByPlaceholderText('Filter files');
    fireEvent.change(filterInput, { target: { value: 'r' } });

    // ArrowDown on the input should not move tree focus
    const focusedBefore = activeRow(container);
    fireEvent.keyDown(filterInput, { key: 'ArrowDown' });

    // Tree focus should not change
    const focusedAfter = activeRow(container);
    expect(focusedBefore).toBe(focusedAfter);
  });
});

// ── Multi-select ──────────────────────────────────────────────────────

describe('FileTree — multi-select', () => {
  beforeEach(() => {
    fileState.reset();
  });

  it('Cmd+Click selects multiple files', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('README.md');

    // Click README.md normally first
    fireEvent.click(screen.getByText('README.md'));

    await waitFor(() => {
      const readmeNode = container.querySelector('[data-path="/project/README.md"]');
      expect(readmeNode?.className).toMatch(ACTIVE);
    });

    // Cmd+Click package.json to add to selection
    fireEvent.click(screen.getByText('package.json'), { metaKey: true });

    await waitFor(() => {
      const pkgNode = container.querySelector('[data-path="/project/package.json"]');
      // Multi-selected items get the blue highlight
      expect(pkgNode?.className).toMatch(/bg-ctp-accent/);
    });
  });

  it('Ctrl+Click also selects multiple files', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('README.md');

    fireEvent.click(screen.getByText('README.md'));
    fireEvent.click(screen.getByText('package.json'), { ctrlKey: true });

    await waitFor(() => {
      const pkgNode = container.querySelector('[data-path="/project/package.json"]');
      expect(pkgNode?.className).toMatch(/bg-ctp-accent/);
    });
  });

  it('shows selection count badge when multiple items selected', async () => {
    const api = createRealisticAPI();
    render(<FileTree api={api} />);

    await screen.findByText('README.md');

    fireEvent.click(screen.getByText('README.md'));
    fireEvent.click(screen.getByText('package.json'), { metaKey: true });

    await waitFor(() => {
      expect(screen.getByTitle('2 items selected')).toBeInTheDocument();
    });
  });

  it('regular click clears multi-selection', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('README.md');

    // Multi-select two items
    fireEvent.click(screen.getByText('README.md'));
    fireEvent.click(screen.getByText('package.json'), { metaKey: true });

    await waitFor(() => {
      expect(screen.getByTitle('2 items selected')).toBeInTheDocument();
    });

    // Regular click should clear multi-selection
    fireEvent.click(screen.getByText('README.md'));

    await waitFor(() => {
      expect(screen.queryByTitle('2 items selected')).not.toBeInTheDocument();
      const pkgNode = container.querySelector('[data-path="/project/package.json"]');
      expect(pkgNode?.className).not.toMatch(/bg-ctp-accent/);
    });
  });

  it('context menu shows "Delete N items" when multiple are selected', async () => {
    const api = createRealisticAPI();
    render(<FileTree api={api} />);

    await screen.findByText('README.md');

    // Multi-select
    fireEvent.click(screen.getByText('README.md'));
    fireEvent.click(screen.getByText('package.json'), { metaKey: true });

    // Right-click
    fireEvent.contextMenu(screen.getByText('package.json'));

    await waitFor(() => {
      expect(screen.getByText('Delete 2 items')).toBeInTheDocument();
      // Single-select items should not appear
      expect(screen.queryByText('New file')).not.toBeInTheDocument();
    });
  });
});

// ── Drag-and-drop ─────────────────────────────────────────────────────

describe('FileTree — drag-and-drop', () => {
  beforeEach(() => {
    fileState.reset();
  });

  it('tree nodes have draggable=true attribute', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('README.md');

    const readmeNode = container.querySelector('[data-path="/project/README.md"]');
    expect(readmeNode?.getAttribute('draggable')).toBe('true');
  });

  it('dragging a file onto a directory calls api.files.rename after confirm', async () => {
    const rename = vi.fn(async () => {});
    const showConfirm = vi.fn(async () => true);
    const api = createRealisticAPI({
      files: { ...createMockAPI().files, readTree: realisticReadTree(), rename },
      ui: { ...createMockAPI().ui, showConfirm },
    });

    render(<FileTree api={api} />);
    await screen.findByText('src');

    // Expand src to see its children
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.getByText('index.ts')).toBeInTheDocument());

    const { container } = render(<FileTree api={api} />);
    await screen.findAllByText('src');

    // Simulate drag start on README.md
    const readmeEl = container.querySelector('[data-path="/project/README.md"]')!;
    const srcEl = container.querySelector('[data-path="/project/src"]')!;

    fireEvent.dragStart(readmeEl, {
      dataTransfer: { effectAllowed: '', setData: vi.fn() },
    });
    fireEvent.dragOver(srcEl, {
      dataTransfer: { dropEffect: '' },
    });
    fireEvent.drop(srcEl, {
      dataTransfer: { dropEffect: '' },
    });

    await waitFor(() => {
      expect(showConfirm).toHaveBeenCalled();
    });
  });

  it('drop is cancelled when user rejects confirm', async () => {
    const rename = vi.fn(async () => {});
    const showConfirm = vi.fn(async () => false); // user cancels
    const api = createRealisticAPI({
      files: { ...createMockAPI().files, readTree: realisticReadTree(), rename },
      ui: { ...createMockAPI().ui, showConfirm },
    });

    const { container } = render(<FileTree api={api} />);
    await screen.findByText('src');

    const readmeEl = container.querySelector('[data-path="/project/README.md"]')!;
    const srcEl = container.querySelector('[data-path="/project/src"]')!;

    fireEvent.dragStart(readmeEl, { dataTransfer: { effectAllowed: '', setData: vi.fn() } });
    fireEvent.dragOver(srcEl, { dataTransfer: { dropEffect: '' } });
    fireEvent.drop(srcEl, { dataTransfer: { dropEffect: '' } });

    await waitFor(() => {
      expect(showConfirm).toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
    });
  });

  // Wave 10 #3: when the dragged item is part of a multi-selection, every
  // selected sibling moves with it.  Previously only the clicked node moved
  // and the rest of the stack stayed put.
  it('drag of one multi-selected file moves the whole selection', async () => {
    const rename = vi.fn(async () => {});
    const showConfirm = vi.fn(async () => true);
    const api = createRealisticAPI({
      files: { ...createMockAPI().files, readTree: realisticReadTree(), rename },
      ui: { ...createMockAPI().ui, showConfirm },
    });

    const { container } = render(<FileTree api={api} />);
    await screen.findByText('src');

    // Multi-select README.md and package.json
    fireEvent.click(screen.getByText('README.md'));
    fireEvent.click(screen.getByText('package.json'), { metaKey: true });

    const readmeEl = container.querySelector('[data-path="/project/README.md"]')!;
    const srcEl = container.querySelector('[data-path="/project/src"]')!;

    fireEvent.dragStart(readmeEl, { dataTransfer: { effectAllowed: '', setData: vi.fn() } });
    fireEvent.dragOver(srcEl, { dataTransfer: { dropEffect: '' } });
    fireEvent.drop(srcEl, { dataTransfer: { dropEffect: '' } });

    await waitFor(() => {
      expect(showConfirm).toHaveBeenCalledWith(expect.stringContaining('2 items'));
      expect(rename).toHaveBeenCalledWith('README.md', 'src/README.md');
      expect(rename).toHaveBeenCalledWith('package.json', 'src/package.json');
    });
  });

});

// ── New file/folder targeting (Wave 10 #1, #2) ────────────────────────

describe('FileTree — toolbar new-file targets nav-selected folder', () => {
  beforeEach(() => {
    fileState.reset();
  });

  // Wave 10 #2: clicking a folder in the tree makes it the parent for the
  // toolbar's New File / New Folder buttons.  Previously these buttons used
  // the active editor's folder, which surprised users who had clearly just
  // navigated somewhere else in the tree.
  it('toolbar New File creates the file inside the folder the user clicked', async () => {
    const writeFile = vi.fn(async () => {});
    const showInput = vi.fn(async () => 'newfile.ts');
    const api = createRealisticAPI({
      files: { ...createMockAPI().files, readTree: realisticReadTree(), writeFile },
      ui: { ...createMockAPI().ui, showInput },
    });

    const { container } = render(<FileTree api={api} />);
    await screen.findByText('src');

    // Open README.md — this becomes the active editor file
    fireEvent.click(screen.getByText('README.md'));
    // Now click the src folder in the nav pane
    fireEvent.click(screen.getByText('src'));

    // Click the toolbar New File button
    const newFileBtn = container.querySelector('[title="New file"]')!;
    fireEvent.click(newFileBtn);

    await waitFor(() => {
      expect(writeFile).toHaveBeenCalledWith('src/newfile.ts', '');
    });
  });

  // Wave 10 #1: creating inside a previously-collapsed empty folder
  // auto-expands it so the user sees the result instead of an apparently
  // empty folder.
  it('auto-expands the target folder after creating a new file inside it', async () => {
    const writeFile = vi.fn(async () => {});
    const showInput = vi.fn(async () => 'newfile.ts');
    const api = createRealisticAPI({
      files: { ...createMockAPI().files, readTree: realisticReadTree(), writeFile },
      ui: { ...createMockAPI().ui, showInput },
    });

    render(<FileTree api={api} />);
    const srcDir = await screen.findByText('src');

    // Right-click on src — context menu New File
    fireEvent.contextMenu(srcDir);
    await waitFor(() => expect(screen.getByText('New file')).toBeInTheDocument());
    fireEvent.click(screen.getByText('New file'));

    await waitFor(() => {
      expect(writeFile).toHaveBeenCalledWith('src/newfile.ts', '');
    });
    // After creation the folder should be expanded — index.ts (a child of
    // src in the realistic mock tree) becomes visible.
    await waitFor(() => {
      expect(screen.getByText('index.ts')).toBeInTheDocument();
    });
  });
});

// ── Reveal active file ────────────────────────────────────────────────

describe('FileTree — reveal active file', () => {
  beforeEach(() => {
    fileState.reset();
  });

  it('auto-expands parent directory when a tab is opened in fileState', async () => {
    const api = createRealisticAPI();
    render(<FileTree api={api} />);

    await screen.findByText('src');

    // src should be collapsed (index.ts not visible)
    expect(screen.queryByText('index.ts')).not.toBeInTheDocument();

    // Open a file in fileState — triggers auto-reveal
    fileState.openTab('src/index.ts');

    await waitFor(() => {
      expect(screen.getByText('index.ts')).toBeInTheDocument();
    });
  });

  it('highlights the revealed file in the tree', async () => {
    const api = createRealisticAPI();
    const { container } = render(<FileTree api={api} />);

    await screen.findByText('src');

    fileState.openTab('src/index.ts');

    await waitFor(() => {
      const indexNode = container.querySelector('[data-path="/project/src/index.ts"]');
      expect(indexNode?.className).toMatch(ACTIVE);
    });
  });

  it('does not re-reveal when same file is already active', async () => {
    const readTree = realisticReadTree();
    const api = createRealisticAPI({ files: { ...createMockAPI().files, readTree } });
    render(<FileTree api={api} />);

    await screen.findByText('src');

    const callsAfterMount = readTree.mock.calls.length;

    // Open a file
    fileState.openTab('src/index.ts');
    await waitFor(() => expect(screen.getByText('index.ts')).toBeInTheDocument());

    const callsAfterReveal = readTree.mock.calls.length;

    // Collapse src, so that revealing again would have to read and expand it
    await act(async () => { fireEvent.click(screen.getByText('src')); });
    expect(screen.queryByText('index.ts')).not.toBeInTheDocument();
    const callsAfterCollapse = readTree.mock.calls.length;

    // Trigger another fileState change without changing active path.
    // Subscribers run synchronously, and a reveal starts its read before yielding.
    await act(async () => { fileState.setSearchMode(false); });

    expect(readTree.mock.calls.length).toBe(callsAfterCollapse);
    expect(screen.queryByText('index.ts')).not.toBeInTheDocument();
    expect(callsAfterReveal).toBeGreaterThan(callsAfterMount);
  });
});

// ── Persistence ───────────────────────────────────────────────────────

describe('FileTree — persistence', () => {
  beforeEach(() => {
    fileState.reset();
  });

  it('saves expanded paths to storage when dirs are expanded', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const storageWrite = vi.fn(async () => {});
    const api = createRealisticAPI({
      storage: {
        project: {
          read: async () => undefined,
          write: storageWrite,
          delete: async () => {},
          list: async () => [],
        },
        projectLocal: createMockAPI().storage.projectLocal,
        global: createMockAPI().storage.global,
      },
    });

    render(<FileTree api={api} />);
    await screen.findByText('src');

    // Expand src
    fireEvent.click(screen.getByText('src'));
    await waitFor(() => expect(screen.getByText('index.ts')).toBeInTheDocument());

    // Advance past debounce
    await vi.advanceTimersByTimeAsync(600);

    await waitFor(() => {
      const expandedWriteCall = storageWrite.mock.calls.find(
        (c: unknown[]) => c[0] === 'files:expandedPaths',
      );
      expect(expandedWriteCall).toBeDefined();
      const expandedPaths = expandedWriteCall![1] as string[];
      expect(expandedPaths).toContain('src');
    });

    vi.useRealTimers();
  });

  it('restores expanded paths from storage on mount', async () => {
    const storageRead = vi.fn(async (key: string) => {
      if (key === 'files:expandedPaths') return ['src'];
      return undefined;
    });

    const readTree = realisticReadTree();
    const api = createRealisticAPI({
      files: { ...createMockAPI().files, readTree },
      storage: {
        project: {
          read: storageRead,
          write: async () => {},
          delete: async () => {},
          list: async () => [],
        },
        projectLocal: createMockAPI().storage.projectLocal,
        global: createMockAPI().storage.global,
      },
    });

    render(<FileTree api={api} />);

    // After restore, src should be expanded and show children
    await waitFor(() => {
      expect(screen.getByText('index.ts')).toBeInTheDocument();
    }, { timeout: 3000 });
  });
});
