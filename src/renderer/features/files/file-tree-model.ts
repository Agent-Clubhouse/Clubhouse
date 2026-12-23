/**
 * Pure helpers for the one file tree shared by the Canvas File Viewer card and
 * the side panel (#5458). Entries are listed already sorted (folders first) by
 * whoever reads the folder, so nothing here sorts.
 */
import type { FileNode } from '../../../shared/types';

export function getExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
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

/** Drop dot-prefixed entries at every depth. */
export function filterHiddenNodes(nodes: FileNode[]): FileNode[] {
  return nodes
    .filter(n => !n.name.startsWith('.'))
    .map(n => n.isDirectory && n.children
      ? { ...n, children: filterHiddenNodes(n.children) }
      : n,
    );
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
