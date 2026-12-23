import React, { useCallback } from 'react';
import type { PluginAPI } from '../../../../shared/plugin-types';
import type { FileNode } from '../../../../shared/types';
import { FileTreeView } from '../../../features/files/FileTreeView';
import { isSameRootPath, joinRootPath } from '../../../utils/file-preview';

/** Load directory children for lazy expansion */
async function loadChildren(
  api: PluginAPI,
  isAppMode: boolean,
  projectPath: string,
  dirPath: string,
): Promise<FileNode[]> {
  // No folder to list: never list the active project in its place.
  if (!projectPath) return [];
  // api.project always reads the active project's main checkout (#6129).
  const entries: Array<{ name: string; isDirectory: boolean }> = isAppMode || !isSameRootPath(projectPath, api.context.projectPath ?? '')
    ? await window.clubhouse.file.readTree(joinRootPath(projectPath, dirPath))
    : await api.project.listDirectory(dirPath || '.');
  return entries.map(({ name, isDirectory }) => ({ name, path: dirPath ? `${dirPath}/${name}` : name, isDirectory }));
}

// ── Main CanvasFileTree ─────────────────────────────────────────────────

interface CanvasFileTreeProps {
  api?: PluginAPI;
  projectPath: string;
  isAppMode: boolean;
  selectedPath: string | null;
  showHidden: boolean;
  onSelectFile: (path: string) => void;
  /** Optional custom file loader for remote (annex) projects. */
  fileLoader?: (dirPath: string) => Promise<FileNode[]>;
}

/** The Canvas card's file tree: the shared tree, listing this card's folder. */
export function CanvasFileTree({
  api, projectPath, isAppMode, selectedPath, showHidden, onSelectFile, fileLoader,
}: CanvasFileTreeProps) {
  const loadDir = useCallback((dirPath: string) => {
    if (fileLoader) return fileLoader(dirPath);
    if (!api) return Promise.reject(new Error('A scoped file loader is required.'));
    return loadChildren(api, isAppMode, projectPath, dirPath);
  }, [api, isAppMode, projectPath, fileLoader]);

  return React.createElement(FileTreeView, {
    loadDir, selectedPath, showHidden, onSelectFile,
  });
}
