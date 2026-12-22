/**
 * The working-tree diff shared by the Git tab and the Git canvas card (#5457):
 * how the selected file's diff is read, and which of loading, editor and empty
 * prompt shows. Each view passes its own copy and styling.
 */
import React, { useEffect, useRef, useState } from 'react';
import { LazyMonacoDiffEditor as MonacoDiffEditorLazy } from '../canvas/LazyMonacoDiffEditor';
import type { RemoteGitOps } from './remote-git';

export interface GitDiffData {
  original: string;
  modified: string;
}

export interface WorkingTreeDiffInput {
  /** Null when there is no repository to read. */
  git: RemoteGitOps | null;
  filePath: string | null;
  /** Null while the status doesn't list the file: what is shown stays. */
  staged: boolean | null;
  /** The status the view holds. A new one re-reads the diff. */
  revision: unknown;
}

export function useWorkingTreeDiff({ git, filePath, staged, revision }: WorkingTreeDiffInput): { diff: GitDiffData | null; loading: boolean } {
  const [diff, setDiff] = useState<GitDiffData | null>(null);
  const [loading, setLoading] = useState(false);
  // The (file, staged) combo on screen. Only a change to it shows the loading
  // state; a status poll re-reads silently so the diff doesn't flash.
  const diffFetchKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!filePath || !git) {
      setDiff(null);
      setLoading(false);
      diffFetchKeyRef.current = null;
      return;
    }
    if (staged === null) return;
    const fetchKey = `${filePath}|${staged}`;
    const isFileSwitch = diffFetchKeyRef.current !== fetchKey;
    diffFetchKeyRef.current = fetchKey;
    if (isFileSwitch) {
      setLoading(true);
      setDiff(null);
    }
    let cancelled = false;
    git.diff(filePath, staged)
      .then((data: GitDiffData) => {
        if (cancelled) return;
        // Keep the same object when nothing changed, to avoid Monaco re-renders.
        setDiff((prev) => (prev && prev.original === data.original && prev.modified === data.modified ? prev : data));
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        if (isFileSwitch) setDiff(null);
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [filePath, staged, git, revision]);

  // With no file selected nothing is shown, including before the effect has cleared it.
  return filePath ? { diff, loading } : { diff: null, loading: false };
}

export interface GitDiffPaneProps {
  loading: boolean;
  diff: GitDiffData | null;
  filePath: string | null;
  loadingView: React.ReactNode;
  emptyView: React.ReactNode;
  /** Shown while the editor module loads; the editor's own default when omitted. */
  editorFallback?: React.ReactNode;
}

export function GitDiffPane({ loading, diff, filePath, loadingView, emptyView, editorFallback }: GitDiffPaneProps) {
  if (loading) return <>{loadingView}</>;
  if (!diff) return <>{emptyView}</>;
  return <MonacoDiffEditorLazy fallback={editorFallback} original={diff.original} modified={diff.modified} filePath={filePath || ''} />;
}
