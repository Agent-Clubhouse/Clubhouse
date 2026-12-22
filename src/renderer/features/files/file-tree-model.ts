/**
 * Pure helpers for the one file tree shared by the Files tab, the Canvas File
 * Viewer card and the side panel (#5458). Entries are listed already sorted
 * (folders first) by whoever reads the folder, so nothing here sorts.
 */
import type { FileNode } from '../../../shared/types';
import { fuzzyMatch } from '../command-palette/fuzzy-match';

export function getExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function getRelativePath(fullPath: string, projectPath: string): string {
  if (fullPath.startsWith(projectPath)) {
    const rel = fullPath.slice(projectPath.length);
    return rel.replace(/^[\\/]+/, '');
  }
  return fullPath;
}

export function findNode(nodes: FileNode[], path: string): FileNode | undefined {
  for (const n of nodes) {
    if (n.path === path) return n;
    if (n.children) {
      const found = findNode(n.children, path);
      if (found) return found;
    }
  }
  return undefined;
}

export function collectAllDirPaths(nodes: FileNode[]): Set<string> {
  const dirs = new Set<string>();
  const walk = (items: FileNode[]) => {
    for (const n of items) {
      if (n.isDirectory) {
        dirs.add(n.path);
        if (n.children) walk(n.children);
      }
    }
  };
  walk(nodes);
  return dirs;
}

/** Every row on screen, top to bottom. */
export function flattenVisibleNodes(nodes: FileNode[], expanded: Set<string>): FileNode[] {
  const result: FileNode[] = [];
  const collect = (items: FileNode[]) => {
    for (const node of items) {
      result.push(node);
      if (node.isDirectory && expanded.has(node.path) && node.children) {
        collect(node.children);
      }
    }
  };
  collect(nodes);
  return result;
}

/** Drop dot-prefixed entries at every depth. */
export function filterHiddenNodes(nodes: FileNode[]): FileNode[] {
  return nodes
    .filter(n => !n.name.startsWith('.'))
    .map(n => n.isDirectory && n.children
      ? { ...n, children: filterHiddenNodes(n.children) }
      : n,
    );
}

/** Merge a new shallow tree with the old tree, preserving lazily-loaded children */
export function mergeTreePreservingChildren(oldNodes: FileNode[], newNodes: FileNode[]): FileNode[] {
  const oldMap = new Map<string, FileNode>();
  for (const n of oldNodes) {
    oldMap.set(n.path, n);
  }

  return newNodes.map(newNode => {
    const oldNode = oldMap.get(newNode.path);
    if (!oldNode || !newNode.isDirectory || !oldNode.isDirectory) {
      return newNode;
    }
    if (oldNode.children && !newNode.children) {
      // Shallow load lost children — preserve old lazily-loaded children
      return { ...newNode, children: oldNode.children };
    }
    if (oldNode.children && newNode.children) {
      // Both have children — recursively merge
      return { ...newNode, children: mergeTreePreservingChildren(oldNode.children, newNode.children) };
    }
    return newNode;
  });
}

/** Update children of a specific directory node in the tree */
export function updateNodeChildren(nodes: FileNode[], dirPath: string, children: FileNode[]): FileNode[] {
  return nodes.map(n => {
    if (n.path === dirPath) {
      return { ...n, children };
    }
    if (n.isDirectory && n.children) {
      return { ...n, children: updateNodeChildren(n.children, dirPath, children) };
    }
    return n;
  });
}

/**
 * Filter the loaded tree nodes by a fuzzy query string.
 * Returns matched file nodes (and ancestor directories) plus:
 *   - matchInfos: map from node.path → matched char indices *within node.name*
 *   - autoExpand: set of directory paths that must be expanded to show matches
 */
export function filterTreeNodes(
  nodes: FileNode[],
  query: string,
  projectPath: string,
): {
  filteredNodes: FileNode[];
  matchInfos: Map<string, number[]>;
  autoExpand: Set<string>;
} {
  const matchInfos = new Map<string, number[]>();
  const autoExpand = new Set<string>();

  function walk(items: FileNode[]): FileNode[] {
    const results: FileNode[] = [];
    for (const node of items) {
      if (node.isDirectory) {
        const filteredChildren = walk(node.children ?? []);
        if (filteredChildren.length > 0) {
          autoExpand.add(node.path);
          results.push({ ...node, children: filteredChildren });
        }
      } else {
        const relPath = getRelativePath(node.path, projectPath);
        const result = fuzzyMatch(query, relPath);
        if (result) {
          // Map match indices from relPath into node.name
          const nameStart = relPath.lastIndexOf('/') + 1;
          const nameIndices = result.matches
            .filter(i => i >= nameStart)
            .map(i => i - nameStart);
          matchInfos.set(node.path, nameIndices);
          results.push(node);
        }
      }
    }
    return results;
  }

  return { filteredNodes: walk(nodes), matchInfos, autoExpand };
}
