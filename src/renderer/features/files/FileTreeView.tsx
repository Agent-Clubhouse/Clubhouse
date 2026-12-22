/**
 * The one file tree, drawn for the Files tab, the Canvas File Viewer card and
 * the side panel (#5458). Each host keeps its own look. The card and panel get
 * a whole lazy tree from `loadDir`; the tab holds its own state (search,
 * selection, drag-and-drop, menus) and passes the rows' extras in `rowActions`.
 */
import { Fragment, memo, useEffect, useMemo, type DragEvent, type MouseEvent, type ReactNode } from 'react';
import type { FileNode } from '../../../shared/types';
import { getFileIconColor } from '../../plugins/builtin/files/file-icons';
import { filterHiddenNodes, getExtension, getRelativePath } from './file-tree-model';
import { useFileTree } from './useFileTree';

export type FileTreeHost = 'tab' | 'card' | 'panel';

// ── Look ───────────────────────────────────────────────────────────────

interface HostLook {
  iconSize: number;
  chevronSize: number;
  folderClass: string;
  spacerClass: string;
  rowClass: string;
  indent: (depth: number) => number;
}

const COMPACT_LOOK: HostLook = {
  iconSize: 13,
  chevronSize: 10,
  folderClass: 'text-ctp-info flex-shrink-0',
  spacerClass: 'w-2.5',
  rowClass: 'flex items-center gap-1 px-1.5 py-0.5 cursor-pointer select-none text-[11px] rounded-sm',
  indent: (depth) => 4 + depth * 12,
};

const LOOKS: Record<FileTreeHost, HostLook> = {
  tab: {
    iconSize: 14,
    chevronSize: 12,
    folderClass: 'text-ctp-overlay1 flex-shrink-0',
    spacerClass: 'w-3 flex-shrink-0',
    rowClass: 'mx-1.5 h-7 flex items-center gap-1.5 pr-2.5 cursor-pointer select-none text-[13px] rounded-md',
    indent: (depth) => 10 + depth * 14,
  },
  card: COMPACT_LOOK,
  panel: COMPACT_LOOK,
};

function Icon({ size, className, children }: { size: number; className: string; children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={className}>
      {children}
    </svg>
  );
}

function RowIcons({ node, isExpanded, look }: { node: FileNode; isExpanded: boolean; look: HostLook }) {
  if (!node.isDirectory) {
    return (
      <>
        <span className={look.spacerClass} />
        <Icon size={look.iconSize} className={`${getFileIconColor(getExtension(node.name))} flex-shrink-0`}>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
        </Icon>
      </>
    );
  }
  return (
    <>
      <Icon size={look.chevronSize} className="flex-shrink-0 text-ctp-overlay0">
        <polyline points={isExpanded ? '6 9 12 15 18 9' : '9 18 15 12 9 6'} />
      </Icon>
      <Icon size={look.iconSize} className={look.folderClass}>
        {isExpanded ? (
          <>
            <path d="M5 19a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4l2 3h9a2 2 0 0 1 2 2v1" />
            <path d="M22 10H10a2 2 0 0 0-2 2l-1 7h15l1-7a2 2 0 0 0-2-2z" />
          </>
        ) : (
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        )}
      </Icon>
    </>
  );
}

function GitBadge({ status }: { status: string }) {
  let color = 'text-ctp-subtext0';
  let letter = status.charAt(0).toUpperCase();

  switch (letter) {
    case 'M': color = 'text-ctp-warning'; break;
    case '?': letter = 'U'; color = 'text-ctp-success'; break;
    case 'A': color = 'text-ctp-success'; break;
    case 'D': color = 'text-ctp-error'; break;
    case 'R': color = 'text-ctp-info'; break;
  }

  return <span className={`font-mono text-[11px] font-semibold ${color} ml-auto flex-shrink-0 pl-1`}>{letter}</span>;
}

/** Renders a filename with matched characters bolded/coloured. */
function HighlightedName({ name, matches }: { name: string; matches: number[] }) {
  const matchSet = new Set(matches);
  const parts: ReactNode[] = [];
  let buf = '';
  let inMatch = false;
  let keyIdx = 0;

  for (let i = 0; i <= name.length; i++) {
    const charInMatch = i < name.length && matchSet.has(i);
    if (i === name.length || charInMatch !== inMatch) {
      if (buf) {
        parts.push(
          inMatch
            ? <span key={keyIdx++} className="text-ctp-warning font-bold">{buf}</span>
            : <span key={keyIdx++}>{buf}</span>,
        );
      }
      buf = i < name.length ? name[i] : '';
      inMatch = charInMatch;
    } else {
      buf += name[i];
    }
  }

  return <span className="truncate">{parts}</span>;
}

// ── Rows ───────────────────────────────────────────────────────────────

/** What only the Files tab's rows do: focus, git, menus, multi-select, drag-and-drop, search. */
export interface FileTreeRowActions {
  focused: string | null;
  gitMap: Map<string, string>;
  projectPath: string;
  multiSelectedPaths: Set<string>;
  dropTargetPath: string | null;
  filterMatchInfo: Map<string, number[]>;
  onDoubleClick: (path: string) => void;
  onClickWithMods: (e: MouseEvent, node: FileNode) => void;
  onContextMenu: (e: MouseEvent, node: FileNode) => void;
  onDragStart: (e: DragEvent, node: FileNode) => void;
  onDragOver: (e: DragEvent, node: FileNode) => void;
  onDragLeave: (e: DragEvent) => void;
  onDrop: (e: DragEvent, node: FileNode) => void;
}

interface TreeNodeProps {
  host: FileTreeHost;
  node: FileNode;
  depth: number;
  expanded: Set<string>;
  selected: string | null;
  onToggle: (path: string) => void;
  onSelect: (path: string) => void;
  rowActions?: FileTreeRowActions;
}

function TreeNodeInner(props: TreeNodeProps) {
  const { host, node, depth, expanded, selected, onToggle, onSelect, rowActions } = props;
  const look = LOOKS[host];
  const isExpanded = expanded.has(node.path);
  const isSelected = selected === node.path;

  let bgClass: string;
  if (!rowActions) {
    bgClass = isSelected
      ? 'bg-surface-1 text-ctp-text font-medium'
      : 'text-ctp-subtext1 hover:bg-surface-0 hover:text-ctp-text';
  } else if (rowActions.dropTargetPath === node.path) {
    bgClass = 'bg-ctp-accent/20 text-ctp-text ring-1 ring-inset ring-ctp-accent/50';
  } else if (isSelected) {
    bgClass = 'bg-surface-0 text-ctp-text';
  } else if (rowActions.multiSelectedPaths.has(node.path)) {
    bgClass = 'bg-ctp-accent/15 text-ctp-text';
  } else if (rowActions.focused === node.path) {
    bgClass = 'bg-surface-0 text-ctp-text';
  } else {
    bgClass = 'text-ctp-subtext1 hover:bg-surface-0 hover:text-ctp-text';
  }

  const handleClick = (e: MouseEvent) => {
    if (rowActions && (e.metaKey || e.ctrlKey || e.shiftKey)) {
      rowActions.onClickWithMods(e, node);
      return;
    }
    if (node.isDirectory) {
      onToggle(node.path);
    } else {
      onSelect(node.path);
    }
  };

  const gitStatus = rowActions?.gitMap.get(getRelativePath(node.path, rowActions.projectPath));
  const filterMatches = rowActions?.filterMatchInfo.get(node.path);
  const tabAttributes = rowActions && {
    onDoubleClick: () => { if (!node.isDirectory) rowActions.onDoubleClick(node.path); },
    onContextMenu: (e: MouseEvent) => rowActions.onContextMenu(e, node),
    draggable: true,
    onDragStart: (e: DragEvent) => rowActions.onDragStart(e, node),
    onDragOver: (e: DragEvent) => rowActions.onDragOver(e, node),
    onDragLeave: (e: DragEvent) => rowActions.onDragLeave(e),
    onDrop: (e: DragEvent) => rowActions.onDrop(e, node),
    'data-path': node.path,
    role: 'treeitem',
    tabIndex: -1,
    'aria-expanded': node.isDirectory ? isExpanded : undefined,
    'aria-selected': isSelected,
    'aria-level': depth + 1,
  };

  return (
    <Fragment>
      <div
        key={node.path}
        className={`${look.rowClass} ${bgClass} transition-colors`}
        style={{ paddingLeft: `${look.indent(depth)}px` }}
        onClick={handleClick}
        title={rowActions ? undefined : node.path}
        {...tabAttributes}
      >
        <RowIcons node={node} isExpanded={isExpanded} look={look} />
        {filterMatches && filterMatches.length > 0
          ? <HighlightedName name={node.name} matches={filterMatches} />
          : <span className="truncate">{node.name}</span>}
        {gitStatus ? <GitBadge status={gitStatus} /> : null}
      </div>
      {node.isDirectory && isExpanded && node.children?.map((child) => (
        <TreeNode key={child.path} {...props} node={child} depth={depth + 1} />
      ))}
    </Fragment>
  );
}

/** A tab row redraws only when what it, or an open folder under it, shows has changed. */
function sameRow(prev: TreeNodeProps, next: TreeNodeProps): boolean {
  const before = prev.rowActions;
  const after = next.rowActions;
  if (!before || !after) {
    return prev.host === next.host && prev.node === next.node && prev.depth === next.depth
      && prev.expanded === next.expanded && prev.selected === next.selected
      && prev.onToggle === next.onToggle && prev.onSelect === next.onSelect && before === after;
  }
  if (prev.node !== next.node || prev.depth !== next.depth || before.projectPath !== after.projectPath) return false;

  const wasExpanded = prev.expanded.has(prev.node.path);
  const isExpanded = next.expanded.has(next.node.path);
  if (wasExpanded !== isExpanded) return false;

  if ((prev.selected === prev.node.path) !== (next.selected === next.node.path)) return false;
  if ((before.focused === prev.node.path) !== (after.focused === next.node.path)) return false;

  const relPath = getRelativePath(prev.node.path, before.projectPath);
  if (before.gitMap.get(relPath) !== after.gitMap.get(relPath)) return false;

  if (before.multiSelectedPaths.has(prev.node.path) !== after.multiSelectedPaths.has(next.node.path)) return false;
  if ((before.dropTargetPath === prev.node.path) !== (after.dropTargetPath === next.node.path)) return false;

  // Filter match info change
  const prevMatch = before.filterMatchInfo.get(prev.node.path);
  const nextMatch = after.filterMatchInfo.get(next.node.path);
  if (prevMatch !== nextMatch) {
    if (!prevMatch || !nextMatch || prevMatch.length !== nextMatch.length) return false;
  }

  // Expanded nodes must re-render when collections change (children may be affected)
  if (isExpanded && (prev.expanded !== next.expanded || before.gitMap !== after.gitMap
    || prev.selected !== next.selected || before.focused !== after.focused
    || before.multiSelectedPaths !== after.multiSelectedPaths
    || before.dropTargetPath !== after.dropTargetPath
    || before.filterMatchInfo !== after.filterMatchInfo)) return false;

  return true;
}

const TreeNode = memo(TreeNodeInner, sameRow);

// ── Views ──────────────────────────────────────────────────────────────

export interface TabFileTreeProps {
  host: 'tab';
  nodes: FileNode[];
  expanded: Set<string>;
  selected: string | null;
  onToggle: (path: string) => void;
  onSelect: (path: string) => void;
  rowActions: FileTreeRowActions;
  emptyText: string;
}

export interface LazyFileTreeProps {
  host: 'card' | 'panel';
  /** A folder's entries; '' is the root. A new function reloads the tree. */
  loadDir: (dirPath: string) => Promise<FileNode[]>;
  selectedPath: string | null;
  showHidden: boolean;
  onSelectFile: (path: string) => void;
}

function TabFileTree({ host, nodes, emptyText, ...rows }: TabFileTreeProps) {
  return (
    <div className="flex-1 overflow-auto pb-1">
      {nodes.length === 0
        ? <div className="px-3.5 py-1 text-xs text-ctp-overlay1">{emptyText}</div>
        : nodes.map((node) => <TreeNode key={node.path} {...rows} host={host} node={node} depth={0} />)}
    </div>
  );
}

function LazyFileTree({ host, loadDir, selectedPath, showHidden, onSelectFile }: LazyFileTreeProps) {
  const listRoot = useMemo(() => () => loadDir(''), [loadDir]);
  const { tree, expanded, loading, load, toggle } = useFileTree({ listRoot, listDir: loadDir });

  useEffect(() => { void load(); }, [load]);

  const onToggle = useMemo(() => (dirPath: string) => toggle(dirPath, 'missing'), [toggle]);
  const visible = useMemo(() => showHidden ? tree : filterHiddenNodes(tree), [tree, showHidden]);

  if (loading) {
    return <div className="p-2 text-[11px] text-ctp-overlay0">Loading&hellip;</div>;
  }

  return (
    <div className="flex-1 overflow-y-auto overflow-x-hidden py-0.5">
      {visible.map((node) => (
        <TreeNode
          key={node.path}
          host={host}
          node={node}
          depth={0}
          expanded={expanded}
          selected={selectedPath}
          onToggle={onToggle}
          onSelect={onSelectFile}
        />
      ))}
    </div>
  );
}

export function FileTreeView(props: TabFileTreeProps | LazyFileTreeProps) {
  return props.host === 'tab' ? <TabFileTree {...props} /> : <LazyFileTree {...props} />;
}
