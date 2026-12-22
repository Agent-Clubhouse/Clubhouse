import { useRemoteWatchStatus } from '../../remote-file-watch';
import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import type { PluginAPI } from '../../../../shared/plugin-types';
import type { FileNode } from '../../../../shared/types';
import { fileState } from './state';
import { deleteEntries } from './delete-entries';
import { useToastStore } from '../../../stores/toastStore';
import { collectAllDirPaths, filterTreeNodes, findNode, flattenVisibleNodes, getRelativePath, updateNodeChildren } from '../../../features/files/file-tree-model';
import { useFileTree } from '../../../features/files/useFileTree';
import { FileTreeView } from '../../../features/files/FileTreeView';
import { PopupMenu, type MenuEntry, type MenuItem } from '../../../components/PopupMenu';

// ── Icons ──────────────────────────────────────────────────────────────

const NewFileIcon = React.createElement('svg', {
  width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none',
  stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
}, React.createElement('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }),
   React.createElement('polyline', { points: '14 2 14 8 20 8' }),
   React.createElement('line', { x1: 12, y1: 18, x2: 12, y2: 12 }),
   React.createElement('line', { x1: 9, y1: 15, x2: 15, y2: 15 }));

const SearchIcon = React.createElement('svg', {
  width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none',
  stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
}, React.createElement('circle', { cx: 11, cy: 11, r: 8 }),
   React.createElement('line', { x1: 21, y1: 21, x2: 16.65, y2: 16.65 }));

const MoreIcon = React.createElement('svg', {
  width: 14, height: 14, viewBox: '0 0 24 24', fill: 'currentColor',
}, React.createElement('circle', { cx: 5, cy: 12, r: 1.6 }),
   React.createElement('circle', { cx: 12, cy: 12, r: 1.6 }),
   React.createElement('circle', { cx: 19, cy: 12, r: 1.6 }));

const GitBranchIcon = React.createElement('svg', {
  width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none',
  stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
}, React.createElement('line', { x1: 6, y1: 3, x2: 6, y2: 15 }),
   React.createElement('circle', { cx: 18, cy: 6, r: 3 }),
   React.createElement('circle', { cx: 6, cy: 18, r: 3 }),
   React.createElement('path', { d: 'M18 9a9 9 0 0 1-9 9' }));

// ── Helpers ────────────────────────────────────────────────────────────

const notifyDeleteFailure = (message: string) => useToastStore.getState().addToast(message, 'error');

// ── Context menu ──────────────────────────────────────────────────────

/** The tree's right-click actions, for the shared PopupMenu. */
function contextMenuItems(multiSelectCount: number, onAction: (action: string) => void): MenuEntry[] {
  const item = (id: string, label: string, danger = false): MenuItem => ({ id, label, danger, onSelect: () => onAction(id) });
  if (multiSelectCount > 1) return [item('deleteSelected', `Delete ${multiSelectCount} items`, true)];
  return [
    item('newFile', 'New file'),
    item('newFolder', 'New folder'),
    { id: 'sep-edit', separator: true },
    item('rename', 'Rename'),
    item('copy', 'Copy'),
    { id: 'sep-delete', separator: true },
    item('delete', 'Delete', true),
  ];
}

// ── FileTree (SidebarPanel) ───────────────────────────────────────────

/**
 * `api` is already pointed at the scope (SidebarWrapper builds it once with
 * useFilesScope and shares it with SearchPanel). In the new chrome the root
 * follows the sidebar selection and the worktree picker is hidden (spec §4.5);
 * `scopeRoot` and `scopeKey` are null without a scope (classic layout, remote).
 */
export function FileTree({ api, scopeRoot = null, scopeKey = null }: {
  api: PluginAPI;
  scopeRoot?: string | null;
  scopeKey?: string | null;
}) {
  const watchStatus = useRemoteWatchStatus(api.files);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [gitMap, setGitMap] = useState<Map<string, string>>(new Map());
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; node: FileNode } | null>(null);
  // Nav-pane selection — tracks the last node the user clicked in the tree
  // (file OR folder).  Distinct from selectedPath, which syncs to the active
  // editor tab.  Used so the toolbar's New File/Folder targets the folder the
  // user picked, not the editor's parent dir.  Wave 10 #2.
  const [navSelectedPath, setNavSelectedPath] = useState<string | null>(null);
  const scopeRootRef = useRef(scopeRoot);
  scopeRootRef.current = scopeRoot;
  const [rootPath, setRootPath] = useState<string>(() => scopeRoot ?? '.');
  const [worktrees, setWorktrees] = useState<string[]>([]);
  const [currentBranch, setCurrentBranch] = useState<string>('');
  // Filter
  const [filterText, setFilterText] = useState<string>('');
  // Multi-select
  const [multiSelectedPaths, setMultiSelectedPaths] = useState<Set<string>>(new Set());
  const lastClickedPathRef = useRef<string | null>(null);
  const selectedPathRef = useRef<string | null>(null);
  // Drag-and-drop
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null);
  const dragSourceRef = useRef<string | null>(null);
  const dragEnterCounterRef = useRef<number>(0);

  const containerRef = useRef<HTMLDivElement>(null);
  const watchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  selectedPathRef.current = selectedPath;
  const expandedSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const projectPath = api.context.projectPath || '';
  // Expanded folders are saved per scope; the project root keeps the original key.
  const expandedKey = scopeKey ? `files:expandedPaths:${scopeKey}` : 'files:expandedPaths';
  const [showHidden, setShowHidden] = useState(() => api.settings.get<boolean>('showHiddenFiles') ?? true);
  const listRoot = useCallback(
    () => api.files.readTree(rootPath, { includeHidden: showHidden, depth: 1 }),
    [api, rootPath, projectPath, showHidden],
  );
  const listDir = useCallback(
    (dirPath: string) => api.files.readTree(getRelativePath(dirPath, projectPath), { includeHidden: showHidden, depth: 1 }),
    [api, rootPath, projectPath, showHidden],
  );
  const {
    tree, setTree, expanded, setExpanded, expandedRef, refresh: loadTree, loadInto, toggle,
    lifetime: loadLifetime, lifetimeRef: loadLifetimeRef,
  } = useFileTree({ listRoot, listDir });

  // Compute filtered view whenever filter text or tree changes
  const filterResult = useMemo(() => {
    if (!filterText.trim()) return null;
    return filterTreeNodes(tree, filterText.trim(), projectPath);
  }, [tree, filterText, projectPath]);

  const displayTree = filterResult ? filterResult.filteredNodes : tree;
  const filterMatchInfo = filterResult ? filterResult.matchInfos : new Map<string, number[]>();
  // When filtering, auto-expand dirs with matches (merged with user-expanded set)
  const effectiveExpanded = useMemo(() => {
    if (!filterResult) return expanded;
    return new Set([...expanded, ...filterResult.autoExpand]);
  }, [expanded, filterResult]);

  // Collect all visible nodes for keyboard navigation
  const getVisibleNodes = useCallback(
    (): FileNode[] => flattenVisibleNodes(displayTree, effectiveExpanded),
    [displayTree, effectiveExpanded],
  );

  // Load git status
  const loadGitStatus = useCallback(async () => {
    try {
      const statuses = await api.git.status();
      if (loadLifetimeRef.current !== loadLifetime) return;
      const map = new Map<string, string>();
      for (const s of statuses) {
        map.set(s.path, s.status);
      }
      setGitMap(map);
    } catch {
      if (loadLifetimeRef.current !== loadLifetime) return;
      setGitMap(new Map());
    }
  }, [api, loadLifetime]);

  // Load current branch — when viewing a worktree, resolve branch from that directory
  const loadBranch = useCallback(async () => {
    try {
      const branch = await api.git.currentBranch(rootPath !== '.' ? rootPath : undefined);
      if (loadLifetimeRef.current !== loadLifetime) return;
      setCurrentBranch(branch);
    } catch {
      if (loadLifetimeRef.current !== loadLifetime) return;
      setCurrentBranch('');
    }
  }, [api, rootPath, loadLifetime]);

  // Stable refs for load functions — used inside effects to avoid re-registration
  const loadTreeRef = useRef(loadTree);
  loadTreeRef.current = loadTree;
  const loadGitStatusRef = useRef(loadGitStatus);
  loadGitStatusRef.current = loadGitStatus;
  const loadBranchRef = useRef(loadBranch);
  loadBranchRef.current = loadBranch;

  // Load worktree list
  const loadWorktrees = useCallback(async () => {
    try {
      const entries = await api.files.readTree('.clubhouse/agents', { depth: 1 });
      if (loadLifetimeRef.current !== loadLifetime) return;
      setWorktrees(entries.filter((e) => e.isDirectory).map((e) => e.name));
    } catch {
      if (loadLifetimeRef.current !== loadLifetime) return;
      setWorktrees([]);
    }
  }, [api, loadLifetime]);
  const loadWorktreesRef = useRef(loadWorktrees);
  loadWorktreesRef.current = loadWorktrees;

  // Reveal a file in the tree — expand parents, scroll to it, set selected
  const revealFile = useCallback(async (relPath: string) => {
    if (!relPath) return;
    const parts = relPath.split('/');
    // Build list of ancestor absolute paths
    const dirsToExpand: string[] = [];
    let accRel = '';
    for (let i = 0; i < parts.length - 1; i++) {
      accRel = accRel ? `${accRel}/${parts[i]}` : parts[i];
      dirsToExpand.push(`${projectPath}/${accRel}`);
    }

    // Load children for not-yet-expanded dirs and accumulate new expanded set
    const newExpanded = new Set(expandedRef.current);
    for (const dirPath of dirsToExpand) {
      if (!newExpanded.has(dirPath)) {
        const relDir = getRelativePath(dirPath, projectPath);
        try {
          const children = await api.files.readTree(relDir, { includeHidden: showHidden, depth: 1 });
          setTree(prev => updateNodeChildren(prev, dirPath, children));
          newExpanded.add(dirPath);
        } catch {
          // ignore — directory may not exist
        }
      }
    }
    setExpanded(newExpanded);

    const absPath = `${projectPath}/${relPath}`;
    setSelectedPath(absPath);
    setFocusedPath(absPath);

    requestAnimationFrame(() => {
      if (containerRef.current) {
        const el = containerRef.current.querySelector(`[data-path="${CSS.escape(absPath)}"]`);
        el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    });
  }, [api, projectPath, showHidden]);

  const revealFileRef = useRef(revealFile);
  revealFileRef.current = revealFile;

  // Restore persisted state on mount
  useEffect(() => {
    let cancelled = false;
    async function restore() {
      try {
        const savedRoot = await api.storage.project.read('files:lastRootPath');
        if (cancelled) return;
        // In the new chrome the scope decides the root; the saved root is the legacy picker's.
        if (scopeRootRef.current === null && typeof savedRoot === 'string' && savedRoot) {
          setRootPath(savedRoot);
        }

        // Restore expanded paths
        const savedExpanded = await api.storage.project.read(expandedKey);
        if (!cancelled && Array.isArray(savedExpanded) && savedExpanded.length > 0) {
          const validPaths = savedExpanded.filter((p: unknown) => typeof p === 'string') as string[];
          const absExpanded = new Set(validPaths.map(p => `${projectPath}/${p}`));
          setExpanded(absExpanded);
          // Trigger loadTree so it picks up the restored expanded set
          setTimeout(() => { if (!cancelled) loadTreeRef.current(); }, 50);
        }

        // Tab restore is handled by FileViewer — sync selected from active tab
        const activeTab = fileState.getActiveTab();
        if (activeTab) {
          setSelectedPath(`${projectPath}/${activeTab.filePath}`);
        }
      } catch {
        // Fresh start
      }
    }
    restore();
    return () => { cancelled = true; };
  }, [api, projectPath, expandedKey]);

  // Persist expanded state (debounced) — saves relative paths
  useEffect(() => {
    if (expandedSaveTimerRef.current) clearTimeout(expandedSaveTimerRef.current);
    expandedSaveTimerRef.current = setTimeout(() => {
      const relPaths = Array.from(expanded).map(p => getRelativePath(p, projectPath));
      api.storage.project.write(expandedKey, relPaths).catch(() => {});
    }, 500);
    return () => {
      if (expandedSaveTimerRef.current) clearTimeout(expandedSaveTimerRef.current);
    };
  }, [expanded, api, projectPath, expandedKey]);

  // Load when meaningful dependencies change (rootPath, showHidden, api)
  useEffect(() => {
    loadTreeRef.current();
    loadGitStatusRef.current();
    loadBranchRef.current();
    loadWorktrees();
  }, [rootPath, showHidden, loadWorktrees]);

  // Subscribe to fileState refresh signals + auto-reveal active file
  const lastRefreshRef = useRef(fileState.refreshCount);
  const lastRevealedPathRef = useRef<string | null>(null);
  useEffect(() => {
    return fileState.subscribe(() => {
      // Sync selected path — convert relative to absolute for tree highlighting
      const relPath = fileState.selectedPath;
      setSelectedPath(relPath ? `${projectPath}/${relPath}` : null);

      // Only reload tree when an explicit refresh was triggered
      if (fileState.refreshCount !== lastRefreshRef.current) {
        lastRefreshRef.current = fileState.refreshCount;
        loadTreeRef.current();
        loadGitStatusRef.current();
        loadBranchRef.current();
        loadWorktreesRef.current();
      }

      // Auto-reveal when the active file changes
      const activeTab = fileState.getActiveTab();
      const activePath = activeTab?.filePath ?? null;
      if (activePath && activePath !== lastRevealedPathRef.current) {
        lastRevealedPathRef.current = activePath;
        revealFileRef.current(activePath);
      }
    });
  }, [projectPath]);

  // Subscribe to settings changes — updates state, which triggers reload via effect deps
  useEffect(() => {
    const disposable = api.settings.onChange((key) => {
      if (key === 'showHiddenFiles') {
        setShowHidden(api.settings.get<boolean>('showHiddenFiles') ?? true);
      }
    });
    return () => disposable.dispose();
  }, [api]);

  // File watching — auto-refresh tree on external changes
  // Uses refs so the watcher doesn't re-register when callbacks change
  useEffect(() => {
    let active = true;
    const disposable = api.files.watch('**/*', () => {
      if (!active) return;
      if (watchDebounceRef.current) clearTimeout(watchDebounceRef.current);
      watchDebounceRef.current = setTimeout(() => {
        if (!active) return;
        loadTreeRef.current();
        loadGitStatusRef.current();
        loadBranchRef.current();
        loadWorktreesRef.current();
      }, 500);
    });
    return () => {
      active = false;
      if (watchDebounceRef.current) clearTimeout(watchDebounceRef.current);
      disposable.dispose();
    };
  }, [api, watchStatus.revision]);

  // Expand directory — lazy load children
  const toggleExpand = useCallback((dirPath: string) => {
    setFocusedPath(dirPath);
    // Wave 10 #2: clicking a folder selects it as the nav target so the
    // toolbar's New File/Folder lands inside it, not in the active editor's
    // parent dir.
    setNavSelectedPath(dirPath);
    setMultiSelectedPaths(new Set());
    toggle(dirPath, 'always');
  }, [toggle]);

  // Select file — single-click opens as preview tab
  const selectFile = useCallback((path: string) => {
    setSelectedPath(path);
    setNavSelectedPath(path);
    setFocusedPath(path);
    setMultiSelectedPaths(new Set());
    const relPath = getRelativePath(path, projectPath);
    fileState.openTab(relPath, { preview: true });
  }, [projectPath]);

  // Double-click — opens as permanent (pinned) tab
  const openFilePermanently = useCallback((path: string) => {
    setSelectedPath(path);
    setNavSelectedPath(path);
    setFocusedPath(path);
    setMultiSelectedPaths(new Set());
    const relPath = getRelativePath(path, projectPath);
    fileState.openTab(relPath, { preview: false });
  }, [projectPath]);

  // Click with modifier keys (Cmd/Ctrl/Shift) — multi-select
  const handleClickWithMods = useCallback((e: React.MouseEvent, node: FileNode) => {
    if (e.shiftKey && lastClickedPathRef.current) {
      // Range selection
      const visible = getVisibleNodes();
      const fromIdx = visible.findIndex(n => n.path === lastClickedPathRef.current);
      const toIdx = visible.findIndex(n => n.path === node.path);
      if (fromIdx !== -1 && toIdx !== -1) {
        const start = Math.min(fromIdx, toIdx);
        const end = Math.max(fromIdx, toIdx);
        const newPaths = new Set<string>();
        for (let i = start; i <= end; i++) {
          newPaths.add(visible[i].path);
        }
        setMultiSelectedPaths(newPaths);
      }
    } else {
      // Cmd/Ctrl toggle — include the primary selected item when starting a new multi-selection
      setMultiSelectedPaths(prev => {
        const next = new Set(prev);
        if (next.size === 0 && selectedPathRef.current) {
          next.add(selectedPathRef.current);
        }
        if (next.has(node.path)) {
          next.delete(node.path);
        } else {
          next.add(node.path);
        }
        return next;
      });
    }
    lastClickedPathRef.current = node.path;
    setFocusedPath(node.path);
  }, [getVisibleNodes]);

  // Handle root path change (worktree selector)
  const resetForRoot = useCallback((newRoot: string) => {
    setRootPath(newRoot);
    setExpanded(new Set());
    setSelectedPath(null);
    setFocusedPath(null);
    setMultiSelectedPaths(new Set());
    fileState.setSelectedPath(null);
  }, []);
  const handleRootChange = useCallback((newRoot: string) => {
    resetForRoot(newRoot);
    api.storage.project.write('files:lastRootPath', newRoot).catch(() => {});
    api.storage.project.write('files:lastSelectedPath', '').catch(() => {});
  }, [api, resetForRoot]);

  // Follow scope changes without touching the legacy picker's saved root.
  // Two worktrees outside the project both have the root '.', so the scope's
  // directory, not just the root, decides when selection and expansion reset.
  const scopeIdentity = scopeRoot === null ? null : `${projectPath}::${scopeRoot}`;
  const lastScopeIdentityRef = useRef(scopeIdentity);
  useEffect(() => {
    if (scopeRoot === null) return;
    const moved = lastScopeIdentityRef.current !== scopeIdentity;
    lastScopeIdentityRef.current = scopeIdentity;
    if (moved || scopeRoot !== rootPath) resetForRoot(scopeRoot);
  }, [scopeRoot, scopeIdentity, rootPath, resetForRoot]);

  // Expand all directories
  const expandAll = useCallback(async () => {
    try {
      const fullTree = await api.files.readTree(rootPath, { includeHidden: showHidden, depth: 10 });
      setTree(fullTree);
      setExpanded(collectAllDirPaths(fullTree));
    } catch {
      // ignore
    }
  }, [api, rootPath, showHidden]);

  // Collapse all directories
  const collapseAll = useCallback(() => {
    setExpanded(new Set());
  }, []);

  // Resolve the directory the toolbar's New File/Folder should target.  Prefer
  // the user's last nav-pane click (folder OR file). Fall back to selectedPath
  // (the active editor's file) for the case where the user hasn't clicked
  // anything in the tree yet.  Wave 10 #2.
  const resolveTargetDir = useCallback((): string => {
    const candidate = navSelectedPath || selectedPath;
    if (!candidate) return rootPath === '.' ? '' : rootPath;
    const node = findNode(tree, candidate);
    const relCandidate = getRelativePath(candidate, projectPath);
    if (node?.isDirectory) return relCandidate;
    return relCandidate.replace(/\/[^/]+$/, '') || (rootPath === '.' ? '' : rootPath);
  }, [navSelectedPath, selectedPath, projectPath, rootPath, tree]);

  // New file at root or selected directory
  const handleNewFile = useCallback(async () => {
    const name = await api.ui.showInput('File name');
    if (!name) return;
    const dir = resolveTargetDir();
    const newPath = dir ? `${dir}/${name}` : name;
    try {
      await api.files.writeFile(newPath, '');
      // Auto-expand the parent so the user can see the new file even when
      // the target was a previously-collapsed empty folder.  Wave 10 #1.
      if (dir) {
        const absDir = `${projectPath}/${dir}`;
        setExpanded((prev) => new Set(prev).add(absDir));
        await loadInto(absDir);
      }
      loadTree();
      loadGitStatus();
    } catch (err) {
      api.ui.showError(`Failed to create file: ${err}`);
    }
  }, [api, projectPath, resolveTargetDir, loadInto, loadTree, loadGitStatus]);

  // New folder at root or selected directory
  const handleNewFolder = useCallback(async () => {
    const name = await api.ui.showInput('Folder name');
    if (!name) return;
    const dir = resolveTargetDir();
    const newPath = dir ? `${dir}/${name}` : name;
    try {
      await api.files.mkdir(newPath);
      if (dir) {
        const absDir = `${projectPath}/${dir}`;
        setExpanded((prev) => new Set(prev).add(absDir));
        await loadInto(absDir);
      }
      loadTree();
      loadGitStatus();
    } catch (err) {
      api.ui.showError(`Failed to create folder: ${err}`);
    }
  }, [api, projectPath, resolveTargetDir, loadInto, loadTree, loadGitStatus]);

  // File operations (context menu)
  const handleContextAction = useCallback(async (action: string, node: FileNode) => {
    const parentDir = node.isDirectory
      ? getRelativePath(node.path, projectPath)
      : getRelativePath(node.path, projectPath).replace(/\/[^/]+$/, '') || '.';

    // Wave 10 #1: when the target is an empty / collapsed folder, expand it
    // and lazy-load its children so the newly-created item is visible
    // immediately. Without this the folder still looks empty after a
    // right-click → New File, which is what users described as "right-click
    // can't add to it".
    const revealInsideFolder = async (dirNode: FileNode) => {
      if (!dirNode.isDirectory) return;
      setExpanded((prev) => new Set(prev).add(dirNode.path));
      await loadInto(dirNode.path);
    };

    switch (action) {
      case 'newFile': {
        const name = await api.ui.showInput('File name');
        if (!name) return;
        const newPath = parentDir === '.' ? name : `${node.isDirectory ? getRelativePath(node.path, projectPath) : parentDir}/${name}`;
        await api.files.writeFile(newPath, '');
        await revealInsideFolder(node);
        break;
      }
      case 'newFolder': {
        const name = await api.ui.showInput('Folder name');
        if (!name) return;
        const newPath = parentDir === '.' ? name : `${node.isDirectory ? getRelativePath(node.path, projectPath) : parentDir}/${name}`;
        await api.files.mkdir(newPath);
        await revealInsideFolder(node);
        break;
      }
      case 'rename': {
        const newName = await api.ui.showInput('New name', node.name);
        if (!newName || newName === node.name) return;
        const oldRel = getRelativePath(node.path, projectPath);
        const newRel = oldRel.replace(/[^/]+$/, newName);
        await api.files.rename(oldRel, newRel);
        break;
      }
      case 'copy': {
        const copyName = await api.ui.showInput('Copy name', node.name + ' copy');
        if (!copyName) return;
        const srcRel = getRelativePath(node.path, projectPath);
        const destRel = srcRel.replace(/[^/]+$/, copyName);
        await api.files.copy(srcRel, destRel);
        break;
      }
      case 'delete': {
        if (!await deleteEntries(api, [{ rel: getRelativePath(node.path, projectPath), name: node.name }], notifyDeleteFailure)) return;
        break;
      }
      case 'deleteSelected': {
        // Multi-select delete — includes the right-clicked node plus all multi-selected
        const pathsToDelete = [...new Set([node.path, ...multiSelectedPaths])];
        const entries = pathsToDelete.map((p) => ({ rel: getRelativePath(p, projectPath), name: p.split(/[\\/]/).pop() || p }));
        if (!await deleteEntries(api, entries, notifyDeleteFailure)) return;
        setMultiSelectedPaths(new Set());
        break;
      }
    }

    // Refresh tree after operation
    loadTree();
    loadGitStatus();
  }, [api, projectPath, loadInto, loadTree, loadGitStatus, multiSelectedPaths]);

  // Drag-and-drop handlers
  // dragSourcesRef holds *every* path included in the drag — the directly-
  // clicked node plus any other multi-selected items.  Wave 10 #3.
  const dragSourcesRef = useRef<string[]>([]);
  const handleDragStart = useCallback((e: React.DragEvent, node: FileNode) => {
    // If the dragged item is part of an active multi-selection, include the
    // whole stack; otherwise fall back to a single-item drag.
    const sources = multiSelectedPaths.has(node.path)
      ? Array.from(new Set([node.path, ...multiSelectedPaths]))
      : [node.path];
    dragSourcesRef.current = sources;
    dragSourceRef.current = node.path;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', sources.join('\n'));
  }, [multiSelectedPaths]);

  const handleDragOver = useCallback((e: React.DragEvent, node: FileNode) => {
    const sources = dragSourcesRef.current;
    if (sources.length === 0) return;
    if (!node.isDirectory) return; // only directories are valid drop targets
    // Prevent dropping any source folder into itself or a descendant
    for (const srcPath of sources) {
      if (node.path === srcPath) return;
      if (node.path.startsWith(srcPath + '/')) return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDropTargetPath(node.path);
  }, []);

  const handleDragLeave = useCallback((_e: React.DragEvent) => {
    // Use a counter to handle nested drag enter/leave
    dragEnterCounterRef.current -= 1;
    if (dragEnterCounterRef.current <= 0) {
      dragEnterCounterRef.current = 0;
      setDropTargetPath(null);
    }
  }, []);

  const handleDragEnter = useCallback((_e: React.DragEvent) => {
    dragEnterCounterRef.current += 1;
  }, []);

  const handleDrop = useCallback(async (e: React.DragEvent, targetNode: FileNode) => {
    e.preventDefault();
    dragEnterCounterRef.current = 0;
    setDropTargetPath(null);

    const sources = dragSourcesRef.current;
    dragSourcesRef.current = [];
    dragSourceRef.current = null;

    if (sources.length === 0 || !targetNode.isDirectory) return;

    // Compute moves; skip any source that's the target or already inside it.
    const destDir = getRelativePath(targetNode.path, projectPath);
    const moves: Array<{ srcRel: string; destRel: string; fileName: string }> = [];
    for (const srcPath of sources) {
      if (targetNode.path === srcPath) continue;
      if (targetNode.path.startsWith(srcPath + '/')) continue;
      const srcRel = getRelativePath(srcPath, projectPath);
      const fileName = srcRel.split('/').pop() ?? srcRel;
      const destRel = destDir === '.' ? fileName : `${destDir}/${fileName}`;
      if (srcRel === destRel) continue;
      moves.push({ srcRel, destRel, fileName });
    }
    if (moves.length === 0) return;

    const confirmed = await api.ui.showConfirm(
      moves.length === 1
        ? `Move "${moves[0].fileName}" to "${destDir}"?`
        : `Move ${moves.length} items to "${destDir}"?`,
    );
    if (!confirmed) return;

    let failed = 0;
    for (const m of moves) {
      try {
        await api.files.rename(m.srcRel, m.destRel);
      } catch {
        failed += 1;
      }
    }
    if (failed > 0) {
      api.ui.showError(`Failed to move ${failed} of ${moves.length} item${moves.length === 1 ? '' : 's'}`);
    }
    setMultiSelectedPaths(new Set());
    loadTree();
    loadGitStatus();
  }, [api, projectPath, loadTree, loadGitStatus]);

  // Keyboard navigation
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    const visible = getVisibleNodes();
    if (visible.length === 0) return;

    const currentIndex = visible.findIndex((n) => n.path === focusedPath);

    switch (e.key) {
      case 'ArrowDown': {
        e.preventDefault();
        const nextIndex = currentIndex < visible.length - 1 ? currentIndex + 1 : 0;
        setFocusedPath(visible[nextIndex].path);
        break;
      }
      case 'ArrowUp': {
        e.preventDefault();
        const prevIndex = currentIndex > 0 ? currentIndex - 1 : visible.length - 1;
        setFocusedPath(visible[prevIndex].path);
        break;
      }
      case 'ArrowRight': {
        e.preventDefault();
        if (focusedPath) {
          const node = visible.find((n) => n.path === focusedPath);
          if (node?.isDirectory && !effectiveExpanded.has(node.path)) {
            toggleExpand(node.path);
          }
        }
        break;
      }
      case 'ArrowLeft': {
        e.preventDefault();
        if (focusedPath) {
          const node = visible.find((n) => n.path === focusedPath);
          if (node?.isDirectory && effectiveExpanded.has(node.path)) {
            toggleExpand(node.path);
          }
        }
        break;
      }
      case 'Enter': {
        e.preventDefault();
        if (focusedPath) {
          const node = visible.find((n) => n.path === focusedPath);
          if (node) {
            if (node.isDirectory) {
              toggleExpand(node.path);
            } else {
              // Enter opens permanently (like double-click)
              openFilePermanently(node.path);
            }
          }
        }
        break;
      }
      case ' ': {
        e.preventDefault();
        if (focusedPath) {
          const node = visible.find((n) => n.path === focusedPath);
          if (node && !node.isDirectory) {
            selectFile(node.path);
          }
        }
        break;
      }
      case 'Escape': {
        if (filterText) {
          setFilterText('');
        }
        break;
      }
      case 'Delete':
      case 'Backspace': {
        e.preventDefault();
        if (focusedPath) {
          const node = visible.find((n) => n.path === focusedPath);
          if (node) {
            handleContextAction('delete', node);
          }
        }
        break;
      }
    }
  }, [focusedPath, filterText, getVisibleNodes, toggleExpand, effectiveExpanded, selectFile, openFilePermanently, handleContextAction]);

  // Initialize focus on container focus
  const handleFocus = useCallback(() => {
    if (!focusedPath) {
      const visible = getVisibleNodes();
      setFocusedPath(selectedPath ?? visible[0]?.path ?? null);
    }
  }, [focusedPath, selectedPath, getVisibleNodes]);

  // Scroll focused node into view
  useEffect(() => {
    if (focusedPath && containerRef.current) {
      const el = containerRef.current.querySelector(`[data-path="${CSS.escape(focusedPath)}"]`);
      el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [focusedPath]);

  const handleContextMenu = useCallback((e: React.MouseEvent, node: FileNode) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, node });
  }, []);

  const selectionCount = multiSelectedPaths.size;

  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const refreshAll = () => { loadTree(); loadGitStatus(); loadBranch(); loadWorktrees(); };
  const moreItems: MenuEntry[] = [
    { id: 'new-folder', label: 'New folder', onSelect: handleNewFolder },
    { id: 'sep-tree', separator: true },
    { id: 'expand-all', label: 'Expand all', onSelect: expandAll },
    { id: 'collapse-all', label: 'Collapse all', onSelect: collapseAll },
    { id: 'sep-search', separator: true },
    // The user's current bindings, shown for the platform (⌘⇧F or Ctrl+Shift+F)
    { id: 'search', label: 'Search across files', shortcut: api.commands.getBinding('search') ?? undefined, onSelect: () => fileState.setSearchMode(true) },
    { id: 'refresh', label: 'Refresh', shortcut: api.commands.getBinding('refresh') ?? undefined, onSelect: refreshAll },
  ];

  const iconButton = (props: Record<string, unknown>, icon: React.ReactElement) =>
    React.createElement('button', {
      type: 'button',
      className: 'w-7 h-7 flex-shrink-0 flex items-center justify-center rounded-md text-ctp-overlay1 hover:text-ctp-text hover:bg-surface-0 transition-colors focus-ring',
      ...props,
    }, icon);

  return React.createElement('div', {
    ref: containerRef,
    className: 'flex flex-col h-full bg-ctp-mantle text-ctp-text select-none focus-ring-inset',
    tabIndex: 0,
    role: 'tree',
    onKeyDown: handleKeyDown,
    onFocus: handleFocus,
    onDragEnter: handleDragEnter,
  },
    watchStatus.paused ? React.createElement('div', { role: 'status', className: 'px-3 py-1 text-xs text-ctp-subtext0' }, 'Live updates paused. ', React.createElement('button', { type: 'button', onClick: watchStatus.retry }, 'Retry')) : null,
    // Header: one row (filter, new file, more). The classic layout adds its worktree picker above it.
    React.createElement('div', {
      className: 'flex flex-col flex-shrink-0 pt-1.5',
    },
      // Classic layout only: branch and worktree picker. In the new chrome the
      // sidebar selection picks the worktree and the scope line names it.
      scopeRoot === null && (currentBranch || rootPath !== '.' || worktrees.length > 0)
        ? React.createElement('div', {
            className: 'flex items-center gap-2 px-3.5 pb-1.5 text-xs',
          },
            (currentBranch || rootPath !== '.')
              ? React.createElement('div', {
                  className: 'flex items-center gap-1 text-ctp-overlay1 flex-shrink-0',
                  title: currentBranch ? `Branch: ${currentBranch}` : 'No worktree',
                },
                  GitBranchIcon,
                  React.createElement('span', { className: 'truncate max-w-[120px]' },
                    currentBranch || 'No worktree'),
                )
              : null,
            worktrees.length > 0
              ? React.createElement('select', {
                  className: 'flex-1 min-w-0 h-7 text-xs bg-surface-0 text-ctp-text border-none rounded-md px-1.5 cursor-pointer truncate focus-ring',
                  value: rootPath,
                  onChange: (e: React.ChangeEvent<HTMLSelectElement>) => handleRootChange(e.target.value),
                  title: 'Switch worktree root',
                },
                  React.createElement('option', { value: '.' }, '/ (root)'),
                  ...worktrees.map((wt) =>
                    React.createElement('option', {
                      key: wt,
                      value: `.clubhouse/agents/${wt}`,
                    }, wt),
                  ),
                )
              : null,
          )
        : null,

      React.createElement('div', {
        className: 'flex items-center gap-1 px-2 pb-1.5',
      },
        React.createElement('div', { className: 'relative flex-1 min-w-0' },
          React.createElement('span', {
            className: 'absolute left-2 top-1/2 -translate-y-1/2 text-ctp-overlay1 pointer-events-none flex',
            'aria-hidden': true,
          }, SearchIcon),
          React.createElement('input', {
            type: 'text',
            placeholder: 'Filter files',
            value: filterText,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) => setFilterText(e.target.value),
            onKeyDown: (e: React.KeyboardEvent) => e.stopPropagation(), // prevent tree keyboard nav while typing
            className: 'w-full h-7 bg-surface-0 text-ctp-text placeholder:text-ctp-overlay1 text-xs rounded-md pl-7 pr-6 focus-ring-dim',
            'aria-label': 'Filter files',
          }),
          filterText
            ? React.createElement('button', {
                type: 'button',
                className: 'absolute right-1.5 top-1/2 -translate-y-1/2 text-ctp-overlay1 hover:text-ctp-text leading-none',
                onClick: () => setFilterText(''),
                title: 'Clear filter',
                tabIndex: -1,
              }, '\u00D7')
            : null,
        ),
        iconButton({ onClick: handleNewFile, title: 'New file', 'aria-label': 'New file' }, NewFileIcon),
        iconButton({
          ref: moreBtnRef,
          title: 'More file actions',
          'aria-label': 'More file actions',
          'aria-haspopup': 'menu',
          'aria-expanded': moreMenu !== null,
          'data-testid': 'files-more-btn',
          onClick: () => {
            const r = moreBtnRef.current?.getBoundingClientRect();
            setMoreMenu(moreMenu ? null : { x: (r?.right ?? 0) - 180, y: (r?.bottom ?? 0) + 4 });
          },
        }, MoreIcon),
      ),

      selectionCount > 1
        ? React.createElement('div', {
            className: 'px-3.5 pb-1 text-xs text-ctp-overlay1',
            title: `${selectionCount} items selected`,
          }, `${selectionCount} selected`)
        : null,
    ),

    // Tree
    React.createElement(FileTreeView, {
      host: 'tab',
      nodes: displayTree,
      emptyText: filterText ? 'No matching files' : 'No files found',
      expanded: effectiveExpanded,
      selected: selectedPath,
      onToggle: toggleExpand,
      onSelect: selectFile,
      rowActions: {
        focused: focusedPath,
        gitMap,
        projectPath,
        multiSelectedPaths,
        dropTargetPath,
        filterMatchInfo,
        onDoubleClick: openFilePermanently,
        onClickWithMods: handleClickWithMods,
        onContextMenu: handleContextMenu,
        onDragStart: handleDragStart,
        onDragOver: handleDragOver,
        onDragLeave: handleDragLeave,
        onDrop: handleDrop,
      },
    }),

    // Context menu
    contextMenu
      ? React.createElement(PopupMenu, {
          items: contextMenuItems(
            multiSelectedPaths.size > 1 ? multiSelectedPaths.size : 0,
            (action: string) => handleContextAction(action, contextMenu.node),
          ),
          position: { x: contextMenu.x, y: contextMenu.y },
          label: 'File actions',
          testId: 'files-tree-menu',
          onClose: () => setContextMenu(null),
        })
      : null,

    moreMenu
      ? React.createElement(PopupMenu, {
          items: moreItems,
          position: moreMenu,
          label: 'More file actions',
          testId: 'files-more-menu',
          onClose: () => { setMoreMenu(null); moreBtnRef.current?.focus(); },
        })
      : null,
  );
}
