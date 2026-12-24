/**
 * The one file tree, drawn for the Canvas File Viewer card and the side panel
 * (#5458). It lists folders through `loadDir`, each when first opened.
 */
import { Fragment, memo, useMemo, type ReactNode } from 'react';
import type { FileNode } from '../../../shared/types';
import { getFileIconColor } from '../../plugins/builtin/files/file-icons';
import { getExtension } from './file-kind';
import { filterHiddenNodes } from './file-tree-model';
import { useFileTree } from './useFileTree';

function Icon({ size, className, children }: { size: number; className: string; children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={className}>
      {children}
    </svg>
  );
}

function RowIcons({ node, isExpanded }: { node: FileNode; isExpanded: boolean }) {
  if (!node.isDirectory) {
    return (
      <>
        <span className="w-2.5" />
        <Icon size={13} className={`${getFileIconColor(getExtension(node.name))} flex-shrink-0`}>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
        </Icon>
      </>
    );
  }
  return (
    <>
      <Icon size={10} className="flex-shrink-0 text-ctp-overlay0">
        <polyline points={isExpanded ? '6 9 12 15 18 9' : '9 18 15 12 9 6'} />
      </Icon>
      <Icon size={13} className="text-ctp-info flex-shrink-0">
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

interface TreeNodeProps {
  node: FileNode;
  depth: number;
  expanded: Set<string>;
  selected: string | null;
  onToggle: (path: string) => void;
  onSelect: (path: string) => void;
}

const TreeNode = memo(function TreeNode(props: TreeNodeProps) {
  const { node, depth, expanded, selected, onToggle, onSelect } = props;
  const isExpanded = expanded.has(node.path);
  const colorClass = selected === node.path
    ? 'bg-surface-1 text-ctp-text font-medium'
    : 'text-ctp-subtext1 hover:bg-surface-0 hover:text-ctp-text';

  return (
    <Fragment>
      <div
        className={`flex items-center gap-1 px-1.5 py-0.5 cursor-pointer select-none text-[11px] rounded-sm ${colorClass} transition-colors`}
        style={{ paddingLeft: `${4 + depth * 12}px` }}
        onClick={() => {
          if (node.isDirectory) onToggle(node.path);
          else onSelect(node.path);
        }}
        title={node.path}
      >
        <RowIcons node={node} isExpanded={isExpanded} />
        <span className="truncate">{node.name}</span>
      </div>
      {node.isDirectory && isExpanded && node.children?.map((child) => (
        <TreeNode key={child.path} {...props} node={child} depth={depth + 1} />
      ))}
    </Fragment>
  );
});

interface FileTreeViewProps {
  /** A folder's entries; '' is the root. A new function reloads the tree. */
  loadDir: (dirPath: string) => Promise<FileNode[]>;
  selectedPath: string | null;
  showHidden: boolean;
  onSelectFile: (path: string) => void;
}

export function FileTreeView({ loadDir, selectedPath, showHidden, onSelectFile }: FileTreeViewProps) {
  const { tree, expanded, loading, toggle } = useFileTree(loadDir);
  const visible = useMemo(() => showHidden ? tree : filterHiddenNodes(tree), [tree, showHidden]);

  if (loading) {
    return <div className="p-2 text-[11px] text-ctp-overlay0">Loading&hellip;</div>;
  }

  return (
    <div className="flex-1 overflow-y-auto overflow-x-hidden py-0.5">
      {visible.map((node) => (
        <TreeNode
          key={node.path}
          node={node}
          depth={0}
          expanded={expanded}
          selected={selectedPath}
          onToggle={toggle}
          onSelect={onSelectFile}
        />
      ))}
    </div>
  );
}
