/**
 * The tree's state: listed entries, open folders and lazy loading. A listing
 * that answers after the loader changed (another root) is dropped (#5458).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FileNode } from '../../../shared/types';
import { findNode, updateNodeChildren } from './file-tree-model';

type LoadDir = (dirPath: string) => Promise<FileNode[]>;

export function useFileTree(loadDir: LoadDir) {
  const [tree, setTree] = useState<FileNode[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const treeRef = useRef(tree);
  treeRef.current = tree;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const loadDirRef = useRef<LoadDir | null>(null);

  useEffect(() => {
    loadDirRef.current = loadDir;
    let stale = false;
    const load = async () => {
      setLoading(true);
      let nodes: FileNode[] = [];
      try {
        nodes = await loadDir('');
      } catch {
        // telemetry-exempt: a folder that can't be listed shows as empty.
      }
      if (stale) return;
      setTree(nodes);
      setLoading(false);
    };
    void load();
    return () => {
      stale = true;
      loadDirRef.current = null;
    };
  }, [loadDir]);

  /** Open or close a folder, listing it if not yet listed. */
  const toggle = useCallback(async (dirPath: string) => {
    const opening = !expandedRef.current.has(dirPath);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
      }
      return next;
    });
    const source = loadDirRef.current;
    const node = opening ? findNode(treeRef.current, dirPath) : undefined;
    if (!source || !node || node.children) return;
    try {
      const children = await source(dirPath);
      if (loadDirRef.current !== source) return;
      setTree((prev) => updateNodeChildren(prev, dirPath, children));
    } catch {
      // telemetry-exempt: the folder stays as it was.
    }
  }, []);

  return { tree, expanded, loading, toggle };
}
