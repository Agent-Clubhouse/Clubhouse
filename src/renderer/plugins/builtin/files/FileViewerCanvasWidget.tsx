import { RemoteSaveReconciliation } from '../../RemoteSaveReconciliation';
import { remoteFiles, remoteSaveNotice } from '../../remote-files';
// Canvas widget for file viewing — registered as plugin:files:file-viewer.
// Provides the same file browsing + Monaco editor experience as the
// built-in canvas FileCanvasView, but delivered through the v0.8 widget API
// so 1p widgets go through the same registration/validation path as 3p.

import React, { useState, useEffect, useMemo, useCallback, useId } from 'react';
import type { ChatFilePreview } from '../../../../shared/chat';
import { PreviewBody } from '../../../features/agents/chat/rich/FileChips';
import { absoluteViewPath, isFileScopeDenied, isSameRootPath, joinRootPath } from '../../../utils/file-preview';
import type { CanvasWidgetComponentProps, PluginAPI } from '../../../../shared/plugin-types';
import type { GitWorktreeEntry, FileNode } from '../../../../shared/types';
import type { RemoteWorktreeEntry } from '../../../../shared/remote-worktree';
import { findRemoteWorktree, listRemoteWorktrees, openableWorktrees } from '../canvas/remote-worktrees';
import { useEditorSettingsStore } from '../../../../renderer/stores/editorSettingsStore';
import { CanvasFileTree } from '../canvas/CanvasFileTree';
import { ReadOnlyMonacoEditor } from '../canvas/ReadOnlyMonacoEditor';
import { MarkdownPreview } from './MarkdownPreview';
import { HtmlPreview } from '../../../components/HtmlPreview';
import { isHtmlFile } from '../../../utils/html-preview';
import { ResizableSidebar } from '../canvas/ResizableSidebar';
import { useRemoteProject } from '../../../hooks/useRemoteProject';
import { RemoteComputerBadge } from '../../../features/annex/RemoteComputerBadge';
import { EmptyState } from '../../../components/EmptyState';
import { Button } from '../../../components/Button';
import { Toggle } from '../../../components/Toggle';
import { Tooltip } from '../../../components/Tooltip';
import { WidgetPicker, projectRows } from '../canvas/WidgetPicker';

function isMarkdownFile(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.mdx');
}

/** api.project only reaches the active project's main checkout; any other folder is named in full (#6129). */
function usesDirectFiles(api: PluginAPI, isAppMode: boolean, rootPath: string): boolean {
  return isAppMode || !isSameRootPath(rootPath, api.context.projectPath ?? '');
}

async function readProjectFile(
  api: PluginAPI,
  isAppMode: boolean,
  projectPath: string,
  relativePath: string,
): Promise<string> {
  if (usesDirectFiles(api, isAppMode, projectPath)) {
    return window.clubhouse.file.read(joinRootPath(projectPath, relativePath));
  }
  return api.project.readFile(relativePath);
}

export function FileViewerCanvasWidget({ widgetId: _widgetId, api, metadata, onUpdateMetadata, size: _size }: CanvasWidgetComponentProps) {
  const isAppMode = api.context.mode === 'app';
  const projects = useMemo(() => api.projects.list(), [api]);
  const editorName = useEditorSettingsStore((s) => s.editorName);
  const loadEditorSettings = useEditorSettingsStore((s) => s.loadSettings);

  useEffect(() => { loadEditorSettings(); }, [loadEditorSettings]);

  // Loaded content is tagged with the file it was read from, so a late response
  // for a previously selected file can never be shown, edited or saved as another.
  const [loadedFile, setLoadedFile] = useState<{ key: string; content: string; error?: boolean; preview?: ChatFilePreview } | null>(null);
  const [showHidden, setShowHidden] = useState(() => api.settings.get<boolean>('showHiddenFiles') ?? true);
  const [readOnly, setReadOnly] = useState(true);
  const editLabelId = useId();
  const [previewMode, setPreviewMode] = useState<'preview' | 'source'>('preview');
  const [worktrees, setWorktrees] = useState<GitWorktreeEntry[]>([]);

  const projectId = (metadata.projectId as string) || (isAppMode ? undefined : api.context.projectId);
  const filePath = metadata.filePath as string | undefined;

  const remote = useRemoteProject(projectId);

  const activeProject = useMemo(
    () => projectId ? projects.find((p) => p.id === projectId) : null,
    [projects, projectId],
  );

  // A remote project's worktrees come from its host; null until it has answered for this project.
  const [remoteList, setRemoteList] = useState<{ projectId: string; entries: RemoteWorktreeEntry[] } | null>(null);
  useEffect(() => {
    if (!projectId || !remote.satelliteId || !remote.originalProjectId) return;
    let cancelled = false;
    listRemoteWorktrees(remote.satelliteId, remote.originalProjectId)
      // telemetry-exempt: an offline or older host offers no worktree choice; the project root still opens.
      .catch((): RemoteWorktreeEntry[] => [])
      .then((entries) => { if (!cancelled) setRemoteList({ projectId, entries }); });
    return () => { cancelled = true; };
  }, [projectId, remote.satelliteId, remote.originalProjectId]);
  const remoteWorktrees = remoteList && remoteList.projectId === projectId ? remoteList.entries : null;

  // A host folder other than its project's, as chosen here or on the host's own card.
  const remoteRoot = remote.isRemote && metadata.rootPath && metadata.rootPath !== activeProject?.path ? metadata.rootPath as string : undefined;
  const remoteOwner = remoteRoot ? findRemoteWorktree(remoteWorktrees ?? [], remoteRoot) : undefined;
  const remoteRootUnavailable = !!remoteRoot && !!remoteWorktrees && !remoteOwner;
  const remoteFileApi = useMemo(() => {
    if (!remote.satelliteId || !remote.originalProjectId) return undefined;
    if (!remoteRoot) return remoteFiles(remote.satelliteId, remote.originalProjectId);
    // Never read or save the project root in a worktree's place.
    return remoteOwner ? remoteFiles(remote.satelliteId, remote.originalProjectId, remoteOwner.agentRoot, remoteOwner.agentId) : undefined;
  }, [remote.satelliteId, remote.originalProjectId, remoteRoot, remoteOwner?.agentRoot, remoteOwner?.agentId]);

  // Root path: worktree path from metadata, falling back to project path
  const rootPath = (metadata.rootPath as string) || activeProject?.path || '';
  const worktreeChoices = useMemo(() => {
    if (!remote.isRemote) return worktrees.map((wt) => ({ value: wt.path, label: wt.isBare ? '/ (main)' : wt.label, branch: wt.branch }));
    const root = remoteWorktrees?.find((wt) => wt.path === activeProject?.path);
    return [
      { value: activeProject?.path ?? '', label: '/ (main)', branch: root?.branch ?? '' },
      ...openableWorktrees(remoteWorktrees ?? []).filter((wt) => wt.agentRoot !== activeProject?.path)
        .map((wt) => ({ value: wt.agentRoot, label: wt.label, branch: wt.branch })),
    ];
  }, [remote.isRemote, worktrees, remoteWorktrees, activeProject?.path]);
  const hasMultipleWorktrees = worktreeChoices.length > 1;

  // Fetch this computer's git worktrees when a local project is selected
  useEffect(() => {
    if (!activeProject?.path || remote.isRemote) {
      setWorktrees([]);
      return;
    }
    window.clubhouse.git.listWorktrees(activeProject.path)
      .then((wts: GitWorktreeEntry[]) => setWorktrees(wts))
      .catch(() => setWorktrees([]));
  }, [activeProject?.path, remote.isRemote]);

  useEffect(() => {
    const sub = api.settings.onChange((key: string) => {
      if (key === 'showHiddenFiles') {
        setShowHidden(api.settings.get<boolean>('showHiddenFiles') ?? true);
      }
    });
    return () => sub.dispose();
  }, [api]);

  const fileKey = filePath && projectId
    ? `${projectId}\u0000${remote.isRemote ? `remote\u0000${remoteRoot ?? ''}` : rootPath}\u0000${filePath}`
    : null;
  const currentFile = loadedFile && loadedFile.key === fileKey ? loadedFile : null;
  const fileContent = currentFile && !currentFile.error ? currentFile.content : null;

  useEffect(() => {
    if (!filePath || !fileKey || (!remote.isRemote && (!activeProject || !rootPath)) || (remote.isRemote && !remoteFileApi)) {
      setLoadedFile(null);
      return;
    }
    setLoadedFile(null);
    let cancelled = false;
    const read = remote.isRemote && remote.satelliteId && remote.originalProjectId
      ? remoteFileApi!.readFile(filePath)
      : readProjectFile(api, isAppMode, rootPath, filePath);
    read
      .then((content) => { if (!cancelled) setLoadedFile({ key: fileKey, content }); })
      .catch(async (err: unknown) => {
        if (cancelled) return;
        if (!remote.isRemote && isFileScopeDenied(err)) {
          try {
            const { preview } = await window.clubhouse.file.preview(absoluteViewPath(rootPath, filePath));
            if (!cancelled) setLoadedFile({ key: fileKey, content: '', preview });
            return;
          } catch (previewError) {
            err = previewError;
          }
        }
        if (!cancelled) setLoadedFile({ key: fileKey, content: err instanceof Error ? err.message : 'Error reading file', error: true });
      });
    return () => { cancelled = true; };
  }, [api, filePath, fileKey, activeProject, isAppMode, rootPath, remote, remoteFileApi]);

  // Create remote file loader for CanvasFileTree
  const remoteFileLoader = useMemo(() => {
    if (!remote.isRemote || !remote.satelliteId || !remote.originalProjectId) return undefined;
    const { satelliteId, originalProjectId } = remote;
    return async (dirPath: string): Promise<FileNode[]> => {
      if (remoteRoot) {
        if (!remoteFileApi) return [];
        const nodes = await remoteFileApi.readTree(dirPath || '.', { includeHidden: true, depth: 1 });
        return nodes.map((node) => ({ name: node.name, path: dirPath ? `${dirPath}/${node.name}` : node.name, isDirectory: node.isDirectory }));
      }
      const items = await api.annex.fileTree(
        satelliteId, originalProjectId, { path: dirPath || undefined },
      ) as Array<{ name: string; path: string; isDirectory: boolean }>;
      return items.map((item) => ({
        name: item.name,
        path: item.path,
        isDirectory: item.isDirectory,
      }));
    };
  }, [remote, api.annex, remoteRoot, remoteFileApi]);

  const handleSelectProject = useCallback((pid: string) => {
    onUpdateMetadata({ projectId: pid, filePath: null, rootPath: null });
    setLoadedFile(null);
  }, [onUpdateMetadata]);

  const handleSelectFile = useCallback((fp: string) => {
    onUpdateMetadata({ filePath: fp, projectId: projectId ?? null });
    // Default markdown files to preview mode
    if (isMarkdownFile(fp)) {
      setPreviewMode('preview');
    }
  }, [onUpdateMetadata, projectId]);

  const handleSave = useCallback(async (content: string) => {
    // Only save over the file whose content is actually loaded
    if (!filePath || !fileKey || (!remote.isRemote && (!activeProject || !rootPath)) || !currentFile || currentFile.error || currentFile.preview) return;
    try {
      if (remote.isRemote && remote.satelliteId && remote.originalProjectId) {
        await remoteFileApi!.writeFile(filePath, content);
      } else if (usesDirectFiles(api, isAppMode, rootPath)) {
        await window.clubhouse.file.write(joinRootPath(rootPath, filePath), content);
      } else {
        await api.project.writeFile(filePath, content);
      }
    } catch (err) {
      api.ui.showError(`Failed to save: ${err}`);
      return;
    }
    setLoadedFile((prev) => (prev && prev.key === fileKey ? { key: fileKey, content } : prev));
  }, [api, isAppMode, rootPath, activeProject, filePath, fileKey, currentFile, remote.isRemote, remoteFileApi]);

  const handleBackToProjects = useCallback(() => {
    onUpdateMetadata({ projectId: null, filePath: null, rootPath: null });
    setLoadedFile(null);
  }, [onUpdateMetadata]);

  const handleSelectWorktree = useCallback((wtPath: string) => {
    onUpdateMetadata({ rootPath: wtPath, filePath: null });
    setLoadedFile(null);
  }, [onUpdateMetadata]);

  const fullFilePath = rootPath && filePath
    ? `${rootPath}/${filePath}`
    : null;

  const handleShowInFolder = useCallback(() => {
    if (fullFilePath && !remote.isRemote) window.clubhouse.file.showInFolder(fullFilePath);
  }, [fullFilePath, remote.isRemote]);

  const handleOpenInEditor = useCallback(() => {
    if (fullFilePath && !remote.isRemote) window.clubhouse.file.openInEditor(fullFilePath);
  }, [fullFilePath, remote.isRemote]);

  // No project selected — show project picker
  if (!projectId) {
    return (
      <WidgetPicker
        searchPlaceholder="Find a project"
        emptyText="No projects open"
        sections={[{ id: 'projects', rows: projectRows(projects, handleSelectProject) }]}
      />
    );
  }

  // Split layout: tree sidebar + file content
  return (
    <div className="flex flex-col h-full">
      {/* Header bar */}
      <div className="h-[30px] flex items-center gap-1 pl-1 pr-1.5 border-b border-surface-0 flex-shrink-0 min-w-0">
        {isAppMode && (
          <Tooltip content="Back to projects">
            <Button kind="quiet" aria-label="Back to projects" icon={<ToolbarIcon d="M15 6l-6 6 6 6" />} onClick={handleBackToProjects} />
          </Tooltip>
        )}
        <span className={`truncate text-[13px] font-medium text-ctp-text flex-shrink-0 max-w-[40%] ${isAppMode ? '' : 'pl-1.5'}`}>
          {activeProject?.name || 'Project'}
        </span>
        {remote.isRemote && <RemoteComputerBadge satelliteId={remote.satelliteId} testId="canvas-files-computer" />}
        {hasMultipleWorktrees && (
          <select
            className="h-7 max-w-[140px] px-1.5 text-xs bg-ctp-base text-ctp-subtext1 border border-surface-1 rounded-md cursor-pointer truncate focus-ring"
            value={remoteOwner?.agentRoot ?? rootPath}
            onChange={(e) => handleSelectWorktree(e.target.value)}
            aria-label="Switch worktree root"
          >
            {worktreeChoices.map((wt) => (
              <option key={wt.value} value={wt.value}>
                {wt.label}
                {wt.branch ? ` [${wt.branch}]` : ''}
              </option>
            ))}
          </select>
        )}
        {filePath && (
          <Tooltip content={filePath} onlyWhenTruncated>
            <span className="truncate text-xs text-ctp-overlay1 min-w-0 pl-1">{filePath}</span>
          </Tooltip>
        )}
        <span className="flex-1" />
        {fullFilePath && !remote.isRemote && !currentFile?.preview && (
          <>
            <Tooltip content="Reveal in Finder">
              <Button kind="quiet" aria-label="Reveal in Finder" icon={<ToolbarIcon d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />} onClick={handleShowInFolder} />
            </Tooltip>
            <Tooltip content={`Open in ${editorName}`}>
              <Button kind="quiet" aria-label={`Open in ${editorName}`} icon={<ToolbarIcon d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3" />} onClick={handleOpenInEditor} />
            </Tooltip>
          </>
        )}
        {filePath && (isMarkdownFile(filePath) || isHtmlFile(filePath)) && fileContent !== null && !currentFile?.preview && (
          <span className="flex items-center gap-0.5 flex-shrink-0" role="group" aria-label={filePath && isHtmlFile(filePath) ? 'HTML view' : 'Markdown view'}>
            {(['preview', 'source'] as const).map((mode) => (
              <button
                key={mode}
                className={`h-7 px-2 rounded-md text-xs ${previewMode === mode ? 'bg-surface-0 text-ctp-text' : 'text-ctp-subtext1 hover:bg-surface-0'}`}
                aria-pressed={previewMode === mode}
                onClick={() => setPreviewMode(mode)}
              >
                {mode === 'preview' ? 'Preview' : 'Source'}
              </button>
            ))}
          </span>
        )}
        {currentFile?.preview ? (
          <span className="text-xs text-ctp-overlay1 flex-shrink-0 pl-1.5">Read-only</span>
        ) : (
          <span className="flex items-center gap-2 flex-shrink-0 pl-1.5">
            <span id={editLabelId} className="text-xs text-ctp-subtext1">Edit</span>
            <Toggle checked={!readOnly} onChange={() => setReadOnly((v) => !v)} aria-labelledby={editLabelId} />
          </span>
        )}
      </div>

      {remoteRootUnavailable && <div role="alert" className="px-3 py-1 text-xs text-ctp-error">This computer can&apos;t open that worktree. Choose another folder, or open it on its own computer.</div>}

      {remoteFileApi && projectId && filePath && <div role="note" className="px-3 py-1 text-xs text-ctp-subtext0">{remoteSaveNotice(projectId, remoteOwner?.agentRoot ?? '__remote__', filePath)}</div>}

      {remoteFileApi && filePath && <RemoteSaveReconciliation key={fileKey!} files={remoteFileApi} filePath={filePath} />}

      {/* Split panel: tree + content */}
      <div className="flex flex-1 min-h-0">
        <ResizableSidebar defaultWidth={180} minWidth={120} maxWidth={400} className="overflow-hidden flex flex-col border-r border-surface-0">
          <CanvasFileTree
            // A new folder starts a new tree: no stale listing or expanded folders from the last one.
            key={rootPath}
            api={api}
            projectPath={rootPath}
            isAppMode={isAppMode}
            selectedPath={filePath || null}
            showHidden={showHidden}
            onSelectFile={handleSelectFile}
            fileLoader={remoteFileLoader}
          />
        </ResizableSidebar>

        <div className="flex-1 min-w-0 flex flex-col">
          {filePath && currentFile?.preview ? (
            <PreviewBody allowHtmlPreview preview={currentFile.preview} htmlTarget={{ path: filePath!, root: rootPath, projectId }} identity={fileKey!} target={{ path: filePath }} showOpenHint={false} allowLocalFiles={!remote.isRemote} />
          ) : filePath && fileContent !== null && isHtmlFile(filePath) && previewMode === 'preview' ? (
            <HtmlPreview content={fileContent} identity={fileKey!} target={{ path: filePath!, root: rootPath, projectId }} />
          ) : filePath && fileContent !== null && isMarkdownFile(filePath) && previewMode === 'preview' ? (
            <MarkdownPreview content={fileContent} allowLocalFiles={!remote.isRemote} />
          ) : filePath && fileContent !== null ? (
            <ReadOnlyMonacoEditor
              value={fileContent}
              filePath={filePath}
              readOnly={readOnly}
              onSave={handleSave}
            />
          ) : filePath && currentFile?.error ? (
            <div className="flex-1 flex items-center justify-center text-ctp-error text-xs">
              {currentFile.content}
            </div>
          ) : filePath && fileContent === null ? (
            <div className="flex-1 flex items-center justify-center text-ctp-subtext0 text-xs">
              Loading&hellip;
            </div>
          ) : (
            <EmptyState title="Select a file to view" compact />
          )}
        </div>
      </div>
    </div>
  );
}

/** A 14px stroke icon for the header buttons. */
function ToolbarIcon({ d }: { d: string }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}
