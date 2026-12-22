/**
 * The tree's state: listed entries, open folders and lazy loading. A listing
 * that answers after its source changed (another root, loader or hidden-file
 * setting) is dropped (#5458).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FileNode } from '../../../shared/types';
import { findNode, mergeTreePreservingChildren, updateNodeChildren } from './file-tree-model';

export interface FileTreeSource {
  /** The root folder's entries. A new function is a new source. */
  listRoot: () => Promise<FileNode[]>;
  /** A folder's entries, given its node path. */
  listDir: (dirPath: string) => Promise<FileNode[]>;
}

export function useFileTree({ listRoot, listDir }: FileTreeSource) {
  const [tree, setTree] = useState<FileNode[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const treeRef = useRef(tree);
  treeRef.current = tree;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const listDirRef = useRef(listDir);
  listDirRef.current = listDir;

  const versionRef = useRef(0);
  const lifetime = useMemo(() => ({}), [listRoot, listDir]);
  const lifetimeRef = useRef<object | null>(lifetime);
  lifetimeRef.current = lifetime;
  useEffect(() => {
    lifetimeRef.current = lifetime;
    return () => { if (lifetimeRef.current === lifetime) lifetimeRef.current = null; };
  }, [lifetime]);

  /** Replace the tree with a fresh root listing. */
  const load = useCallback(async () => {
    const version = ++versionRef.current;
    const stale = () => lifetimeRef.current !== lifetime || versionRef.current !== version;
    setLoading(true);
    try {
      const nodes = await listRoot();
      if (stale()) return;
      setTree(nodes);
    } catch {
      // telemetry-exempt: a folder that can't be listed shows as empty.
      if (stale()) return;
      setTree([]);
    }
    setLoading(false);
  }, [listRoot, lifetime]);

  /** Re-list the root and every open folder, keeping what was already loaded. */
  const refresh = useCallback(async () => {
    const version = ++versionRef.current;
    const stale = () => lifetimeRef.current !== lifetime || versionRef.current !== version;
    try {
      const nodes = await listRoot();
      if (stale()) return;

      // Re-fetch children for currently expanded folders so content stays fresh
      const currentExpanded = expandedRef.current;
      let expandedResults: Array<{ dirPath: string; children: FileNode[] }> = [];

      if (currentExpanded.size > 0) {
        const results = await Promise.all(
          Array.from(currentExpanded).map(async (dirPath) => {
            try {
              return { dirPath, children: await listDir(dirPath) };
            } catch {
              // telemetry-exempt: a folder deleted since it was opened.
              return null;
            }
          }),
        );
        if (stale()) return;
        expandedResults = results.filter((r): r is { dirPath: string; children: FileNode[] } => r !== null);
      }

      // Single setTree — merge root and expanded children together to avoid double render
      setTree(prev => {
        let merged = mergeTreePreservingChildren(prev, nodes);
        for (const result of expandedResults) {
          merged = updateNodeChildren(merged, result.dirPath, result.children);
        }
        return merged;
      });
    } catch {
      // telemetry-exempt: a folder that can't be listed shows as empty.
      if (stale()) return;
      setTree([]);
    }
  }, [listRoot, listDir, lifetime]);

  /** List one folder into the tree. */
  const loadInto = useCallback(async (dirPath: string) => {
    // Read at call time: a memoized row may hold this from an earlier render.
    const source = lifetimeRef.current;
    try {
      const children = await listDirRef.current(dirPath);
      if (lifetimeRef.current !== source) return;
      setTree(prev => updateNodeChildren(prev, dirPath, children));
    } catch {
      // telemetry-exempt: the folder stays as it was.
    }
  }, []);

  /** Open or close a folder, listing it if asked to or not yet listed. */
  const toggle = useCallback((dirPath: string, reload: 'missing' | 'always') => {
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
    if (reload === 'missing') {
      const node = opening ? findNode(treeRef.current, dirPath) : undefined;
      if (!node || node.children) return;
    }
    void loadInto(dirPath);
  }, [loadInto]);

  return { tree, setTree, expanded, setExpanded, expandedRef, loading, load, refresh, loadInto, toggle, lifetime, lifetimeRef };
}
